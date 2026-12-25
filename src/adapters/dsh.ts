import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { PROVIDER_LABELS } from '../providers.ts'
import type {
  AggregatedBucket,
  SourcePathHealth,
  TokenCounts,
  UsageOrigin,
  UsageRecord
} from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type CachedFileEntry,
  type UsageAdapter,
  asRecord,
  canonicalizeFilePath,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  recordsToCompactBuckets,
  toNonNegInt
} from './index.ts'

function isDshSessionFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.jsonl.zstd') || lower.endsWith('.jsonl')
}

function walkMatchingFiles(rootDir: string, predicate: (fileName: string) => boolean): string[] {
  if (!fs.existsSync(rootDir)) return []
  const out: string[] = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        stack.push(full)
      } else if (ent.isFile() && predicate(ent.name)) {
        out.push(full)
      }
    }
  }
  return out
}

function discoverDshFiles(rootPath: string): {
  sessionFiles: string[]
  projCacheFiles: string[]
} {
  try {
    const st = fs.statSync(rootPath)
    if (st.isFile()) {
      const name = path.basename(rootPath)
      if (isDshSessionFileName(name)) {
        return { sessionFiles: [rootPath], projCacheFiles: [] }
      }
      if (name.toLowerCase().endsWith('.json')) {
        return { sessionFiles: [], projCacheFiles: [rootPath] }
      }
      return { sessionFiles: [], projCacheFiles: [] }
    }
  } catch {
    return { sessionFiles: [], projCacheFiles: [] }
  }

  const sessionsDir = path.join(rootPath, 'sessions')
  const projCacheDir = path.join(rootPath, 'storages', 'session_projcache', 'sessions')
  const hasStandardLayout = fs.existsSync(sessionsDir) || fs.existsSync(projCacheDir)

  if (hasStandardLayout) {
    return {
      sessionFiles: walkMatchingFiles(sessionsDir, isDshSessionFileName),
      projCacheFiles: walkMatchingFiles(projCacheDir, (n) => n.toLowerCase().endsWith('.json'))
    }
  }

  // Support custom path pointing directly at a sessions folder or projcache folder
  const sessionFiles = walkMatchingFiles(rootPath, isDshSessionFileName)
  const baseLower = path.basename(rootPath).toLowerCase()
  const parentLower = path.basename(path.dirname(rootPath)).toLowerCase()
  const isProjCacheDir =
    baseLower === 'session_projcache' ||
    (baseLower === 'sessions' && parentLower === 'session_projcache')

  const projCacheFiles =
    isProjCacheDir || sessionFiles.length === 0
      ? walkMatchingFiles(rootPath, (n) => n.toLowerCase().endsWith('.json'))
      : []

  return { sessionFiles, projCacheFiles }
}

function extractDshUsageCounts(usage: Record<string, unknown>): TokenCounts | null {
  // 1. DSH camelCase disjoint fields (uncachedInputTokens / cacheReadTokens / cacheWriteTokens / outputTokens / reasoningTokens)
  if (usage.uncachedInputTokens !== undefined) {
    return {
      inputTokens: toNonNegInt(usage.uncachedInputTokens),
      cacheReadTokens: toNonNegInt(usage.cacheReadTokens ?? usage.cachedInputTokens),
      cacheWriteTokens: toNonNegInt(usage.cacheWriteTokens ?? usage.cacheCreationTokens),
      outputTokens: toNonNegInt(usage.outputTokens),
      reasoningTokens: toNonNegInt(usage.reasoningTokens)
    }
  }

  // 2. Generic camelCase (inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens / reasoningTokens)
  if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    const rawInput = toNonNegInt(usage.inputTokens)
    const outputTokens = toNonNegInt(usage.outputTokens)
    const cacheReadTokens = toNonNegInt(usage.cacheReadTokens ?? usage.cachedInputTokens)
    const cacheWriteTokens = toNonNegInt(usage.cacheWriteTokens ?? usage.cacheCreationTokens)
    const reasoningTokens = toNonNegInt(usage.reasoningTokens)
    const total = typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined
    const inputTokens =
      total !== undefined &&
      rawInput + outputTokens === total &&
      cacheReadTokens > 0 &&
      rawInput >= cacheReadTokens
        ? rawInput - cacheReadTokens
        : rawInput
    return {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens
    }
  }

  // 3. OpenAI / DeepSeek API snake_case (prompt_tokens, completion_tokens, *_tokens_details)
  if (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined) {
    const promptTokens = toNonNegInt(usage.prompt_tokens)
    const completionTokens = toNonNegInt(usage.completion_tokens)
    const promptDetails = asRecord(usage.prompt_tokens_details)
    const completionDetails = asRecord(usage.completion_tokens_details)

    const cacheReadTokens = toNonNegInt(
      promptDetails?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens
    )
    const cacheWriteTokens = toNonNegInt(
      promptDetails?.cache_write_tokens ?? usage.cache_creation_input_tokens
    )
    const inputTokens =
      usage.prompt_cache_miss_tokens !== undefined
        ? toNonNegInt(usage.prompt_cache_miss_tokens)
        : Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens)

    const reasoningTokens = toNonNegInt(
      completionDetails?.reasoning_tokens ?? usage.reasoning_tokens
    )
    const total = typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined
    const outputTokens =
      total !== undefined && promptTokens + completionTokens + reasoningTokens === total
        ? completionTokens
        : Math.max(0, completionTokens - reasoningTokens)

    return {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens
    }
  }

  return null
}

