import fs from 'node:fs'
import path from 'node:path'
import {
  type DecodedAntigravityUsage,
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

    interface ParsedGenTurn {
      rowIdx: number
      rowOrder: number
      decoded: DecodedAntigravityUsage
      modelName: string
    }

    interface ParsedStepTurn {
      stepIdx: number
      rowOrder: number
      timestampMs: number | null
      decoded: DecodedAntigravityUsage
    }

    const genRows = hasGenMetadata
      ? db.all<{ idx?: unknown; data?: unknown }>(
          'SELECT idx, data FROM gen_metadata ORDER BY idx ASC'
        )
      : []

    // Pass 0a: decode gen_metadata rows and learn modelEnum -> modelName ONLY from explicit field-19 names
    const modelNameByEnum = new Map<number, string>()
    const genTurns: ParsedGenTurn[] = []

    for (let i = 0; i < genRows.length; i++) {
      const row = genRows[i]!
      const rowIdx = typeof row.idx === 'number' ? row.idx : i
      const data = row.data
      if (!(data instanceof Uint8Array) || data.byteLength === 0) continue

      const decoded = decodeAntigravityGenMetadata(data)
      if (!decoded) continue
      for (const w of decoded.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }

      if (decoded.modelEnum !== undefined && decoded.hasExplicitModelName) {
        modelNameByEnum.set(decoded.modelEnum, decoded.modelName)
      }

      genTurns.push({
        rowIdx,
        rowOrder: i,
        decoded,
        modelName: decoded.modelName
      })
    }

    // Pass 0b: resolve any unnamed gen_metadata rows using DB-learned explicit field-19 model names
    for (const turn of genTurns) {
      if (
        !turn.decoded.hasExplicitModelName &&
        turn.decoded.modelEnum !== undefined &&
        modelNameByEnum.has(turn.decoded.modelEnum)
      ) {
        turn.modelName = modelNameByEnum.get(turn.decoded.modelEnum)!
      }
    }

    // Extract per-turn timestamps and field-9 usage payloads from steps.metadata
    const orderedField9Timestamps: number[] = []
    const allStepTimestamps: number[] = []
    const stepTurns: ParsedStepTurn[] = []
    const stepIndexByRequestId = new Map<string, number>()

    if (hasSteps) {
      const srows = db.all<{ idx?: unknown; metadata?: unknown }>(
        'SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC'
      )
      for (let i = 0; i < srows.length; i++) {
        const sr = srows[i]!
        if (!(sr.metadata instanceof Uint8Array)) continue
        const stepIdx = typeof sr.idx === 'number' ? sr.idx : i
        const stepInfo = decodeAntigravityStepInfo(sr.metadata)

        if (stepInfo.timestampMs !== null) {
          allStepTimestamps.push(stepInfo.timestampMs)
          if (stepInfo.hasUsageField) {
            orderedField9Timestamps.push(stepInfo.timestampMs)
          }
        }

        if (!stepInfo.hasUsageField || !stepInfo.usageBytes) continue

        const decoded = decodeAntigravityUsageBytes(stepInfo.usageBytes, {
          fallbackModelNameByEnum: modelNameByEnum
        })
        if (!decoded) continue

        // Deduplicate duplicate step rows that explicitly share the same non-empty requestId
        if (decoded.requestId) {
          const existingStepPos = stepIndexByRequestId.get(decoded.requestId)
          if (existingStepPos !== undefined) {
            const existingStep = stepTurns[existingStepPos]!
            if (existingStep.timestampMs === null && stepInfo.timestampMs !== null) {
              existingStep.timestampMs = stepInfo.timestampMs
            }
            continue
          }
          stepIndexByRequestId.set(decoded.requestId, stepTurns.length)
        }

        stepTurns.push({
          stepIdx,
          rowOrder: i,
          timestampMs: stepInfo.timestampMs,
          decoded
        })
      }
    }

    // One-to-one multiset pairing between gen_metadata turns and steps.metadata field-9 turns
    const genMatchedStep: (number | null)[] = new Array(genTurns.length).fill(null)
    const stepMatchedGen: (number | null)[] = new Array(stepTurns.length).fill(null)

    // Pass 1: exact one-to-one matching by requestId when present on both sides
    for (let g = 0; g < genTurns.length; g++) {
      const reqId = genTurns[g]!.decoded.requestId
      if (!reqId) continue
      const s = stepIndexByRequestId.get(reqId)
      if (s !== undefined && stepMatchedGen[s] === null) {
        genMatchedStep[g] = s
        stepMatchedGen[s] = g
      }
    }

    // Pass 2: when at least one side lacks requestId, match one-to-one by canonical usage signature
    // (excluding field 7 / requestId) constrained by anchor ordering and order/timestamp proximity
    for (let g = 0; g < genTurns.length; g++) {
      if (genMatchedStep[g] !== null) continue
      const genTurn = genTurns[g]!

      let gPrev: number | undefined
      let sPrev: number | undefined
      for (let prev = g - 1; prev >= 0; prev--) {
        const matched = genMatchedStep[prev]
        if (matched !== null && matched !== undefined) {
          gPrev = prev
          sPrev = matched
          break
        }
      }

      let gNext: number | undefined
      let sNext: number | undefined
      for (let next = g + 1; next < genTurns.length; next++) {
        const matched = genMatchedStep[next]
        if (matched !== null && matched !== undefined) {
          gNext = next
          sNext = matched
          break
        }
      }

      let minStepExclusive = -1
      let maxStepExclusive = stepTurns.length
      if (sPrev !== undefined && sNext !== undefined) {
        if (sPrev < sNext) {
          minStepExclusive = sPrev
          maxStepExclusive = sNext
        }
      } else if (sPrev !== undefined) {
        minStepExclusive = sPrev
      } else if (sNext !== undefined) {
        maxStepExclusive = sNext
      }

      let expectedS: number
      let expectedTs: number | null = null
      if (
        gPrev !== undefined &&
        gNext !== undefined &&
        sPrev !== undefined &&
        sNext !== undefined &&
        sPrev < sNext
      ) {
        const ratio = (g - gPrev) / (gNext - gPrev)
        expectedS = sPrev + ratio * (sNext - sPrev)
        const prevTs = stepTurns[sPrev]!.timestampMs
        const nextTs = stepTurns[sNext]!.timestampMs
        if (prevTs !== null && nextTs !== null) {
          expectedTs = prevTs + ratio * (nextTs - prevTs)
        }
      } else if (gPrev !== undefined && sPrev !== undefined) {
        expectedS = sPrev + (g - gPrev)
      } else if (gNext !== undefined && sNext !== undefined) {
        expectedS = sNext - (gNext - g)
      } else {
        expectedS =
          genTurns.length > 1
            ? (g / (genTurns.length - 1)) * Math.max(0, stepTurns.length - 1)
            : 0
      }

      let bestS = -1
      let bestIndexDist = Infinity
      let bestTsDist = Infinity

      for (let s = minStepExclusive + 1; s < maxStepExclusive; s++) {
        if (stepMatchedGen[s] !== null) continue
        const stepTurn = stepTurns[s]!

        // Never merge two turns that carry distinct non-empty requestIds
        if (genTurn.decoded.requestId && stepTurn.decoded.requestId) continue
        if (genTurn.decoded.canonicalUsageKey !== stepTurn.decoded.canonicalUsageKey) continue

        const indexDist = Math.abs(s - expectedS)
        const tsDist =
          expectedTs !== null && stepTurn.timestampMs !== null
            ? Math.abs(stepTurn.timestampMs - expectedTs)
            : 0

        if (
          indexDist < bestIndexDist ||
          (indexDist === bestIndexDist && tsDist < bestTsDist)
        ) {
          bestS = s
          bestIndexDist = indexDist
          bestTsDist = tsDist
        }
      }

      if (bestS !== -1) {
        genMatchedStep[g] = bestS
        stepMatchedGen[bestS] = g
      }
    }

    const fallbackTs = options.summary?.lastModifiedMs ?? options.fallbackTimestampMs
    const totalGenRows = genRows.length

    // Emit all gen_metadata turns using matched step timestamp or fallback timestamp
    for (let g = 0; g < genTurns.length; g++) {
      const turn = genTurns[g]!
      const matchedStepIdx = genMatchedStep[g]
      let timestampMs: number | undefined

      if (matchedStepIdx !== null && matchedStepIdx !== undefined) {
        const matchedTs = stepTurns[matchedStepIdx]!.timestampMs
        if (matchedTs !== null) {
          timestampMs = matchedTs
        }
      }
      if (timestampMs === undefined && orderedField9Timestamps.length > 0) {
        const pos = Math.min(orderedField9Timestamps.length - 1, turn.rowOrder)
        timestampMs = orderedField9Timestamps[pos]
      }
      if (timestampMs === undefined && allStepTimestamps.length > 0) {
        const pos =
          totalGenRows > 1
            ? Math.min(
                allStepTimestamps.length - 1,
                Math.floor((turn.rowOrder / (totalGenRows - 1)) * (allStepTimestamps.length - 1))
              )
            : allStepTimestamps.length - 1
        timestampMs = allStepTimestamps[pos]
      }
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
        model: turn.modelName,
        timestampMs,
        inputTokens: turn.decoded.inputTokens,
        cacheReadTokens: turn.decoded.cacheReadTokens,
        cacheWriteTokens: turn.decoded.cacheWriteTokens,
        outputTokens: turn.decoded.outputTokens,
        reasoningTokens: turn.decoded.reasoningTokens,
        granularity: 'turn',
        dedupKey: `antigravity:${options.conversationId}:${turn.rowIdx}`
      })
    }

    // Pass 3: emit every distinct unmatched step turn without collapsing identical ID-less turns
    const seenStepDedupKeys = new Set<string>()
    for (let s = 0; s < stepTurns.length; s++) {
      if (stepMatchedGen[s] !== null) continue
      const stepTurn = stepTurns[s]!
      for (const w of stepTurn.decoded.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }

      let dedupKey = `antigravity:${options.conversationId}:step:${stepTurn.stepIdx}`
      if (seenStepDedupKeys.has(dedupKey)) {
        dedupKey = `${dedupKey}:${stepTurn.rowOrder}`
      }
      seenStepDedupKeys.add(dedupKey)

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
        model: stepTurn.decoded.modelName,
        timestampMs: stepTurn.timestampMs ?? fallbackTs,
        inputTokens: stepTurn.decoded.inputTokens,
        cacheReadTokens: stepTurn.decoded.cacheReadTokens,
        cacheWriteTokens: stepTurn.decoded.cacheWriteTokens,
        outputTokens: stepTurn.decoded.outputTokens,
        reasoningTokens: stepTurn.decoded.reasoningTokens,
        granularity: 'turn',
        dedupKey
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
    const failedFileKeys: string[] = []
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
        } else {
          failedFileKeys.push(cacheKey)
        }
        failedConvRoots.add(rootKey)
        continue
      }

      const summaries = await ensureSummariesForRoot(rootKey)
      if (sqliteUnavailable) {
        if (fileStatsMatch) {
          replayCached(cached!, conversationId)
        } else {
          failedFileKeys.push(cacheKey)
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
        failedFileKeys.push(cacheKey)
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
      failedFileKeys,
      pathHealth,
      fileCount,
      sessionCount: seenSessionIds.size,
      warnings
    }
  }
}
