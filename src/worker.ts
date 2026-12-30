import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import os from 'node:os'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { FileScanCache } from './adapters/index.ts'
import {
  type EphemeralSessionArchive,
  MAX_EPHEMERAL_ARCHIVE_ENTRIES,
  type MachineBucketsInput,
  PLUGIN_VERSION,
  buildDashboardSnapshot,
  buildExportData,
  buildPeerUsageResponse,
  formatCostUsd,
  formatSummaryText,
  formatTokensCompact,
  isEphemeralAntigravityCacheKey,
  runLocalScan,
  sanitizeEphemeralArchive
} from './aggregator.ts'
import { toStrictJson } from './json.ts'
import {
  type CachedPeerSnapshot,
  DEFAULT_PEER_PULL_TIMEOUT_MS,
  DEFAULT_PEER_TEST_TIMEOUT_MS,
  type PeerStorageAdapter,
  discoverPairedOrcaPeers,
  extractPeerUrlMatchKeys,
  filterUnaddedDiscoveredPeers,
  isValidHttpBaseUrl,
  normalizePeerBaseUrl,
  pullRemotePeers,
  testPeerConnection,
  validateRemoteBucketWithReason
} from './peer-client.ts'
import { PeerHttpServer } from './peer-server.ts'
import { cloneDefaultPricing, sanitizePricingTable } from './pricing.ts'
import { LOCAL_PROVIDER_SPECS, type LocalProviderSpec, isLocalProviderId } from './providers.ts'
import './protocol.ts'
import type {
  AggregatedBucket,
  CustomSourcePath,
  DashboardQuery,
  DashboardSnapshot,
  LocalProviderId,
  MachineSummary,
  PeerStatus,
  PluginSettingsState,
  PricingTable,
  ProviderId,
  RemotePeerConfig,
  SourceStatus
} from './types.ts'

const STORAGE_KEYS = {
  machineId: 'machineId',
  fileCacheMeta: 'fileScanCacheMeta:v2',
  fileCacheChunkPrefix: 'fileScanCacheChunk:v2:',
  ephemeralArchiveMeta: 'ephemeralArchiveMeta:v1',
  ephemeralArchiveChunkPrefix: 'ephemeralArchiveChunk:v1:',
  pricing: 'pricingTable:v1',
  peerCacheMetaPrefix: 'peerCacheMeta:v2:',
  peerCacheChunkPrefix: 'peerCacheChunk:v2:'
} as const

const SECRET_KEYS = {
  peerAuthToken: 'peerAuthToken'
} as const

const STATUS_BAR_ID = 'token-usage-today'
const MAX_CACHE_CHUNK_BYTES = 120_000

interface WorkerRuntime {
  orca: OrcaWorkerApi
  abortController: AbortController
  disposables: Disposable[]
  peerServer: PeerHttpServer
  refreshTimer: ReturnType<typeof setInterval> | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  refreshLoopPromise: Promise<void> | null
  pendingRefresh: { forceFull: boolean } | null
  scanGeneration: number
  selfSettingsWrites: number
  machineId: string
  settings: PluginSettingsState
  pricing: PricingTable
  localBuckets: AggregatedBucket[]
  lastKnownFileCache: FileScanCache
  lastKnownEphemeralArchive: EphemeralSessionArchive
  sources: SourceStatus[]
  peerStatuses: PeerStatus[]
  peerSnapshots: CachedPeerSnapshot[]
  peerPullSeq: Map<string, number>
  nextPeerPullSeq: number
  lastScanAt: number | null
  secretsProtection: 'os-keyring' | 'unavailable'
  disposed: boolean
}

let activeRuntime: WorkerRuntime | null = null

function safeLog(orca: OrcaWorkerApi, message: string): void {
  try {
    orca.log(message)
  } catch {
    // Host may be unavailable during shutdown
  }
}

function safePostUsageUpdated(
  orca: OrcaWorkerApi,
  payload: { lastScanAt: number; todayTokens: number; todayCostUsd: number }
): void {
  try {
    orca.panels.post(
      'usage.updated',
      toStrictJson(payload) as { lastScanAt: number; todayTokens: number; todayCostUsd: number }
    )
  } catch {
    // Host may be unavailable during shutdown
  }
}

function parseJsonArray<T>(raw: unknown, validator: (item: unknown) => T | null): T[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: T[] = []
    for (const item of parsed) {
      const valid = validator(item)
      if (valid) out.push(valid)
    }
    return out
  } catch {
    return []
  }
}

function validateCustomPath(item: unknown): CustomSourcePath | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const o = item as Record<string, unknown>
  const provider = o.provider
  if (!isLocalProviderId(provider)) {
    return null
  }
  if (typeof o.path !== 'string' || !o.path.trim()) return null
  const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim() : undefined
  return {
    id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : crypto.randomUUID(),
    provider,
    path: o.path.trim(),
    ...(label ? { label } : {}),
    enabled: o.enabled !== false
  }
}

function parseDisabledProviders(raw: unknown): LocalProviderId[] {
  const parsed = parseJsonArray(raw, (item) => (isLocalProviderId(item) ? item : null))
  return [...new Set(parsed)]
}

export function validateRemotePeer(item: unknown): RemotePeerConfig | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const o = item as Record<string, unknown>
  if (typeof o.baseUrl !== 'string' || !isValidHttpBaseUrl(o.baseUrl)) return null
  const baseUrl = normalizePeerBaseUrl(o.baseUrl)
  const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim() : baseUrl
  return {
    id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : crypto.randomUUID(),
    name,
    baseUrl,
    enabled: o.enabled !== false
  }
}

function readSettingsFromRecord(raw: Record<string, JsonValue>): PluginSettingsState {
  const bool = (key: string, fallback: boolean): boolean =>
    typeof raw[key] === 'boolean' ? (raw[key] as boolean) : fallback
  const str = (key: string, fallback: string): string =>
    typeof raw[key] === 'string' ? (raw[key] as string) : fallback
  const int = (key: string, fallback: number, min: number, max: number): number => {
    const v = typeof raw[key] === 'number' ? (raw[key] as number) : Number(raw[key])
    if (!Number.isFinite(v)) return fallback
    return Math.max(min, Math.min(max, Math.floor(v)))
  }

  return {
    machineAlias: str('machineAlias', '').trim(),
    enableAntigravity: bool('enableAntigravity', true),
    enableCodex: bool('enableCodex', true),
    enableKimi: bool('enableKimi', true),
    enableClaude: bool('enableClaude', true),
    disabledProviders: parseDisabledProviders(raw.disabledProvidersJson),
    enableWslScan: bool('enableWslScan', false),
    showCostEstimates: bool('showCostEstimates', false),
    showCostInStatusBar: bool('showCostInStatusBar', false),
    refreshIntervalSec: int('refreshIntervalSec', 120, 30, 3600),
    customPaths: parseJsonArray(raw.customPathsJson, validateCustomPath),
    peerServerEnabled: bool('peerServerEnabled', false),
    peerServerHost: str('peerServerHost', '127.0.0.1').trim() || '127.0.0.1',
    peerServerPort: int('peerServerPort', 17831, 1024, 65535),
    remotePeers: parseJsonArray(raw.remotePeersJson, validateRemotePeer)
  }
}

async function loadMachineId(orca: OrcaWorkerApi): Promise<string> {
  try {
    const existing = await orca.storage.get(STORAGE_KEYS.machineId)
    if (typeof existing === 'string' && existing.trim()) {
      return existing.trim()
    }
  } catch {
    // Fall through to generate
  }
  const hostSlug = os
    .hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20)
  const suffix = crypto.randomBytes(4).toString('hex')
  const generated = `${hostSlug || 'machine'}-${suffix}`
  try {
    await orca.storage.set(STORAGE_KEYS.machineId, generated)
  } catch {
    // Ignore storage write failure
  }
  return generated
}

interface ChunkMeta {
  gen: number
  chunks: number
}