function inferFallbackSessionIdFromFile(filePath: string): string {
  const base = path.basename(filePath)
  const lower = base.toLowerCase()
  if (lower.startsWith('session.') && isDshSessionFileName(lower)) {
    return path.basename(path.dirname(filePath)) || base
  }
  return base.replace(/\.jsonl(\.zstd)?$/i, '')
}

function readDshSessionText(filePath: string): string {
  if (filePath.toLowerCase().endsWith('.zstd')) {
    const compressed = fs.readFileSync(filePath)
    return zlib.zstdDecompressSync(compressed).toString('utf8')
  }
  return fs.readFileSync(filePath, 'utf8')
}

export function parseDshSessionFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): { records: UsageRecord[]; sessionId: string; warnings: string[] } {
  const warnings: string[] = []
  const records: UsageRecord[] = []
  let sessionId = inferFallbackSessionIdFromFile(options.filePath)
  let workspacePath: string | undefined
  let parentSessionId: string | undefined
  let currentModel = 'deepseek-unknown'
  let sessionFallbackTs = options.fallbackTimestampMs
  let turnOrdinal = 0
  let malformedLines = 0

  const content = readDshSessionText(options.filePath)
  const lines = content.split(/\r?\n/)

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj: Record<string, unknown> | null
    try {
      obj = asRecord(JSON.parse(trimmed))
    } catch {
      malformedLines++
      continue
    }
    if (!obj) continue

    const msg = asRecord(obj.message)
    const payload = asRecord(obj.payload)

    if (obj.type === 'session') {
      sessionId = nonEmptyString(obj.id) ?? nonEmptyString(obj.sessionId) ?? sessionId
      workspacePath =
        nonEmptyString(obj.cwd) ?? nonEmptyString(obj.workingDirectory) ?? workspacePath
      const subagentObj = asRecord(obj.subagent)
      parentSessionId =
        nonEmptyString(obj.parentSessionId) ??
        nonEmptyString(obj.parent_session_id) ??
        nonEmptyString(subagentObj?.parentSessionId) ??
        nonEmptyString(subagentObj?.parentId) ??
        parentSessionId
      const hdrModel =
        nonEmptyString(obj.model) ??
        nonEmptyString(asRecord(obj.modelSelection)?.model) ??
        nonEmptyString(asRecord(asRecord(obj.modelSelection)?.pending)?.model)
      if (hdrModel) currentModel = hdrModel
      sessionFallbackTs = parseTimestampMs(
        obj.createdAt ?? obj.timestamp,
        sessionFallbackTs
      )
      continue
    }

    const lineModel =
      nonEmptyString(obj.modelId) ??
      nonEmptyString(obj.model) ??
      nonEmptyString(msg?.model) ??
      nonEmptyString(payload?.model)
    if (lineModel) {
      currentModel = lineModel
    }

    const rawUsage =
      asRecord(obj.usage) ??
      asRecord(obj.tokenUsage) ??
      asRecord(msg?.usage) ??
      asRecord(msg?.tokenUsage) ??
      asRecord(payload?.usage) ??
      asRecord(payload?.tokenUsage)
    if (!rawUsage) continue

    const counts = extractDshUsageCounts(rawUsage)
    if (!counts) continue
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

    const turnId =
      nonEmptyString(obj.id) ??
      nonEmptyString(obj.messageId) ??
      nonEmptyString(msg?.id) ??
      nonEmptyString(payload?.id) ??
      `t:${++turnOrdinal}`
    const timestampMs = parseTimestampMs(
      obj.timestamp ?? obj.createdAt ?? obj.time ?? msg?.timestamp ?? payload?.timestamp,
      sessionFallbackTs
    )

    records.push({
      provider: 'dsh',
      origin: options.origin,
      machineId: options.machineId,
      platform: options.platform,
      env: options.env,
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      workspacePath,
      projectName: inferProjectNameFromPath(workspacePath),
      model: lineModel ?? currentModel,
      timestampMs,
      ...counts,
      granularity: 'turn',
      dedupKey: `dsh:${sessionId}:${turnId}`
    })
  }

  if (malformedLines > 0) {
    warnings.push(
      `Skipped ${malformedLines} malformed JSONL line(s) in DeepSeek Harness session ${sessionId}`
    )
  }

  return { records, sessionId, warnings }
}

