import fs from 'node:fs'
import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
import { SqliteBackendUnavailableError, withReadOnlySqlite } from '../sqlite.ts'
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

export function decomposeZCodeTokens(raw: {
  inputTokens: unknown
  outputTokens: unknown
  reasoningTokens: unknown
  cacheReadTokens: unknown
  cacheWriteTokens: unknown
  computedTotalTokens: unknown
  providerTotalTokens?: unknown
}): {
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
} {
  const rawInput = toNonNegInt(raw.inputTokens)
  const rawOutput = toNonNegInt(raw.outputTokens)
  const reasoningTokens = toNonNegInt(raw.reasoningTokens)
  const cacheReadTokens = toNonNegInt(raw.cacheReadTokens)
  const cacheWriteTokens = toNonNegInt(raw.cacheWriteTokens)
  const computedTotal =
    toNonNegInt(raw.computedTotalTokens) || toNonNegInt(raw.providerTotalTokens)

  const totalMatchesRawSum =
    computedTotal > 0 && Math.abs(rawInput + rawOutput - computedTotal) <= 2

  const inputTokens =
    rawInput >= cacheReadTokens + cacheWriteTokens &&
    (computedTotal === 0 || totalMatchesRawSum)
      ? rawInput - cacheReadTokens - cacheWriteTokens
      : rawInput

  const outputTokens =
    reasoningTokens > 0 && rawOutput >= reasoningTokens && totalMatchesRawSum
      ? rawOutput - reasoningTokens
      : rawOutput

  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens
  }
}

export const zcodeAdapter: UsageAdapter = {
  provider: 'zcode',
  label: PROVIDER_LABELS.zcode,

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

      const dbPath = resolveSqliteDbPath(src.path, 'db.sqlite')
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
      const cacheKey = `zcode::${canon}`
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

        await withReadOnlySqlite(dbPath, (db) => {
          if (!db.hasTable('model_usage')) return
          const hasSession = db.hasTable('session')
          const sql = hasSession
            ? `SELECT
                m.id, m.session_id, m.turn_id, m.provider_id, m.model_id,
                m.started_at, m.completed_at,
                m.input_tokens, m.output_tokens, m.reasoning_tokens,
                m.cache_creation_input_tokens, m.cache_read_input_tokens,
                m.provider_total_tokens, m.computed_total_tokens,
                s.parent_id, s.directory, s.owner_project_path
              FROM model_usage m
              LEFT JOIN session s ON s.id = m.session_id`
            : `SELECT
                m.id, m.session_id, m.turn_id, m.provider_id, m.model_id,
                m.started_at, m.completed_at,
                m.input_tokens, m.output_tokens, m.reasoning_tokens,
                m.cache_creation_input_tokens, m.cache_read_input_tokens,
                m.provider_total_tokens, m.computed_total_tokens
              FROM model_usage m`

          const rows = db.all<{
            id?: unknown
            session_id?: unknown
            turn_id?: unknown
            provider_id?: unknown
            model_id?: unknown
            started_at?: unknown
            completed_at?: unknown
            input_tokens?: unknown
            output_tokens?: unknown
            reasoning_tokens?: unknown
            cache_creation_input_tokens?: unknown
            cache_read_input_tokens?: unknown
            provider_total_tokens?: unknown
            computed_total_tokens?: unknown
            parent_id?: unknown
            directory?: unknown
            owner_project_path?: unknown
          }>(sql)

          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const counts = decomposeZCodeTokens({
              inputTokens: row.input_tokens,
              outputTokens: row.output_tokens,
              reasoningTokens: row.reasoning_tokens,
              cacheReadTokens: row.cache_read_input_tokens,
              cacheWriteTokens: row.cache_creation_input_tokens,
              computedTotalTokens: row.computed_total_tokens,
              providerTotalTokens: row.provider_total_tokens
            })
            if (
              counts.inputTokens +
                counts.cacheReadTokens +
                counts.cacheWriteTokens +
                counts.outputTokens +
                counts.reasoningTokens ===
              0
            ) {
              continue
            }

            const rowId =
              nonEmptyString(row.id) ??
              (typeof row.id === 'number' ? String(row.id) : undefined) ??
              nonEmptyString(row.turn_id) ??
              `row-${i}`
            const sessionId = nonEmptyString(row.session_id) ?? `zcode-${rowId}`
            const workspacePath =
              nonEmptyString(row.owner_project_path) ?? nonEmptyString(row.directory)
            const model = nonEmptyString(row.model_id) ?? 'zcode-unknown'
            const timestampMs = parseTimestampMs(
              row.completed_at ?? row.started_at,
              stat.mtimeMs
            )

            dbSessions.add(sessionId)
            dbRecords.push({
              provider: 'zcode',
              origin: src.origin,
              machineId: ctx.machineId,
              platform: ctx.platform,
              env: src.env,
              sessionId,
              parentSessionId: nonEmptyString(row.parent_id),
              workspacePath,
              projectName: inferProjectNameFromPath(workspacePath),
              model,
              timestampMs,
              ...counts,
              granularity: 'turn',
              dedupKey: `zcode:${rowId}`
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
          `GLM / ZCode DB parse failed (${path.basename(dbPath)}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return {
      provider: 'zcode',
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
