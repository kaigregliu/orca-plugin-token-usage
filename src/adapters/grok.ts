import fs from 'node:fs'
import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
import type { TokenCounts, UsageOrigin, UsageRecord } from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type UsageAdapter,
  asRecord,
  fileStatFingerprint,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  parseFirstTimestampMs,
  scanSingleFileSources,
  toNonNegInt,
  walkFiles
} from './index.ts'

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

function decomposeGrokTokens(raw: Record<string, unknown>): TokenCounts {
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
  const sessionUpdatedMs = parseFirstTimestampMs([parsed.updatedAt], options.fallbackTimestampMs)
  const projectName = inferProjectNameFromPath(summary.workspacePath)

  const pushRecord = (args: {
    model: string
    timestampMs: number
    metrics: Record<string, unknown>
    granularity: 'turn' | 'summary'
    dedupKey: string
  }): void => {
    const counts = decomposeGrokTokens(args.metrics)
    if (!hasAnyTokens(counts)) return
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
      const timestampMs = parseFirstTimestampMs([turn.endedAt, turn.startedAt], sessionUpdatedMs)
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
        const model = nonEmptyString(sessionTotals.primaryModelId) ?? defaultModel
        pushRecord({
          model,
          timestampMs: sessionUpdatedMs,
          metrics: sessionTotals,
          granularity: 'summary',
          dedupKey: `grok:${sessionId}:session:${model}`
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
    return scanSingleFileSources({
      provider: 'grok',
      ctx,
      discoverFiles: (src) =>
        walkFiles(
          src.path,
          (name, fullPath) =>
            name === 'usage.json' ||
            (fullPath === src.path && name.toLowerCase().endsWith('.json'))
        ),
      getAuxFingerprint: (_src, filePath) => {
        const sessionDir = path.dirname(filePath)
        const summaryPath = path.join(sessionDir, 'summary.json')
        const cwdFilePath = path.join(path.dirname(sessionDir), '.cwd')
        return `${fileStatFingerprint(summaryPath)}|${fileStatFingerprint(cwdFilePath)}`
      },
      parseFile: async ({ src, filePath, stat }) => {
        const parsed = parseGrokUsageFile({
          filePath,
          origin: src.origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          fallbackTimestampMs: stat.mtimeMs
        })
        return {
          records: parsed.records,
          sessionIds: parsed.records.length > 0 ? [parsed.sessionId] : [],
          warnings: parsed.warnings
        }
      }
    })
  }
}
