import { execFile } from 'node:child_process'
import type {
  AggregatedBucket,
  DiscoveredOrcaPeer,
  PeerMetaResponse,
  PeerStatus,
  PeerUsageResponse,
  RemotePeerConfig
} from './types.ts'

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

function isValidPeerUsageResponse(data: unknown): data is PeerUsageResponse {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const o = data as Record<string, unknown>
  return (
    typeof o.machineId === 'string' &&
    typeof o.alias === 'string' &&
    typeof o.platform === 'string' &&
    Array.isArray(o.buckets)
  )
}

function isValidPeerMetaResponse(data: unknown): data is PeerMetaResponse {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const o = data as Record<string, unknown>
  return (
    typeof o.machineId === 'string' &&
    typeof o.alias === 'string' &&
    typeof o.platform === 'string'
  )
}

async function fetchJsonWithTimeout(
  url: string,
  token: string,
  timeoutMs: number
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
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      body = null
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
}): Promise<{
  ok: boolean
  latencyMs: number
  meta?: { machineId: string; alias: string; platform: string }
  error?: string
}> {
  const start = Date.now()
  const baseUrl = normalizePeerBaseUrl(options.baseUrl)
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, latencyMs: 0, error: 'Base URL must start with http:// or https://' }
  }
  if (!options.token || !options.token.trim()) {
    return { ok: false, latencyMs: 0, error: 'Bearer token is not configured in Secrets' }
  }

  try {
    const { status, body } = await fetchJsonWithTimeout(
      `${baseUrl}/v1/meta`,
      options.token.trim(),
      options.timeoutMs ?? 4000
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
  fromMs?: number
  toMs?: number
}): Promise<PeerSyncResult> {
  const timeoutMs = options.timeoutMs ?? 4000
  const results = await Promise.all(
    options.peers.map(async (peer): Promise<{
      status: PeerStatus
      snapshot: CachedPeerSnapshot | null
    }> => {
      const baseUrl = normalizePeerBaseUrl(peer.baseUrl)
      const cached = await options.storage.getCached(peer.id)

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
          timeoutMs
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
        if (status < 200 || status >= 300 || !isValidPeerUsageResponse(body)) {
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
              error: `HTTP ${status}`
            },
            snapshot: cached
          }
        }

        const now = Date.now()
        const fresh: CachedPeerSnapshot = {
          peerId: peer.id,
          machineId: body.machineId,
          alias: body.alias || peer.name,
          platform: body.platform,
          lastSyncedAt: now,
          buckets: body.buckets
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
