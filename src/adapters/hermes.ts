import { PROVIDER_LABELS } from '../providers.ts'
import { withReadOnlySqlite } from '../sqlite.ts'
import type { UsageRecord } from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type UsageAdapter,
  getTableColumns,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  parseFirstTimestampMs,
  resolveSqliteDbPath,
  scanSingleFileSources,
  toNonNegInt
} from './index.ts'

function colOrNull(cols: Set<string>, alias: string, col: string, asName: string = col): string {
  return cols.has(col) ? `${alias}.${col} AS ${asName}` : `NULL AS ${asName}`
}

export const hermesAdapter: UsageAdapter = {
  provider: 'hermes',
  label: PROVIDER_LABELS.hermes,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    return scanSingleFileSources({
      provider: 'hermes',
      ctx,
      includeWal: true,
      discoverFiles: (src) => {
        const dbPath = resolveSqliteDbPath(src.path, 'state.db')
        return dbPath ? [dbPath] : []
      },
      parseFile: async ({ src, filePath, stat }) => {
        const dbRecords: UsageRecord[] = []
        const dbSessions = new Set<string>()
        const coveredByModelUsage = new Set<string>()

        await withReadOnlySqlite(filePath, (db) => {
          const hasModelUsage = db.hasTable('session_model_usage')
          const hasSessions = db.hasTable('sessions')
          const sessionCols = hasSessions ? getTableColumns(db, 'sessions') : new Set<string>()

          if (hasModelUsage) {
            const uCols = getTableColumns(db, 'session_model_usage')
            const canJoinSessions =
              hasSessions && sessionCols.has('id') && uCols.has('session_id')
            const selectParts = [
              colOrNull(uCols, 'u', 'session_id'),
              colOrNull(uCols, 'u', 'model'),
              colOrNull(uCols, 'u', 'task'),
              colOrNull(uCols, 'u', 'billing_provider'),
              colOrNull(uCols, 'u', 'billing_base_url'),
              colOrNull(uCols, 'u', 'billing_mode'),
              colOrNull(uCols, 'u', 'input_tokens'),
              colOrNull(uCols, 'u', 'output_tokens'),
              colOrNull(uCols, 'u', 'cache_read_tokens'),
              colOrNull(uCols, 'u', 'cache_write_tokens'),
              colOrNull(uCols, 'u', 'reasoning_tokens'),
              colOrNull(uCols, 'u', 'first_seen'),
              colOrNull(uCols, 'u', 'last_seen'),
              ...(canJoinSessions
                ? [
                    colOrNull(sessionCols, 's', 'parent_session_id'),
                    colOrNull(sessionCols, 's', 'cwd'),
                    colOrNull(sessionCols, 's', 'git_branch'),
                    colOrNull(sessionCols, 's', 'started_at'),
                    colOrNull(sessionCols, 's', 'last_activity_at')
                  ]
                : [])
            ]
            const fromClause = canJoinSessions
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

              const rawOutput = toNonNegInt(row.output_tokens)
              const reasoningTokens = toNonNegInt(row.reasoning_tokens)
              const counts = {
                inputTokens: toNonNegInt(row.input_tokens),
                cacheReadTokens: toNonNegInt(row.cache_read_tokens),
                cacheWriteTokens: toNonNegInt(row.cache_write_tokens),
                outputTokens: Math.max(0, rawOutput - reasoningTokens),
                reasoningTokens
              }
              if (!hasAnyTokens(counts)) {
                continue
              }

              const task = typeof row.task === 'string' ? row.task.trim() : ''
              if (task === '') {
                coveredByModelUsage.add(sessionId)
              }

              const model = nonEmptyString(row.model) ?? 'hermes-unknown'
              const billingProvider = nonEmptyString(row.billing_provider) ?? ''
              const billingBaseUrl = nonEmptyString(row.billing_base_url) ?? ''
              const billingMode = nonEmptyString(row.billing_mode) ?? ''
              const workspacePath = nonEmptyString(row.cwd)
              const timestampMs = parseFirstTimestampMs(
                [row.last_seen, row.first_seen, row.last_activity_at, row.started_at],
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
                ...counts,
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
              sessionCols.has('cache_write_tokens') ||
              sessionCols.has('reasoning_tokens'))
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
              'cache_write_tokens',
              'reasoning_tokens'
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

              const rawOutput = toNonNegInt(row.output_tokens)
              const reasoningTokens = toNonNegInt(row.reasoning_tokens)
              const counts = {
                inputTokens: toNonNegInt(row.input_tokens),
                cacheReadTokens: toNonNegInt(row.cache_read_tokens),
                cacheWriteTokens: toNonNegInt(row.cache_write_tokens),
                outputTokens: Math.max(0, rawOutput - reasoningTokens),
                reasoningTokens
              }
              if (!hasAnyTokens(counts)) {
                continue
              }

              const model = nonEmptyString(row.model) ?? 'hermes-unknown'
              const workspacePath = nonEmptyString(row.cwd)
              const timestampMs = parseFirstTimestampMs(
                [row.last_activity_at, row.started_at],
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
                ...counts,
                granularity: 'turn',
                dedupKey: `hermes:${sessionId}:${model}`
              })
            }
          }
        })

        return {
          records: dbRecords,
          sessionIds: dbSessions,
          warnings: []
        }
      }
    })
  }
}