function parseChunkMeta(raw: unknown): ChunkMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (
    typeof o.gen !== 'number' ||
    !Number.isInteger(o.gen) ||
    o.gen < 0 ||
    typeof o.chunks !== 'number' ||
    !Number.isInteger(o.chunks) ||
    o.chunks < 0
  ) {
    return null
  }
  return { gen: o.gen, chunks: o.chunks }
}

type ChunkedLoadResult =
  | { status: 'missing' }
  | { status: 'ok'; meta: Record<string, unknown>; chunks: JsonValue[] }
  | {
      status: 'incomplete'
      meta: Record<string, unknown>
      chunks: (JsonValue | null)[]
      failedIndices: number[]
      error: string
    }

async function loadChunkedStorage(
  storage: Pick<OrcaWorkerApi['storage'], 'get'>,
  metaKey: string,
  chunkKeyPrefix: string
): Promise<ChunkedLoadResult> {
  const metaRaw = await storage.get(metaKey)
  if (metaRaw === null || metaRaw === undefined) {
    return { status: 'missing' }
  }
  const meta = parseChunkMeta(metaRaw)
  if (!meta) {
    return {
      status: 'incomplete',
      meta: {},
      chunks: [],
      failedIndices: [],
      error: `Invalid chunk metadata for ${metaKey}`
    }
  }
  const settled = await Promise.allSettled(
    Array.from({ length: meta.chunks }, (_, i) =>
      storage.get(`${chunkKeyPrefix}${meta.gen}:${i}`)
    )
  )
  const chunks: (JsonValue | null)[] = []
  const failedIndices: number[] = []
  let firstError = ''
  for (let i = 0; i < settled.length; i++) {
    const item = settled[i]!
    if (item.status === 'rejected') {
      chunks.push(null)
      failedIndices.push(i)
      if (!firstError) {
        firstError = `chunk ${i} read failed: ${item.reason instanceof Error ? item.reason.message : String(item.reason)}`
      }
    } else if (item.value === null || item.value === undefined) {
      chunks.push(null)
      failedIndices.push(i)
      if (!firstError) {
        firstError = `chunk ${i} is missing`
      }
    } else {
      chunks.push(item.value)
    }
  }
  if (failedIndices.length > 0) {
    return {
      status: 'incomplete',
      meta: metaRaw as Record<string, unknown>,
      chunks,
      failedIndices,
      error: firstError
    }
  }
  return {
    status: 'ok',
    meta: metaRaw as Record<string, unknown>,
    chunks: chunks as JsonValue[]
  }
}

const chunkStorageWriteChains = new Map<string, Promise<void>>()

async function saveChunkedStorage(
  storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set' | 'delete'>,
  metaKey: string,
  chunkKeyPrefix: string,
  chunks: JsonValue[],
  extraMeta: Record<string, unknown> = {}
): Promise<void> {
  const prev = chunkStorageWriteChains.get(metaKey) ?? Promise.resolve()
  const run = prev
    .catch(() => {})
    .then(async () => {
      const prevMetaRaw = await storage.get(metaKey)
      let prevMeta: ChunkMeta | null = null
      if (prevMetaRaw !== null && prevMetaRaw !== undefined) {
        prevMeta = parseChunkMeta(prevMetaRaw)
        if (!prevMeta) {
          throw new Error(`Corrupt chunk metadata for ${metaKey}; refusing unsafe overwrite`)
        }
      }
      const nextGen = (prevMeta?.gen ?? 0) + 1
      const nextChunkKeys = chunks.map((_, i) => `${chunkKeyPrefix}${nextGen}:${i}`)

      // Atomic generation swap: write all new-generation chunks first, then swap metadata pointer,
      // cleaning up any partial nextGen chunks on failure so the previous generation stays intact.
      try {
        const writeResults = await Promise.allSettled(
          chunks.map((chunk, i) => storage.set(nextChunkKeys[i]!, toStrictJson(chunk)))
        )
        const firstFailed = writeResults.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected'
        )
        if (firstFailed) {
          throw firstFailed.reason
        }
        await storage.set(
          metaKey,
          toStrictJson({
            ...extraMeta,
            gen: nextGen,
            chunks: chunks.length
          })
        )
      } catch (err) {
        await Promise.allSettled(
          nextChunkKeys.map((key) => storage.delete(key).catch(() => {}))
        )
        throw err
      }

      if (prevMeta) {
        await Promise.allSettled(
          Array.from({ length: prevMeta.chunks }, (_, i) =>
            storage.delete(`${chunkKeyPrefix}${prevMeta.gen}:${i}`).catch(() => {})
          )
        )
      }
    })
  const tracked = run.then(
    () => undefined,
    () => undefined
  )
  chunkStorageWriteChains.set(metaKey, tracked)
  try {
    await run
  } finally {
    if (chunkStorageWriteChains.get(metaKey) === tracked) {
      chunkStorageWriteChains.delete(metaKey)
    }
  }
}

const SPLIT_ENTRY_VERSION = 2
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

type SplitEntryChunk = {
  __orcaSplitEntry: 2
  key: string
  part: number
  totalParts: number
  checksum: string
  data: string
}

function computeSplitEntryChecksum(key: string, serializedEntryJson: string): string {
  return crypto
    .createHash('sha256')
    .update('orca-token-usage:split-entry:v2\0')
    .update(String(Buffer.byteLength(key, 'utf8')))
    .update(':')
    .update(key)
    .update('\0')
    .update(serializedEntryJson)
    .digest('hex')
}

function parseSplitEntryChunk(chunk: Record<string, unknown>): SplitEntryChunk | null {
  if (
    chunk.__orcaSplitEntry !== SPLIT_ENTRY_VERSION ||
    typeof chunk.key !== 'string' ||
    chunk.key.length === 0 ||
    typeof chunk.part !== 'number' ||
    !Number.isInteger(chunk.part) ||
    typeof chunk.totalParts !== 'number' ||
    !Number.isInteger(chunk.totalParts) ||
    chunk.totalParts <= 0 ||
    chunk.part < 0 ||
    chunk.part >= chunk.totalParts ||
    typeof chunk.checksum !== 'string' ||
    !SHA256_HEX_RE.test(chunk.checksum) ||
    typeof chunk.data !== 'string' ||
    Object.keys(chunk).length !== 6
  ) {
    return null
  }
  return chunk as SplitEntryChunk
}

