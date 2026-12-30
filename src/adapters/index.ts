import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { normalizePathKey } from '../paths.ts'
import { SqliteBackendUnavailableError, type SqliteReader } from '../sqlite.ts'
import type {
  AggregatedBucket,
  DiscoveredSourcePath,
  LocalProviderId,
  SourcePathHealth,
  TokenCounts,
  UsageOrigin,
  UsageRecord
} from '../types.ts'

export interface CachedFileEntry {
  mtimeMs: number
  size: number
  walMtimeMs?: number
  walSize?: number
  auxFingerprint?: string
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
  hasActiveOpenCodeDb?: boolean
  activeOpenCodeEnvs?: ReadonlySet<string>
}

export interface AdapterScanResult {
  provider: LocalProviderId
  records: UsageRecord[]
  cachedBuckets: AggregatedBucket[]
  updatedCacheEntries: Record<string, CachedFileEntry>
  activeFileKeys: string[]
  failedFileKeys?: string[]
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

export function canonicalizeFilePath(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): string {
  try {
    const real = fs.realpathSync(filePath)
    return normalizePathKey(real, platform)
  } catch {
    return normalizePathKey(path.resolve(filePath), platform)
  }
}

export function fileStatFingerprint(filePath: string): string {
  try {
    const st = fs.statSync(filePath)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return '0:0'
  }
}

export function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null
  return val as Record<string, unknown>
}

export function toNonNegInt(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function parseTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    const asNum = Number(trimmed)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum)
    }
    const ms = Date.parse(trimmed)
    if (!Number.isNaN(ms) && ms > 0) return ms
  }
  return fallback
}

export function parseFirstTimestampMs(
  candidates: readonly unknown[],
  fallback: number
): number {
  for (const candidate of candidates) {
    const parsed = parseTimestampMs(candidate, -1)
    if (parsed > 0) return parsed
  }
  return fallback
}

export function hasAnyTokens(counts: TokenCounts): boolean {
  return (
    counts.inputTokens +
      counts.cacheReadTokens +
      counts.cacheWriteTokens +
      counts.outputTokens +
      counts.reasoningTokens >
    0
  )
}

export function normalizeInclusiveUsage(raw: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens?: number
  assumeInclusiveWhenTotalMissing?: boolean
}): TokenCounts {
  const rawInput = toNonNegInt(raw.inputTokens)
  const rawOutput = toNonNegInt(raw.outputTokens)
  const cacheReadTokens = toNonNegInt(raw.cacheReadTokens)
  const cacheWriteTokens = toNonNegInt(raw.cacheWriteTokens)
  const reasoningTokens = toNonNegInt(raw.reasoningTokens)
  const totalTokens = toNonNegInt(raw.totalTokens)

  const cacheTotal = cacheReadTokens + cacheWriteTokens
  let subtractInputCache = false
  let subtractOutputReasoning = false

  if (totalTokens > 0) {
    if (Math.abs(rawInput + rawOutput - totalTokens) <= 2) {
      // Both input and output are inclusive of their sub-components
      subtractInputCache = cacheTotal > 0 && rawInput >= cacheTotal
      subtractOutputReasoning = reasoningTokens > 0 && rawOutput >= reasoningTokens
    } else if (
      reasoningTokens > 0 &&
      Math.abs(rawInput + rawOutput + reasoningTokens - totalTokens) <= 2
    ) {
      // Input includes cache; output is disjoint from reasoning
      subtractInputCache = cacheTotal > 0 && rawInput >= cacheTotal
    } else if (
      cacheTotal > 0 &&
      Math.abs(rawInput + cacheTotal + rawOutput - totalTokens) <= 2
    ) {
      // Input is disjoint from cache; output includes reasoning
      subtractOutputReasoning = reasoningTokens > 0 && rawOutput >= reasoningTokens
    }
  } else if (raw.assumeInclusiveWhenTotalMissing) {
    subtractInputCache = cacheTotal > 0 && rawInput >= cacheTotal
    subtractOutputReasoning = reasoningTokens > 0 && rawOutput >= reasoningTokens
  }

  return {
    inputTokens: subtractInputCache ? rawInput - cacheTotal : rawInput,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: subtractOutputReasoning ? rawOutput - reasoningTokens : rawOutput,
    reasoningTokens
  }
}

