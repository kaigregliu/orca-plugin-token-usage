import fs from 'node:fs'
import path from 'node:path'
import {
  decodeAntigravityGenMetadata,
  decodeAntigravityStepInfo,
  decodeAntigravityUsageBytes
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
  buildFileCacheKey,
  canonicalizeFilePath,
  fileStatFingerprint,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  readWalStats,
  recordsToCompactBuckets,
  walkFiles
} from './index.ts'

const MIN_VALID_SUMMARY_TIMESTAMP_MS = 946_684_800_000 // 2000-01-01T00:00:00Z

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

function resolveSummariesRootDir(sourcePath: string): string {
  try {
    if (fs.statSync(sourcePath).isFile()) {
      const parent = path.dirname(sourcePath)
      return path.basename(parent) === 'conversations' ? path.dirname(parent) : parent
    }
  } catch {
    // Ignore stat errors; fall back to sourcePath
  }
  return sourcePath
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
): Promise<{ summaries: Map<string, ConversationSummaryMeta>; ok: boolean }> {
  const map = new Map<string, ConversationSummaryMeta>()
  let ok = true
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
          const id = nonEmptyString(r.conversation_id)
          if (!id) continue
          const rawModified =
            typeof r.last_modified_time === 'string'
              ? r.last_modified_time.trim().replace(' ', 'T')
              : r.last_modified_time
          const parsedModified = parseTimestampMs(rawModified, -1)
          map.set(id, {
            conversationId: id,
            lastModifiedMs:
              parsedModified >= MIN_VALID_SUMMARY_TIMESTAMP_MS ? parsedModified : undefined,
            workspacePath: parseWorkspaceUris(r.workspace_uris),
            parentConversationId: nonEmptyString(r.parent_conversation_id),
            source: typeof r.source === 'string' ? r.source : undefined
          })
        }
      })
    } catch (err) {
      if (err instanceof SqliteBackendUnavailableError) throw err
      ok = false
      const msg = `Could not read Antigravity summaries DB (${path.basename(candidate)}): ${err instanceof Error ? err.message : String(err)}`
      if (!warnings.includes(msg)) warnings.push(msg)
    }
  }
  return { summaries: map, ok }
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
    const hasGenMetadata = db.hasTable('gen_metadata')
    const hasSteps = db.hasTable('steps')
    if (!hasGenMetadata && !hasSteps) return

    // Extract exact per-turn timestamps and fallback usage payloads from steps.metadata field 9
    const tsByRequestId = new Map<string, number>()
    const tsByUsageFingerprint = new Map<string, number[]>()
    const orderedField9Timestamps: number[] = []
    const allStepTimestamps: number[] = []
    const stepUsageCandidates: {
      stepIdx: number
      timestampMs: number | null
      requestId?: string
      usageFingerprint: string
      usageBytes: Uint8Array
    }[] = []

    if (hasSteps) {
      const srows = db.all<{ idx?: unknown; metadata?: unknown }>(
        'SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC'
      )
      for (let i = 0; i < srows.length; i++) {
        const sr = srows[i]!
        if (!(sr.metadata instanceof Uint8Array)) continue
        const stepIdx = typeof sr.idx === 'number' ? sr.idx : i
        const stepInfo = decodeAntigravityStepInfo(sr.metadata)

        if (stepInfo.hasUsageField && stepInfo.usageBytes && stepInfo.usageFingerprint) {
          stepUsageCandidates.push({
            stepIdx,
            timestampMs: stepInfo.timestampMs,
            requestId: stepInfo.requestId,
            usageFingerprint: stepInfo.usageFingerprint,
            usageBytes: stepInfo.usageBytes
          })
        }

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

    const rows = hasGenMetadata
      ? db.all<{ idx?: unknown; data?: unknown }>(
          'SELECT idx, data FROM gen_metadata ORDER BY idx ASC'
        )
      : []

    const fallbackTs = options.summary?.lastModifiedMs ?? options.fallbackTimestampMs
    const totalRows = rows.length
    const seenRequestIds = new Set<string>()
    const genFingerprintCounts = new Map<string, number>()
    const modelNameByEnum = new Map<number, string>()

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

      if (decoded.requestId) {
        seenRequestIds.add(decoded.requestId)
      }
      if (decoded.usageFingerprint) {
        genFingerprintCounts.set(
          decoded.usageFingerprint,
          (genFingerprintCounts.get(decoded.usageFingerprint) ?? 0) + 1
        )
      }
      if (decoded.modelEnum !== undefined && decoded.modelName) {
        modelNameByEnum.set(decoded.modelEnum, decoded.modelName)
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

    // Backfill turns present in steps.metadata field 9 whose requestId/usage was missing or null-decoded in gen_metadata
    const seenFallbackFingerprints = new Set<string>()
    for (const cand of stepUsageCandidates) {
      if (cand.requestId) {
        if (seenRequestIds.has(cand.requestId)) continue
      } else {
        const remainingGen = genFingerprintCounts.get(cand.usageFingerprint) ?? 0
        if (remainingGen > 0) {
          genFingerprintCounts.set(cand.usageFingerprint, remainingGen - 1)
          continue
        }
        if (seenFallbackFingerprints.has(cand.usageFingerprint)) continue
      }

      const decoded = decodeAntigravityUsageBytes(cand.usageBytes, {
        fallbackModelNameByEnum: modelNameByEnum
      })
      if (!decoded) continue
      for (const w of decoded.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }

      if (cand.requestId) {
        seenRequestIds.add(cand.requestId)
      } else {
        seenFallbackFingerprints.add(cand.usageFingerprint)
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
        timestampMs: cand.timestampMs ?? fallbackTs,
        inputTokens: decoded.inputTokens,
        cacheReadTokens: decoded.cacheReadTokens,
        cacheWriteTokens: decoded.cacheWriteTokens,
        outputTokens: decoded.outputTokens,
        reasoningTokens: decoded.reasoningTokens,
        granularity: 'turn',
        dedupKey: `antigravity:${options.conversationId}:step:${cand.stepIdx}`
      })
    }
  })

  return { records, warnings }
}