function sliceStringByJsonBudget(str: string, maxJsonBytes: number): string[] {
  if (maxJsonBytes < 64) {
    throw new Error(`Chunk JSON byte budget too small (${maxJsonBytes})`)
  }
  const slices: string[] = []
  let offset = 0
  const totalLen = str.length

  while (offset < totalLen) {
    const maxChars = Math.min(totalLen - offset, maxJsonBytes)
    let end = Math.min(totalLen, offset + maxChars)
    if (
      end < totalLen &&
      end > offset + 1 &&
      str.charCodeAt(end - 1) >= 0xd800 &&
      str.charCodeAt(end - 1) <= 0xdbff
    ) {
      end--
    }

    if (Buffer.byteLength(JSON.stringify(str.slice(offset, end)), 'utf8') > maxJsonBytes) {
      let lo = 1
      let hi = end - offset
      while (lo < hi) {
        const mid = lo + ((hi - lo + 1) >> 1)
        const bytes = Buffer.byteLength(JSON.stringify(str.slice(offset, offset + mid)), 'utf8')
        if (bytes <= maxJsonBytes) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      end = offset + lo
      if (
        end < totalLen &&
        end > offset + 1 &&
        str.charCodeAt(end - 1) >= 0xd800 &&
        str.charCodeAt(end - 1) <= 0xdbff
      ) {
        end--
      }
    }

    const piece = str.slice(offset, end)
    if (piece.length === 0 || Buffer.byteLength(JSON.stringify(piece), 'utf8') > maxJsonBytes) {
      throw new Error('Failed to slice oversized storage entry within chunk byte budget')
    }
    slices.push(piece)
    offset = end
  }

  return slices.length > 0 ? slices : ['']
}

function packRecordChunks(record: Record<string, unknown>): JsonValue[] {
  const chunks: JsonValue[] = []
  let current: Record<string, JsonValue> = {}
  let currentBytes = 2 // "{}"

  for (const [k, v] of Object.entries(record)) {
    if (FORBIDDEN_RECORD_KEYS.has(k)) continue
    const strictEntry = toStrictJson(v)
    const pairJson = `${JSON.stringify(k)}:${JSON.stringify(strictEntry)}`
    const pairBytes = Buffer.byteLength(pairJson, 'utf8')

    if (2 + pairBytes > MAX_CACHE_CHUNK_BYTES) {
      // Persist oversized single entry across multiple strict-JSON split chunks with sha256 integrity
      const serialized = JSON.stringify(strictEntry)
      const checksum = computeSplitEntryChecksum(k, serialized)
      const overhead = Buffer.byteLength(
        JSON.stringify({
          __orcaSplitEntry: SPLIT_ENTRY_VERSION,
          key: k,
          part: 999_999,
          totalParts: 999_999,
          checksum,
          data: ''
        }),
        'utf8'
      )
      const dataBudget = MAX_CACHE_CHUNK_BYTES - overhead
      if (dataBudget < 1024) {
        throw new Error(`Storage entry key exceeds chunk byte budget: ${k.slice(0, 64)}`)
      }
      const slices = sliceStringByJsonBudget(serialized, dataBudget)
      for (let p = 0; p < slices.length; p++) {
        const splitChunk: SplitEntryChunk = {
          __orcaSplitEntry: SPLIT_ENTRY_VERSION,
          key: k,
          part: p,
          totalParts: slices.length,
          checksum,
          data: slices[p]!
        }
        if (Buffer.byteLength(JSON.stringify(splitChunk), 'utf8') > MAX_CACHE_CHUNK_BYTES) {
          throw new Error(`Split chunk ${p}/${slices.length} exceeded byte budget for key ${k.slice(0, 64)}`)
        }
        chunks.push(splitChunk as unknown as JsonValue)
      }
      continue
    }

    const extraBytes = Object.keys(current).length > 0 ? pairBytes + 1 : pairBytes
    if (currentBytes + extraBytes > MAX_CACHE_CHUNK_BYTES && Object.keys(current).length > 0) {
      chunks.push(current)
      current = {}
      currentBytes = 2
    }
    current[k] = strictEntry
    currentBytes += Object.keys(current).length > 1 ? pairBytes + 1 : pairBytes
  }

  if (Object.keys(current).length > 0) {
    chunks.push(current)
  }

  return chunks
}

function unpackRecordChunks(
  chunks: readonly JsonValue[],
  label: string
): Record<string, unknown> {
  const merged: Record<string, unknown> = Object.create(null)
  const splitGroups = new Map<
    string,
    { totalParts: number; checksum: string; parts: Map<number, string> }
  >()

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      throw new Error(`${label} load incomplete: chunk ${i} is malformed`)
    }
    const rec = chunk as Record<string, unknown>
    if (Object.hasOwn(rec, '__orcaSplitEntry')) {
      const split = parseSplitEntryChunk(rec)
      if (!split) {
        throw new Error(`${label} load incomplete: chunk ${i} has invalid split metadata`)
      }
      if (FORBIDDEN_RECORD_KEYS.has(split.key)) {
        throw new Error(`${label} load incomplete: chunk ${i} has forbidden split key`)
      }
      let group = splitGroups.get(split.key)
      if (!group) {
        group = {
          totalParts: split.totalParts,
          checksum: split.checksum,
          parts: new Map()
        }
        splitGroups.set(split.key, group)
      } else {
        if (group.totalParts !== split.totalParts) {
          throw new Error(
            `${label} load incomplete: inconsistent split totalParts for ${split.key}`
          )
        }
        if (group.checksum !== split.checksum) {
          throw new Error(
            `${label} load incomplete: inconsistent split checksum for ${split.key}`
          )
        }
      }
      if (group.parts.has(split.part)) {
        throw new Error(
          `${label} load incomplete: duplicate split part ${split.part} for ${split.key}`
        )
      }
      group.parts.set(split.part, split.data)
      continue
    }

    for (const [k, v] of Object.entries(rec)) {
      if (FORBIDDEN_RECORD_KEYS.has(k)) continue
      if (Object.hasOwn(merged, k)) {
        throw new Error(`${label} load incomplete: duplicate key ${k}`)
      }
      merged[k] = v
    }
  }

  for (const [key, group] of splitGroups.entries()) {
    if (Object.hasOwn(merged, key)) {
      throw new Error(`${label} load incomplete: duplicate split/normal key ${key}`)
    }
    if (group.parts.size !== group.totalParts) {
      throw new Error(
        `${label} load incomplete: split entry ${key} missing parts (${group.parts.size}/${group.totalParts})`
      )
    }
    const ordered: string[] = new Array(group.totalParts)
    for (let p = 0; p < group.totalParts; p++) {
      const partData = group.parts.get(p)
      if (partData === undefined) {
        throw new Error(`${label} load incomplete: split entry ${key} missing part ${p}`)
      }
      ordered[p] = partData
    }
    const reconstructed = ordered.join('')
    const actualChecksum = computeSplitEntryChecksum(key, reconstructed)
    if (actualChecksum !== group.checksum) {
      throw new Error(`${label} load incomplete: split entry ${key} checksum mismatch`)
    }
    try {
      merged[key] = JSON.parse(reconstructed) as unknown
    } catch (err) {
      throw new Error(
        `${label} load incomplete: split entry ${key} JSON parse failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  return merged
}

function validatePersistedFileCacheEntry(
  key: string,
  raw: unknown
): FileScanCache[string] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`File scan cache load incomplete: entry ${key} is malformed`)
  }
  const o = raw as Record<string, unknown>
  if (typeof o.mtimeMs !== 'number' || !Number.isFinite(o.mtimeMs) || o.mtimeMs < 0) {
    throw new Error(`File scan cache load incomplete: entry ${key} has invalid mtimeMs`)
  }
  if (typeof o.size !== 'number' || !Number.isFinite(o.size) || o.size < 0) {
    throw new Error(`File scan cache load incomplete: entry ${key} has invalid size`)
  }
  if (
    o.walMtimeMs !== undefined &&
    (typeof o.walMtimeMs !== 'number' || !Number.isFinite(o.walMtimeMs) || o.walMtimeMs < 0)
  ) {
    throw new Error(`File scan cache load incomplete: entry ${key} has invalid walMtimeMs`)
  }
  if (
    o.walSize !== undefined &&
    (typeof o.walSize !== 'number' || !Number.isFinite(o.walSize) || o.walSize < 0)
  ) {
    throw new Error(`File scan cache load incomplete: entry ${key} has invalid walSize`)
  }
  if (o.auxFingerprint !== undefined && typeof o.auxFingerprint !== 'string') {
    throw new Error(`File scan cache load incomplete: entry ${key} has invalid auxFingerprint`)
  }
  if (
    typeof o.sessionCount !== 'number' ||
    !Number.isInteger(o.sessionCount) ||
    o.sessionCount < 0
  ) {
    throw new Error(`File scan cache load incomplete: entry ${key} has invalid sessionCount`)
  }
  if (!Array.isArray(o.buckets)) {
    throw new Error(`File scan cache load incomplete: entry ${key} missing buckets array`)
  }
  if (!Array.isArray(o.warnings) || !o.warnings.every((w) => typeof w === 'string')) {
    throw new Error(`File scan cache load incomplete: entry ${key} has invalid warnings array`)
  }

  for (let i = 0; i < o.buckets.length; i++) {
    const rawBucket = o.buckets[i]
    const check = validateRemoteBucketWithReason(rawBucket)
    if (!check.ok) {
      const detail = check.field ? `${check.field} ${check.error}` : check.error
      throw new Error(
        `File scan cache load incomplete: entry ${key} bucket[${i}] is invalid (${detail})`
      )
    }
    const ws = (rawBucket as Record<string, unknown>).workspacePath
    if (ws !== undefined && typeof ws !== 'string') {
      throw new Error(
        `File scan cache load incomplete: entry ${key} bucket[${i}] has invalid workspacePath`
      )
    }
  }

  return raw as FileScanCache[string]
}

function validatePersistedArchiveEntry(sessionId: string, raw: unknown): void {
  if (!sessionId || !sessionId.trim() || FORBIDDEN_RECORD_KEYS.has(sessionId)) {
    throw new Error(`Ephemeral archive load incomplete: invalid session key ${String(sessionId)}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Ephemeral archive load incomplete: entry ${sessionId} is malformed`)
  }
  const o = raw as Record<string, unknown>
  if (typeof o.archivedAt !== 'number' || !Number.isFinite(o.archivedAt) || o.archivedAt <= 0) {
    throw new Error(`Ephemeral archive load incomplete: entry ${sessionId} has invalid archivedAt`)
  }
  if (!Array.isArray(o.buckets) || o.buckets.length === 0) {
    throw new Error(
      `Ephemeral archive load incomplete: entry ${sessionId} missing or empty buckets array`
    )
  }
  for (let i = 0; i < o.buckets.length; i++) {
    const rawBucket = o.buckets[i]
    const check = validateRemoteBucketWithReason(rawBucket)
    if (!check.ok) {
      const detail = check.field ? `${check.field} ${check.error}` : check.error
      throw new Error(
        `Ephemeral archive load incomplete: entry ${sessionId} bucket[${i}] is invalid (${detail})`
      )
    }
    if (check.bucket.provider !== 'antigravity' || check.bucket.sessionIds.length === 0) {
      throw new Error(
        `Ephemeral archive load incomplete: entry ${sessionId} bucket[${i}] is not a valid antigravity session bucket`
      )
    }
    const ws = (rawBucket as Record<string, unknown>).workspacePath
    if (ws !== undefined && typeof ws !== 'string') {
      throw new Error(
        `Ephemeral archive load incomplete: entry ${sessionId} bucket[${i}] has invalid workspacePath`
      )
    }
  }
}

export async function loadFileCache(
  orca: { storage: Pick<OrcaWorkerApi['storage'], 'get'> }
): Promise<FileScanCache> {
  const loaded = await loadChunkedStorage(
    orca.storage,
    STORAGE_KEYS.fileCacheMeta,
    STORAGE_KEYS.fileCacheChunkPrefix
  )
  if (loaded.status === 'missing') return {}
  if (loaded.status === 'incomplete') {
    throw new Error(`File scan cache load incomplete: ${loaded.error}`)
  }

  const rawMerged = unpackRecordChunks(loaded.chunks, 'File scan cache')
  const merged: FileScanCache = {}
  for (const [k, v] of Object.entries(rawMerged)) {
    merged[k] = validatePersistedFileCacheEntry(k, v)
  }
  return merged
}

export async function saveFileCache(
  orca: { storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set' | 'delete'>; log: OrcaWorkerApi['log'] },
  cache: FileScanCache
): Promise<void> {
  try {
    const chunks = packRecordChunks(cache as Record<string, unknown>)
    await saveChunkedStorage(
      orca.storage,
      STORAGE_KEYS.fileCacheMeta,
      STORAGE_KEYS.fileCacheChunkPrefix,
      chunks
    )
  } catch (err) {
    safeLog(
      orca as OrcaWorkerApi,
      `[storage] Failed to persist file cache: ${err instanceof Error ? err.message : String(err)}`
    )
    throw err
  }
}

export async function loadEphemeralArchive(
  orca: { storage: Pick<OrcaWorkerApi['storage'], 'get'> }
): Promise<EphemeralSessionArchive> {
  const loaded = await loadChunkedStorage(
    orca.storage,
    STORAGE_KEYS.ephemeralArchiveMeta,
    STORAGE_KEYS.ephemeralArchiveChunkPrefix
  )
  if (loaded.status === 'missing') return {}
  if (loaded.status === 'incomplete') {
    throw new Error(`Ephemeral archive load incomplete: ${loaded.error}`)
  }

  const merged = unpackRecordChunks(loaded.chunks, 'Ephemeral archive')
  for (const [sessionId, entry] of Object.entries(merged)) {
    validatePersistedArchiveEntry(sessionId, entry)
  }
  // Preserve all persisted entries from staged Phase-1 generations without premature cap eviction on load
  return sanitizeEphemeralArchive(merged, Infinity)
}

export async function saveEphemeralArchive(
  orca: { storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set' | 'delete'>; log: OrcaWorkerApi['log'] },
  archive: EphemeralSessionArchive,
  options: { maxEntries?: number } = {}
): Promise<void> {
  try {
    // Do NOT apply MAX_EPHEMERAL_ARCHIVE_ENTRIES cap unless explicitly requested (Phase 3);
    // Phase 1 staged archives may temporarily hold >2000 entries until fileScanCache commits.
    const clean = sanitizeEphemeralArchive(archive, options.maxEntries ?? Infinity)
    const chunks = packRecordChunks(clean as Record<string, unknown>)
    await saveChunkedStorage(
      orca.storage,
      STORAGE_KEYS.ephemeralArchiveMeta,
      STORAGE_KEYS.ephemeralArchiveChunkPrefix,
      chunks
    )
  } catch (err) {
    safeLog(
      orca as OrcaWorkerApi,
      `[storage] Failed to persist ephemeral archive: ${err instanceof Error ? err.message : String(err)}`
    )
    throw err
  }
}

export function createPeerStorageAdapter(
  orca: Pick<OrcaWorkerApi, 'storage' | 'log'>
): PeerStorageAdapter {
  return {
    async getCached(peerId: string): Promise<CachedPeerSnapshot | null> {
      try {
        const loaded = await loadChunkedStorage(
          orca.storage,
          `${STORAGE_KEYS.peerCacheMetaPrefix}${peerId}`,
          `${STORAGE_KEYS.peerCacheChunkPrefix}${peerId}:`
        )
        if (loaded.status !== 'ok') return null
        const m = loaded.meta
        if (
          typeof m.machineId !== 'string' ||
          typeof m.alias !== 'string' ||
          typeof m.platform !== 'string' ||
          typeof m.lastSyncedAt !== 'number'
        ) {
          return null
        }

        const buckets: AggregatedBucket[] = []
        for (const chunk of loaded.chunks) {
          if (Array.isArray(chunk)) {
            buckets.push(...(chunk as unknown as AggregatedBucket[]))
          }
        }
        return {
          peerId,
          machineId: m.machineId,
          alias: m.alias,
          platform: m.platform,
          lastSyncedAt: m.lastSyncedAt,
          buckets
        }
      } catch {
        return null
      }
    },

    async setCached(peerId: string, snapshot: CachedPeerSnapshot): Promise<void> {
      try {
        const chunks: JsonValue[] = []
        let current: AggregatedBucket[] = []
        let currentBytes = 2

        for (const bucket of snapshot.buckets) {
          const strictBucket = toStrictJson(bucket) as unknown as AggregatedBucket
          const bSize = Buffer.byteLength(JSON.stringify(strictBucket), 'utf8') + 1
          if (currentBytes + bSize > MAX_CACHE_CHUNK_BYTES && current.length > 0) {
            chunks.push(current as unknown as JsonValue)
            current = []
            currentBytes = 2
          }
          current.push(strictBucket)
          currentBytes += bSize
        }
        if (current.length > 0) {
          chunks.push(current as unknown as JsonValue)
        }

        await saveChunkedStorage(
          orca.storage,
          `${STORAGE_KEYS.peerCacheMetaPrefix}${peerId}`,
          `${STORAGE_KEYS.peerCacheChunkPrefix}${peerId}:`,
          chunks,
          {
            machineId: snapshot.machineId,
            alias: snapshot.alias,
            platform: snapshot.platform,
            lastSyncedAt: snapshot.lastSyncedAt
          }
        )
      } catch (err) {
        orca.log(
          `[storage] Failed to persist peer cache for ${peerId}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }
}

function getLocalAlias(rt: WorkerRuntime): string {
  return rt.settings.machineAlias || os.hostname() || 'This Machine'
}

function buildLocalMachineSummary(rt: WorkerRuntime): MachineSummary {
  return {
    machineId: rt.machineId,
    alias: getLocalAlias(rt),
    platform: process.platform,
    isLocal: true,
    status: 'online',
    lastSyncedAt: rt.lastScanAt
  }
}

export function deduplicateRemoteMachineBuckets(options: {
  localMachine: MachineSummary
  localBuckets: AggregatedBucket[]
  peerStatuses: PeerStatus[]
  peerSnapshots: CachedPeerSnapshot[]
}): MachineBucketsInput[] {
  const list: MachineBucketsInput[] = [
    {
      machine: options.localMachine,
      buckets: options.localBuckets
    }
  ]

  const statusByPeerId = new Map(options.peerStatuses.map((s) => [s.id, s]))
  const bestByMachineId = new Map<
    string,
    { entry: MachineBucketsInput; isOnline: boolean; lastSyncedAt: number }
  >()

  for (const snap of options.peerSnapshots) {
    if (snap.machineId === options.localMachine.machineId) continue
    const peerSt = statusByPeerId.get(snap.peerId)
    const isOnline = peerSt?.status === 'online'
    const entry: MachineBucketsInput = {
      machine: {
        machineId: snap.machineId,
        alias: snap.alias || peerSt?.name || snap.machineId,
        platform: snap.platform || 'unknown',
        isLocal: false,
        status: isOnline ? 'online' : 'offline',
        lastSyncedAt: snap.lastSyncedAt
      },
      buckets: snap.buckets
    }

    const existing = bestByMachineId.get(snap.machineId)
    if (!existing) {
      bestByMachineId.set(snap.machineId, {
        entry,
        isOnline,
        lastSyncedAt: snap.lastSyncedAt
      })
    } else if (
      (isOnline && !existing.isOnline) ||
      (isOnline === existing.isOnline && snap.lastSyncedAt > existing.lastSyncedAt)
    ) {
      bestByMachineId.set(snap.machineId, {
        entry,
        isOnline,
        lastSyncedAt: snap.lastSyncedAt
      })
    }
  }

  for (const item of bestByMachineId.values()) {
    list.push(item.entry)
  }
  return list
}

function makeSnapshot(
  rt: WorkerRuntime,
  query?: Partial<DashboardQuery>
): DashboardSnapshot {
  const localMachine = buildLocalMachineSummary(rt)
  return buildDashboardSnapshot({
    query,
    localMachine,
    machineBuckets: deduplicateRemoteMachineBuckets({
      localMachine,
      localBuckets: rt.localBuckets,
      peerStatuses: rt.peerStatuses,
      peerSnapshots: rt.peerSnapshots
    }),
    sources: rt.sources,
    peerServer: rt.peerServer.getStatus(),
    peers: rt.peerStatuses,
    pricing: rt.pricing,
    settings: rt.settings,
    lastScanAt: rt.lastScanAt,
    secretsProtection: rt.secretsProtection,
    isWindows: process.platform === 'win32'
  })
}

async function updateStatusBar(rt: WorkerRuntime): Promise<{ todayTokens: number; todayCostUsd: number }> {
  const todaySnap = makeSnapshot(rt, {
    range: 'today',
    machineId: 'all',
    origin: 'all',
    includeSubagents: true
  })
  const todayTokens = todaySnap.kpis.totalTokens
  const todayCostUsd = todaySnap.kpis.estimatedCostUsd

  const tokenText = formatTokensCompact(todayTokens)
  const showStatusBarCost = rt.settings.showCostEstimates && rt.settings.showCostInStatusBar
  const text = showStatusBarCost
    ? `${tokenText} · ${formatCostUsd(todayCostUsd)}`
    : `${tokenText} tok`

  const todaySummary = showStatusBarCost
    ? `Today: ${todayTokens.toLocaleString('en-US')} tokens (${formatCostUsd(todayCostUsd)})`
    : `Today: ${todayTokens.toLocaleString('en-US')} tokens`

  const tooltip = [
    todaySummary,
    `Cache hit: ${(todaySnap.kpis.cacheHitRate * 100).toFixed(1)}% · ${todaySnap.kpis.totalSessions} session(s)`,
    `Click to view Token Usage summary`
  ]
    .join(' | ')
    .slice(0, 256)

  if (rt.orca.host.has('statusBar.update')) {
    try {
      await rt.orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: text.slice(0, 64),
        icon: 'bar-chart-3',
        tone: todayTokens > 0 ? 'accent' : 'neutral',
        tooltip
      })
    } catch {
      // Non-desktop or unavailable status bar
    }
  }
  return { todayTokens, todayCostUsd }
}

