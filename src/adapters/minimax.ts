import fs from 'node:fs'
import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
import { SqliteBackendUnavailableError, type SqliteReader, withReadOnlySqlite } from '../sqlite.ts'
import type {
  AggregatedBucket,
  SourcePathHealth,
  UsageRecord
} from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type CachedFileEntry,
  type UsageAdapter,
  canonicalizeFilePath,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  readWalStats,
  recordsToCompactBuckets,
  resolveSqliteDbPath,
  toNonNegInt
} from './index.ts'

function getTableColumns(db: SqliteReader, table: string): Set<string> {
  const rows = db.all<{ name?: unknown }>(`PRAGMA table_info(${table})`)
  return new Set(
    rows
      .map((r) => (typeof r.name === 'string' ? r.name : ''))
      .filter((n) => n.length > 0)
  )
}

function firstColExpr(
  cols: Set<string>,
  alias: string,
  candidates: readonly string[],
  asName: string
): string {
  for (const col of candidates) {
    if (cols.has(col)) return `${alias}.${col} AS ${asName}`
  }
  return `NULL AS ${asName}`
}

export const minimaxAdapter: UsageAdapter = {
  provider: 'minimax',
  label: PROVIDER_LABELS.minimax,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const allRecords: UsageRecord[] = []
    const cachedBuckets: AggregatedBucket[] = []
    const updatedCacheEntries: Record<string, CachedFileEntry> = {}
    const activeFileKeys: string[] = []
    const pathHealth: SourcePathHealth[] = []
    const warnings: string[] = []
    const seenSessionIds = new Set<string>()
    const platform = ctx.platform as NodeJS.Platform

    const candidatesByCanon = new Map<
      string,
      { dbPath: string; src: (typeof ctx.sources)[number] }
    >()

    for (const src of ctx.sources) {
      if (!src.exists) {
        pathHealth.push({
          id: src.id,
          path: src.path,
          label: src.label,
          env: src.env,
          origin: src.origin,
          exists: false,
          custom: src.custom,
          fileCount: 0
        })
        continue
      }

      const dbPath = resolveSqliteDbPath(src.path, 'sqlite.db')
      pathHealth.push({
        id: src.id,
        path: src.path,
        label: src.label,
        env: src.env,
        origin: src.origin,
        exists: true,
        custom: src.custom,
        fileCount: dbPath ? 1 : 0
      })

      if (dbPath) {
        const canon = canonicalizeFilePath(dbPath, platform)
        if (!candidatesByCanon.has(canon)) {
          candidatesByCanon.set(canon, { dbPath, src })
        }
      }
    }

    let sqliteUnavailable = false

    for (const [canon, { dbPath, src }] of candidatesByCanon.entries()) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(dbPath)
      } catch {
        continue
      }
      const skipOpenCode = ctx.activeOpenCodeEnvs
        ? ctx.activeOpenCodeEnvs.has(src.env)
        : Boolean(ctx.hasActiveOpenCodeDb)
      const auxFingerprint = `skipOpenCode=${skipOpenCode ? 1 : 0}`
      const { walMtimeMs, walSize } = readWalStats(dbPath)
      const cacheKey = `minimax::${canon}`
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        (cached.walMtimeMs ?? 0) === walMtimeMs &&
        (cached.walSize ?? 0) === walSize &&
        (cached.auxFingerprint ?? '') === auxFingerprint
      ) {
        cachedBuckets.push(...cached.buckets)
        for (const b of cached.buckets) {
          for (const sid of b.sessionIds) seenSessionIds.add(sid)
        }
        for (const w of cached.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        continue
      }

      if (sqliteUnavailable) continue

      try {
        const dbRecords: UsageRecord[] = []
        const dbSessions = new Set<string>()

        await withReadOnlySqlite(dbPath, (db) => {
          if (!db.hasTable('token_usage')) return
          const tCols = getTableColumns(db, 'token_usage')
          const hasSessions = db.hasTable('sessions')
          const hasPeers = db.hasTable('session_peers')
          const sCols = hasSessions ? getTableColumns(db, 'sessions') : new Set<string>()
          const pCols = hasPeers ? getTableColumns(db, 'session_peers') : new Set<string>()

          const selectParts = [
            firstColExpr(tCols, 't', ['id'], 'id'),
            firstColExpr(tCols, 't', ['session_id'], 'session_id'),
            firstColExpr(tCols, 't', ['turn_id'], 'turn_id'),
            firstColExpr(tCols, 't', ['framework_type'], 'framework_type'),
            firstColExpr(tCols, 't', ['model', 'model_id'], 'model'),
            firstColExpr(tCols, 't', ['input_tokens'], 'input_tokens'),
            firstColExpr(tCols, 't', ['output_tokens'], 'output_tokens'),
            firstColExpr(tCols, 't', ['reasoning_tokens'], 'reasoning_tokens'),
            firstColExpr(tCols, 't', ['cache_read_tokens'], 'cache_read_tokens'),
            firstColExpr(tCols, 't', ['cache_write_tokens'], 'cache_write_tokens'),
            firstColExpr(tCols, 't', ['ts', 'created_at', 'timestamp', 'updated_at'], 'ts'),
            ...(hasSessions && sCols.has('session_id')
              ? [
                  firstColExpr(
                    sCols,
                    's',
                    ['workspace_dir', 'cwd', 'workspace_path', 'directory', 'project_path'],
                    's_cwd'
                  ),
                  firstColExpr(sCols, 's', ['parent_session_id', 'parent_id'], 's_parent_id')
                ]
              : ['NULL AS s_cwd', 'NULL AS s_parent_id']),
            ...(hasPeers && pCols.has('session_id')
              ? [
                  firstColExpr(
                    pCols,
                    'p',
                    ['workspace_dir', 'cwd', 'workspace_path', 'directory', 'project_path'],
                    'p_cwd'
                  ),
                  firstColExpr(pCols, 'p', ['parent_session_id', 'parent_id'], 'p_parent_id')
                ]
              : ['NULL AS p_cwd', 'NULL AS p_parent_id'])
          ]

          const joins: string[] = []
          if (hasSessions && sCols.has('session_id')) {
            joins.push('LEFT JOIN sessions s ON s.session_id = t.session_id')
          }
          if (hasPeers && pCols.has('session_id')) {
            joins.push('LEFT JOIN session_peers p ON p.session_id = t.session_id')
          }

          const rows = db.all<{
            id?: unknown
            session_id?: unknown
            turn_id?: unknown
            framework_type?: unknown
            model?: unknown
            input_tokens?: unknown
            output_tokens?: unknown
            reasoning_tokens?: unknown
            cache_read_tokens?: unknown
            cache_write_tokens?: unknown
            ts?: unknown
            s_cwd?: unknown
            s_parent_id?: unknown
            p_cwd?: unknown
            p_parent_id?: unknown
          }>(`SELECT ${selectParts.join(', ')} FROM token_usage t ${joins.join(' ')}`)

          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const frameworkType = nonEmptyString(row.framework_type)?.toLowerCase()
            if (skipOpenCode && frameworkType === 'opencode') {
              continue
            }

            const inputTokens = toNonNegInt(row.input_tokens)
            const outputTokens = toNonNegInt(row.output_tokens)
            const reasoningTokens = toNonNegInt(row.reasoning_tokens)
            const cacheReadTokens = toNonNegInt(row.cache_read_tokens)
            const cacheWriteTokens = toNonNegInt(row.cache_write_tokens)
            if (
              inputTokens +
                cacheReadTokens +
                cacheWriteTokens +
                outputTokens +
                reasoningTokens ===
              0
            ) {
              continue
            }

            const rowKey =
              (typeof row.id === 'number' && Number.isFinite(row.id)
                ? String(row.id)
                : nonEmptyString(row.id)) ??
              nonEmptyString(row.turn_id) ??
              `row-${i}`
            const sessionId = nonEmptyString(row.session_id) ?? `minimax-${rowKey}`
            const workspacePath = nonEmptyString(row.s_cwd) ?? nonEmptyString(row.p_cwd)
            const parentSessionId =
              nonEmptyString(row.s_parent_id) ?? nonEmptyString(row.p_parent_id)
            const model = nonEmptyString(row.model) ?? 'minimax-unknown'
            const timestampMs = parseTimestampMs(row.ts, stat.mtimeMs)

            dbSessions.add(sessionId)
            dbRecords.push({
              provider: 'minimax',
              origin: src.origin,
              machineId: ctx.machineId,
              platform: ctx.platform,
              env: src.env,
              sessionId,
              parentSessionId,
              workspacePath,
              projectName: inferProjectNameFromPath(workspacePath),
              model,
              timestampMs,
              inputTokens,
              cacheReadTokens,
              cacheWriteTokens,
              outputTokens,
              reasoningTokens,
              granularity: 'turn',
              dedupKey: `minimax:${rowKey}`
            })
          }
        })

        allRecords.push(...dbRecords)
        for (const sid of dbSessions) seenSessionIds.add(sid)
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          walMtimeMs,
          walSize,
          auxFingerprint,
          sessionCount: dbSessions.size,
          buckets: recordsToCompactBuckets(dbRecords, { splitBySession: true }),
          warnings: []
        }
      } catch (err) {
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
          continue
        }
        warnings.push(
          `MiniMax Code DB parse failed (${path.basename(dbPath)}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return {
      provider: 'minimax',
      records: allRecords,
      cachedBuckets,
      updatedCacheEntries,
      activeFileKeys,
      pathHealth,
      fileCount: candidatesByCanon.size,
      sessionCount: seenSessionIds.size,
      warnings
    }
  }
}
