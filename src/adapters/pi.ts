import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
import type { UsageOrigin, UsageRecord } from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type UsageAdapter,
  asRecord,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  normalizeInclusiveUsage,
  parseFirstTimestampMs,
  scanSingleFileSources,
  streamJsonl,
  toNonNegInt,
  walkFiles
} from './index.ts'

export async function parsePiSessionFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): Promise<{ records: UsageRecord[]; sessionId: string; warnings: string[] }> {
  const warnings: string[] = []
  const records: UsageRecord[] = []
  let sessionId = path.basename(options.filePath, '.jsonl')
  let workspacePath: string | undefined
  let parentSessionId: string | undefined
  let currentModel: string | undefined
  let ordinal = 0

  const { malformedLines } = await streamJsonl(options.filePath, (obj) => {
    if (obj.type === 'session') {
      sessionId = nonEmptyString(obj.id) ?? sessionId
      workspacePath = nonEmptyString(obj.cwd) ?? workspacePath
      parentSessionId =
        nonEmptyString(obj.parentSession) ??
        nonEmptyString(obj.parentSessionId) ??
        parentSessionId
      return
    }

    if (obj.type === 'model_change') {
      currentModel = nonEmptyString(obj.modelId) ?? nonEmptyString(obj.model) ?? currentModel
      return
    }

    if (obj.type !== 'message') return
    const msg = asRecord(obj.message)
    if (!msg || msg.role !== 'assistant') return
    const usage = asRecord(msg.usage)
    if (!usage) return

    const counts = normalizeInclusiveUsage({
      inputTokens: toNonNegInt(usage.input ?? usage.inputTokens),
      outputTokens: toNonNegInt(usage.output ?? usage.outputTokens),
      cacheReadTokens: toNonNegInt(usage.cacheRead ?? usage.cacheReadTokens),
      cacheWriteTokens: toNonNegInt(usage.cacheWrite ?? usage.cacheWriteTokens),
      reasoningTokens: toNonNegInt(usage.reasoning ?? usage.reasoningTokens),
      totalTokens: toNonNegInt(usage.totalTokens ?? usage.total)
    })
    if (!hasAnyTokens(counts)) return

    const model = nonEmptyString(msg.model) ?? currentModel ?? 'pi-unknown'
    const timestampMs = parseFirstTimestampMs(
      [msg.timestamp, obj.timestamp],
      options.fallbackTimestampMs
    )
    const entryId =
      nonEmptyString(obj.id) ??
      (typeof obj.id === 'number' && Number.isFinite(obj.id) ? String(obj.id) : undefined)
    const dedupKey = `pi:${sessionId}:${entryId ?? ++ordinal}`

    records.push({
      provider: 'pi',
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
      ...counts,
      granularity: 'turn',
      dedupKey
    })
  })

  if (malformedLines > 0) {
    warnings.push(
      `Skipped ${malformedLines} malformed JSONL line(s) in Pi session ${sessionId}`
    )
  }

  return { records, sessionId, warnings }
}

export const piAdapter: UsageAdapter = {
  provider: 'pi',
  label: PROVIDER_LABELS.pi,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    return scanSingleFileSources({
      provider: 'pi',
      ctx,
      discoverFiles: (src) =>
        walkFiles(src.path, (name) => name.toLowerCase().endsWith('.jsonl')),
      parseFile: async ({ src, filePath, stat }) => {
        const parsed = await parsePiSessionFile({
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
