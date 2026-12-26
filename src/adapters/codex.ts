import crypto from 'node:crypto'
import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
import type { UsageOrigin, UsageRecord } from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type UsageAdapter,
  asRecord,
  canonicalizeFilePath,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  scanSingleFileSources,
  streamJsonl,
  toNonNegInt,
  walkFiles
} from './index.ts'

function extractParentThreadId(payload: Record<string, unknown>): string | undefined {
  const source = asRecord(payload.source)
  const subagent = asRecord(source?.subagent)
  const threadSpawn = asRecord(subagent?.thread_spawn)
  return nonEmptyString(threadSpawn?.parent_thread_id)
}

function shortPathHash(canonPath: string): string {
  return crypto.createHash('sha1').update(canonPath, 'utf8').digest('hex').slice(0, 8)
}

export async function parseCodexRolloutFile(options: {
  filePath: string
  canonPath?: string
  scopeDedupByPath?: boolean
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): Promise<{ records: UsageRecord[]; sessionId: string; warnings: string[] }> {
  const records: UsageRecord[] = []
  const warnings: string[] = []
  const fallbackSessionId = path.basename(options.filePath, '.jsonl')
  const canonPath =
    options.canonPath ??
    canonicalizeFilePath(options.filePath, options.platform as NodeJS.Platform)
  const filenamePathHash = shortPathHash(canonPath)

  let sessionId = fallbackSessionId
  let hasMetaSessionId = false
  let parentSessionId: string | undefined
  let seenFirstSessionMeta = false
  let workspacePath: string | undefined
  let branch: string | undefined
  let currentModel = 'codex-unknown'
  let ordinal = 0
  let prevTotalSignature: string | null = null

  const { malformedLines } = await streamJsonl(options.filePath, (obj) => {
    const type = obj.type
    const payload = asRecord(obj.payload)

    if (type === 'session_meta' && payload) {
      // Capture sessionId and subagent parentSessionId ONLY from the first session_meta line.
      // Forked subagent rollouts emit a second session_meta carrying the parent's metadata.
      if (!seenFirstSessionMeta) {
        seenFirstSessionMeta = true
        const id = nonEmptyString(payload.id) ?? nonEmptyString(payload.session_id)
        if (id) {
          sessionId = id
          hasMetaSessionId = true
        }
        parentSessionId = extractParentThreadId(payload)
      }
      if (!workspacePath) {
        workspacePath = nonEmptyString(payload.cwd)
      }
      if (!branch) {
        branch = nonEmptyString(asRecord(payload.git)?.branch)
      }
      if (currentModel === 'codex-unknown') {
        const metaModel = nonEmptyString(payload.model)
        if (metaModel) currentModel = metaModel
      }
    } else if (type === 'turn_context' && payload) {
      const turnModel = nonEmptyString(payload.model)
      if (turnModel) currentModel = turnModel
      const turnCwd = nonEmptyString(payload.cwd)
      if (turnCwd) workspacePath = turnCwd
    } else if (type === 'event_msg' && payload && payload.type === 'token_count') {
      const info = asRecord(payload.info)
      if (!info) return

      const last = asRecord(info.last_token_usage)
      if (!last) return

      // Guard against consecutive duplicate token_count re-emits with identical cumulative total_token_usage
      const total = asRecord(info.total_token_usage)
      if (total) {
        const sig = `${toNonNegInt(total.total_tokens)}:${toNonNegInt(total.input_tokens)}:${toNonNegInt(total.output_tokens)}`
        if (sig !== '0:0:0' && sig === prevTotalSignature) {
          return
        }
        prevTotalSignature = sig
      }

      const rawInput = toNonNegInt(last.input_tokens)
      const cacheReadTokens = toNonNegInt(last.cached_input_tokens)
      const cacheWriteTokens = toNonNegInt(last.cache_write_input_tokens)
      const rawOutput = toNonNegInt(last.output_tokens)
      const reasoningTokens = toNonNegInt(last.reasoning_output_tokens)

      const inputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens)
      // Subtract reasoning from rawOutput only when output_tokens includes reasoning (default true unless explicitly false)
      const outputIncludesReasoning = info.last_usage_includes_reasoning !== false
      const outputTokens = outputIncludesReasoning
        ? Math.max(0, rawOutput - reasoningTokens)
        : rawOutput

      const counts = {
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens
      }
      if (!hasAnyTokens(counts)) return

      const timestampMs = parseTimestampMs(obj.timestamp, options.fallbackTimestampMs)
      const modelFromEvent = nonEmptyString(info.model) ?? currentModel

      ordinal++
      const dedupFileScope =
        options.scopeDedupByPath || !hasMetaSessionId
          ? `${fallbackSessionId}:${filenamePathHash}`
          : fallbackSessionId
      records.push({
        provider: 'codex',
        origin: options.origin,
        machineId: options.machineId,
        platform: options.platform,
        env: options.env,
        sessionId,
        parentSessionId,
        workspacePath,
        projectName: inferProjectNameFromPath(workspacePath),
        branch,
        model: modelFromEvent,
        timestampMs,
        ...counts,
        granularity: 'turn',
        dedupKey: `codex:${dedupFileScope}:${ordinal}`
      })
    }
  })

  if (malformedLines > 0) {
    warnings.push(
      `Skipped ${malformedLines} malformed JSONL line(s) in ${path.basename(options.filePath)}`
    )
  }

  return { records, sessionId, warnings }
}

export const codexAdapter: UsageAdapter = {
  provider: 'codex',
  label: PROVIDER_LABELS.codex,

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const platform = ctx.platform as NodeJS.Platform
    const filesBySource = new Map<string, string[]>()
    const seenCanon = new Set<string>()
    const basenameCount = new Map<string, number>()

    for (const src of ctx.sources) {
      if (!src.exists) continue
      const files = walkFiles(src.path, (name) => name.endsWith('.jsonl'))
      filesBySource.set(src.id, files)
      for (const f of files) {
        const canon = canonicalizeFilePath(f, platform)
        if (seenCanon.has(canon)) continue
        seenCanon.add(canon)
        const base = path.basename(f, '.jsonl')
        basenameCount.set(base, (basenameCount.get(base) ?? 0) + 1)
      }
    }

    return scanSingleFileSources({
      provider: 'codex',
      ctx,
      discoverFiles: (src) =>
        filesBySource.get(src.id) ?? walkFiles(src.path, (name) => name.endsWith('.jsonl')),
      parseFile: async ({ src, filePath, canonPath, stat }) => {
        const base = path.basename(filePath, '.jsonl')
        const scopeDedupByPath =
          (basenameCount.get(base) ?? 0) > 1 || src.env !== 'native'
        const parsed = await parseCodexRolloutFile({
          filePath,
          canonPath,
          scopeDedupByPath,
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
