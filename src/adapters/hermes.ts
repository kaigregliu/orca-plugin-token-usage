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

function colOrNull(cols: Set<string>, alias: string, col: string, asName: string = col): string {
  return cols.has(col) ? `${alias}.${col} AS ${asName}` : `NULL AS ${asName}`
}

export const hermesAdapter: UsageAdapter = {
  provider: 'hermes',
  label: PROVIDER_LABELS.hermes,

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

      const dbPath = resolveSqliteDbPath(src.path, 'state.db')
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
      const { walMtimeMs, walSize } = readWalStats(dbPath)
      const cacheKey = `hermes::${canon}`
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        (cached.walMtimeMs ?? 0) === walMtimeMs &&
        (cached.walSize ?? 0) === walSize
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
        const coveredByModelUsage = new Set<string>()

        await withReadOnlySqlite(dbPath, (db) => {
          const hasModelUsage = db.hasTable('session_model_usage')
          const hasSessions = db.hasTable('sessions')
          const sessionCols = hasSessions ? getTableColumns(db, 'sessions') : new Set<string>()

          if (hasModelUsage) {
            const uCols = getTableColumns(db, 'session_model_usage')
            const selectParts = [
              colOrNull(uCols, 'u', 'session_id'),
              colOrNull(uCols, 'u', 'model'),
              colOrNull(uCols, 'u', 'task'),
              colOrNull(uCols, 'u', 'billing_provider'),
              colOrNull(uCols, 'u', 'billing_base_url'),
              colOrNull(uCols, 'u', 'billing_mode'),
              colOrNull(uCols, 'u', 'api_call_count'),
              colOrNull(uCols, 'u', 'input_tokens'),
              colOrNull(uCols, 'u', 'output_tokens'),
              colOrNull(uCols, 'u', 'cache_read_tokens'),
              colOrNull(uCols, 'u', 'cache_write_tokens'),
              colOrNull(uCols, 'u', 'reasoning_tokens'),
              colOrNull(uCols, 'u', 'first_seen'),
              colOrNull(uCols, 'u', 'last_seen'),
              ...(hasSessions
                ? [
                    colOrNull(sessionCols, 's', 'parent_session_id'),
                    colOrNull(sessionCols, 's', 'cwd'),
                    colOrNull(sessionCols, 's', 'git_branch'),
                    colOrNull(sessionCols, 's', 'started_at'),
                    colOrNull(sessionCols, 's', 'last_activity_at')
                  ]
                : [])
            ]
            const fromClause = hasSessions
              ? 'FROM session_model_usage u LEFT JOIN sessions s ON s.id = u.session_id'
              : 'FROM session_model_usage u'

            const rows = db.all<{
              session_id?: unknown
              model?: unknown
              task?: unknown
              billing_provider?: unknown
              billing_base_url?: unknown
              billing_mode?: unknown
              input_tokens?: unknown
              output_tokens?: unknown
              cache_read_tokens?: unknown
              cache_write_tokens?: unknown
              reasoning_tokens?: unknown
              first_seen?: unknown
              last_seen?: unknown
              parent_session_id?: unknown
              cwd?: unknown
              git_branch?: unknown
              started_at?: unknown
              last_activity_at?: unknown
            }>(`SELECT ${selectParts.join(', ')} ${fromClause}`)

            for (let idx = 0; idx < rows.length; idx++) {
              const row = rows[idx]!
              const sessionId = nonEmptyString(row.session_id)
              if (!sessionId) continue

              const task = typeof row.task === 'string' ? row.task.trim() : ''
              if (task === '') {
                coveredByModelUsage.add(sessionId)
              }

              const inputTokens = toNonNegInt(row.input_tokens)
              const rawOutput = toNonNegInt(row.output_tokens)
              const cacheReadTokens = toNonNegInt(row.cache_read_tokens)
              const cacheWriteTokens = toNonNegInt(row.cache_write_tokens)
              const reasoningTokens = toNonNegInt(row.reasoning_tokens)
              const outputTokens = Math.max(0, rawOutput - reasoningTokens)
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

              const model = nonEmptyString(row.model) ?? 'hermes-unknown'
              const billingProvider = nonEmptyString(row.billing_provider) ?? ''
              const billingBaseUrl = nonEmptyString(row.billing_base_url) ?? ''
              const billingMode = nonEmptyString(row.billing_mode) ?? ''
              const workspacePath = nonEmptyString(row.cwd)
              const timestampMs = parseTimestampMs(
                row.last_seen ?? row.first_seen ?? row.last_activity_at ?? row.started_at,
                stat.mtimeMs
              )

              dbSessions.add(sessionId)
              dbRecords.push({
                provider: 'hermes',
                origin: src.origin,
                machineId: ctx.machineId,
                platform: ctx.platform,
                env: src.env,
                sessionId,
                parentSessionId: nonEmptyString(row.parent_session_id),
                workspacePath,
                projectName: inferProjectNameFromPath(workspacePath),
                branch: nonEmptyString(row.git_branch),
                model,
                timestampMs,
                inputTokens,
                cacheReadTokens,
                cacheWriteTokens,
                outputTokens,
                reasoningTokens,
                granularity: 'turn',
                dedupKey: `hermes:${sessionId}:${model}:${task}:${billingProvider}:${billingBaseUrl}:${billingMode}:${idx}`
              })
            }
          }

          if (
            hasSessions &&
            (sessionCols.has('input_tokens') ||
              sessionCols.has('output_tokens') ||
              sessionCols.has('cache_read_tokens') ||
              sessionCols.has('cache_write_tokens'))
          ) {
            const selectParts = [
              colOrNull(sessionCols, 's', 'id'),
              colOrNull(sessionCols, 's', 'model'),
              colOrNull(sessionCols, 's', 'input_tokens'),
              colOrNull(sessionCols, 's', 'output_tokens'),
              colOrNull(sessionCols, 's', 'cache_read_tokens'),
              colOrNull(sessionCols, 's', 'cache_write_tokens'),
              colOrNull(sessionCols, 's', 'reasoning_tokens'),
              colOrNull(sessionCols, 's', 'parent_session_id'),
              colOrNull(sessionCols, 's', 'cwd'),
              colOrNull(sessionCols, 's', 'git_branch'),
              colOrNull(sessionCols, 's', 'started_at'),
              colOrNull(sessionCols, 's', 'last_activity_at')
            ]
            const tokenSumTerms = [
              'input_tokens',
              'output_tokens',
              'cache_read_tokens',
              'cache_write_tokens'
            ]
              .filter((c) => sessionCols.has(c))
              .map((c) => `COALESCE(s.${c}, 0)`)
            const whereClause =
              tokenSumTerms.length > 0 ? `WHERE ${tokenSumTerms.join(' + ')} > 0` : ''
            const rows = db.all<{
              id?: unknown
              model?: unknown
              input_tokens?: unknown
              output_tokens?: unknown
              cache_read_tokens?: unknown
              cache_write_tokens?: unknown
              reasoning_tokens?: unknown
              parent_session_id?: unknown
              cwd?: unknown
              git_branch?: unknown
              started_at?: unknown
              last_activity_at?: unknown
            }>(`SELECT ${selectParts.join(', ')} FROM sessions s ${whereClause}`)

            for (const row of rows) {
              const sessionId = nonEmptyString(row.id)
              if (!sessionId || coveredByModelUsage.has(sessionId)) continue

              const inputTokens = toNonNegInt(row.input_tokens)
              const rawOutput = toNonNegInt(row.output_tokens)
              const cacheReadTokens = toNonNegInt(row.cache_read_tokens)
              const cacheWriteTokens = toNonNegInt(row.cache_write_tokens)
              const reasoningTokens = toNonNegInt(row.reasoning_tokens)
              const outputTokens = Math.max(0, rawOutput - reasoningTokens)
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

              const model = nonEmptyString(row.model) ?? 'hermes-unknown'
              const workspacePath = nonEmptyString(row.cwd)
              const timestampMs = parseTimestampMs(
                row.last_activity_at ?? row.started_at,
                stat.mtimeMs
              )

              dbSessions.add(sessionId)
              dbRecords.push({
                provider: 'hermes',
                origin: src.origin,
                machineId: ctx.machineId,
                platform: ctx.platform,
                env: src.env,
                sessionId,
                parentSessionId: nonEmptyString(row.parent_session_id),
                workspacePath,
                projectName: inferProjectNameFromPath(workspacePath),
                branch: nonEmptyString(row.git_branch),
                model,
                timestampMs,
                inputTokens,
                cacheReadTokens,
                cacheWriteTokens,
                outputTokens,
                reasoningTokens,
                granularity: 'turn',
                dedupKey: `hermes:${sessionId}:${model}`
              })
            }
          }
        })

        allRecords.push(...dbRecords)
        for (const sid of dbSessions) seenSessionIds.add(sid)
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          walMtimeMs,
          walSize,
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
          `Hermes Agent DB parse failed (${path.basename(dbPath)}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return {
      provider: 'hermes',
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
