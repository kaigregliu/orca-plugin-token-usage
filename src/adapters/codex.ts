import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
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

function walkRolloutFiles(rootDir: string): string[] {
  const results: string[] = []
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
      } else if (ent.isFile() && ent.name.startsWith('rollout-') && ent.name.endsWith('.jsonl')) {
        results.push(full)
      }
    }
  }
  return results
}

function parseIsoTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    if (!Number.isNaN(ms)) return ms
  }
  return fallback
}

function toNonNegInt(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export async function parseCodexRolloutFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): Promise<{ records: UsageRecord[]; sessionId: string; warnings: string[] }> {
  const records: UsageRecord[] = []
  const warnings: string[] = []
  const fallbackSessionId = path.basename(options.filePath, '.jsonl')

  let sessionId = fallbackSessionId
  let workspacePath: string | undefined
  let branch: string | undefined
  let currentModel = 'codex-unknown'
  let ordinal = 0
  let prevTotalSignature: string | null = null
  let malformedLines = 0

  const stream = fs.createReadStream(options.filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        malformedLines++
        continue
      }

      const type = obj.type
      const payload = (obj.payload && typeof obj.payload === 'object'
        ? obj.payload
        : null) as Record<string, unknown> | null

      if (type === 'session_meta' && payload) {
        const id =
          (typeof payload.id === 'string' && payload.id.trim()) ||
          (typeof payload.session_id === 'string' && payload.session_id.trim())
        if (id) sessionId = id
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
          workspacePath = payload.cwd.trim()
        }
        if (payload.git && typeof payload.git === 'object') {
          const gitObj = payload.git as Record<string, unknown>
          if (typeof gitObj.branch === 'string' && gitObj.branch.trim()) {
            branch = gitObj.branch.trim()
          }
        }
        if (
          currentModel === 'codex-unknown' &&
          typeof payload.model === 'string' &&
          payload.model.trim()
        ) {
          currentModel = payload.model.trim()
        }
      } else if (type === 'turn_context' && payload) {
        if (typeof payload.model === 'string' && payload.model.trim()) {
          currentModel = payload.model.trim()
        }
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
          workspacePath = payload.cwd.trim()
        }
      } else if (type === 'event_msg' && payload && payload.type === 'token_count') {
        const info = (payload.info && typeof payload.info === 'object'
          ? payload.info
          : null) as Record<string, unknown> | null
        if (!info) continue

        const last = (info.last_token_usage && typeof info.last_token_usage === 'object'
          ? info.last_token_usage
          : null) as Record<string, unknown> | null
        if (!last) continue

        // Guard against consecutive duplicate token_count re-emits with identical cumulative total_token_usage
        const total = (info.total_token_usage && typeof info.total_token_usage === 'object'
          ? info.total_token_usage
          : null) as Record<string, unknown> | null
        if (total) {
          const sig = `${toNonNegInt(total.total_tokens)}:${toNonNegInt(total.input_tokens)}:${toNonNegInt(total.output_tokens)}`
          if (sig !== '0:0:0' && sig === prevTotalSignature) {
            continue
          }
          prevTotalSignature = sig
        }

        const rawInput = toNonNegInt(last.input_tokens)
        const cacheReadTokens = toNonNegInt(last.cached_input_tokens)
        const cacheWriteTokens = toNonNegInt(last.cache_write_input_tokens)
        const rawOutput = toNonNegInt(last.output_tokens)
        const reasoningTokens = toNonNegInt(last.reasoning_output_tokens)

        // OpenAI/Codex reports input_tokens inclusive of cached_input_tokens, and output_tokens inclusive of reasoning_output_tokens
        const inputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens)
        const outputTokens = Math.max(0, rawOutput - reasoningTokens)

        if (
          inputTokens === 0 &&
          cacheReadTokens === 0 &&
          cacheWriteTokens === 0 &&
          outputTokens === 0 &&
          reasoningTokens === 0
        ) {
          continue
        }

        const timestampMs = parseIsoTimestampMs(obj.timestamp, options.fallbackTimestampMs)
        const modelFromEvent =
          typeof info.model === 'string' && info.model.trim()
            ? info.model.trim()
            : currentModel

        ordinal++
        records.push({
          provider: 'codex',
          origin: options.origin,
          machineId: options.machineId,
          platform: options.platform,
          env: options.env,
          sessionId,
          workspacePath,
          projectName: inferProjectNameFromPath(workspacePath),
          branch,
          model: modelFromEvent,
          timestampMs,
          inputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          reasoningTokens,
          granularity: 'turn',
          dedupKey: `codex:${fallbackSessionId}:${ordinal}`
        })
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  if (malformedLines > 0) {
    warnings.push(
      `Skipped ${malformedLines} malformed JSONL line(s) in ${path.basename(options.filePath)}`
    )
  }

  return { records, sessionId, warnings }
}

export const codexAdapter: UsageAdapter = {
  provider: 'codex',
  label: 'Codex',

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const allRecords: UsageRecord[] = []
    const cachedBuckets: AggregatedBucket[] = []
    const updatedCacheEntries: Record<string, CachedFileEntry> = {}
    const activeFileKeys: string[] = []
    const pathHealth: SourcePathHealth[] = []
    const warnings: string[] = []
    const seenSessionIds = new Set<string>()
    let fileCount = 0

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

      const files = walkRolloutFiles(src.path)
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
      fileCount += files.length

      for (const filePath of files) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(filePath)
        } catch {
          continue
        }

        const cacheKey = `codex::${filePath}`
        activeFileKeys.push(cacheKey)
        const cached = ctx.cache[cacheKey]
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          cachedBuckets.push(...cached.buckets)
          for (const b of cached.buckets) {
            for (const sid of b.sessionIds) seenSessionIds.add(sid)
          }
          for (const w of cached.warnings) {
            if (!warnings.includes(w)) warnings.push(w)
          }
          continue
        }

        try {
          const parsed = await parseCodexRolloutFile({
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
            sessionCount: parsed.records.length > 0 ? 1 : 0,
            buckets: recordsToCompactBuckets(parsed.records),
            warnings: parsed.warnings
          }
        } catch (err) {
          warnings.push(
            `Codex file parse failed (${path.basename(filePath)}): ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }

    return {
      provider: 'codex',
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
