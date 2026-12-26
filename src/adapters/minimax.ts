import { PROVIDER_LABELS } from '../providers.ts'
import { withReadOnlySqlite } from '../sqlite.ts'
import type { UsageRecord } from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type UsageAdapter,
  canonicalizeFilePath,
  getTableColumns,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  parseFirstTimestampMs,
  resolveSqliteDbPath,
  scanSingleFileSources,
  toNonNegInt
} from './index.ts'

const CWD_COLUMNS = [
  'workspace_dir',
  'cwd',
  'workspace_path',
  'directory',
  'project_path'
] as const

const PARENT_ID_COLUMNS = ['parent_session_id', 'parent_id'] as const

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

function maxColOrNull(
  cols: Set<string>,
  candidates: readonly string[],
  asName: string
): string {
  for (const col of candidates) {
    if (cols.has(col)) return `MAX(${col}) AS ${asName}`
  }
  return `NULL AS ${asName}`
}

function colOrNull(cols: Set<string>, alias: string, col: string): string {
  return cols.has(col) ? `${alias}.${col} AS ${col}` : `NULL AS ${col}`
}

export const minimaxAdapter: UsageAdapter = {
  provider: 'minimax',
  label: PROVIDER_LABELS.minimax,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const platform = ctx.platform as NodeJS.Platform
    const resolvedDbBySourcePath = new Map<string, string | null>()
    const distinctDbCanonPaths = new Set<string>()
    for (const src of ctx.sources) {
      if (!src.exists) continue
      let dbPath = resolvedDbBySourcePath.get(src.path)
      if (dbPath === undefined) {
        dbPath = resolveSqliteDbPath(src.path, 'sqlite.db')
        resolvedDbBySourcePath.set(src.path, dbPath)
      }
      if (dbPath) {
        distinctDbCanonPaths.add(canonicalizeFilePath(dbPath, platform))
      }
    }
    const scopeDedupByPath = distinctDbCanonPaths.size > 1

    const shouldSkipOpenCode = (env: string): boolean =>
      ctx.activeOpenCodeEnvs
        ? ctx.activeOpenCodeEnvs.has(env)
        : Boolean(ctx.hasActiveOpenCodeDb)

    return scanSingleFileSources({
      provider: 'minimax',
      ctx,
      includeWal: true,
      discoverFiles: (src) => {
        const dbPath =
          resolvedDbBySourcePath.get(src.path) ?? resolveSqliteDbPath(src.path, 'sqlite.db')
        return dbPath ? [dbPath] : []
      },
      getAuxFingerprint: (src) => `skipOpenCode=${shouldSkipOpenCode(src.env) ? 1 : 0}`,
      parseFile: async ({ src, filePath, canonPath, stat }) => {
        const skipOpenCode = shouldSkipOpenCode(src.env)
        const dbRecords: UsageRecord[] = []
        const dbSessions = new Set<string>()

        await withReadOnlySqlite(filePath, (db) => {
          if (!db.hasTable('token_usage')) return
          const tCols = getTableColumns(db, 'token_usage')
          const hasSessionId = tCols.has('session_id')
          const hasSessions = hasSessionId && db.hasTable('sessions')
          const hasPeers = hasSessionId && db.hasTable('session_peers')
          const sCols = hasSessions ? getTableColumns(db, 'sessions') : new Set<string>()
          const pCols = hasPeers ? getTableColumns(db, 'session_peers') : new Set<string>()
          const canJoinSessions = hasSessions && sCols.has('session_id')
          const canJoinPeers = hasPeers && pCols.has('session_id')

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
            colOrNull(tCols, 't', 'ts'),
            colOrNull(tCols, 't', 'created_at'),
            colOrNull(tCols, 't', 'timestamp'),
            colOrNull(tCols, 't', 'updated_at'),
            canJoinSessions ? 's.s_cwd AS s_cwd' : 'NULL AS s_cwd',
            canJoinSessions ? 's.s_parent_id AS s_parent_id' : 'NULL AS s_parent_id',
            canJoinPeers ? 'p.p_cwd AS p_cwd' : 'NULL AS p_cwd',
            canJoinPeers ? 'p.p_parent_id AS p_parent_id' : 'NULL AS p_parent_id'
          ]

          const joins: string[] = []
          if (canJoinSessions) {
            joins.push(
              `LEFT JOIN (SELECT session_id, ${maxColOrNull(sCols, CWD_COLUMNS, 's_cwd')}, ${maxColOrNull(sCols, PARENT_ID_COLUMNS, 's_parent_id')} FROM sessions WHERE session_id IS NOT NULL GROUP BY session_id) s ON s.session_id = t.session_id`
            )
          }
          if (canJoinPeers) {
            joins.push(
              `LEFT JOIN (SELECT session_id, ${maxColOrNull(pCols, CWD_COLUMNS, 'p_cwd')}, ${maxColOrNull(pCols, PARENT_ID_COLUMNS, 'p_parent_id')} FROM session_peers WHERE session_id IS NOT NULL GROUP BY session_id) p ON p.session_id = t.session_id`
            )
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
            created_at?: unknown
            timestamp?: unknown
            updated_at?: unknown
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

            const counts = {
              inputTokens: toNonNegInt(row.input_tokens),
              cacheReadTokens: toNonNegInt(row.cache_read_tokens),
              cacheWriteTokens: toNonNegInt(row.cache_write_tokens),
              outputTokens: toNonNegInt(row.output_tokens),
              reasoningTokens: toNonNegInt(row.reasoning_tokens)
            }
            if (!hasAnyTokens(counts)) {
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
            const timestampMs = parseFirstTimestampMs(
              [row.ts, row.created_at, row.timestamp, row.updated_at],
              stat.mtimeMs
            )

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
              ...counts,
              granularity: 'turn',
              dedupKey:
                scopeDedupByPath || src.env !== 'native'
                  ? `minimax:${canonPath}:${rowKey}`
                  : `minimax:${rowKey}`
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