export function parseDshProjCacheFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): { records: UsageRecord[]; sessionId: string; warnings: string[] } {
  const warnings: string[] = []
  const fallbackSessionId = path.basename(options.filePath, '.json')

  let root: Record<string, unknown> | null
  try {
    root = asRecord(JSON.parse(fs.readFileSync(options.filePath, 'utf8')))
  } catch (err) {
    warnings.push(
      `DeepSeek Harness projcache parse failed (${path.basename(options.filePath)}): ${err instanceof Error ? err.message : String(err)}`
    )
    return { records: [], sessionId: fallbackSessionId, warnings }
  }
  if (!root) return { records: [], sessionId: fallbackSessionId, warnings }

  const record = asRecord(root.record)
  if (!record) return { records: [], sessionId: fallbackSessionId, warnings }

  const identity = asRecord(record.identity)
  const rows = asRecord(record.rows)
  const sessionId =
    nonEmptyString(identity?.id) ?? nonEmptyString(identity?.sessionId) ?? fallbackSessionId

  const tokenUsageVal = asRecord(asRecord(rows?.tokenUsage)?.val)
  const totals = asRecord(tokenUsageVal?.totals)
  if (!totals) return { records: [], sessionId, warnings }

  const inputTokens = toNonNegInt(totals.uncachedInputTokens)
  const cacheReadTokens = toNonNegInt(totals.cacheReadTokens)
  const cacheWriteTokens = toNonNegInt(totals.cacheWriteTokens)
  const outputTokens = toNonNegInt(totals.outputTokens)
  const reasoningTokens = toNonNegInt(totals.reasoningTokens)

  if (
    inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens + reasoningTokens ===
    0
  ) {
    return { records: [], sessionId, warnings }
  }

  const workspacePath =
    nonEmptyString(asRecord(rows?.workingDirectory)?.val) ?? nonEmptyString(identity?.cwd)
  const modelSelectionVal = asRecord(asRecord(rows?.modelSelection)?.val)
  const model =
    nonEmptyString(asRecord(modelSelectionVal?.lastUsed)?.model) ??
    nonEmptyString(asRecord(modelSelectionVal?.pending)?.model) ??
    'deepseek-unknown'
  const subagentVal = asRecord(asRecord(rows?.subagent)?.val)
  const parentSessionId =
    nonEmptyString(subagentVal?.parentSessionId) ??
    nonEmptyString(subagentVal?.parentId) ??
    nonEmptyString(subagentVal?.parent_session_id)
  const timestampMs = parseTimestampMs(identity?.createdAt, options.fallbackTimestampMs)

  return {
    records: [
      {
        provider: 'dsh',
        origin: options.origin,
        machineId: options.machineId,
        platform: options.platform,
        env: options.env,
        sessionId,
        ...(parentSessionId ? { parentSessionId } : {}),
        workspacePath,
        projectName: inferProjectNameFromPath(workspacePath),
        model,
        timestampMs,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens,
        granularity: 'summary',
        dedupKey: `dsh:projcache:${sessionId}`
      }
    ],
    sessionId,
    warnings
  }
}