async function readPeerAuthToken(rt: WorkerRuntime): Promise<string | null> {
  try {
    return await rt.orca.secrets.get(SECRET_KEYS.peerAuthToken)
  } catch {
    return null
  }
}

async function runClipboardCommand(
  cmd: string,
  args: string[],
  text: string,
  timeoutMs = 3000
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true
      })
    } catch {
      finish(false)
      return
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore kill error
      }
      finish(false)
    }, timeoutMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }

    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0))

    if (child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(text, 'utf8')
    } else {
      finish(false)
    }
  })
}

export async function writeTextToOsClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  if (!text) return false
  if (platform === 'win32') {
    return runClipboardCommand('clip.exe', [], text)
  }
  if (platform === 'darwin') {
    return runClipboardCommand('pbcopy', [], text)
  }
  const linuxTools: [string, string[]][] = [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']]
  ]
  for (const [cmd, args] of linuxTools) {
    if (await runClipboardCommand(cmd, args, text)) {
      return true
    }
  }
  return false
}

async function syncPeerServer(rt: WorkerRuntime): Promise<void> {
  const token = await readPeerAuthToken(rt)
  await rt.peerServer.reconfigure({
    enabled: rt.settings.peerServerEnabled,
    host: rt.settings.peerServerHost,
    port: rt.settings.peerServerPort,
    token
  })
}

