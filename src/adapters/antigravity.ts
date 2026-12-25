import fs from 'node:fs'
import path from 'node:path'
import {
  decodeAntigravityGenMetadata,
  decodeAntigravityStepInfo
} from '../protobuf.ts'
import { SqliteBackendUnavailableError, withReadOnlySqlite } from '../sqlite.ts'
import type {
  AggregatedBucket,
  SourcePathHealth,
  UsageOrigin,
  UsageRecord
} from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type CachedFileEntry,
  type UsageAdapter,
  fileStatFingerprint,
  inferProjectNameFromPath,
  recordsToCompactBuckets
} from './index.ts'

interface ConversationSummaryMeta {
  conversationId: string
  lastModifiedMs?: number
  workspacePath?: string
  parentConversationId?: string
  source?: string
}

export function fileUriToLocalPath(uri: string): string | undefined {
  const trimmed = uri.trim()
  if (!trimmed) return undefined
  if (!trimmed.toLowerCase().startsWith('file://')) return trimmed
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname
    const decodedPath = decodeURIComponent(parsed.pathname)

    // Preserve UNC / WSL hostnames such as file://wsl.localhost/Ubuntu/home/dev -> \\wsl.localhost\Ubuntu\home\dev
    if (host && host.toLowerCase() !== 'localhost') {
      const winSubpath = decodedPath.replace(/\//g, '\\')
      return `\\\\${host}${winSubpath}`
    }

    // Windows drive path file:///c%3A/foo or file:///C:/foo -> c:/foo
    if (/^\/[a-zA-Z]:/.test(decodedPath)) {
      return decodedPath.slice(1)
    }
    return decodedPath
  } catch {
    return undefined
  }
}

function parseWorkspaceUris(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string') {
          const localPath = fileUriToLocalPath(item)
          if (localPath) return localPath
        }
      }
    }
  } catch {
    return fileUriToLocalPath(raw)
  }
  return undefined
}

function parseDateTimeMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const normalized = raw
    .trim()
    .replace(' ', 'T')
    .replace(/\.(\d{3})\d+/, '.$1')
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms) || ms < 946_684_800_000) return undefined
  return ms
}

function getSummariesFingerprint(rootDir: string): string {
  const candidates = [
    path.join(rootDir, 'conversation_summaries.db'),
    path.join(rootDir, 'conversations', 'conversation_summaries.db')
  ]
  return candidates
    .map((c) => `${fileStatFingerprint(c)}|${fileStatFingerprint(`${c}-wal`)}`)
    .join(';')
}