export function getTableColumns(db: SqliteReader, table: string): Set<string> {
  const safeTable = table.replace(/"/g, '""')
  try {
    const rows = db.all<{ name?: unknown }>(`PRAGMA table_info("${safeTable}")`)
    const cols = new Set<string>()
    for (const r of rows) {
      if (typeof r.name === 'string' && r.name) cols.add(r.name)
    }
    return cols
  } catch {
    return new Set()
  }
}

export function buildFileCacheKey(
  provider: LocalProviderId,
  origin: UsageOrigin,
  env: string,
  canonPath: string
): string {
  return `${provider}::${origin}::${env}::${canonPath}`
}

export function walkFiles(
  rootPath: string,
  matchFile: (fileName: string, fullPath: string) => boolean,
  options?: { maxDepth?: number; matchDir?: (dirName: string, fullPath: string, depth: number) => boolean }
): string[] {
  const maxDepth = options?.maxDepth ?? Infinity
  const files: string[] = []
  let rootStat: fs.Stats
  try {
    rootStat = fs.statSync(rootPath)
  } catch {
    return files
  }

  if (rootStat.isFile()) {
    if (matchFile(path.basename(rootPath), rootPath)) {
      files.push(rootPath)
    }
    return files
  }
  if (!rootStat.isDirectory()) return files

  const visitedDirs = new Set<string>()
  const markVisited = (dirPath: string): boolean => {
    let key: string
    try {
      key = fs.realpathSync(dirPath)
    } catch {
      key = path.resolve(dirPath)
    }
    if (visitedDirs.has(key)) return false
    visitedDirs.add(key)
    return true
  }

  if (!markVisited(rootPath)) return files
  const stack: { dir: string; depth: number }[] = [{ dir: rootPath, depth: 0 }]

  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const ent of entries) {
      const full = path.join(current.dir, ent.name)
      let isDir = ent.isDirectory()
      let isFile = ent.isFile()
      if (ent.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(full)
          isDir = targetStat.isDirectory()
          isFile = targetStat.isFile()
        } catch {
          continue
        }
      }
      if (isDir) {
        if (current.depth < maxDepth) {
          if (options?.matchDir && !options.matchDir(ent.name, full, current.depth)) {
            continue
          }
          if (markVisited(full)) {
            stack.push({ dir: full, depth: current.depth + 1 })
          }
        }
      } else if (isFile) {
        if (matchFile(ent.name, full)) {
          files.push(full)
        }
      }
    }
  }
  return files
}

export async function streamJsonl(
  filePath: string,
  onObject: (obj: Record<string, unknown>, lineNumber: number) => void,
  options?: { zstd?: boolean }
): Promise<{ malformedLines: number }> {
  let malformedLines = 0
  let lineNumber = 0
  const fileStream = fs.createReadStream(filePath)
  const inputStream: NodeJS.ReadableStream = options?.zstd
    ? fileStream.pipe(zlib.createZstdDecompress())
    : fileStream

  // Prevent unhandled error events on the underlying file stream when piped through zstd
  let streamErr: unknown = null
  if (options?.zstd) {
    fileStream.on('error', (err) => {
      streamErr = err
      ;(inputStream as zlib.ZstdDecompress).destroy(err)
    })
  }

  const rl = readline.createInterface({
    input: inputStream,
    crlfDelay: Infinity
  })

  try {
    for await (const rawLine of rl) {
      lineNumber++
      const line = rawLine.trim()
      if (!line) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        malformedLines++
        continue
      }
      const obj = asRecord(parsed)
      if (!obj) {
        malformedLines++
        continue
      }
      onObject(obj, lineNumber)
    }
    if (streamErr) throw streamErr
  } finally {
    rl.close()
    fileStream.destroy()
  }

  return { malformedLines }
}

export interface FileScanCandidate {
  src: DiscoveredSourcePath
  filePath: string
  canonPath: string
  stat: fs.Stats
  walMtimeMs: number
  walSize: number
  auxFingerprint?: string
}

export interface ParsedFileResult {
  records: UsageRecord[]
  sessionIds: Iterable<string>
  warnings: string[]
  auxFingerprint?: string
}

