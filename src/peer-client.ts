import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isValidRemoteProviderId } from './providers.ts'
import type {
  AggregatedBucket,
  DiscoveredOrcaPeer,
  PeerMetaResponse,
  PeerStatus,
  PeerUsageResponse,
  ProviderId,
  RemotePeerConfig,
  UsageGranularity,
  UsageOrigin
} from './types.ts'

export const MAX_PEER_RESPONSE_BYTES = 8 * 1024 * 1024 // 8 MiB
export const DEFAULT_PEER_PULL_TIMEOUT_MS = 10_000
export const DEFAULT_PEER_TEST_TIMEOUT_MS = 6_000
export const PEER_TOKEN_MISMATCH_ERROR =
  'Unauthorized (401) — Token mismatch. Paste the exact same Shared Bearer Token on both machines.'

const VALID_ORIGINS = new Set<UsageOrigin>(['orca', 'external'])
const VALID_GRANULARITIES = new Set<UsageGranularity>(['turn', 'summary'])
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export interface CachedPeerSnapshot {
  peerId: string
  machineId: string
  alias: string
  platform: string
  lastSyncedAt: number
  buckets: AggregatedBucket[]
}

export interface PeerSyncResult {
  statuses: PeerStatus[]
  snapshots: CachedPeerSnapshot[]
}

export interface PeerStorageAdapter {
  getCached(peerId: string): Promise<CachedPeerSnapshot | null>
  setCached(peerId: string, snapshot: CachedPeerSnapshot): Promise<void>
}

export function normalizePeerBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

export interface PeerUrlMatchKeys {
  normalizedBaseUrl: string
  origin: string | null
  hostPort: string | null
}

export function extractPeerUrlMatchKeys(raw: string): PeerUrlMatchKeys {
  const cleaned = normalizePeerBaseUrl(raw)
  if (!cleaned) {
    return { normalizedBaseUrl: '', origin: null, hostPort: null }
  }
  try {
    const u = new URL(cleaned)
    const pathname = u.pathname.replace(/\/+$/, '')
    const origin = u.origin.toLowerCase()
    const hostname = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const port =
      u.port ||
      (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '')
    return {
      normalizedBaseUrl: `${origin}${pathname}`,
      origin,
      hostPort: hostname ? `${hostname}:${port}` : null
    }
  } catch {
    return {
      normalizedBaseUrl: cleaned.toLowerCase(),
      origin: null,
      hostPort: null
    }
  }
}

export function filterUnaddedDiscoveredPeers<
  T extends Pick<DiscoveredOrcaPeer, 'suggestedBaseUrl'>
>(
  discovered: readonly T[],
  configured: ReadonlyArray<Pick<RemotePeerConfig, 'baseUrl'>>
): { unadded: T[]; alreadyAddedCount: number } {
  const baseUrls = new Set<string>()
  const origins = new Set<string>()
  const hostPorts = new Set<string>()

  for (const peer of configured) {
    if (!peer || typeof peer.baseUrl !== 'string') continue
    const keys = extractPeerUrlMatchKeys(peer.baseUrl)
    if (keys.normalizedBaseUrl) baseUrls.add(keys.normalizedBaseUrl)
    if (keys.origin) origins.add(keys.origin)
    if (keys.hostPort) hostPorts.add(keys.hostPort)
  }

  const unadded: T[] = []
  let alreadyAddedCount = 0
  for (const item of discovered) {
    if (!item || typeof item.suggestedBaseUrl !== 'string') continue
    const keys = extractPeerUrlMatchKeys(item.suggestedBaseUrl)
    const isConfigured =
      (keys.normalizedBaseUrl !== '' && baseUrls.has(keys.normalizedBaseUrl)) ||
      (keys.origin !== null && origins.has(keys.origin)) ||
      (keys.hostPort !== null && hostPorts.has(keys.hostPort))
    if (isConfigured) {
      alreadyAddedCount++
    } else {
      unadded.push(item)
    }
  }

  return { unadded, alreadyAddedCount }
}