async function readConversationSummaries(
  rootDir: string,
  warnings: string[]
): Promise<Map<string, ConversationSummaryMeta>> {
  const map = new Map<string, ConversationSummaryMeta>()
  const candidates = [
    path.join(rootDir, 'conversation_summaries.db'),
    path.join(rootDir, 'conversations', 'conversation_summaries.db')
  ]
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    try {
      await withReadOnlySqlite(candidate, (db) => {
        if (!db.hasTable('conversation_summaries')) return
        const rows = db.all<{
          conversation_id?: unknown
          last_modified_time?: unknown
          workspace_uris?: unknown
          parent_conversation_id?: unknown
          source?: unknown
        }>(
          'SELECT conversation_id, last_modified_time, workspace_uris, parent_conversation_id, source FROM conversation_summaries'
        )
        for (const r of rows) {
          const id = typeof r.conversation_id === 'string' ? r.conversation_id.trim() : ''
          if (!id) continue
          const parentId =
            typeof r.parent_conversation_id === 'string' && r.parent_conversation_id.trim()
              ? r.parent_conversation_id.trim()
              : undefined
          map.set(id, {
            conversationId: id,
            lastModifiedMs: parseDateTimeMs(r.last_modified_time),
            workspacePath: parseWorkspaceUris(r.workspace_uris),
            parentConversationId: parentId,
            source: typeof r.source === 'string' ? r.source : undefined
          })
        }
      })
    } catch (err) {
      if (err instanceof SqliteBackendUnavailableError) throw err
      warnings.push(
        `Could not read Antigravity summaries DB (${path.basename(candidate)}): ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }
  return map
}

export async function parseAntigravityConversationDb(options: {
  dbPath: string
  conversationId: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  summary?: ConversationSummaryMeta
  fallbackTimestampMs: number
}): Promise<{ records: UsageRecord[]; warnings: string[] }> {
  const warnings: string[] = []
  const records: UsageRecord[] = []

  await withReadOnlySqlite(options.dbPath, (db) => {
    if (!db.hasTable('gen_metadata')) return

    // Extract exact per-turn timestamps from steps.metadata field 9 (embedded usage + field 7 requestId)
    const tsByRequestId = new Map<string, number>()
    const tsByUsageFingerprint = new Map<string, number[]>()
    const orderedField9Timestamps: number[] = []
    const allStepTimestamps: number[] = []

    if (db.hasTable('steps')) {
      const srows = db.all<{ idx?: unknown; metadata?: unknown }>(
        'SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC'
      )
      for (const sr of srows) {
        if (!(sr.metadata instanceof Uint8Array)) continue
        const stepInfo = decodeAntigravityStepInfo(sr.metadata)
        if (stepInfo.timestampMs === null) continue

        allStepTimestamps.push(stepInfo.timestampMs)
        if (stepInfo.hasUsageField) {
          orderedField9Timestamps.push(stepInfo.timestampMs)
          if (stepInfo.requestId && !tsByRequestId.has(stepInfo.requestId)) {
            tsByRequestId.set(stepInfo.requestId, stepInfo.timestampMs)
          }
          if (stepInfo.usageFingerprint) {
            const list = tsByUsageFingerprint.get(stepInfo.usageFingerprint)
            if (list) list.push(stepInfo.timestampMs)
            else tsByUsageFingerprint.set(stepInfo.usageFingerprint, [stepInfo.timestampMs])
          }
        }
      }
    }

    const rows = db.all<{ idx?: unknown; data?: unknown }>(
      'SELECT idx, data FROM gen_metadata ORDER BY idx ASC'
    )

    const fallbackTs = options.summary?.lastModifiedMs ?? options.fallbackTimestampMs
    const totalRows = rows.length

    for (let i = 0; i < totalRows; i++) {
      const row = rows[i]!
      const idx = typeof row.idx === 'number' ? row.idx : i
      const data = row.data
      if (!(data instanceof Uint8Array) || data.byteLength === 0) continue

      const decoded = decodeAntigravityGenMetadata(data)
      if (!decoded) continue
      for (const w of decoded.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }

      // Priority 1: exact field-7 request ID match from steps.metadata field 9
      let timestampMs: number | undefined
      if (decoded.requestId) {
        timestampMs = tsByRequestId.get(decoded.requestId)
      }
      // Priority 2: exact field-9 usage bytes match
      if (timestampMs === undefined && decoded.usageFingerprint) {
        const queue = tsByUsageFingerprint.get(decoded.usageFingerprint)
        if (queue && queue.length > 0) {
          timestampMs = queue.shift()
        }
      }
      // Priority 3: ordered field-9 step timestamps
      if (timestampMs === undefined && orderedField9Timestamps.length > 0) {
        const pos = Math.min(orderedField9Timestamps.length - 1, i)
        timestampMs = orderedField9Timestamps[pos]
      }
      // Priority 4: linear interpolation across all step timestamps only when field 9 is absent
      if (timestampMs === undefined && allStepTimestamps.length > 0) {
        const pos =
          totalRows > 1
            ? Math.min(
                allStepTimestamps.length - 1,
                Math.floor((i / (totalRows - 1)) * (allStepTimestamps.length - 1))
              )
            : allStepTimestamps.length - 1
        timestampMs = allStepTimestamps[pos]
      }
      // Priority 5: conversation summary last_modified_time or file mtime
      if (timestampMs === undefined) {
        timestampMs = fallbackTs
      }

      records.push({
        provider: 'antigravity',
        origin: options.origin,
        machineId: options.machineId,
        platform: options.platform,
        env: options.env,
        sessionId: options.conversationId,
        parentSessionId: options.summary?.parentConversationId,
        workspacePath: options.summary?.workspacePath,
        projectName: inferProjectNameFromPath(options.summary?.workspacePath),
        model: decoded.modelName,
        timestampMs,
        inputTokens: decoded.inputTokens,
        cacheReadTokens: decoded.cacheReadTokens,
        cacheWriteTokens: decoded.cacheWriteTokens,
        outputTokens: decoded.outputTokens,
        reasoningTokens: decoded.reasoningTokens,
        granularity: 'turn',
        dedupKey: `antigravity:${options.conversationId}:${idx}`
      })
    }
  })

  return { records, warnings }
}

function listConversationDbs(rootDir: string): string[] {
  const convDir = path.join(rootDir, 'conversations')
  const targetDir = fs.existsSync(convDir) ? convDir : rootDir
  try {
    return fs
      .readdirSync(targetDir)
      .filter((f) => f.endsWith('.db') && f !== 'conversation_summaries.db')
      .map((f) => path.join(targetDir, f))
  } catch {
    return []
  }
}

function summaryMetaFingerprint(meta: ConversationSummaryMeta | undefined): string {
  if (!meta) return ''
  return `${meta.workspacePath ?? ''}|${meta.parentConversationId ?? ''}|${meta.lastModifiedMs ?? 0}`
}

export const antigravityAdapter: UsageAdapter = {
  provider: 'antigravity',
  label: 'Antigravity',

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const allRecords: UsageRecord[] = []
    const cachedBuckets: AggregatedBucket[] = []
    const updatedCacheEntries: Record<string, CachedFileEntry> = {}
    const activeFileKeys: string[] = []
    const pathHealth: SourcePathHealth[] = []
    const warnings: string[] = []
    const seenSessionIds = new Set<string>()
    let fileCount = 0

    interface CandidateDb {
      src: (typeof ctx.sources)[number]
      dbPath: string
      conversationId: string
      stat: fs.Stats
      walMtimeMs: number
      walSize: number
      origin: UsageOrigin
    }

    const bestByConversationId = new Map<string, CandidateDb>()
    const summariesFpByRoot = new Map<string, string>()
    const summariesChangedByRoot = new Map<string, boolean>()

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

      const dbFiles = listConversationDbs(src.path)
      pathHealth.push({
        id: src.id,
        path: src.path,
        label: src.label,
        env: src.env,
        origin: src.origin,
        exists: true,
        custom: src.custom,
        fileCount: dbFiles.length
      })

      if (!summariesFpByRoot.has(src.path)) {
        const curFp = getSummariesFingerprint(src.path)
        summariesFpByRoot.set(src.path, curFp)
        const sumCacheKey = `ag-sum::${src.path}`
        activeFileKeys.push(sumCacheKey)
        const prevSumEntry = ctx.cache[sumCacheKey]
        const changed = !prevSumEntry || (prevSumEntry.auxFingerprint ?? '') !== curFp
        summariesChangedByRoot.set(src.path, changed)
        if (changed) {
          updatedCacheEntries[sumCacheKey] = {
            mtimeMs: 0,
            size: 0,
            auxFingerprint: curFp,
            sessionCount: 0,
            buckets: [],
            warnings: []
          }
        }
      }

      for (const dbPath of dbFiles) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(dbPath)
        } catch {
          continue
        }
        let walMtimeMs = 0
        let walSize = 0
        try {
          const walStat = fs.statSync(`${dbPath}-wal`)
          walMtimeMs = walStat.mtimeMs
          walSize = walStat.size
        } catch {
          // No active WAL file
        }
        const conversationId = path.basename(dbPath, '.db')
        const candidate: CandidateDb = {
          src,
          dbPath,
          conversationId,
          stat,
          walMtimeMs,
          walSize,
          origin: src.origin
        }

        const existing = bestByConversationId.get(conversationId)
        if (!existing) {
          bestByConversationId.set(conversationId, candidate)
        } else {
          const mergedOrigin: UsageOrigin =
            existing.origin === 'orca' || candidate.origin === 'orca' ? 'orca' : 'external'
          const existingScore = existing.stat.size + existing.walSize
          const candidateScore = candidate.stat.size + candidate.walSize
          if (
            candidateScore > existingScore ||
            (candidateScore === existingScore &&
              Math.max(candidate.stat.mtimeMs, candidate.walMtimeMs) >
                Math.max(existing.stat.mtimeMs, existing.walMtimeMs))
          ) {
            bestByConversationId.set(conversationId, { ...candidate, origin: mergedOrigin })
          } else {
            bestByConversationId.set(conversationId, { ...existing, origin: mergedOrigin })
          }
        }
      }
    }

    fileCount = bestByConversationId.size

    const summariesByRoot = new Map<string, Map<string, ConversationSummaryMeta>>()
    let sqliteUnavailable = false

    const ensureSummariesForRoot = async (
      rootDir: string
    ): Promise<Map<string, ConversationSummaryMeta>> => {
      let existing = summariesByRoot.get(rootDir)
      if (existing) return existing
      try {
        existing = await readConversationSummaries(rootDir, warnings)
      } catch (err) {
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
          existing = new Map()
        } else {
          existing = new Map()
        }
      }
      summariesByRoot.set(rootDir, existing)
      return existing
    }

    for (const candidate of bestByConversationId.values()) {
      const { src, dbPath, conversationId, stat, walMtimeMs, walSize, origin } = candidate
      const cacheKey = `ag::${origin}::${dbPath}`
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]

      const fileStatsMatch =
        Boolean(cached) &&
        cached!.mtimeMs === stat.mtimeMs &&
        cached!.size === stat.size &&
        (cached!.walMtimeMs ?? 0) === walMtimeMs &&
        (cached!.walSize ?? 0) === walSize

      // Fast path: neither the DB file nor its root's conversation_summaries.db changed
      if (fileStatsMatch && !summariesChangedByRoot.get(src.path)) {
        cachedBuckets.push(...cached!.buckets)
        if (cached!.sessionCount > 0) seenSessionIds.add(conversationId)
        for (const w of cached!.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        continue
      }

      if (sqliteUnavailable) continue

      const summaries = await ensureSummariesForRoot(src.path)
      if (sqliteUnavailable) continue

      const summary = summaries.get(conversationId)
      const perConvSummaryFp = summaryMetaFingerprint(summary)

      // Per-conversation summary check: if conversation_summaries.db changed for another conversation,
      // this conversation's own summary metadata is unchanged -> keep cache hit without re-parsing DB!
      if (fileStatsMatch && (cached!.auxFingerprint ?? '') === perConvSummaryFp) {
        cachedBuckets.push(...cached!.buckets)
        if (cached!.sessionCount > 0) seenSessionIds.add(conversationId)
        for (const w of cached!.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        continue
      }

      try {
        const parsed = await parseAntigravityConversationDb({
          dbPath,
          conversationId,
          origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          summary,
          fallbackTimestampMs: stat.mtimeMs
        })
        allRecords.push(...parsed.records)
        if (parsed.records.length > 0) seenSessionIds.add(conversationId)
        for (const w of parsed.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          walMtimeMs,
          walSize,
          auxFingerprint: perConvSummaryFp,
          sessionCount: parsed.records.length > 0 ? 1 : 0,
          buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
          warnings: parsed.warnings
        }
      } catch (err) {
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
          break
        }
        warnings.push(
          `Antigravity DB parse failed (${conversationId}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return {
      provider: 'antigravity',
      records: allRecords,
      cachedBuckets,
      updatedCacheEntries,
      activeFileKeys,
      pathHealth,
      fileCount,
      sessionCount: seenSessionIds.size,
      warnings
    }
  }
}
