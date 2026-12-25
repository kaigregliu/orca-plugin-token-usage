import fs from 'node:fs'
import path from 'node:path'
import {
  decodeAntigravityGenMetadata,
  decodeAntigravityStepTimestampMs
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
    let p = decodeURIComponent(parsed.pathname)
    // Windows file:///c:/foo or file:///C:/foo -> C:/foo
    if (/^\/[a-zA-Z]:/.test(p)) {
      p = p.slice(1)
    }
    return p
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
  // Example: "2026-12-08 01:00:48.2135052+00:00"
  const normalized = raw
    .trim()
    .replace(' ', 'T')
    .replace(/\.(\d{3})\d+/, '.$1')
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms) || ms < 946_684_800_000) return undefined
  return ms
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

    // Gather optional step timestamps to assign accurate per-turn timestamps
    const stepTimestamps: { idx: number; ts: number }[] = []
    if (db.hasTable('steps')) {
      const srows = db.all<{ idx?: unknown; metadata?: unknown }>(
        'SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC'
      )
      for (const sr of srows) {
        if (typeof sr.idx !== 'number' || !(sr.metadata instanceof Uint8Array)) continue
        const ts = decodeAntigravityStepTimestampMs(sr.metadata)
        if (ts !== null) {
          stepTimestamps.push({ idx: sr.idx, ts })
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

      let timestampMs = fallbackTs
      if (stepTimestamps.length > 0) {
        const pos =
          totalRows > 1
            ? Math.min(
                stepTimestamps.length - 1,
                Math.floor((i / (totalRows - 1)) * (stepTimestamps.length - 1))
              )
            : stepTimestamps.length - 1
        timestampMs = stepTimestamps[pos]!.ts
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

    // First pass: discover candidate DB files across all sources and deduplicate by conversationId
    // so mirrored/synced copies across agy-sessions and ~/.gemini/antigravity are never double-counted.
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
    const pathCounts = new Map<string, number>()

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
      pathCounts.set(src.id, dbFiles.length)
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
          // Prefer the fresher/larger DB, while preserving 'orca' origin if any copy belongs to Orca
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

    // Lazily load conversation_summaries.db per root only when at least one DB in that root misses cache
    const summariesByRoot = new Map<string, Map<string, ConversationSummaryMeta>>()
    let sqliteUnavailable = false

    for (const candidate of bestByConversationId.values()) {
      const { src, dbPath, conversationId, stat, walMtimeMs, walSize, origin } = candidate
      const cacheKey = `ag::${origin}::${dbPath}`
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
        if (cached.sessionCount > 0) seenSessionIds.add(conversationId)
        for (const w of cached.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        continue
      }

      if (sqliteUnavailable) continue

      let summaries = summariesByRoot.get(src.path)
      if (!summaries) {
        try {
          summaries = await readConversationSummaries(src.path, warnings)
        } catch (err) {
          if (err instanceof SqliteBackendUnavailableError) {
            if (!warnings.includes(err.message)) warnings.push(err.message)
            sqliteUnavailable = true
            continue
          }
          summaries = new Map()
        }
        summariesByRoot.set(src.path, summaries)
      }

      try {
        const parsed = await parseAntigravityConversationDb({
          dbPath,
          conversationId,
          origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          summary: summaries.get(conversationId),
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
          sessionCount: parsed.records.length > 0 ? 1 : 0,
          buckets: recordsToCompactBuckets(parsed.records),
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