export const dshAdapter: UsageAdapter = {
  provider: 'dsh',
  label: PROVIDER_LABELS.dsh,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const allRecords: UsageRecord[] = []
    const cachedBuckets: AggregatedBucket[] = []
    const updatedCacheEntries: Record<string, CachedFileEntry> = {}
    const activeFileKeys: string[] = []
    const pathHealth: SourcePathHealth[] = []
    const warnings: string[] = []
    const seenSessionIds = new Set<string>()
    const coveredBySessionLog = new Set<string>()
    const platform = ctx.platform as NodeJS.Platform

    const sessionCandidates = new Map<
      string,
      { filePath: string; src: (typeof ctx.sources)[number] }
    >()
    const projCacheCandidates = new Map<
      string,
      { filePath: string; src: (typeof ctx.sources)[number] }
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

      const { sessionFiles, projCacheFiles } = discoverDshFiles(src.path)
      pathHealth.push({
        id: src.id,
        path: src.path,
        label: src.label,
        env: src.env,
        origin: src.origin,
        exists: true,
        custom: src.custom,
        fileCount: sessionFiles.length + projCacheFiles.length
      })

      for (const filePath of sessionFiles) {
        const canon = canonicalizeFilePath(filePath, platform)
        if (!sessionCandidates.has(canon)) {
          sessionCandidates.set(canon, { filePath, src })
        }
      }
      for (const filePath of projCacheFiles) {
        const canon = canonicalizeFilePath(filePath, platform)
        if (!projCacheCandidates.has(canon)) {
          projCacheCandidates.set(canon, { filePath, src })
        }
      }
    }

    const canDecompressZstd = typeof zlib.zstdDecompressSync === 'function'
    let warnedNoZstd = false

    // Pass 1: turn-level session JSONL / JSONL.ZSTD files
    for (const [canon, { filePath, src }] of sessionCandidates.entries()) {
      const isZstd = filePath.toLowerCase().endsWith('.zstd')
      if (isZstd && !canDecompressZstd) {
        if (!warnedNoZstd) {
          warnings.push(
            'Node zlib.zstdDecompressSync is unavailable in this runtime; falling back to DeepSeek Harness projcache summaries.'
          )
          warnedNoZstd = true
        }
        continue
      }

      let stat: fs.Stats
      try {
        stat = fs.statSync(filePath)
      } catch {
        continue
      }

      const cacheKey = `dsh::session::${canon}`
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        cachedBuckets.push(...cached.buckets)
        for (const b of cached.buckets) {
          for (const sid of b.sessionIds) {
            seenSessionIds.add(sid)
            coveredBySessionLog.add(sid)
          }
        }
        for (const w of cached.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        continue
      }

      try {
        const parsed = parseDshSessionFile({
          filePath,
          origin: src.origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          fallbackTimestampMs: stat.mtimeMs
        })
        allRecords.push(...parsed.records)
        if (parsed.records.length > 0) {
          seenSessionIds.add(parsed.sessionId)
          coveredBySessionLog.add(parsed.sessionId)
        }
        for (const w of parsed.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          sessionCount: parsed.records.length > 0 ? 1 : 0,
          buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
          warnings: parsed.warnings
        }
      } catch (err) {
        warnings.push(
          `DeepSeek Harness session parse failed (${path.basename(filePath)}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    // Pass 2: storages/session_projcache/sessions/*.json fallback (never double-counting covered sessions)
    for (const [canon, { filePath, src }] of projCacheCandidates.entries()) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(filePath)
      } catch {
        continue
      }

      const fileSessionId = path.basename(filePath, '.json')
      const coveredByFilename = coveredBySessionLog.has(fileSessionId)
      const auxFingerprint = coveredByFilename ? 'covered' : 'fallback'

      const cacheKey = `dsh::projcache::${canon}`
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        (cached.auxFingerprint ?? '') === auxFingerprint
      ) {
        let skippedCovered = false
        for (const b of cached.buckets) {
          if (b.sessionIds.some((sid) => coveredBySessionLog.has(sid))) {
            skippedCovered = true
            continue
          }
          cachedBuckets.push(b)
          for (const sid of b.sessionIds) seenSessionIds.add(sid)
        }
        if (!skippedCovered) {
          for (const w of cached.warnings) {
            if (!warnings.includes(w)) warnings.push(w)
          }
        }
        continue
      }

      if (coveredByFilename) {
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          auxFingerprint: 'covered',
          sessionCount: 0,
          buckets: [],
          warnings: []
        }
        continue
      }

      const parsed = parseDshProjCacheFile({
        filePath,
        origin: src.origin,
        machineId: ctx.machineId,
        platform: ctx.platform,
        env: src.env,
        fallbackTimestampMs: stat.mtimeMs
      })
      if (coveredBySessionLog.has(parsed.sessionId)) {
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          auxFingerprint: 'covered',
          sessionCount: 0,
          buckets: [],
          warnings: []
        }
        continue
      }

      allRecords.push(...parsed.records)
      if (parsed.records.length > 0) seenSessionIds.add(parsed.sessionId)
      for (const w of parsed.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }
      updatedCacheEntries[cacheKey] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        auxFingerprint: 'fallback',
        sessionCount: parsed.records.length > 0 ? 1 : 0,
        buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
        warnings: parsed.warnings
      }
    }

    return {
      provider: 'dsh',
      records: allRecords,
      cachedBuckets,
      updatedCacheEntries,
      activeFileKeys,
      pathHealth,
      fileCount: sessionCandidates.size + projCacheCandidates.size,
      sessionCount: seenSessionIds.size,
      warnings
    }
  }
}