function listConversationDbs(sourcePath: string): string[] {
  let targetPath = sourcePath
  try {
    const st = fs.statSync(sourcePath)
    if (st.isDirectory()) {
      const convDir = path.join(sourcePath, 'conversations')
      if (fs.existsSync(convDir) && fs.statSync(convDir).isDirectory()) {
        targetPath = convDir
      }
    }
  } catch {
    return []
  }

  return walkFiles(
    targetPath,
    (fileName) => {
      const lower = fileName.toLowerCase()
      return lower.endsWith('.db') && lower !== 'conversation_summaries.db'
    },
    {
      maxDepth: 2,
      matchDir: (dirName) =>
        dirName !== 'brain' && dirName !== 'node_modules' && dirName !== '.git'
    }
  )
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
    const platform = ctx.platform as NodeJS.Platform
    let fileCount = 0

    interface CandidateDb {
      src: (typeof ctx.sources)[number]
      rootKey: string
      dbPath: string
      canonPath: string
      conversationId: string
      stat: fs.Stats
      walMtimeMs: number
      walSize: number
      origin: UsageOrigin
    }

    interface RootSummaryState {
      rootDir: string
      sumCacheKey: string
      curFp: string
      changed: boolean
    }

    const bestByConversationId = new Map<string, CandidateDb>()
    const rootStates = new Map<string, RootSummaryState>()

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

      const summariesRootDir = resolveSummariesRootDir(src.path)
      const rootKey = `${src.env}::${canonicalizeFilePath(summariesRootDir, platform)}`
      if (!rootStates.has(rootKey)) {
        const curFp = getSummariesFingerprint(summariesRootDir)
        const sumCacheKey = `ag-sum::${rootKey}`
        activeFileKeys.push(sumCacheKey)
        const prevSumEntry = ctx.cache[sumCacheKey]
        const changed = !prevSumEntry || (prevSumEntry.auxFingerprint ?? '') !== curFp
        rootStates.set(rootKey, {
          rootDir: summariesRootDir,
          sumCacheKey,
          curFp,
          changed
        })
      }

      for (const dbPath of dbFiles) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(dbPath)
        } catch {
          continue
        }
        const { walMtimeMs, walSize } = readWalStats(dbPath)
        const canonPath = canonicalizeFilePath(dbPath, platform)
        const conversationId = path.basename(dbPath, path.extname(dbPath))
        const candidate: CandidateDb = {
          src,
          rootKey,
          dbPath,
          canonPath,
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
    const summariesFailedRoots = new Set<string>()
    const failedConvRoots = new Set<string>()
    let sqliteUnavailable = false

    const ensureSummariesForRoot = async (
      rootKey: string
    ): Promise<Map<string, ConversationSummaryMeta>> => {
      const existing = summariesByRoot.get(rootKey)
      if (existing) return existing
      const rootState = rootStates.get(rootKey)
      if (!rootState) {
        const empty = new Map<string, ConversationSummaryMeta>()
        summariesByRoot.set(rootKey, empty)
        return empty
      }
      try {
        const res = await readConversationSummaries(rootState.rootDir, warnings)
        if (!res.ok) {
          summariesFailedRoots.add(rootKey)
        }
        summariesByRoot.set(rootKey, res.summaries)
        return res.summaries
      } catch (err) {
        summariesFailedRoots.add(rootKey)
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
        }
        const empty = new Map<string, ConversationSummaryMeta>()
        summariesByRoot.set(rootKey, empty)
        return empty
      }
    }

    const replayCached = (cached: CachedFileEntry, conversationId: string) => {
      cachedBuckets.push(...cached.buckets)
      if (cached.sessionCount > 0) seenSessionIds.add(conversationId)
      for (const w of cached.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }
    }

    for (const candidate of bestByConversationId.values()) {
      const { src, rootKey, dbPath, canonPath, conversationId, stat, walMtimeMs, walSize, origin } =
        candidate
      const cacheKey = buildFileCacheKey('antigravity', origin, src.env, canonPath)
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]

      const fileStatsMatch =
        Boolean(cached) &&
        cached!.mtimeMs === stat.mtimeMs &&
        cached!.size === stat.size &&
        (cached!.walMtimeMs ?? 0) === walMtimeMs &&
        (cached!.walSize ?? 0) === walSize

      // Fast path: neither the DB file nor its root's conversation_summaries.db changed
      if (fileStatsMatch && !rootStates.get(rootKey)?.changed) {
        replayCached(cached!, conversationId)
        continue
      }

      if (sqliteUnavailable) {
        if (fileStatsMatch) {
          replayCached(cached!, conversationId)
        }
        failedConvRoots.add(rootKey)
        continue
      }

      const summaries = await ensureSummariesForRoot(rootKey)
      if (sqliteUnavailable) {
        if (fileStatsMatch) {
          replayCached(cached!, conversationId)
        }
        failedConvRoots.add(rootKey)
        continue
      }

      // If summaries DB failed to read, avoid clobbering already-cached metadata for unchanged files
      if (summariesFailedRoots.has(rootKey) && fileStatsMatch) {
        replayCached(cached!, conversationId)
        continue
      }

      const summary = summaries.get(conversationId)
      const perConvSummaryFp = summaryMetaFingerprint(summary)

      // Per-conversation summary check: if conversation_summaries.db changed for another conversation,
      // this conversation's own summary metadata is unchanged -> keep cache hit without re-parsing DB!
      if (fileStatsMatch && (cached!.auxFingerprint ?? '') === perConvSummaryFp) {
        replayCached(cached!, conversationId)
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
        failedConvRoots.add(rootKey)
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
          continue
        }
        warnings.push(
          `Antigravity DB parse failed (${conversationId}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    // Commit per-root summary fingerprints ONLY after summaries and all conversation DBs under that root succeeded
    for (const [rootKey, state] of rootStates.entries()) {
      if (
        state.changed &&
        !summariesFailedRoots.has(rootKey) &&
        !failedConvRoots.has(rootKey)
      ) {
        updatedCacheEntries[state.sumCacheKey] = {
          mtimeMs: 0,
          size: 0,
          auxFingerprint: state.curFp,
          sessionCount: 0,
          buckets: [],
          warnings: []
        }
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
