import crypto from 'node:crypto'
import os from 'node:os'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { FileScanCache } from './adapters/index.ts'
import {
  type MachineBucketsInput,
  PLUGIN_VERSION,
  buildDashboardSnapshot,
  buildExportData,
  buildPeerUsageResponse,
  formatCostUsd,
  formatSummaryText,
  formatTokensCompact,
  runLocalScan
} from './aggregator.ts'
import {
  type CachedPeerSnapshot,
  type PeerStorageAdapter,
  discoverPairedOrcaPeers,
  pullRemotePeers,
  testPeerConnection
} from './peer-client.ts'
import { PeerHttpServer } from './peer-server.ts'
import { cloneDefaultPricing, sanitizePricingTable } from './pricing.ts'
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
  fileCacheMeta: 'fileScanCacheMeta:v1',
  fileCacheChunkPrefix: 'fileScanCacheChunk:v1:',
  pricing: 'pricingTable:v1',
  peerCachePrefix: 'peerCache:v1:'
} as const

const MAX_CACHE_CHUNK_BYTES = 200_000

const SECRET_KEYS = {
  peerAuthToken: 'peerAuthToken'
} as const

const STATUS_BAR_ID = 'token-usage-today'

interface WorkerRuntime {
  orca: OrcaWorkerApi
  disposables: Disposable[]
  peerServer: PeerHttpServer
  refreshTimer: ReturnType<typeof setInterval> | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  scanInFlight: Promise<void> | null
  machineId: string
  settings: PluginSettingsState
  pricing: PricingTable
  localBuckets: AggregatedBucket[]
  sources: SourceStatus[]
  peerStatuses: PeerStatus[]
  peerSnapshots: CachedPeerSnapshot[]
  lastScanAt: number | null
  secretsProtection: 'os-keyring' | 'unavailable'
  disposed: boolean
}

let activeRuntime: WorkerRuntime | null = null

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
  if (
    provider !== 'antigravity' &&
    provider !== 'codex' &&
    provider !== 'kimi' &&
    provider !== 'claude'
  ) {
    return null
  }
  if (typeof o.path !== 'string' || !o.path.trim()) return null
  return {
    id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : crypto.randomUUID(),
    provider,
    path: o.path.trim(),
    label: typeof o.label === 'string' ? o.label.trim() : undefined,
    enabled: o.enabled !== false
  }
}