export async function scanSingleFileSources(options: {
  provider: LocalProviderId
  ctx: AdapterScanContext
  discoverFiles: (src: DiscoveredSourcePath) => string[]
  includeWal?: boolean
  getAuxFingerprint?: (src: DiscoveredSourcePath, filePath: string) => string | undefined
  parseFile: (candidate: FileScanCandidate) => Promise<ParsedFileResult>
}): Promise<AdapterScanResult> {
  const { provider, ctx, discoverFiles, includeWal = false, getAuxFingerprint, parseFile } = options
  const allRecords: UsageRecord[] = []
  const cachedBuckets: AggregatedBucket[] = []
  const updatedCacheEntries: Record<string, CachedFileEntry> = {}
  const activeFileKeys: string[] = []
  const pathHealth: SourcePathHealth[] = []
  const warnings: string[] = []
  const seenCanon = new Set<string>()
  const seenSessions = new Set<string>()
  let fileCount = 0
  let sqliteUnavailable = false

  for (const src of ctx.sources) {
    const files = src.exists ? discoverFiles(src) : []
    pathHealth.push({
      id: src.id,
      path: src.path,
      label: src.label,
      env: src.env,
      origin: src.origin,
      exists: src.exists,
      custom: src.custom,
      fileCount: files.length
    })

    for (const filePath of files) {
      const canonPath = canonicalizeFilePath(filePath, ctx.platform as NodeJS.Platform)
      if (seenCanon.has(canonPath)) continue
      seenCanon.add(canonPath)

      let stat: fs.Stats
      try {
        stat = fs.statSync(filePath)
      } catch {
        continue
      }
      fileCount++

      const { walMtimeMs, walSize } = includeWal
        ? readWalStats(filePath)
        : { walMtimeMs: 0, walSize: 0 }
      const auxFingerprint = getAuxFingerprint ? getAuxFingerprint(src, filePath) : undefined
      const cacheKey = buildFileCacheKey(provider, src.origin, src.env, canonPath)
      activeFileKeys.push(cacheKey)

      const cached = ctx.cache[cacheKey]
      const cacheHit =
        Boolean(cached) &&
        cached!.mtimeMs === stat.mtimeMs &&
        cached!.size === stat.size &&
        (cached!.walMtimeMs ?? 0) === walMtimeMs &&
        (cached!.walSize ?? 0) === walSize &&
        (auxFingerprint === undefined || (cached!.auxFingerprint ?? '') === auxFingerprint)

      if (cacheHit) {
        cachedBuckets.push(...cached!.buckets)
        for (const b of cached!.buckets) {
          for (const sid of b.sessionIds) {
            seenSessions.add(sid)
          }
        }
        for (const w of cached!.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        continue
      }

      if (includeWal && sqliteUnavailable) continue

      try {
        const parsed = await parseFile({
          src,
          filePath,
          canonPath,
          stat,
          walMtimeMs,
          walSize,
          auxFingerprint
        })
        allRecords.push(...parsed.records)
        const fileSessions = new Set<string>()
        for (const sid of parsed.sessionIds) {
          fileSessions.add(sid)
          seenSessions.add(sid)
        }
        for (const w of parsed.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        const entryAux = parsed.auxFingerprint ?? auxFingerprint
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          ...(includeWal ? { walMtimeMs, walSize } : {}),
          ...(entryAux !== undefined ? { auxFingerprint: entryAux } : {}),
          sessionCount: fileSessions.size,
          buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
          warnings: parsed.warnings
        }
      } catch (err) {
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
          continue
        }
        warnings.push(
          `${provider} parse failed (${path.basename(filePath)}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  return {
    provider,
    records: allRecords,
    cachedBuckets,
    updatedCacheEntries,
    activeFileKeys,
    pathHealth,
    fileCount,
    sessionCount: seenSessions.size,
    warnings
  }
}

export function readWalStats(dbPath: string): { walMtimeMs: number; walSize: number } {
  try {
    const walStat = fs.statSync(`${dbPath}-wal`)
    return { walMtimeMs: walStat.mtimeMs, walSize: walStat.size }
  } catch {
    return { walMtimeMs: 0, walSize: 0 }
  }
}

export function resolveSqliteDbPath(sourcePath: string, defaultDbFileName: string): string | null {
  try {
    const st = fs.statSync(sourcePath)
    if (st.isFile()) {
      const lower = sourcePath.toLowerCase()
      return lower.endsWith('.db') || lower.endsWith('.sqlite') || lower.endsWith('.sqlite3')
        ? sourcePath
        : null
    }
    if (st.isDirectory()) {
      const candidate = path.join(sourcePath, defaultDbFileName)
      return fs.existsSync(candidate) ? candidate : null
    }
  } catch {
    // Source missing or inaccessible
  }
  return null
}

export function nonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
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

export function recordsToCompactBuckets(
  records: UsageRecord[],
  options?: { splitBySession?: boolean }
): AggregatedBucket[] {
  const splitBySession = options?.splitBySession ?? true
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
    const keyParts = [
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
    ]
    if (splitBySession) {
      keyParts.push(r.sessionId)
    }
    const key = keyParts.join('|')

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
        ...(r.workspacePath ? { workspacePath: r.workspacePath } : {}),
        ...(r.branch ? { branch: r.branch } : {}),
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
