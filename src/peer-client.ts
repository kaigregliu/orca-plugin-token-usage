import { execFile } from 'node:child_process'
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

const VALID_PROVIDERS = new Set<ProviderId>([
  'antigravity',
  'codex',
  'kimi',
  'claude',
  'orca'
])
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

export function sanitizeRemoteBucket(raw: unknown): AggregatedBucket | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>

  if (typeof o.day !== 'string' || !DAY_RE.test(o.day)) return null
  if (
    typeof o.hour !== 'number' ||
    !Number.isInteger(o.hour) ||
    o.hour < 0 ||
    o.hour > 23
  ) {
    return null
  }
  if (typeof o.provider !== 'string' || !VALID_PROVIDERS.has(o.provider as ProviderId)) {
    return null
  }
  if (typeof o.origin !== 'string' || !VALID_ORIGINS.has(o.origin as UsageOrigin)) {
    return null
  }
  if (typeof o.model !== 'string' || !o.model.trim()) return null
  if (!Array.isArray(o.sessionIds)) return null
  const sessionIds = o.sessionIds.filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0
  )
  if (sessionIds.length !== o.sessionIds.length) return null

  if (
    !isFiniteNonNeg(o.inputTokens) ||
    !isFiniteNonNeg(o.cacheReadTokens) ||
    !isFiniteNonNeg(o.cacheWriteTokens) ||
    !isFiniteNonNeg(o.outputTokens) ||
    !isFiniteNonNeg(o.reasoningTokens) ||
    !isFiniteNonNeg(o.turns) ||
    !isFiniteNonNeg(o.firstTimestampMs) ||
    !isFiniteNonNeg(o.lastTimestampMs)
  ) {
    return null
  }

  const granularity: UsageGranularity =
    typeof o.granularity === 'string' &&
    VALID_GRANULARITIES.has(o.granularity as UsageGranularity)
      ? (o.granularity as UsageGranularity)
      : 'turn'

  return {
    day: o.day,
    hour: o.hour,
    provider: o.provider as ProviderId,
    model: o.model.trim(),
    origin: o.origin as UsageOrigin,
    env: typeof o.env === 'string' && o.env.trim() ? o.env.trim() : 'native',
    isSubagent: Boolean(o.isSubagent),
    projectName:
      typeof o.projectName === 'string' && o.projectName.trim()
        ? o.projectName.trim()
        : 'Unassigned',
    branch: typeof o.branch === 'string' && o.branch.trim() ? o.branch.trim() : undefined,
    granularity,
    inputTokens: Math.floor(o.inputTokens),
    cacheReadTokens: Math.floor(o.cacheReadTokens),
    cacheWriteTokens: Math.floor(o.cacheWriteTokens),
    outputTokens: Math.floor(o.outputTokens),
    reasoningTokens: Math.floor(o.reasoningTokens),
    turns: Math.floor(o.turns),
    sessionIds,
    firstTimestampMs: Math.floor(o.firstTimestampMs),
    lastTimestampMs: Math.floor(o.lastTimestampMs)
  }
}

export function validateAndSanitizePeerUsageResponse(data: unknown): PeerUsageResponse | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const o = data as Record<string, unknown>
  if (
    typeof o.machineId !== 'string' ||
    !o.machineId.trim() ||
    typeof o.alias !== 'string' ||
    typeof o.platform !== 'string' ||
    !Array.isArray(o.buckets)
  ) {
    return null
  }

  const sanitizedBuckets: AggregatedBucket[] = []
  for (const rawBucket of o.buckets) {
    const clean = sanitizeRemoteBucket(rawBucket)
    if (!clean) {
      // Reject payloads containing malformed buckets rather than silently poisoning KPIs or crashing
      return null
    }
    sanitizedBuckets.push(clean)
  }

  return {
    ...(o as unknown as PeerUsageResponse),
    machineId: o.machineId.trim(),
    alias: o.alias.trim() || o.machineId.trim(),
    platform: o.platform.trim() || 'unknown',
    buckets: sanitizedBuckets
  }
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
  maxBytes: number = MAX_PEER_RESPONSE_BYTES
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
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
  } finally {
    clearTimeout(timer)
  }
}

export async function testPeerConnection(options: {
  baseUrl: string
  token: string | null
  timeoutMs?: number
  maxBytes?: number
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
      options.timeoutMs ?? 4000,
      options.maxBytes ?? MAX_PEER_RESPONSE_BYTES
    )
    const latencyMs = Date.now() - start
    if (status === 401) {
      return { ok: false, latencyMs, error: 'Unauthorized (401): check shared Bearer token' }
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

export async function pullRemotePeers(options: {
  peers: RemotePeerConfig[]
  token: string | null
  storage: PeerStorageAdapter
  timeoutMs?: number
  maxBytes?: number
  fromMs?: number
  toMs?: number
}): Promise<PeerSyncResult> {
  const timeoutMs = options.timeoutMs ?? 4000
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
            machineId: cached?.machineId,
            alias: cached?.alias,
            platform: cached?.platform,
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
            machineId: cached?.machineId,
            alias: cached?.alias,
            platform: cached?.platform,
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
            machineId: cached?.machineId,
            alias: cached?.alias,
            platform: cached?.platform,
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
          maxBytes
        )
        if (status === 401) {
          return {
            status: {
              id: peer.id,
              name: peer.name,
              baseUrl,
              enabled: true,
              machineId: cached?.machineId,
              alias: cached?.alias,
              platform: cached?.platform,
              status: cached ? 'offline' : 'error',
              lastSyncedAt: cached?.lastSyncedAt ?? null,
              error: 'Unauthorized (401)'
            },
            snapshot: cached
          }
        }
        const validated =
          status >= 200 && status < 300
            ? validateAndSanitizePeerUsageResponse(body)
            : null
        if (!validated) {
          return {
            status: {
              id: peer.id,
              name: peer.name,
              baseUrl,
              enabled: true,
              machineId: cached?.machineId,
              alias: cached?.alias,
              platform: cached?.platform,
              status: cached ? 'offline' : 'error',
              lastSyncedAt: cached?.lastSyncedAt ?? null,
              error:
                status >= 200 && status < 300
                  ? 'Invalid /v1/usage response payload'
                  : `HTTP ${status}`
            },
            snapshot: cached
          }
        }

        const now = Date.now()
        const fresh: CachedPeerSnapshot = {
          peerId: peer.id,
          machineId: validated.machineId,
          alias: validated.alias || peer.name,
          platform: validated.platform,
          lastSyncedAt: now,
          buckets: validated.buckets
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
            machineId: cached?.machineId,
            alias: cached?.alias,
            platform: cached?.platform,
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
      const host = u.hostname.includes(':') ? `[${u.hostname}]` : u.hostname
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

export async function discoverPairedOrcaPeers(
  defaultPeerPort: number = 17831
): Promise<{ peers: DiscoveredOrcaPeer[]; warning?: string }> {
  return new Promise((resolve) => {
    execFile(
      'orca',
      ['environment', 'list', '--json'],
      { timeout: 4000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve({
            peers: [],
            warning:
              'Could not run `orca environment list --json` (CLI unavailable or no paired environments).'
          })
          return
        }
        try {
          const peers = parseOrcaEnvironmentsJson(stdout, defaultPeerPort)
          resolve({ peers })
        } catch {
          resolve({
            peers: [],
            warning: 'Could not parse output from `orca environment list --json`.'
          })
        }
      }
    )
  })
}