function validateRemotePeer(item: unknown): RemotePeerConfig | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const o = item as Record<string, unknown>
  if (typeof o.baseUrl !== 'string' || !o.baseUrl.trim()) return null
  const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim() : o.baseUrl.trim()
  return {
    id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : crypto.randomUUID(),
    name,
    baseUrl: o.baseUrl.trim().replace(/\/+$/, ''),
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
    enableWslScan: bool('enableWslScan', false),
    showCostInStatusBar: bool('showCostInStatusBar', true),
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

async function loadFileCache(orca: OrcaWorkerApi): Promise<FileScanCache> {
  const merged: FileScanCache = {}
  try {
    const meta = await orca.storage.get(STORAGE_KEYS.fileCacheMeta)
    const chunkCount =
      meta && typeof meta === 'object' && !Array.isArray(meta) && typeof meta.chunks === 'number'
        ? Math.max(0, Math.min(200, Math.floor(meta.chunks)))
        : 0
    if (chunkCount === 0) return merged

    const chunks = await Promise.all(
      Array.from({ length: chunkCount }, (_, i) =>
        orca.storage.get(`${STORAGE_KEYS.fileCacheChunkPrefix}${i}`).catch(() => null)
      )
    )
    for (const chunk of chunks) {
      if (chunk && typeof chunk === 'object' && !Array.isArray(chunk)) {
        Object.assign(merged, chunk as unknown as FileScanCache)
      }
    }
  } catch {
    // Corrupted or empty cache
  }
  return merged
}

async function saveFileCache(orca: OrcaWorkerApi, cache: FileScanCache): Promise<void> {
  try {
    const entries = Object.entries(cache)
    const chunks: FileScanCache[] = []
    let current: FileScanCache = {}
    let currentBytes = 2

    for (const [k, v] of entries) {
      const entrySize = Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8')
      if (currentBytes + entrySize > MAX_CACHE_CHUNK_BYTES && Object.keys(current).length > 0) {
        chunks.push(current)
        current = {}
        currentBytes = 2
      }
      current[k] = v
      currentBytes += entrySize
    }
    if (Object.keys(current).length > 0) {
      chunks.push(current)
    }

    const prevMeta = await orca.storage.get(STORAGE_KEYS.fileCacheMeta).catch(() => null)
    const prevCount =
      prevMeta &&
      typeof prevMeta === 'object' &&
      !Array.isArray(prevMeta) &&
      typeof prevMeta.chunks === 'number'
        ? Math.floor(prevMeta.chunks)
        : 0

    await Promise.all(
      chunks.map((chunk, i) =>
        orca.storage.set(
          `${STORAGE_KEYS.fileCacheChunkPrefix}${i}`,
          chunk as unknown as JsonValue
        )
      )
    )
    await orca.storage.set(STORAGE_KEYS.fileCacheMeta, { chunks: chunks.length })

    // Clean up obsolete trailing chunks if cache shrank
    for (let i = chunks.length; i < prevCount; i++) {
      await orca.storage.delete(`${STORAGE_KEYS.fileCacheChunkPrefix}${i}`).catch(() => {})
    }
  } catch (err) {
    orca.log(
      `[storage] Failed to persist file cache: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

function createPeerStorageAdapter(orca: OrcaWorkerApi): PeerStorageAdapter {
  return {
    async getCached(peerId: string): Promise<CachedPeerSnapshot | null> {
      try {
        const raw = await orca.storage.get(`${STORAGE_KEYS.peerCachePrefix}${peerId}`)
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return raw as unknown as CachedPeerSnapshot
        }
      } catch {
        // Ignore
      }
      return null
    },
    async setCached(peerId: string, snapshot: CachedPeerSnapshot): Promise<void> {
      try {
        await orca.storage.set(
          `${STORAGE_KEYS.peerCachePrefix}${peerId}`,
          snapshot as unknown as JsonValue
        )
      } catch {
        // Ignore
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

function assembleMachineBuckets(rt: WorkerRuntime): MachineBucketsInput[] {
  const localMachine = buildLocalMachineSummary(rt)
  const list: MachineBucketsInput[] = [
    {
      machine: localMachine,
      buckets: rt.localBuckets
    }
  ]

  const statusByPeerId = new Map(rt.peerStatuses.map((s) => [s.id, s]))
  for (const snap of rt.peerSnapshots) {
    if (snap.machineId === rt.machineId) continue
    const peerSt = statusByPeerId.get(snap.peerId)
    list.push({
      machine: {
        machineId: snap.machineId,
        alias: snap.alias || peerSt?.name || snap.machineId,
        platform: snap.platform || 'unknown',
        isLocal: false,
        status: peerSt?.status === 'online' ? 'online' : 'offline',
        lastSyncedAt: snap.lastSyncedAt
      },
      buckets: snap.buckets
    })
  }
  return list
}

function makeSnapshot(
  rt: WorkerRuntime,
  query?: Partial<DashboardQuery>
): DashboardSnapshot {
  return buildDashboardSnapshot({
    query,
    localMachine: buildLocalMachineSummary(rt),
    machineBuckets: assembleMachineBuckets(rt),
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
  const text = rt.settings.showCostInStatusBar
    ? `${tokenText} · ${formatCostUsd(todayCostUsd)}`
    : `${tokenText} tok`

  const tooltip = [
    `Today: ${todayTokens.toLocaleString('en-US')} tokens (${formatCostUsd(todayCostUsd)})`,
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

async function syncPeerServer(rt: WorkerRuntime): Promise<void> {
  let token: string | null = null
  try {
    token = await rt.orca.secrets.get(SECRET_KEYS.peerAuthToken)
  } catch {
    token = null
  }
  await rt.peerServer.reconfigure({
    enabled: rt.settings.peerServerEnabled,
    host: rt.settings.peerServerHost,
    port: rt.settings.peerServerPort,
    token
  })
}

async function performRefresh(rt: WorkerRuntime, forceFull = false): Promise<void> {
  if (rt.disposed) return
  if (rt.scanInFlight && !forceFull) {
    return rt.scanInFlight
  }

  const run = (async () => {
    try {
      const cache = forceFull ? {} : await loadFileCache(rt.orca)
      const localRes = await runLocalScan({
        machineId: rt.machineId,
        platform: process.platform,
        settings: rt.settings,
        cache,
        orca: rt.orca
      })
      if (rt.disposed) return

      rt.localBuckets = localRes.buckets
      rt.sources = localRes.sources
      rt.lastScanAt = localRes.lastScanAt
      await saveFileCache(rt.orca, localRes.updatedCache)

      // Pull remote peers concurrently if any configured
      if (rt.settings.remotePeers.length > 0) {
        let token: string | null = null
        try {
          token = await rt.orca.secrets.get(SECRET_KEYS.peerAuthToken)
        } catch {
          token = null
        }
        const peerSync = await pullRemotePeers({
          peers: rt.settings.remotePeers,
          token,
          storage: createPeerStorageAdapter(rt.orca),
          timeoutMs: 4000
        })
        if (!rt.disposed) {
          rt.peerStatuses = peerSync.statuses
          rt.peerSnapshots = peerSync.snapshots
        }
      } else {
        rt.peerStatuses = []
        rt.peerSnapshots = []
      }

      if (rt.disposed) return
      const { todayTokens, todayCostUsd } = await updateStatusBar(rt)
      rt.orca.panels.post('usage.updated', {
        lastScanAt: rt.lastScanAt ?? Date.now(),
        todayTokens,
        todayCostUsd
      })
    } catch (err) {
      rt.orca.log(
        `[refresh] Scan failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  })()

  rt.scanInFlight = run
  try {
    await run
  } finally {
    if (rt.scanInFlight === run) {
      rt.scanInFlight = null
    }
  }
}

function scheduleDebouncedRefresh(rt: WorkerRuntime, delayMs = 1500): void {
  if (rt.disposed) return
  if (rt.debounceTimer) clearTimeout(rt.debounceTimer)
  rt.debounceTimer = setTimeout(() => {
    rt.debounceTimer = null
    void performRefresh(rt, false)
  }, delayMs)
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

  rt.disposables.push(
    orca.panels.handle('usage.getDashboard', async (input) => {
      if (rt.lastScanAt === null) {
        await performRefresh(rt, false)
      }
      return makeSnapshot(rt, input)
    }),

    orca.panels.handle('usage.refresh', async (input) => {
      await performRefresh(rt, Boolean(input?.forceFull))
      return makeSnapshot(rt, input?.query)
    }),

    orca.panels.handle('usage.export', async (input) => {
      if (rt.lastScanAt === null) {
        await performRefresh(rt, false)
      }
      const snap = makeSnapshot(rt, input.query)
      return buildExportData(snap, input.format)
    }),

    orca.panels.handle('sources.setEnabled', async ({ provider, enabled }) => {
      const settingKeyMap: Record<LocalProviderId, string> = {
        antigravity: 'enableAntigravity',
        codex: 'enableCodex',
        kimi: 'enableKimi',
        claude: 'enableClaude'
      }
      await orca.settings.set(settingKeyMap[provider], Boolean(enabled))
      const raw = await orca.settings.get()
      rt.settings = readSettingsFromRecord(raw)
      await performRefresh(rt, false)
      return { ok: true as const }
    }),

    orca.panels.handle('sources.setWslEnabled', async ({ enabled }) => {
      await orca.settings.set('enableWslScan', Boolean(enabled))
      const raw = await orca.settings.get()
      rt.settings = readSettingsFromRecord(raw)
      await performRefresh(rt, false)
      return { ok: true as const }
    }),

    orca.panels.handle('sources.saveCustomPaths', async ({ customPaths }) => {
      const sanitized = (Array.isArray(customPaths) ? customPaths : [])
        .map(validateCustomPath)
        .filter((x): x is CustomSourcePath => x !== null)
      await orca.settings.set('customPathsJson', JSON.stringify(sanitized))
      const raw = await orca.settings.get()
      rt.settings = readSettingsFromRecord(raw)
      await performRefresh(rt, false)
      return { ok: true as const }
    }),

    orca.panels.handle('pricing.save', async ({ pricing }) => {
      rt.pricing = sanitizePricingTable(pricing)
      await orca.storage.set(STORAGE_KEYS.pricing, rt.pricing as unknown as JsonValue)
      await updateStatusBar(rt)
      return { ok: true as const, pricing: rt.pricing }
    }),

    orca.panels.handle('pricing.reset', async () => {
      rt.pricing = cloneDefaultPricing()
      await orca.storage.set(STORAGE_KEYS.pricing, rt.pricing as unknown as JsonValue)
      await updateStatusBar(rt)
      return { ok: true as const, pricing: rt.pricing }
    }),

    orca.panels.handle('peer.updateServer', async (input) => {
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
      const raw = await orca.settings.get()
      rt.settings = readSettingsFromRecord(raw)
      await syncPeerServer(rt)
      return { ok: true as const, status: rt.peerServer.getStatus() }
    }),

    orca.panels.handle('peer.setToken', async ({ token }) => {
      const cleaned = typeof token === 'string' ? token.trim() : ''
      if (cleaned) {
        await orca.secrets.set(SECRET_KEYS.peerAuthToken, cleaned)
      } else {
        await orca.secrets.delete(SECRET_KEYS.peerAuthToken)
      }
      await syncPeerServer(rt)
      const status = rt.peerServer.getStatus()
      return { ok: true as const, hasToken: status.hasToken, status }
    }),

    orca.panels.handle('peer.generateToken', async () => {
      const token = crypto.randomBytes(24).toString('base64url')
      await orca.secrets.set(SECRET_KEYS.peerAuthToken, token)
      await syncPeerServer(rt)
      return { ok: true as const, token, status: rt.peerServer.getStatus() }
    }),

    orca.panels.handle('peer.saveRemotes', async ({ peers }) => {
      const sanitized = (Array.isArray(peers) ? peers : [])
        .map(validateRemotePeer)
        .filter((x): x is RemotePeerConfig => x !== null)
      await orca.settings.set('remotePeersJson', JSON.stringify(sanitized))
      const raw = await orca.settings.get()
      rt.settings = readSettingsFromRecord(raw)
      await performRefresh(rt, false)
      return { ok: true as const, peers: rt.peerStatuses }
    }),

    orca.panels.handle('peer.testConnection', async ({ baseUrl }) => {
      let token: string | null = null
      try {
        token = await orca.secrets.get(SECRET_KEYS.peerAuthToken)
      } catch {
        token = null
      }
      return testPeerConnection({ baseUrl, token, timeoutMs: 4000 })
    }),

    orca.panels.handle('peer.discoverOrca', async () => {
      return discoverPairedOrcaPeers(rt.settings.peerServerPort || 17831)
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
      return `Refreshed Token Usage. Today: ${formatTokensCompact(todaySnap.kpis.totalTokens)} tokens (${formatCostUsd(todaySnap.kpis.estimatedCostUsd)}).`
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

  // React to Settings changes made in Orca Settings UI
  rt.disposables.push(
    orca.settings.onDidChange(() => {
      void (async () => {
        try {
          const raw = await orca.settings.get()
          rt.settings = readSettingsFromRecord(raw)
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
    disposables: [],
    peerServer: null as unknown as PeerHttpServer,
    refreshTimer: null,
    debounceTimer: null,
    scanInFlight: null,
    machineId,
    settings,
    pricing,
    localBuckets: [],
    sources: [],
    peerStatuses: [],
    peerSnapshots: [],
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
    (msg) => orca.log(msg)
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
