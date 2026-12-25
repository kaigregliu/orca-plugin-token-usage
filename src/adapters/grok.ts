import fs from 'node:fs'
import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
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
  asRecord,
  canonicalizeFilePath,
  fileStatFingerprint,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  recordsToCompactBuckets,
  toNonNegInt
} from './index.ts'

function walkGrokUsageFiles(rootPath: string): string[] {
  try {
    const st = fs.statSync(rootPath)
    if (st.isFile()) {
      return path.basename(rootPath).toLowerCase().endsWith('.json') ? [rootPath] : []
    }
  } catch {
    return []
  }

  const results: string[] = []
  const stack = [rootPath]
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
      } else if (ent.isFile() && ent.name === 'usage.json') {
        results.push(full)
      }
    }
  }
  return results
}

interface GrokSummaryInfo {
  workspacePath?: string
  parentSessionId?: string
  currentModelId?: string
}

function readGrokSummaryInfo(sessionDir: string): GrokSummaryInfo {
  const out: GrokSummaryInfo = {}
  const summaryPath = path.join(sessionDir, 'summary.json')
  if (fs.existsSync(summaryPath)) {
    try {
      const parsed = asRecord(JSON.parse(fs.readFileSync(summaryPath, 'utf8')))
      if (parsed) {
        const info = asRecord(parsed.info)
        out.workspacePath = nonEmptyString(info?.cwd) ?? nonEmptyString(parsed.cwd)
        out.parentSessionId =
          nonEmptyString(parsed.parent_session_id) ?? nonEmptyString(info?.parent_session_id)
        out.currentModelId =
          nonEmptyString(parsed.current_model_id) ?? nonEmptyString(info?.current_model_id)
      }
    } catch {
      // Ignore malformed summary.json
    }
  }

  if (!out.workspacePath) {
    const parentGroupDir = path.dirname(sessionDir)
    const cwdFile = path.join(parentGroupDir, '.cwd')
    if (fs.existsSync(cwdFile)) {
      try {
        const text = fs.readFileSync(cwdFile, 'utf8').trim()
        if (text) out.workspacePath = text
      } catch {
        // Ignore unreadable .cwd
      }
    }
  }

  if (!out.workspacePath) {
    const parentName = path.basename(path.dirname(sessionDir))
    if (parentName && parentName.toLowerCase() !== 'sessions') {
      try {
        const decoded = decodeURIComponent(parentName).trim()
        if (decoded && (decoded !== parentName || /^([a-zA-Z]:[\\/]|\/|\\\\)/.test(decoded))) {
          out.workspacePath = decoded
        }
      } catch {
        // Ignore invalid URI encoding
      }
    }
  }

  return out
}

function decomposeGrokTokens(raw: Record<string, unknown>): {
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
} {
  const cacheReadTokens = toNonNegInt(raw.cachedReadTokens)
  const cacheWriteTokens = toNonNegInt(raw.cacheCreationTokens)
  const rawInput = toNonNegInt(raw.inputTokens)
  const inputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens)
  const reasoningTokens = toNonNegInt(raw.reasoningTokens)
  const rawOutput = toNonNegInt(raw.outputTokens)
  const outputTokens = Math.max(0, rawOutput - reasoningTokens)
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens }
}

