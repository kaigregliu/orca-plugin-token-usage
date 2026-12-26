import { PROVIDER_LABELS } from '../providers.ts'
import { withReadOnlySqlite } from '../sqlite.ts'
import type { TokenCounts, UsageRecord } from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type UsageAdapter,
  canonicalizeFilePath,
  getTableColumns,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  normalizeInclusiveUsage,
  parseFirstTimestampMs,
  resolveSqliteDbPath,
  scanSingleFileSources,
  toNonNegInt
} from './index.ts'

function colOrNull(cols: Set<string>, alias: string, col: string, asName: string = col): string {
  return cols.has(col) ? `${alias}.${col} AS ${asName}` : `NULL AS ${asName}`
}

export function decomposeZCodeTokens(raw: {
  inputTokens: unknown
  outputTokens: unknown
  reasoningTokens: unknown
  cacheReadTokens: unknown
  cacheWriteTokens: unknown
  computedTotalTokens: unknown
  providerTotalTokens?: unknown
}): TokenCounts {
  const computedTotal =
    toNonNegInt(raw.computedTotalTokens) || toNonNegInt(raw.providerTotalTokens)

  return normalizeInclusiveUsage({
    inputTokens: toNonNegInt(raw.inputTokens),
    outputTokens: toNonNegInt(raw.outputTokens),
    cacheReadTokens: toNonNegInt(raw.cacheReadTokens),
    cacheWriteTokens: toNonNegInt(raw.cacheWriteTokens),
    reasoningTokens: toNonNegInt(raw.reasoningTokens),
    totalTokens: computedTotal,
    assumeInclusiveWhenTotalMissing: true
  })
}

export const zcodeAdapter: UsageAdapter = {
  provider: 'zcode',
  label: PROVIDER_LABELS.zcode,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const platform = ctx.platform as NodeJS.Platform
    const resolvedDbBySourcePath = new Map<string, string | null>()
    const distinctDbCanonPaths = new Set<string>()
    for (const src of ctx.sources) {
      if (!src.exists) continue
      let dbPath = resolvedDbBySourcePath.get(src.path)
      if (dbPath === undefined) {
        dbPath = resolveSqliteDbPath(src.path, 'db.sqlite')
        resolvedDbBySourcePath.set(src.path, dbPath)
      }
      if (dbPath) {
        distinctDbCanonPaths.add(canonicalizeFilePath(dbPath, platform))
      }
    }
    const scopeDedupByPath = distinctDbCanonPaths.size > 1

    return scanSingleFileSources({
      provider: 'zcode',
      ctx,
      includeWal: true,
      discoverFiles: (src) => {
        const dbPath =
          resolvedDbBySourcePath.get(src.path) ?? resolveSqliteDbPath(src.path, 'db.sqlite')
        return dbPath ? [dbPath] : []
      },
      parseFile: async ({ src, filePath, canonPath, stat }) => {
        const dbRecords: UsageRecord[] = []
        const dbSessions = new Set<string>()

        await withReadOnlySqlite(filePath, (db) => {
          if (!db.hasTable('model_usage')) return
          const mCols = getTableColumns(db, 'model_usage')
          const hasSession = db.hasTable('session')
          const sCols = hasSession ? getTableColumns(db, 'session') : new Set<string>()
          const canJoinSession = hasSession && sCols.has('id') && mCols.has('session_id')

          const selectParts = [
            colOrNull(mCols, 'm', 'id'),
            colOrNull(mCols, 'm', 'session_id'),
            colOrNull(mCols, 'm', 'turn_id'),
            colOrNull(mCols, 'm', 'provider_id'),
            colOrNull(mCols, 'm', 'model_id'),
            colOrNull(mCols, 'm', 'started_at'),
            colOrNull(mCols, 'm', 'completed_at'),
            colOrNull(mCols, 'm', 'updated_at'),
            colOrNull(mCols, 'm', 'created_at'),
            colOrNull(mCols, 'm', 'timestamp'),
            colOrNull(mCols, 'm', 'ts'),
            colOrNull(mCols, 'm', 'input_tokens'),
            colOrNull(mCols, 'm', 'output_tokens'),
            colOrNull(mCols, 'm', 'reasoning_tokens'),
            colOrNull(mCols, 'm', 'cache_creation_input_tokens'),
            colOrNull(mCols, 'm', 'cache_read_input_tokens'),
            colOrNull(mCols, 'm', 'provider_total_tokens'),
            colOrNull(mCols, 'm', 'computed_total_tokens'),
            ...(canJoinSession
              ? [
                  colOrNull(sCols, 's', 'parent_id'),
                  colOrNull(sCols, 's', 'directory'),
                  colOrNull(sCols, 's', 'owner_project_path')
                ]
              : ['NULL AS parent_id', 'NULL AS directory', 'NULL AS owner_project_path'])
          ]
          const fromClause = canJoinSession
            ? 'FROM model_usage m LEFT JOIN session s ON s.id = m.session_id'
            : 'FROM model_usage m'

          const rows = db.all<{
            id?: unknown
            session_id?: unknown
            turn_id?: unknown
            provider_id?: unknown
            model_id?: unknown
            started_at?: unknown
            completed_at?: unknown
            updated_at?: unknown
            created_at?: unknown
            timestamp?: unknown
            ts?: unknown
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
          }>(`SELECT ${selectParts.join(', ')} ${fromClause}`)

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
            if (!hasAnyTokens(counts)) {
              continue
            }

            const rowId =
              nonEmptyString(row.id) ??
              (typeof row.id === 'number' && Number.isFinite(row.id) ? String(row.id) : undefined) ??
              nonEmptyString(row.turn_id) ??
              `row-${i}`
            const sessionId = nonEmptyString(row.session_id) ?? `zcode-${rowId}`
            const workspacePath =
              nonEmptyString(row.owner_project_path) ?? nonEmptyString(row.directory)
            const model = nonEmptyString(row.model_id) ?? 'zcode-unknown'
            const timestampMs = parseFirstTimestampMs(
              [row.completed_at, row.updated_at, row.created_at, row.started_at, row.timestamp, row.ts],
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
              dedupKey:
                scopeDedupByPath || src.env !== 'native'
                  ? `zcode:${canonPath}:${rowId}`
                  : `zcode:${rowId}`
            })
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