export function isValidHttpBaseUrl(raw: string): boolean {
  const cleaned = normalizePeerBaseUrl(raw)
  if (!cleaned) return false
  try {
    const parsed = new URL(cleaned)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function isFiniteNonNeg(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0
}

function isValidIsoCalendarDate(val: unknown): val is string {
  if (typeof val !== 'string' || !DAY_RE.test(val)) return false
  const year = Number(val.slice(0, 4))
  const month = Number(val.slice(5, 7))
  const day = Number(val.slice(8, 10))
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  )
}

function summarizeValueForError(val: unknown): string {
  if (typeof val === 'string') {
    const clipped = val.length > 40 ? `${val.slice(0, 40)}…` : val
    return JSON.stringify(clipped)
  }
  if (val === null) return 'null'
  if (val === undefined) return 'undefined'
  return typeof val
}

export function validateRemoteBucketWithReason(
  raw: unknown
): { ok: true; bucket: AggregatedBucket } | { ok: false; field?: string; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'must be a plain object' }
  }
  const o = raw as Record<string, unknown>

  if (!isValidIsoCalendarDate(o.day)) {
    return { ok: false, field: 'day', error: `is invalid (${summarizeValueForError(o.day)})` }
  }
  if (
    typeof o.hour !== 'number' ||
    !Number.isInteger(o.hour) ||
    o.hour < 0 ||
    o.hour > 23
  ) {
    return { ok: false, field: 'hour', error: 'must be an integer between 0 and 23' }
  }
  if (!isValidRemoteProviderId(o.provider)) {
    return {
      ok: false,
      field: 'provider',
      error: `is invalid (${summarizeValueForError(o.provider)})`
    }
  }
  if (typeof o.origin !== 'string' || !VALID_ORIGINS.has(o.origin as UsageOrigin)) {
    return {
      ok: false,
      field: 'origin',
      error: `is invalid (${summarizeValueForError(o.origin)})`
    }
  }
  if (typeof o.model !== 'string' || !o.model.trim()) {
    return { ok: false, field: 'model', error: 'must be a non-empty string' }
  }
  if (o.isSubagent !== undefined && typeof o.isSubagent !== 'boolean') {
    return {
      ok: false,
      field: 'isSubagent',
      error: `must be a boolean (${summarizeValueForError(o.isSubagent)})`
    }
  }
  if (o.env !== undefined && typeof o.env !== 'string') {
    return {
      ok: false,
      field: 'env',
      error: `must be a string (${summarizeValueForError(o.env)})`
    }
  }
  if (o.projectName !== undefined && typeof o.projectName !== 'string') {
    return {
      ok: false,
      field: 'projectName',
      error: `must be a string (${summarizeValueForError(o.projectName)})`
    }
  }
  if (o.branch !== undefined && typeof o.branch !== 'string') {
    return {
      ok: false,
      field: 'branch',
      error: `must be a string (${summarizeValueForError(o.branch)})`
    }
  }
  if (
    o.granularity !== undefined &&
    (typeof o.granularity !== 'string' ||
      !VALID_GRANULARITIES.has(o.granularity as UsageGranularity))
  ) {
    return {
      ok: false,
      field: 'granularity',
      error: `is invalid (${summarizeValueForError(o.granularity)})`
    }
  }
  if (!Array.isArray(o.sessionIds)) {
    return { ok: false, field: 'sessionIds', error: 'must be an array' }
  }
  const sessionIds = o.sessionIds.filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0
  )
  if (sessionIds.length !== o.sessionIds.length) {
    return { ok: false, field: 'sessionIds', error: 'must contain only non-empty strings' }
  }

  const numericFields = [
    'inputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'outputTokens',
    'reasoningTokens',
    'turns',
    'firstTimestampMs',
    'lastTimestampMs'
  ] as const
  for (const field of numericFields) {
    if (!isFiniteNonNeg(o[field])) {
      return { ok: false, field, error: 'must be a non-negative finite number' }
    }
  }

  const rawFirstTs = o.firstTimestampMs as number
  const rawLastTs = o.lastTimestampMs as number
  if (rawLastTs < rawFirstTs) {
    return {
      ok: false,
      field: 'lastTimestampMs',
      error: `(${rawLastTs}) must be >= firstTimestampMs (${rawFirstTs})`
    }
  }

  const granularity: UsageGranularity =
    typeof o.granularity === 'string' &&
    VALID_GRANULARITIES.has(o.granularity as UsageGranularity)
      ? (o.granularity as UsageGranularity)
      : 'turn'

  const branch =
    typeof o.branch === 'string' && o.branch.trim() ? o.branch.trim() : undefined

  return {
    ok: true,
    bucket: {
      day: o.day,
      hour: o.hour,
      provider: o.provider as ProviderId,
      model: o.model.trim(),
      origin: o.origin as UsageOrigin,
      env: typeof o.env === 'string' && o.env.trim() ? o.env.trim() : 'native',
      isSubagent: o.isSubagent ?? false,
      projectName:
        typeof o.projectName === 'string' && o.projectName.trim()
          ? o.projectName.trim()
          : 'Unassigned',
      ...(branch ? { branch } : {}),
      granularity,
      inputTokens: Math.floor(o.inputTokens as number),
      cacheReadTokens: Math.floor(o.cacheReadTokens as number),
      cacheWriteTokens: Math.floor(o.cacheWriteTokens as number),
      outputTokens: Math.floor(o.outputTokens as number),
      reasoningTokens: Math.floor(o.reasoningTokens as number),
      turns: Math.floor(o.turns as number),
      sessionIds,
      firstTimestampMs: Math.floor(rawFirstTs),
      lastTimestampMs: Math.floor(rawLastTs)
    }
  }
}