export function parseGrokUsageFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): { records: UsageRecord[]; sessionId: string; warnings: string[] } {
  const records: UsageRecord[] = []
  const warnings: string[] = []
  const sessionDir = path.dirname(options.filePath)
  const fallbackSessionId = path.basename(sessionDir) || path.basename(options.filePath, '.json')

  let parsed: Record<string, unknown> | null = null
  try {
    parsed = asRecord(JSON.parse(fs.readFileSync(options.filePath, 'utf8')))
  } catch (err) {
    warnings.push(
      `Grok usage.json parse failed (${fallbackSessionId}): ${err instanceof Error ? err.message : String(err)}`
    )
    return { records, sessionId: fallbackSessionId, warnings }
  }
  if (!parsed) {
    return { records, sessionId: fallbackSessionId, warnings }
  }

  const sessionId = nonEmptyString(parsed.sessionId) ?? fallbackSessionId
  const summary = readGrokSummaryInfo(sessionDir)
  const defaultModel = summary.currentModelId ?? 'grok-unknown'
  const sessionUpdatedMs = parseTimestampMs(parsed.updatedAt, options.fallbackTimestampMs)
  const projectName = inferProjectNameFromPath(summary.workspacePath)

  const pushRecord = (args: {
    model: string
    timestampMs: number
    metrics: Record<string, unknown>
    granularity: 'turn' | 'summary'
    dedupKey: string
  }): void => {
    const counts = decomposeGrokTokens(args.metrics)
    if (
      counts.inputTokens +
        counts.cacheReadTokens +
        counts.cacheWriteTokens +
        counts.outputTokens +
        counts.reasoningTokens ===
      0
    ) {
      return
    }
    records.push({
      provider: 'grok',
      origin: options.origin,
      machineId: options.machineId,
      platform: options.platform,
      env: options.env,
      sessionId,
      parentSessionId: summary.parentSessionId,
      workspacePath: summary.workspacePath,
      projectName,
      model: args.model,
      timestampMs: args.timestampMs,
      ...counts,
      granularity: args.granularity,
      dedupKey: args.dedupKey
    })
  }

  const turns = Array.isArray(parsed.turns) ? parsed.turns : []
  if (turns.length > 0) {
    for (let i = 0; i < turns.length; i++) {
      const turn = asRecord(turns[i])
      if (!turn) continue
      const turnNumber =
        typeof turn.turnNumber === 'number' && Number.isFinite(turn.turnNumber)
          ? Math.floor(turn.turnNumber)
          : i + 1
      const timestampMs = parseTimestampMs(turn.endedAt, sessionUpdatedMs)
      const turnFallbackModel = nonEmptyString(turn.primaryModelId) ?? defaultModel
      const modelUsage = asRecord(turn.modelUsage)
      const modelEntries = modelUsage ? Object.entries(modelUsage) : []

      if (modelEntries.length > 0) {
        for (const [rawModelId, rawMetrics] of modelEntries) {
          const metrics = asRecord(rawMetrics)
          if (!metrics) continue
          const modelId = rawModelId.trim() || turnFallbackModel
          pushRecord({
            model: modelId,
            timestampMs,
            metrics,
            granularity: 'turn',
            dedupKey: `grok:${sessionId}:${turnNumber}:${modelId}`
          })
        }
      } else {
        pushRecord({
          model: turnFallbackModel,
          timestampMs,
          metrics: turn,
          granularity: 'turn',
          dedupKey: `grok:${sessionId}:${turnNumber}:${turnFallbackModel}`
        })
      }
    }
  } else {
    const sessionTotals = asRecord(parsed.session)
    if (sessionTotals) {
      const sessionModelUsage = asRecord(sessionTotals.modelUsage)
      const entries = sessionModelUsage ? Object.entries(sessionModelUsage) : []
      if (entries.length > 0) {
        for (const [rawModelId, rawMetrics] of entries) {
          const metrics = asRecord(rawMetrics)
          if (!metrics) continue
          const modelId = rawModelId.trim() || defaultModel
          pushRecord({
            model: modelId,
            timestampMs: sessionUpdatedMs,
            metrics,
            granularity: 'summary',
            dedupKey: `grok:${sessionId}:session:${modelId}`
          })
        }
      } else {
        pushRecord({
          model: nonEmptyString(sessionTotals.primaryModelId) ?? defaultModel,
          timestampMs: sessionUpdatedMs,
          metrics: sessionTotals,
          granularity: 'summary',
          dedupKey: `grok:${sessionId}:session:${nonEmptyString(sessionTotals.primaryModelId) ?? defaultModel}`
        })
      }
    }
  }

  return { records, sessionId, warnings }
}

export const grokAdapter: UsageAdapter = {
  provider: 'grok',
  label: PROVIDER_LABELS.grok,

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

      const files = walkGrokUsageFiles(src.path)
      pathHealth.push({
        id: src.id,
        path: src.path,
        label: src.label,
        env: src.env,
        origin: src.origin,
        exists: true,
        custom: src.custom,
        fileCount: files.length
      })

      for (const filePath of files) {
        const canon = canonicalizeFilePath(filePath, platform)
        if (!candidatesByCanon.has(canon)) {
          candidatesByCanon.set(canon, { filePath, src })
        }
      }
    }

    const fileCount = candidatesByCanon.size

    for (const [canon, { filePath, src }] of candidatesByCanon.entries()) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(filePath)
      } catch {
        continue
      }

      const sessionDir = path.dirname(filePath)
      const summaryPath = path.join(sessionDir, 'summary.json')
      const cwdFilePath = path.join(path.dirname(sessionDir), '.cwd')
      const auxFingerprint = `${fileStatFingerprint(summaryPath)}|${fileStatFingerprint(cwdFilePath)}`

      const cacheKey = `grok::${canon}`
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        (cached.auxFingerprint ?? '') === auxFingerprint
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

      const parsed = parseGrokUsageFile({
        filePath,
        origin: src.origin,
        machineId: ctx.machineId,
        platform: ctx.platform,
        env: src.env,
        fallbackTimestampMs: stat.mtimeMs
      })
      allRecords.push(...parsed.records)
      if (parsed.records.length > 0) seenSessionIds.add(parsed.sessionId)
      for (const w of parsed.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }
      updatedCacheEntries[cacheKey] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        auxFingerprint,
        sessionCount: parsed.records.length > 0 ? 1 : 0,
        buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
        warnings: parsed.warnings
      }
    }

    return {
      provider: 'grok',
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
