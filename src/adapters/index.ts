import path from 'node:path'
import type {
  AggregatedBucket,
  DiscoveredSourcePath,
  LocalProviderId,
  SourcePathHealth,
  UsageRecord
} from '../types.ts'

export interface CachedFileEntry {
  mtimeMs: number
  size: number
  walMtimeMs?: number
  walSize?: number
  sessionCount: number
  buckets: AggregatedBucket[]
  warnings: string[]
}

export type FileScanCache = Record<string, CachedFileEntry>

export interface AdapterScanContext {
  machineId: string
  platform: string
  sources: DiscoveredSourcePath[]
  cache: FileScanCache
}

export interface AdapterScanResult {
  provider: LocalProviderId
  records: UsageRecord[]
  cachedBuckets: AggregatedBucket[]
  updatedCacheEntries: Record<string, CachedFileEntry>
  activeFileKeys: string[]
  pathHealth: SourcePathHealth[]
  fileCount: number
  sessionCount: number
  warnings: string[]
}

export interface UsageAdapter {
  readonly provider: LocalProviderId
  readonly label: string
  scan(ctx: AdapterScanContext): Promise<AdapterScanResult>
}

export function toUtcDayHour(timestampMs: number): { day: string; hour: number } {
  const d = new Date(timestampMs)
  if (Number.isNaN(d.getTime())) {
    const now = new Date()
    return {
      day: now.toISOString().slice(0, 10),
      hour: now.getUTCHours()
    }
  }
  return {
    day: d.toISOString().slice(0, 10),
    hour: d.getUTCHours()
  }
}

export function inferProjectNameFromPath(workspacePath?: string): string {
  if (!workspacePath) return 'Unassigned'
  const cleaned = workspacePath.replace(/[\\/]+$/, '')
  if (!cleaned) return 'Unassigned'
  const base = path.basename(cleaned.replace(/\\/g, '/'))
  return base || 'Unassigned'
}

export function recordsToCompactBuckets(records: UsageRecord[]): AggregatedBucket[] {
  const deduped = new Map<string, UsageRecord>()
  for (const r of records) {
    deduped.set(r.dedupKey, r)
  }

  const map = new Map<string, AggregatedBucket>()
  for (const r of deduped.values()) {
    const { day, hour } = toUtcDayHour(r.timestampMs)
    const isSubagent = Boolean(r.parentSessionId)
    const projectName = r.projectName || inferProjectNameFromPath(r.workspacePath)
    const granularity = r.granularity ?? 'turn'
    const key = [
      day,
      hour,
      r.provider,
      r.model,
      r.origin,
      r.env,
      isSubagent ? '1' : '0',
      projectName,
      r.branch ?? '',
      granularity
    ].join('|')

    let bucket = map.get(key)
    if (!bucket) {
      bucket = {
        day,
        hour,
        provider: r.provider,
        model: r.model,
        origin: r.origin,
        env: r.env,
        isSubagent,
        projectName,
        workspacePath: r.workspacePath,
        branch: r.branch,
        granularity,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        turns: 0,
        sessionIds: [],
        firstTimestampMs: r.timestampMs,
        lastTimestampMs: r.timestampMs
      }
      map.set(key, bucket)
    }

    bucket.inputTokens += r.inputTokens
    bucket.cacheReadTokens += r.cacheReadTokens
    bucket.cacheWriteTokens += r.cacheWriteTokens
    bucket.outputTokens += r.outputTokens
    bucket.reasoningTokens += r.reasoningTokens
    bucket.turns += 1
    if (!bucket.sessionIds.includes(r.sessionId)) {
      bucket.sessionIds.push(r.sessionId)
    }
    if (r.timestampMs < bucket.firstTimestampMs) bucket.firstTimestampMs = r.timestampMs
    if (r.timestampMs > bucket.lastTimestampMs) bucket.lastTimestampMs = r.timestampMs
  }

  return [...map.values()]
}