async function pullAndMergeRemotePeers(
  rt: WorkerRuntime,
  peersToPull: RemotePeerConfig[]
): Promise<void> {
  if (rt.disposed) return

  if (rt.settings.remotePeers.length === 0) {
    rt.peerStatuses = []
    rt.peerSnapshots = []
    return
  }

  if (peersToPull.length === 0) return

  const token = await readPeerAuthToken(rt)
  const seqByPeerId = new Map<string, number>()
  for (const peer of peersToPull) {
    const seq = ++rt.nextPeerPullSeq
    rt.peerPullSeq.set(peer.id, seq)
    seqByPeerId.set(peer.id, seq)
  }

  const peerSync = await pullRemotePeers({
    peers: peersToPull,
    token,
    storage: createPeerStorageAdapter(rt.orca),
    timeoutMs: DEFAULT_PEER_PULL_TIMEOUT_MS,
    signal: rt.abortController.signal
  })

  if (rt.disposed) return

  const activeIds = new Set(rt.settings.remotePeers.map((p) => p.id))
  const freshStatusById = new Map<string, PeerStatus>()
  for (const st of peerSync.statuses) {
    if (activeIds.has(st.id) && rt.peerPullSeq.get(st.id) === seqByPeerId.get(st.id)) {
      freshStatusById.set(st.id, st)
    }
  }

  const freshSnapshotById = new Map<string, CachedPeerSnapshot>()
  for (const snap of peerSync.snapshots) {
    if (
      activeIds.has(snap.peerId) &&
      rt.peerPullSeq.get(snap.peerId) === seqByPeerId.get(snap.peerId)
    ) {
      freshSnapshotById.set(snap.peerId, snap)
    }
  }

  const existingStatusById = new Map(rt.peerStatuses.map((s) => [s.id, s]))
  const nextStatuses: PeerStatus[] = []
  for (const cfg of rt.settings.remotePeers) {
    const fresh = freshStatusById.get(cfg.id)
    if (fresh) {
      nextStatuses.push(fresh)
    } else {
      const existing = existingStatusById.get(cfg.id)
      if (existing) nextStatuses.push(existing)
    }
  }
  rt.peerStatuses = nextStatuses

  const committedPeerIds = new Set(freshStatusById.keys())
  const nextSnapshots = rt.peerSnapshots.filter(
    (s) => activeIds.has(s.peerId) && !committedPeerIds.has(s.peerId)
  )
  for (const snap of freshSnapshotById.values()) {
    nextSnapshots.push(snap)
  }
  rt.peerSnapshots = nextSnapshots
}

