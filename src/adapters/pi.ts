import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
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
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  recordsToCompactBuckets,
  toNonNegInt
} from './index.ts'

function walkPiJsonlFiles(rootPath: string): string[] {
  try {
    const st = fs.statSync(rootPath)
    if (st.isFile()) {
      return rootPath.toLowerCase().endsWith('.jsonl') ? [rootPath] : []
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
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) {
        results.push(full)
      }
    }
  }
  return results
}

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
  let malformedLines = 0

  const stream = fs.createReadStream(options.filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const line of rl) {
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

      if (obj.type === 'session') {
        sessionId = nonEmptyString(obj.id) ?? sessionId
        workspacePath = nonEmptyString(obj.cwd) ?? workspacePath
        parentSessionId =
          nonEmptyString(obj.parentSession) ??
          nonEmptyString(obj.parentSessionId) ??
          parentSessionId
        continue
      }

      if (obj.type === 'model_change') {
        currentModel = nonEmptyString(obj.modelId) ?? nonEmptyString(obj.model) ?? currentModel
        continue
      }

      if (obj.type !== 'message') continue
      const msg = asRecord(obj.message)
      if (!msg || msg.role !== 'assistant') continue
      const usage = asRecord(msg.usage)
      if (!usage) continue

      const rawInput = toNonNegInt(usage.input ?? usage.inputTokens)
      const outputTokens = toNonNegInt(usage.output ?? usage.outputTokens)
      const cacheReadTokens = toNonNegInt(usage.cacheRead ?? usage.cacheReadTokens)
      const cacheWriteTokens = toNonNegInt(usage.cacheWrite ?? usage.cacheWriteTokens)
      const reasoningTokens = toNonNegInt(usage.reasoning ?? usage.reasoningTokens)

      if (
        rawInput + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens ===
        0
      ) {
        continue
      }

      const rawTotal = typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined
      const inputTokens =
        rawTotal !== undefined &&
        rawInput + outputTokens === rawTotal &&
        cacheReadTokens > 0 &&
        rawInput >= cacheReadTokens
          ? rawInput - cacheReadTokens
          : rawInput

      const model = nonEmptyString(msg.model) ?? currentModel ?? 'pi-unknown'
      const timestampMs = parseTimestampMs(
        msg.timestamp ?? obj.timestamp,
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
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens,
        granularity: 'turn',
        dedupKey
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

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

      const files = walkPiJsonlFiles(src.path)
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

      const cacheKey = `pi::${canon}`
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
        const parsed = await parsePiSessionFile({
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
          buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
          warnings: parsed.warnings
        }
      } catch (err) {
        warnings.push(
          `Pi JSONL parse failed (${path.basename(filePath)}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return {
      provider: 'pi',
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
