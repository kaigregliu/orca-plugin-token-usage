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
  parseTimestampMs,
  scanSingleFileSources,
  streamJsonl,
  toNonNegInt,
  walkFiles
} from './index.ts'

export async function parseClaudeJsonlFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): Promise<{ records: UsageRecord[]; sessionIds: string[]; warnings: string[] }> {
  const warnings: string[] = []
  const fallbackSessionId = path.basename(options.filePath, '.jsonl')
  const deduped = new Map<string, { record: UsageRecord; rawOutput: number }>()
  const sessionIdSet = new Set<string>()
  let fallbackOrdinal = 0

  const { malformedLines } = await streamJsonl(options.filePath, (obj) => {
    if (obj.type !== 'assistant') return
    const msg = asRecord(obj.message)
    if (!msg) return

    const usage = asRecord(msg.usage)
    if (!usage) return

    const inputTokens = toNonNegInt(usage.input_tokens)
    const cacheReadTokens = toNonNegInt(usage.cache_read_input_tokens)
    const cacheWriteTokens = toNonNegInt(usage.cache_creation_input_tokens)
    const rawOutput = toNonNegInt(usage.output_tokens)
    const outputDetails = asRecord(usage.output_tokens_details)
    const reasoningTokens = outputDetails
      ? toNonNegInt(outputDetails.thinking_tokens)
      : 0
    const outputTokens = Math.max(0, rawOutput - reasoningTokens)

    const counts = {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens
    }
    if (!hasAnyTokens(counts)) return

    const sessionId =
      nonEmptyString(obj.sessionId) ??
      nonEmptyString(obj.session_id) ??
      fallbackSessionId
    sessionIdSet.add(sessionId)

    const messageOrRequestId =
      nonEmptyString(msg.id) ??
      nonEmptyString(obj.requestId) ??
      nonEmptyString(obj.uuid) ??
      `ord-${++fallbackOrdinal}`

    const dedupKey = `claude:${sessionId}:${messageOrRequestId}`
    const workspacePath = nonEmptyString(obj.cwd)
    const branch = nonEmptyString(obj.gitBranch)
    const model = nonEmptyString(msg.model) ?? 'claude-unknown'
    const timestampMs = parseTimestampMs(obj.timestamp, options.fallbackTimestampMs)
    const isSidechain = obj.isSidechain === true
    const parentSessionId = isSidechain
      ? nonEmptyString(obj.parentUuid) ?? sessionId
      : undefined

    const record: UsageRecord = {
      provider: 'claude',
      origin: options.origin,
      machineId: options.machineId,
      platform: options.platform,
      env: options.env,
      sessionId,
      parentSessionId,
      workspacePath,
      projectName: inferProjectNameFromPath(workspacePath),
      branch,
      model,
      timestampMs,
      ...counts,
      granularity: 'turn',
      dedupKey
    }

    const existing = deduped.get(dedupKey)
    if (!existing || rawOutput >= existing.rawOutput) {
      deduped.set(dedupKey, { record, rawOutput })
    }
  })

  if (malformedLines > 0) {
    warnings.push(
      `Skipped ${malformedLines} malformed JSONL line(s) in ${path.basename(options.filePath)}`
    )
  }

  return {
    records: [...deduped.values()].map((entry) => entry.record),
    sessionIds: [...sessionIdSet],
    warnings
  }
}

export const claudeAdapter: UsageAdapter = {
  provider: 'claude',
  label: PROVIDER_LABELS.claude,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    return scanSingleFileSources({
      provider: 'claude',
      ctx,
      discoverFiles: (src) => walkFiles(src.path, (name) => name.endsWith('.jsonl')),
      parseFile: async ({ src, filePath, stat }) =>
        parseClaudeJsonlFile({
          filePath,
          origin: src.origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          fallbackTimestampMs: stat.mtimeMs
        })
    })
  }
}