async function refreshRemotePeersOnly(
  rt: WorkerRuntime,
  options: { targetPeerIds?: ReadonlySet<string> } = {}
): Promise<PeerStatus[]> {
  if (rt.disposed) return rt.peerStatuses

  const configured = rt.settings.remotePeers
  if (configured.length === 0) {
    rt.peerStatuses = []
    rt.peerSnapshots = []
    await updateStatusBar(rt)
    return rt.peerStatuses
  }

  const peersToPull = options.targetPeerIds
    ? configured.filter((p) => options.targetPeerIds!.has(p.id))
    : configured

  if (peersToPull.length === 0) {
    return rt.peerStatuses
  }

  await pullAndMergeRemotePeers(rt, peersToPull)
  if (rt.disposed) return rt.peerStatuses

  const { todayTokens, todayCostUsd } = await updateStatusBar(rt)
  safePostUsageUpdated(rt.orca, {
    lastScanAt: rt.lastScanAt ?? Date.now(),
    todayTokens,
    todayCostUsd
  })
  return rt.peerStatuses
}

function findMatchingConfiguredPeers(
  configured: readonly RemotePeerConfig[],
  baseUrl: string,
  peerId?: string
): RemotePeerConfig[] {
  const targetKeys = extractPeerUrlMatchKeys(baseUrl)
  const matched: RemotePeerConfig[] = []
  for (const peer of configured) {
    if (peerId && peer.id === peerId) {
      matched.push(peer)
      continue
    }
    const keys = extractPeerUrlMatchKeys(peer.baseUrl)
    if (
      (targetKeys.normalizedBaseUrl !== '' &&
        keys.normalizedBaseUrl === targetKeys.normalizedBaseUrl) ||
      (targetKeys.hostPort !== null && keys.hostPort === targetKeys.hostPort)
    ) {
      matched.push(peer)
    }
  }
  return matched
}

