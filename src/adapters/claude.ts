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
  canonicalizeFilePath,
  inferProjectNameFromPath,
  recordsToCompactBuckets
} from './index.ts'

function walkClaudeJsonlFiles(rootDir: string): string[] {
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
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        results.push(full)
      }
    }
  }
  return results
}

function toNonNegInt(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function parseTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    if (!Number.isNaN(ms)) return ms
  }
  return fallback
}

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

      if (obj.type !== 'assistant') continue
      const msg = (obj.message && typeof obj.message === 'object'
        ? obj.message
        : null) as Record<string, unknown> | null
      if (!msg) continue

      const usage = (msg.usage && typeof msg.usage === 'object'
        ? msg.usage
        : null) as Record<string, unknown> | null
      if (!usage) continue

      const inputTokens = toNonNegInt(usage.input_tokens)
      const cacheReadTokens = toNonNegInt(usage.cache_read_input_tokens)
      const cacheWriteTokens = toNonNegInt(usage.cache_creation_input_tokens)
      const rawOutput = toNonNegInt(usage.output_tokens)
      const outputDetails = (usage.output_tokens_details &&
      typeof usage.output_tokens_details === 'object'
        ? usage.output_tokens_details
        : null) as Record<string, unknown> | null
      const reasoningTokens = outputDetails
        ? toNonNegInt(outputDetails.thinking_tokens)
        : 0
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

      const sessionId =
        (typeof obj.sessionId === 'string' && obj.sessionId.trim()) ||
        (typeof obj.session_id === 'string' && obj.session_id.trim()) ||
        fallbackSessionId
      sessionIdSet.add(sessionId)

      const messageOrRequestId =
        (typeof msg.id === 'string' && msg.id.trim()) ||
        (typeof obj.requestId === 'string' && obj.requestId.trim()) ||
        (typeof obj.uuid === 'string' && obj.uuid.trim()) ||
        `ord-${++fallbackOrdinal}`

      const dedupKey = `claude:${sessionId}:${messageOrRequestId}`
      const workspacePath =
        typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : undefined
      const branch =
        typeof obj.gitBranch === 'string' && obj.gitBranch.trim()
          ? obj.gitBranch.trim()
          : undefined
      const model =
        typeof msg.model === 'string' && msg.model.trim()
          ? msg.model.trim()
          : 'claude-unknown'
      const timestampMs = parseTimestampMs(obj.timestamp, options.fallbackTimestampMs)
      const isSidechain = obj.isSidechain === true
      const parentSessionId = isSidechain
        ? (typeof obj.parentUuid === 'string' && obj.parentUuid.trim()) || sessionId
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
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens,
        granularity: 'turn',
        dedupKey
      }

      const existing = deduped.get(dedupKey)
      if (!existing || rawOutput >= existing.rawOutput) {
        deduped.set(dedupKey, { record, rawOutput })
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

  return {
    records: [...deduped.values()].map((entry) => entry.record),
    sessionIds: [...sessionIdSet],
    warnings
  }
}

export const claudeAdapter: UsageAdapter = {
  provider: 'claude',
  label: 'Claude Code',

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

      const files = walkClaudeJsonlFiles(src.path)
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

      const cacheKey = `claude::${canon}`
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
        const parsed = await parseClaudeJsonlFile({
          filePath,
          origin: src.origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          fallbackTimestampMs: stat.mtimeMs
        })
        allRecords.push(...parsed.records)
        for (const sid of parsed.sessionIds) seenSessionIds.add(sid)
        for (const w of parsed.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          sessionCount: parsed.sessionIds.length,
          buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
          warnings: parsed.warnings
        }
      } catch (err) {
        warnings.push(
          `Claude JSONL parse failed (${path.basename(filePath)}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return {
      provider: 'claude',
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