export function sanitizeRemoteBucket(raw: unknown): AggregatedBucket | null {
  const res = validateRemoteBucketWithReason(raw)
  return res.ok ? res.bucket : null
}

export function validatePeerUsageResponseDetailed(
  data: unknown
): { ok: true; response: PeerUsageResponse } | { ok: false; error: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'response body must be a JSON object' }
  }
  const o = data as Record<string, unknown>
  if (typeof o.machineId !== 'string' || !o.machineId.trim()) {
    return { ok: false, error: 'machineId must be a non-empty string' }
  }
  if (typeof o.alias !== 'string') {
    return { ok: false, error: 'alias must be a string' }
  }
  if (typeof o.platform !== 'string') {
    return { ok: false, error: 'platform must be a string' }
  }
  if (o.range !== undefined) {
    if (!o.range || typeof o.range !== 'object' || Array.isArray(o.range)) {
      return { ok: false, error: 'range must be a plain object' }
    }
    const r = o.range as Record<string, unknown>
    if (!isFiniteNonNeg(r.from)) {
      return { ok: false, error: 'range.from must be a non-negative finite number' }
    }
    if (!isFiniteNonNeg(r.to)) {
      return { ok: false, error: 'range.to must be a non-negative finite number' }
    }
    if (r.to < r.from) {
      return { ok: false, error: `range.to (${r.to}) must be >= range.from (${r.from})` }
    }
  }
  if (!Array.isArray(o.buckets)) {
    return { ok: false, error: 'buckets must be an array' }
  }

  const sanitizedBuckets: AggregatedBucket[] = []
  for (let i = 0; i < o.buckets.length; i++) {
    const bucketRes = validateRemoteBucketWithReason(o.buckets[i])
    if (!bucketRes.ok) {
      // Reject payloads containing malformed buckets rather than silently poisoning KPIs or crashing
      const detail = bucketRes.field
        ? `bucket[${i}].${bucketRes.field} ${bucketRes.error}`
        : `bucket[${i}] ${bucketRes.error}`
      return { ok: false, error: detail }
    }
    sanitizedBuckets.push(bucketRes.bucket)
  }

  return {
    ok: true,
    response: {
      ...(o as unknown as PeerUsageResponse),
      machineId: o.machineId.trim(),
      alias: o.alias.trim() || o.machineId.trim(),
      platform: o.platform.trim() || 'unknown',
      buckets: sanitizedBuckets
    }
  }
}

export function validateAndSanitizePeerUsageResponse(data: unknown): PeerUsageResponse | null {
  const res = validatePeerUsageResponseDetailed(data)
  return res.ok ? res.response : null
}