async function executeSingleRefresh(rt: WorkerRuntime, forceFull: boolean): Promise<void> {
  if (rt.disposed) return
  const runGeneration = rt.scanGeneration
  const settingsSnapshot = rt.settings

  try {
    const storageWarnings: string[] = []
    let fileCacheLoadOk = true
    let existingCache: FileScanCache = {}
    try {
      existingCache = await loadFileCache(rt.orca)
      rt.lastKnownFileCache = existingCache
    } catch (err) {
      fileCacheLoadOk = false
      existingCache = rt.lastKnownFileCache
      const msg = `File scan cache load incomplete (refusing destructive overwrite): ${err instanceof Error ? err.message : String(err)}`
      storageWarnings.push(msg)
      safeLog(rt.orca, `[storage] ${msg}`)
    }

    let archiveLoadOk = true
    let existingArchive: EphemeralSessionArchive = {}
    try {
      existingArchive = await loadEphemeralArchive(rt.orca)
      rt.lastKnownEphemeralArchive = existingArchive
    } catch (err) {
      archiveLoadOk = false
      existingArchive = rt.lastKnownEphemeralArchive
      const msg = `Ephemeral archive load incomplete (refusing destructive overwrite): ${err instanceof Error ? err.message : String(err)}`
      storageWarnings.push(msg)
      safeLog(rt.orca, `[storage] ${msg}`)
    }

    const localRes = await runLocalScan({
      machineId: rt.machineId,
      platform: process.platform,
      settings: settingsSnapshot,
      cache: forceFull ? {} : existingCache,
      previousCacheForArchive: forceFull ? existingCache : undefined,
      ephemeralArchive: existingArchive,
      orca: rt.orca
    })
    if (rt.disposed || runGeneration !== rt.scanGeneration) {
      return
    }

    // Crash-consistent 3-phase commit ordering:
    // Phase 1: Durably commit archive ADDITIONS/PROMOTIONS FIRST (retaining any superseded entries).
    let additionsCommitted = archiveLoadOk
    if (localRes.ephemeralArchiveAdditionsChanged) {
      if (!archiveLoadOk) {
        additionsCommitted = false
        safeLog(
          rt.orca,
          '[storage] Skipped ephemeral archive save after incomplete load; preserving vanished session cache entries.'
        )
      } else {
        try {
          await saveEphemeralArchive(rt.orca, localRes.preDeleteEphemeralArchive, {
            maxEntries: Infinity
          })
          rt.lastKnownEphemeralArchive = localRes.preDeleteEphemeralArchive
        } catch (err) {
          additionsCommitted = false
          const msg = `Ephemeral archive write failed (preserving vanished session cache entries): ${err instanceof Error ? err.message : String(err)}`
          storageWarnings.push(msg)
          safeLog(rt.orca, `[storage] ${msg}`)
        }
      }
    }

    // Phase 2: Commit fileScanCache (ONLY if initial cache load was complete) and propagate write errors.
    let fileCacheCommitted = false
    if (!fileCacheLoadOk) {
      safeLog(
        rt.orca,
        '[storage] Skipped file scan cache save after incomplete load to prevent destructive truncation.'
      )
    } else {
      let cacheToSave = localRes.updatedCache
      if (!additionsCommitted) {
        cacheToSave = { ...localRes.updatedCache }
        for (const [key, entry] of Object.entries(existingCache)) {
          if (isEphemeralAntigravityCacheKey(key) && !(key in cacheToSave)) {
            cacheToSave[key] = entry
          }
        }
      }
      try {
        await saveFileCache(rt.orca, cacheToSave)
        rt.lastKnownFileCache = cacheToSave
        fileCacheCommitted = true
      } catch (err) {
        fileCacheCommitted = false
        const msg = `File scan cache write failed (preserving archived sessions): ${err instanceof Error ? err.message : String(err)}`
        storageWarnings.push(msg)
        safeLog(rt.orca, `[storage] ${msg}`)
      }
    }

    // Phase 3: ONLY after fileScanCache succeeds (and archive load/additions succeeded),
    // commit archive DELETIONS/EVICTIONS for entries superseded by the persisted live scan.
    if (
      fileCacheCommitted &&
      archiveLoadOk &&
      additionsCommitted &&
      localRes.ephemeralArchiveDeletionsPending
    ) {
      try {
        await saveEphemeralArchive(rt.orca, localRes.updatedEphemeralArchive, {
          maxEntries: MAX_EPHEMERAL_ARCHIVE_ENTRIES
        })
        rt.lastKnownEphemeralArchive = localRes.updatedEphemeralArchive
      } catch (err) {
        const msg = `Ephemeral archive cleanup failed (superseded entries remain safely deduplicated): ${err instanceof Error ? err.message : String(err)}`
        storageWarnings.push(msg)
        safeLog(rt.orca, `[storage] ${msg}`)
      }
    }

    if (storageWarnings.length > 0) {
      const agSource = localRes.sources.find((s) => s.provider === 'antigravity')
      if (agSource) {
        for (const w of storageWarnings) {
          if (!agSource.warnings.includes(w)) {
            agSource.warnings.push(w)
          }
        }
      }
    }

    rt.localBuckets = localRes.buckets
    rt.sources = localRes.sources
    rt.lastScanAt = localRes.lastScanAt

    if (settingsSnapshot.remotePeers.length > 0) {
      await pullAndMergeRemotePeers(rt, settingsSnapshot.remotePeers)
      if (rt.disposed || runGeneration !== rt.scanGeneration) {
        return
      }
    } else {
      rt.peerStatuses = []
      rt.peerSnapshots = []
    }

    if (rt.disposed || runGeneration !== rt.scanGeneration) return
    const { todayTokens, todayCostUsd } = await updateStatusBar(rt)
    safePostUsageUpdated(rt.orca, {
      lastScanAt: rt.lastScanAt ?? Date.now(),
      todayTokens,
      todayCostUsd
    })
  } catch (err) {
    if (!rt.disposed) {
      safeLog(
        rt.orca,
        `[refresh] Scan failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }
}

/**
 * Serialized coalesced refresh queue: guarantees settings/source/peer edits made during an
 * active scan are never dropped and stale scans never overwrite newer state.
 */
async function performRefresh(rt: WorkerRuntime, forceFull = false): Promise<void> {
  if (rt.disposed) return

  if (rt.pendingRefresh) {
    rt.pendingRefresh.forceFull = rt.pendingRefresh.forceFull || forceFull
  } else {
    rt.pendingRefresh = { forceFull }
  }

  if (!rt.refreshLoopPromise) {
    rt.refreshLoopPromise = (async () => {
      try {
        while (!rt.disposed && rt.pendingRefresh) {
          const next = rt.pendingRefresh
          rt.pendingRefresh = null
          await executeSingleRefresh(rt, next.forceFull)
        }
      } finally {
        rt.refreshLoopPromise = null
      }
    })()
  }

  await rt.refreshLoopPromise
}

async function writeOwnSettings(
  rt: WorkerRuntime,
  writer: () => Promise<void>,
  options: { invalidateScan?: boolean } = {}
): Promise<void> {
  const invalidateScan = options.invalidateScan ?? true
  rt.selfSettingsWrites++
  try {
    await writer()
    const raw = await rt.orca.settings.get()
    rt.settings = readSettingsFromRecord(raw)
    if (invalidateScan) {
      rt.scanGeneration++
    }
  } finally {
    // Allow synchronous/microtask onDidChange notifications triggered by our own set() to see the guard
    await Promise.resolve()
    rt.selfSettingsWrites = Math.max(0, rt.selfSettingsWrites - 1)
  }
}

function scheduleDebouncedRefresh(rt: WorkerRuntime, delayMs = 1500): void {
  if (rt.disposed) return
  if (rt.debounceTimer) clearTimeout(rt.debounceTimer)
  rt.debounceTimer = setTimeout(() => {
    rt.debounceTimer = null
    void performRefresh(rt, false)
  }, delayMs)
  if (typeof rt.debounceTimer.unref === 'function') {
    rt.debounceTimer.unref()
  }
}

function resetPeriodicTimer(rt: WorkerRuntime): void {
  if (rt.refreshTimer) {
    clearInterval(rt.refreshTimer)
    rt.refreshTimer = null
  }
  const intervalMs = Math.max(30_000, rt.settings.refreshIntervalSec * 1000)
  rt.refreshTimer = setInterval(() => {
    void performRefresh(rt, false)
  }, intervalMs)
  if (typeof rt.refreshTimer.unref === 'function') {
    rt.refreshTimer.unref()
  }
}

function registerHandlers(rt: WorkerRuntime): void {
  const { orca } = rt

  const handleStrict: typeof orca.panels.handle = ((
    name: string,
    handler: (input: unknown, ctx: unknown) => unknown
  ) =>
    orca.panels.handle(name as never, (async (input: unknown, ctx: unknown) => {
      const output = await handler(input, ctx)
      return toStrictJson(output)
    }) as never)) as typeof orca.panels.handle

  rt.disposables.push(
    handleStrict('usage.getDashboard', async (input) => {
      if (rt.lastScanAt === null) {
        await performRefresh(rt, false)
      }
      return makeSnapshot(rt, input)
    }),

    handleStrict('usage.refresh', async (input) => {
      await performRefresh(rt, Boolean(input?.forceFull))
      return makeSnapshot(rt, input?.query)
    }),

    handleStrict('usage.export', async (input) => {
      if (rt.lastScanAt === null) {
        await performRefresh(rt, false)
      }
      const snap = makeSnapshot(rt, input.query)
      return buildExportData(snap, input.format)
    }),

    handleStrict('sources.setEnabled', async ({ provider, enabled }) => {
      if (!isLocalProviderId(provider)) {
        throw new Error(`Unsupported provider: ${String(provider)}`)
      }
      const spec: LocalProviderSpec = LOCAL_PROVIDER_SPECS[provider]
      const nextEnabled = Boolean(enabled)
      await writeOwnSettings(rt, async () => {
        if (spec.legacySettingKey) {
          await orca.settings.set(spec.legacySettingKey, nextEnabled)
        } else {
          const disabledSet = new Set<LocalProviderId>(rt.settings.disabledProviders)
          if (nextEnabled) {
            disabledSet.delete(provider)
          } else {
            disabledSet.add(provider)
          }
          await orca.settings.set('disabledProvidersJson', JSON.stringify([...disabledSet]))
        }
      })
      await performRefresh(rt, false)
      return { ok: true as const }
    }),

    handleStrict('sources.setWslEnabled', async ({ enabled }) => {
      await writeOwnSettings(rt, async () => {
        await orca.settings.set('enableWslScan', Boolean(enabled))
      })
      await performRefresh(rt, false)
      return { ok: true as const }
    }),

    handleStrict('sources.saveCustomPaths', async ({ customPaths }) => {
      const sanitized = (Array.isArray(customPaths) ? customPaths : [])
        .map(validateCustomPath)
        .filter((x): x is CustomSourcePath => x !== null)
      await writeOwnSettings(rt, async () => {
        await orca.settings.set('customPathsJson', JSON.stringify(toStrictJson(sanitized)))
      })
      await performRefresh(rt, false)
      return { ok: true as const }
    }),

    handleStrict('display.setShowCost', async ({ enabled }) => {
      const next = Boolean(enabled)
      await writeOwnSettings(
        rt,
        async () => {
          await orca.settings.set('showCostEstimates', next)
          await orca.settings.set('showCostInStatusBar', next)
        },
        { invalidateScan: false }
      )
      await updateStatusBar(rt)
      return {
        ok: true as const,
        showCostEstimates: rt.settings.showCostEstimates,
        showCostInStatusBar: rt.settings.showCostInStatusBar
      }
    }),

    handleStrict('pricing.save', async ({ pricing }) => {
      rt.pricing = sanitizePricingTable(pricing)
      await orca.storage.set(STORAGE_KEYS.pricing, toStrictJson(rt.pricing))
      await updateStatusBar(rt)
      return { ok: true as const, pricing: rt.pricing }
    }),

    handleStrict('pricing.reset', async () => {
      rt.pricing = cloneDefaultPricing()
      await orca.storage.set(STORAGE_KEYS.pricing, toStrictJson(rt.pricing))
      await updateStatusBar(rt)
      return { ok: true as const, pricing: rt.pricing }
    }),

    handleStrict('peer.updateServer', async (input) => {
      await writeOwnSettings(
        rt,
        async () => {
          if (typeof input.machineAlias === 'string') {
            await orca.settings.set('machineAlias', input.machineAlias.trim().slice(0, 64))
          }
          if (typeof input.enabled === 'boolean') {
            await orca.settings.set('peerServerEnabled', input.enabled)
          }
          if (typeof input.host === 'string' && input.host.trim()) {
            await orca.settings.set('peerServerHost', input.host.trim().slice(0, 128))
          }
          if (typeof input.port === 'number' && Number.isFinite(input.port)) {
            const clamped = Math.max(1024, Math.min(65535, Math.floor(input.port)))
            await orca.settings.set('peerServerPort', clamped)
          }
        },
        { invalidateScan: false }
      )
      await syncPeerServer(rt)
      return { ok: true as const, status: rt.peerServer.getStatus() }
    }),

    handleStrict('peer.setToken', async ({ token }) => {
      const cleaned = typeof token === 'string' ? token.trim() : ''
      if (cleaned) {
        await orca.secrets.set(SECRET_KEYS.peerAuthToken, cleaned)
      } else {
        await orca.secrets.delete(SECRET_KEYS.peerAuthToken)
      }
      await syncPeerServer(rt)
      const peers =
        rt.settings.remotePeers.length > 0
          ? await refreshRemotePeersOnly(rt)
          : rt.peerStatuses
      const status = rt.peerServer.getStatus()
      return { ok: true as const, hasToken: status.hasToken, status, peers }
    }),

    handleStrict('peer.generateToken', async () => {
      const token = crypto.randomBytes(24).toString('base64url')
      await orca.secrets.set(SECRET_KEYS.peerAuthToken, token)
      await syncPeerServer(rt)
      const peers =
        rt.settings.remotePeers.length > 0
          ? await refreshRemotePeersOnly(rt)
          : rt.peerStatuses
      return { ok: true as const, token, status: rt.peerServer.getStatus(), peers }
    }),

    handleStrict('peer.copyToken', async () => {
      const token = await readPeerAuthToken(rt)
      if (!token) {
        return { ok: false, error: 'Bearer token is not configured.' }
      }
      const copied = await writeTextToOsClipboard(token)
      return copied
        ? { ok: true }
        : { ok: false, error: 'System clipboard command is unavailable.' }
    }),

    handleStrict('peer.saveRemotes', async ({ peers }) => {
      const sanitized = (Array.isArray(peers) ? peers : [])
        .map(validateRemotePeer)
        .filter((x): x is RemotePeerConfig => x !== null)
      await writeOwnSettings(rt, async () => {
        await orca.settings.set('remotePeersJson', JSON.stringify(toStrictJson(sanitized)))
      })
      await performRefresh(rt, false)
      return { ok: true as const, peers: rt.peerStatuses }
    }),

    handleStrict('peer.testConnection', async ({ baseUrl, peerId }) => {
      const token = await readPeerAuthToken(rt)
      const res = await testPeerConnection({
        baseUrl,
        token,
        timeoutMs: DEFAULT_PEER_TEST_TIMEOUT_MS,
        signal: rt.abortController.signal
      })
      if (res.ok) {
        const matched = findMatchingConfiguredPeers(
          rt.settings.remotePeers,
          baseUrl,
          peerId
        )
        if (matched.length > 0) {
          const updated = await refreshRemotePeersOnly(rt, {
            targetPeerIds: new Set(matched.map((p) => p.id))
          })
          const primaryId = peerId ?? matched[0]!.id
          const peerStatus = updated.find((s) => s.id === primaryId)
          if (peerStatus) {
            return { ...res, peerStatus }
          }
        }
      }
      return res
    }),

    handleStrict('peer.discoverOrca', async () => {
      const discovered = await discoverPairedOrcaPeers(rt.settings.peerServerPort || 17831)
      const { unadded, alreadyAddedCount } = filterUnaddedDiscoveredPeers(
        discovered.peers,
        rt.settings.remotePeers
      )
      return {
        peers: unadded,
        alreadyConfiguredCount: alreadyAddedCount,
        ...(discovered.warning ? { warning: discovered.warning } : {})
      }
    })
  )

  // Commands
  rt.disposables.push(
    orca.commands.register('token-usage.openPanel', async () => {
      if (rt.lastScanAt === null) {
        await performRefresh(rt, false)
      }
      orca.panels.post('panel.focus', { reason: 'command' })
      const todaySnap = makeSnapshot(rt, { range: 'today' })
      return formatSummaryText(todaySnap)
    }),

    orca.commands.register('token-usage.refresh', async () => {
      await performRefresh(rt, false)
      const todaySnap = makeSnapshot(rt, { range: 'today' })
      return rt.settings.showCostEstimates
        ? `Refreshed Token Usage. Today: ${formatTokensCompact(todaySnap.kpis.totalTokens)} tokens (${formatCostUsd(todaySnap.kpis.estimatedCostUsd)}).`
        : `Refreshed Token Usage. Today: ${formatTokensCompact(todaySnap.kpis.totalTokens)} tokens.`
    }),

    orca.commands.register('token-usage.copySummary', async () => {
      if (rt.lastScanAt === null) {
        await performRefresh(rt, false)
      }
      const todaySnap = makeSnapshot(rt, { range: 'today' })
      return formatSummaryText(todaySnap)
    })
  )

  // Event subscription: debounced incremental refresh when any agent finishes
  rt.disposables.push(
    orca.events.on('agent.status.changed', (payload) => {
      if (payload.state === 'done' || payload.mainAgent?.state === 'done') {
        scheduleDebouncedRefresh(rt, 1200)
      }
    })
  )

  // React to external Settings changes made in Orca's Settings UI (skipping redundant refreshes from our own handlers)
  rt.disposables.push(
    orca.settings.onDidChange(() => {
      if (rt.selfSettingsWrites > 0 || rt.disposed) return
      void (async () => {
        try {
          const raw = await orca.settings.get()
          rt.settings = readSettingsFromRecord(raw)
          rt.scanGeneration++
          resetPeriodicTimer(rt)
          await syncPeerServer(rt)
          await updateStatusBar(rt)
          scheduleDebouncedRefresh(rt, 500)
        } catch {
          // Ignore transient settings errors
        }
      })()
    })
  )
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeRuntime) {
    await deactivate()
  }

  const [machineId, rawSettings, rawPricing] = await Promise.all([
    loadMachineId(orca),
    orca.settings.get().catch(() => ({} as Record<string, JsonValue>)),
    orca.storage.get(STORAGE_KEYS.pricing).catch(() => null)
  ])

  let secretsProtection: 'os-keyring' | 'unavailable' = 'os-keyring'
  if (orca.host.has('secrets.protection')) {
    try {
      const prot = await orca.host.call('secrets.protection', {})
      secretsProtection = prot.status
    } catch {
      secretsProtection = 'unavailable'
    }
  }

  const settings = readSettingsFromRecord(rawSettings)
  const pricing = sanitizePricingTable(rawPricing)

  const rt: WorkerRuntime = {
    orca,
    abortController: new AbortController(),
    disposables: [],
    peerServer: null as unknown as PeerHttpServer,
    refreshTimer: null,
    debounceTimer: null,
    refreshLoopPromise: null,
    pendingRefresh: null,
    scanGeneration: 0,
    selfSettingsWrites: 0,
    machineId,
    settings,
    pricing,
    localBuckets: [],
    lastKnownFileCache: {},
    lastKnownEphemeralArchive: {},
    sources: [],
    peerStatuses: [],
    peerSnapshots: [],
    peerPullSeq: new Map(),
    nextPeerPullSeq: 0,
    lastScanAt: null,
    secretsProtection,
    disposed: false
  }

  rt.peerServer = new PeerHttpServer(
    {
      getMeta() {
        const providers: ProviderId[] = rt.sources
          .filter((s) => s.enabled)
          .map((s) => s.provider)
        return {
          machineId: rt.machineId,
          alias: getLocalAlias(rt),
          platform: process.platform,
          version: PLUGIN_VERSION,
          providers,
          lastScanAt: rt.lastScanAt ?? 0
        }
      },
      getUsage(fromMs?: number, toMs?: number) {
        return buildPeerUsageResponse({
          machineId: rt.machineId,
          alias: getLocalAlias(rt),
          platform: process.platform,
          lastScanAt: rt.lastScanAt ?? 0,
          buckets: rt.localBuckets,
          fromMs,
          toMs
        })
      }
    },
    (msg) => safeLog(orca, msg)
  )

  activeRuntime = rt
  registerHandlers(rt)
  await syncPeerServer(rt)
  resetPeriodicTimer(rt)

  // Initial incremental scan on activation
  void performRefresh(rt, false)
}

export async function deactivate(): Promise<void> {
  const rt = activeRuntime
  activeRuntime = null
  if (!rt) return

  rt.disposed = true
  rt.pendingRefresh = null
  rt.abortController.abort()
  if (rt.refreshTimer) {
    clearInterval(rt.refreshTimer)
    rt.refreshTimer = null
  }
  if (rt.debounceTimer) {
    clearTimeout(rt.debounceTimer)
    rt.debounceTimer = null
  }
  for (const d of rt.disposables) {
    try {
      d.dispose()
    } catch {
      // Ignore cleanup errors
    }
  }
  rt.disposables.length = 0
  await rt.peerServer.stop()
}