function isValidPeerMetaResponse(data: unknown): data is PeerMetaResponse {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const o = data as Record<string, unknown>
  return (
    typeof o.machineId === 'string' &&
    o.machineId.trim().length > 0 &&
    typeof o.alias === 'string' &&
    typeof o.platform === 'string'
  )
}

async function fetchJsonWithTimeout(
  url: string,
  token: string,
  timeoutMs: number,
  maxBytes: number = MAX_PEER_RESPONSE_BYTES,
  externalSignal?: AbortSignal
): Promise<{ status: number; body: unknown }> {
  if (externalSignal?.aborted) {
    throw new Error('Request aborted')
  }
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer.unref === 'function') {
    timer.unref()
  }
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    })

    const clHeader = res.headers.get('content-length')
    if (clHeader !== null) {
      const declared = Number(clHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        controller.abort()
        throw new Error(`Peer response exceeds maximum size limit (${maxBytes} bytes)`)
      }
    }

    const chunks: Uint8Array[] = []
    let totalBytes = 0
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new Error(`Peer response exceeds maximum size limit (${maxBytes} bytes)`)
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
    } else {
      const ab = await res.arrayBuffer()
      if (ab.byteLength > maxBytes) {
        throw new Error(`Peer response exceeds maximum size limit (${maxBytes} bytes)`)
      }
      chunks.push(new Uint8Array(ab))
    }

    const text = Buffer.concat(chunks).toString('utf8')
    let body: unknown = null
    if (text.trim()) {
      try {
        body = JSON.parse(text)
      } catch {
        body = null
      }
    }
    return { status: res.status, body }
  } catch (err) {
    if (externalSignal?.aborted) {
      throw new Error('Request aborted')
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Request timed out after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

export async function testPeerConnection(options: {
  baseUrl: string
  token: string | null
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
}): Promise<{
  ok: boolean
  latencyMs: number
  meta?: { machineId: string; alias: string; platform: string }
  error?: string
}> {
  const start = Date.now()
  const baseUrl = normalizePeerBaseUrl(options.baseUrl)
  if (!isValidHttpBaseUrl(baseUrl)) {
    return { ok: false, latencyMs: 0, error: 'Base URL must start with http:// or https://' }
  }
  if (!options.token || !options.token.trim()) {
    return { ok: false, latencyMs: 0, error: 'Bearer token is not configured in Secrets' }
  }

  try {
    const { status, body } = await fetchJsonWithTimeout(
      `${baseUrl}/v1/meta`,
      options.token.trim(),
      options.timeoutMs ?? DEFAULT_PEER_TEST_TIMEOUT_MS,
      options.maxBytes ?? MAX_PEER_RESPONSE_BYTES,
      options.signal
    )
    const latencyMs = Date.now() - start
    if (status === 401) {
      return { ok: false, latencyMs, error: PEER_TOKEN_MISMATCH_ERROR }
    }
    if (status === 503) {
      return { ok: false, latencyMs, error: 'Peer server has no Bearer token configured (503)' }
    }
    if (status < 200 || status >= 300) {
      return { ok: false, latencyMs, error: `HTTP ${status}` }
    }
    if (!isValidPeerMetaResponse(body)) {
      return { ok: false, latencyMs, error: 'Invalid /v1/meta response payload' }
    }
    return {
      ok: true,
      latencyMs,
      meta: {
        machineId: body.machineId,
        alias: body.alias,
        platform: body.platform
      }
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function peerMetaFields(cached: CachedPeerSnapshot | null): {
  machineId?: string
  alias?: string
  platform?: string
} {
  if (!cached) return {}
  return {
    ...(cached.machineId ? { machineId: cached.machineId } : {}),
    ...(cached.alias ? { alias: cached.alias } : {}),
    ...(cached.platform ? { platform: cached.platform } : {})
  }
}

export async function pullRemotePeers(options: {
  peers: RemotePeerConfig[]
  token: string | null
  storage: PeerStorageAdapter
  timeoutMs?: number
  maxBytes?: number
  fromMs?: number
  toMs?: number
  signal?: AbortSignal
}): Promise<PeerSyncResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PEER_PULL_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? MAX_PEER_RESPONSE_BYTES
  const results = await Promise.all(
    options.peers.map(async (peer): Promise<{
      status: PeerStatus
      snapshot: CachedPeerSnapshot | null
    }> => {
      const baseUrl = normalizePeerBaseUrl(peer.baseUrl)
      const rawCached = await options.storage.getCached(peer.id)
      const cached =
        rawCached && Array.isArray(rawCached.buckets)
          ? {
              ...rawCached,
              buckets: rawCached.buckets
                .map(sanitizeRemoteBucket)
                .filter((b): b is AggregatedBucket => b !== null)
            }
          : null

      if (!peer.enabled) {
        return {
          status: {
            id: peer.id,
            name: peer.name,
            baseUrl,
            enabled: false,
            ...peerMetaFields(cached),
            status: 'disabled',
            lastSyncedAt: cached?.lastSyncedAt ?? null
          },
          snapshot: null
        }
      }

      if (!isValidHttpBaseUrl(baseUrl)) {
        return {
          status: {
            id: peer.id,
            name: peer.name,
            baseUrl,
            enabled: true,
            ...peerMetaFields(cached),
            status: 'error',
            lastSyncedAt: cached?.lastSyncedAt ?? null,
            error: 'Invalid peer URL: must use http:// or https://'
          },
          snapshot: cached
        }
      }

      if (!options.token || !options.token.trim()) {
        return {
          status: {
            id: peer.id,
            name: peer.name,
            baseUrl,
            enabled: true,
            ...peerMetaFields(cached),
            status: cached ? 'offline' : 'error',
            lastSyncedAt: cached?.lastSyncedAt ?? null,
            error: 'Bearer token not set'
          },
          snapshot: cached
        }
      }

      const qs = new URLSearchParams()
      if (options.fromMs !== undefined) qs.set('from', String(options.fromMs))
      if (options.toMs !== undefined) qs.set('to', String(options.toMs))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''

      try {
        const { status, body } = await fetchJsonWithTimeout(
          `${baseUrl}/v1/usage${suffix}`,
          options.token.trim(),
          timeoutMs,
          maxBytes,
          options.signal
        )
        if (status === 401) {
          return {
            status: {
              id: peer.id,
              name: peer.name,
              baseUrl,
              enabled: true,
              ...peerMetaFields(cached),
              status: cached ? 'offline' : 'error',
              lastSyncedAt: cached?.lastSyncedAt ?? null,
              error: PEER_TOKEN_MISMATCH_ERROR
            },
            snapshot: cached
          }
        }
        const validation =
          status >= 200 && status < 300
            ? validatePeerUsageResponseDetailed(body)
            : null
        if (!validation || !validation.ok) {
          return {
            status: {
              id: peer.id,
              name: peer.name,
              baseUrl,
              enabled: true,
              ...peerMetaFields(cached),
              status: cached ? 'offline' : 'error',
              lastSyncedAt: cached?.lastSyncedAt ?? null,
              error:
                status >= 200 && status < 300
                  ? `Invalid /v1/usage response payload: ${validation?.error ?? 'unknown error'}`
                  : `HTTP ${status}`
            },
            snapshot: cached
          }
        }
        const validated = validation.response

        const rawAlias =
          body && typeof body === 'object' && !Array.isArray(body) && typeof (body as Record<string, unknown>).alias === 'string'
            ? ((body as Record<string, unknown>).alias as string).trim()
            : ''
        const now = Date.now()
        const fresh: CachedPeerSnapshot = {
          peerId: peer.id,
          machineId: validated.machineId,
          alias: rawAlias || peer.name || validated.machineId,
          platform: validated.platform,
          lastSyncedAt: now,
          buckets: validated.buckets
        }
        if (options.signal?.aborted) {
          return {
            status: {
              id: peer.id,
              name: peer.name,
              baseUrl,
              enabled: true,
              ...peerMetaFields(cached),
              status: 'offline',
              lastSyncedAt: cached?.lastSyncedAt ?? null,
              error: 'Request aborted'
            },
            snapshot: cached
          }
        }
        await options.storage.setCached(peer.id, fresh)

        return {
          status: {
            id: peer.id,
            name: peer.name,
            baseUrl,
            enabled: true,
            machineId: fresh.machineId,
            alias: fresh.alias,
            platform: fresh.platform,
            status: 'online',
            lastSyncedAt: now
          },
          snapshot: fresh
        }
      } catch (err) {
        return {
          status: {
            id: peer.id,
            name: peer.name,
            baseUrl,
            enabled: true,
            ...peerMetaFields(cached),
            status: 'offline',
            lastSyncedAt: cached?.lastSyncedAt ?? null,
            error: err instanceof Error ? err.message : String(err)
          },
          snapshot: cached
        }
      }
    })
  )

  return {
    statuses: results.map((r) => r.status),
    snapshots: results
      .map((r) => r.snapshot)
      .filter((s): s is CachedPeerSnapshot => s !== null)
  }
}

export function parseOrcaEnvironmentsJson(
  rawJson: string,
  defaultPeerPort: number = 17831
): DiscoveredOrcaPeer[] {
  const parsed = JSON.parse(rawJson) as {
    result?: {
      environments?: {
        id?: string
        name?: string
        hostPlatform?: string
        endpoints?: { endpoint?: string; id?: string }[]
        preferredEndpointId?: string
      }[]
    }
  }

  const envs = parsed?.result?.environments
  if (!Array.isArray(envs)) return []

  const peers: DiscoveredOrcaPeer[] = []
  for (const env of envs) {
    if (!env || typeof env.name !== 'string') continue
    const endpoints = Array.isArray(env.endpoints) ? env.endpoints : []
    const preferred =
      endpoints.find((e) => e.id === env.preferredEndpointId) ?? endpoints[0]
    const endpointStr = preferred?.endpoint
    if (!endpointStr) continue

    try {
      const u = new URL(endpointStr)
      if (!u.hostname) continue
      const host =
        u.hostname.includes(':') && !u.hostname.startsWith('[')
          ? `[${u.hostname}]`
          : u.hostname
      peers.push({
        environmentId: env.id || env.name,
        name: env.name,
        hostPlatform: env.hostPlatform || 'unknown',
        suggestedBaseUrl: `http://${host}:${defaultPeerPort}`,
        sourceEndpoint: endpointStr
      })
    } catch {
      continue
    }
  }
  return peers
}

export interface OrcaCliResolutionOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  execPath?: string
  homeDir?: string
  existsSync?: (filePath: string) => boolean
}

const ORCA_ENV_LIST_ARGS = ['environment', 'list', '--json'] as const
const UNSAFE_WIN_CMD_CHARS_RE = /[&|<>^%!"\r\n;]/

function stripOuterQuotes(raw: string): string {
  const s = raw.trim()
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1).trim()
  }
  return s
}

function getEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string,
  isWin: boolean
): string | undefined {
  if (!isWin) return env[key]
  if (env[key] !== undefined) return env[key]
  const target = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v !== undefined) return v
  }
  return undefined
}

export function resolveOrcaCliCandidates(
  options: OrcaCliResolutionOptions = {}
): string[] {
  const platform = options.platform ?? process.platform
  const isWin = platform === 'win32'
  const pathMod = isWin ? path.win32 : path.posix
  const env = options.env ?? process.env
  const execPath = options.execPath ?? process.execPath
  const homeDir = options.homeDir ?? os.homedir()
  const existsSync = options.existsSync ?? ((p: string) => fs.existsSync(p))

  const seen = new Set<string>()
  const candidates: string[] = []

  const add = (candidate: string, requireExists: boolean): void => {
    const cleaned = stripOuterQuotes(candidate)
    if (!cleaned) return
    const key = isWin ? cleaned.toLowerCase() : cleaned
    if (seen.has(key)) return
    if (requireExists) {
      let ok = false
      try {
        ok = existsSync(cleaned)
      } catch {
        ok = false
      }
      if (!ok) return
    }
    seen.add(key)
    candidates.push(cleaned)
  }

  const addWithWinSiblingExe = (candidate: string, requireExists: boolean): void => {
    const cleaned = stripOuterQuotes(candidate)
    if (!cleaned) return
    if (isWin && /\.(cmd|bat)$/i.test(cleaned)) {
      const siblingExe = cleaned.replace(/\.(cmd|bat)$/i, '.exe')
      add(siblingExe, true)
    }
    add(cleaned, requireExists)
  }

  // 1. Explicit ORCA_CLI_COMMAND override
  const envCmd = getEnvCaseInsensitive(env, 'ORCA_CLI_COMMAND', isWin)
  if (envCmd) {
    const cleaned = stripOuterQuotes(envCmd)
    const hasSep = cleaned.includes('/') || cleaned.includes('\\')
    addWithWinSiblingExe(cleaned, hasSep)
  }

  const addExecPathCandidates = (): void => {
    if (!execPath) return
    let cur = pathMod.dirname(execPath)
    for (let depth = 0; depth < 6 && cur; depth++) {
      if (isWin) {
        add(pathMod.join(cur, 'resources', 'bin', 'orca.exe'), true)
        add(pathMod.join(cur, 'resources', 'bin', 'orca.cmd'), true)
        add(pathMod.join(cur, 'bin', 'orca.exe'), true)
        add(pathMod.join(cur, 'bin', 'orca.cmd'), true)
      } else if (platform === 'darwin') {
        add(pathMod.join(cur, 'Resources', 'bin', 'orca'), true)
        add(pathMod.join(cur, 'Resources', 'orca'), true)
        add(pathMod.join(cur, 'resources', 'bin', 'orca'), true)
        add(pathMod.join(cur, 'bin', 'orca'), true)
      } else {
        add(pathMod.join(cur, 'resources', 'bin', 'orca'), true)
        add(pathMod.join(cur, 'bin', 'orca'), true)
      }
      const parent = pathMod.dirname(cur)
      if (!parent || parent === cur) break
      cur = parent
    }
  }

  // On Linux, prefer Orca's own execPath-relative CLI and `orca-ide` before generic PATH/system
  // `/usr/bin/orca` (which is the GNOME screen reader on Ubuntu/Fedora desktops).
  if (!isWin && platform !== 'darwin') {
    addExecPathCandidates()
  }

  // 2. PATH entries (prefer .exe over .cmd/.bat on Windows; prefer orca-ide on Linux)
  const rawPath = getEnvCaseInsensitive(env, 'PATH', isWin) ?? ''
  const pathSep = isWin ? ';' : ':'
  for (const rawDir of rawPath.split(pathSep)) {
    const dir = stripOuterQuotes(rawDir)
    if (!dir) continue
    if (isWin) {
      add(pathMod.join(dir, 'orca.exe'), true)
      add(pathMod.join(dir, 'orca.cmd'), true)
      add(pathMod.join(dir, 'orca.bat'), true)
    } else if (platform === 'darwin') {
      add(pathMod.join(dir, 'orca'), true)
    } else {
      add(pathMod.join(dir, 'orca-ide'), true)
      const orcaInDir = pathMod.join(dir, 'orca')
      if (orcaInDir !== '/usr/bin/orca' && orcaInDir !== '/bin/orca') {
        add(orcaInDir, true)
      }
    }
  }

  // 3. Relative to process.execPath (handles Orca desktop app & bundled worker runtimes)
  if (isWin || platform === 'darwin') {
    addExecPathCandidates()
  }

  // 4. Well-known platform install locations
  if (isWin) {
    const localAppData =
      getEnvCaseInsensitive(env, 'LOCALAPPDATA', true) ||
      (homeDir ? pathMod.join(homeDir, 'AppData', 'Local') : '')
    const appData =
      getEnvCaseInsensitive(env, 'APPDATA', true) ||
      (homeDir ? pathMod.join(homeDir, 'AppData', 'Roaming') : '')
    const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles', true)
    const programFilesX86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)', true)

    const winDirs = [
      localAppData ? pathMod.join(localAppData, 'Programs', 'orca', 'resources', 'bin') : '',
      programFiles ? pathMod.join(programFiles, 'Orca', 'resources', 'bin') : '',
      programFilesX86 ? pathMod.join(programFilesX86, 'Orca', 'resources', 'bin') : '',
      appData ? pathMod.join(appData, 'npm') : '',
      homeDir ? pathMod.join(homeDir, '.local', 'bin') : ''
    ]
    for (const dir of winDirs) {
      if (!dir) continue
      add(pathMod.join(dir, 'orca.exe'), true)
      add(pathMod.join(dir, 'orca.cmd'), true)
    }
  } else if (platform === 'darwin') {
    const macCandidates = [
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/Applications/Orca.app/Contents/Resources/orca',
      homeDir ? pathMod.join(homeDir, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca') : '',
      homeDir ? pathMod.join(homeDir, 'Applications', 'Orca.app', 'Contents', 'Resources', 'orca') : '',
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca',
      homeDir ? pathMod.join(homeDir, '.local', 'bin', 'orca') : ''
    ]
    for (const c of macCandidates) {
      if (c) add(c, true)
    }
  } else {
    const linuxCandidates = [
      homeDir ? pathMod.join(homeDir, '.local', 'bin', 'orca-ide') : '',
      homeDir ? pathMod.join(homeDir, '.local', 'bin', 'orca') : '',
      '/opt/Orca/resources/bin/orca',
      '/opt/orca/resources/bin/orca',
      '/usr/local/bin/orca-ide',
      '/usr/local/bin/orca',
      '/usr/bin/orca-ide'
    ]
    for (const c of linuxCandidates) {
      if (c) add(c, true)
    }
  }

  // 5. Bare OS search-path fallback
  if (isWin) {
    add('orca.exe', false)
    add('orca', false)
  } else if (platform === 'darwin') {
    add('orca', false)
  } else {
    add('orca-ide', false)
  }

  return candidates
}

export function isSafeWindowsBatchPath(candidate: string): boolean {
  return candidate.length > 0 && !UNSAFE_WIN_CMD_CHARS_RE.test(candidate)
}

export function runOrcaEnvironmentList(
  candidate: string,
  options: {
    platform?: NodeJS.Platform
    timeoutMs?: number
    comspec?: string
  } = {}
): Promise<string> {
  const platform = options.platform ?? process.platform
  const timeout = options.timeoutMs ?? 6000
  const isWinBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(candidate)

  if (isWinBatch) {
    if (!isSafeWindowsBatchPath(candidate)) {
      return Promise.reject(new Error('Refusing to invoke unsafe Windows batch path'))
    }
    const comspec = options.comspec || process.env.ComSpec || 'cmd.exe'
    // Fixed static CLI arguments only (never user input); /d disables AutoRun and /s strips outer quotes safely.
    const cmdLine = `""${candidate}" ${ORCA_ENV_LIST_ARGS.join(' ')}"`
    return new Promise((resolve, reject) => {
      execFile(
        comspec,
        ['/d', '/s', '/c', cmdLine],
        { timeout, windowsHide: true, windowsVerbatimArguments: true },
        (err, stdout) => {
          if (err) reject(err)
          else resolve(stdout)
        }
      )
    })
  }

  return new Promise((resolve, reject) => {
    execFile(
      candidate,
      [...ORCA_ENV_LIST_ARGS],
      { timeout, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err)
        else resolve(stdout)
      }
    )
  })
}

export async function discoverPairedOrcaPeers(
  defaultPeerPort: number = 17831,
  options: {
    candidates?: string[]
    resolutionOptions?: OrcaCliResolutionOptions
    runCandidate?: (candidate: string) => Promise<string>
    timeoutMs?: number
  } = {}
): Promise<{ peers: DiscoveredOrcaPeer[]; warning?: string }> {
  const candidates =
    options.candidates ?? resolveOrcaCliCandidates(options.resolutionOptions)
  const runner =
    options.runCandidate ??
    ((candidate: string) =>
      runOrcaEnvironmentList(candidate, { timeoutMs: options.timeoutMs ?? 6000 }))

  let sawParseError = false

  for (const candidate of candidates) {
    let stdout: string
    try {
      stdout = await runner(candidate)
    } catch {
      continue
    }

    try {
      const peers = parseOrcaEnvironmentsJson(stdout, defaultPeerPort)
      return { peers }
    } catch {
      sawParseError = true
    }
  }

  return {
    peers: [],
    warning: sawParseError
      ? 'Could not parse output from `orca environment list --json`.'
      : 'Could not run `orca environment list --json` (CLI unavailable or no paired environments).'
  }
}
