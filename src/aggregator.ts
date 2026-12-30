import fs from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  type FileScanCache,
  type UsageAdapter,
  recordsToCompactBuckets,
  resolveSqliteDbPath
} from './adapters/index.ts'
import { antigravityAdapter } from './adapters/antigravity.ts'
import { claudeAdapter } from './adapters/claude.ts'
import { clineAdapter, kilocodeAdapter, roocodeAdapter } from './adapters/cline-family.ts'
import { codexAdapter } from './adapters/codex.ts'
import { dshAdapter } from './adapters/dsh.ts'
import { geminiCliAdapter } from './adapters/gemini-cli.ts'
import { grokAdapter } from './adapters/grok.ts'
import { hermesAdapter } from './adapters/hermes.ts'
import { kimiAdapter } from './adapters/kimi.ts'
import { minimaxAdapter } from './adapters/minimax.ts'
import { mimocodeAdapter, opencodeAdapter } from './adapters/opencode-sqlite.ts'
import { piAdapter } from './adapters/pi.ts'
import { zcodeAdapter } from './adapters/zcode.ts'
import {
  type OrcaEnrichmentData,
  buildOrcaFallbackBuckets,
  enrichBucketsWithOrca,
  fetchOrcaEnrichment
} from './adapters/orca-fallback.ts'
import { discoverSystemLocalPathsAsync } from './paths.ts'
import { sanitizeRemoteBucket } from './peer-client.ts'
import { estimateCostUsd } from './pricing.ts'
import { PROVIDER_LABELS, formatProviderLabel, isLocalProviderEnabled } from './providers.ts'
import type {
  AggregatedBucket,
  DailyHeatmapCell,
  DashboardQuery,
  DashboardSnapshot,
  DiscoveredSourcePath,
  ExportResult,
  KpiSummary,
  LocalProviderId,
  MachineSummary,
  ModelBreakdownRow,
  PeerServerStatus,
  PeerStatus,
  PeerUsageResponse,
  PluginSettingsState,
  PricingTable,
  ProjectBreakdownRow,
  ProviderBreakdownRow,
  ProviderId,
  SourceStatus,
  TimeRangeId,
  UsageOrigin
} from './types.ts'

function loadPluginVersion(): string {
  try {
    const raw = JSON.parse(
      fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')
    ) as { version?: unknown }
    if (typeof raw.version === 'string' && raw.version.trim()) {
      return raw.version.trim()
    }
  } catch {
    // Fallback if manifest cannot be read
  }
  return '0.0.0'
}

export const PLUGIN_VERSION = loadPluginVersion()
export const HEATMAP_DAYS = 365
export const EPHEMERAL_AGY_CACHE_KEY_PREFIX = 'antigravity::orca::'
export const MAX_EPHEMERAL_ARCHIVE_ENTRIES = 2000

const FORBIDDEN_ARCHIVE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface ArchivedEphemeralSession {
  archivedAt: number
  buckets: AggregatedBucket[]
}

export type EphemeralSessionArchive = Record<string, ArchivedEphemeralSession>

export function isEphemeralAntigravityCacheKey(key: string): boolean {
  return key.startsWith(EPHEMERAL_AGY_CACHE_KEY_PREFIX)
}

function archiveSessionLastActivityMs(entry: ArchivedEphemeralSession): number {
  let maxTs = 0
  for (const b of entry.buckets) {
    if (b.lastTimestampMs > maxTs) maxTs = b.lastTimestampMs
  }
  return maxTs > 0 ? maxTs : entry.archivedAt
}

interface SessionCoverage {
  totalTokens: number
  turns: number
}

function computeBucketsCoverage(buckets: readonly AggregatedBucket[]): SessionCoverage {
  let totalTokens = 0
  let turns = 0
  for (const b of buckets) {
    totalTokens += bucketTotalTokens(b)
    turns += b.turns
  }
  return { totalTokens, turns }
}

function liveCoversArchived(live: SessionCoverage, archived: SessionCoverage): boolean {
  return live.totalTokens >= archived.totalTokens && live.turns >= archived.turns
}

function isRicherCoverage(a: SessionCoverage, b: SessionCoverage): boolean {
  return a.totalTokens > b.totalTokens || (a.totalTokens === b.totalTokens && a.turns > b.turns)
}

function counterMapToRecord(map: ReadonlyMap<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, value] of map.entries()) {
    if (key === '__proto__') {
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true
      })
    } else {
      out[key] = value
    }
  }
  return out
}

function sanitizeArchivedBucket(raw: unknown): AggregatedBucket | null {
  const clean = sanitizeRemoteBucket(raw)
  if (!clean) return null
  if (clean.provider !== 'antigravity' || clean.sessionIds.length === 0) return null
  const o = raw as Record<string, unknown>
  const workspacePath =
    typeof o.workspacePath === 'string' && o.workspacePath.trim()
      ? o.workspacePath.trim()
      : undefined
  return {
    ...clean,
    origin: 'orca',
    ...(workspacePath ? { workspacePath } : {})
  }
}

export function capEphemeralArchive(
  archive: EphemeralSessionArchive,
  maxEntries: number = MAX_EPHEMERAL_ARCHIVE_ENTRIES
): { archive: EphemeralSessionArchive; evicted: boolean } {
  const limit = Math.max(1, Math.floor(Number.isFinite(maxEntries) ? maxEntries : MAX_EPHEMERAL_ARCHIVE_ENTRIES))
  const entries = Object.entries(archive)
  if (entries.length <= limit) {
    return { archive, evicted: false }
  }
  entries.sort(
    ([, a], [, b]) =>
      archiveSessionLastActivityMs(b) - archiveSessionLastActivityMs(a) ||
      b.archivedAt - a.archivedAt
  )
  const trimmed: EphemeralSessionArchive = {}
  for (const [k, v] of entries.slice(0, limit)) {
    trimmed[k] = v
  }
  return { archive: trimmed, evicted: true }
}

export function sanitizeEphemeralArchive(
  raw: unknown,
  maxEntries: number = MAX_EPHEMERAL_ARCHIVE_ENTRIES
): EphemeralSessionArchive {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const out: EphemeralSessionArchive = {}
  const now = Date.now()
  for (const [sessionId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!sessionId || !sessionId.trim() || FORBIDDEN_ARCHIVE_KEYS.has(sessionId)) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const rec = value as Record<string, unknown>
    if (!Array.isArray(rec.buckets)) continue
    const buckets: AggregatedBucket[] = []
    for (const rawBucket of rec.buckets) {
      const clean = sanitizeArchivedBucket(rawBucket)
      if (clean) buckets.push(clean)
    }
    if (buckets.length === 0) continue
    const archivedAt =
      typeof rec.archivedAt === 'number' && Number.isFinite(rec.archivedAt) && rec.archivedAt > 0
        ? Math.floor(rec.archivedAt)
        : now
    out[sessionId] = {
      archivedAt,
      buckets: mergeBuckets(buckets)
    }
  }
  return capEphemeralArchive(out, maxEntries).archive
}

export { PROVIDER_LABELS }

export const ALL_LOCAL_ADAPTERS: readonly UsageAdapter[] = [
  antigravityAdapter,
  codexAdapter,
  kimiAdapter,
  claudeAdapter,
  grokAdapter,
  opencodeAdapter,
  zcodeAdapter,
  hermesAdapter,
  minimaxAdapter,
  mimocodeAdapter,
  geminiCliAdapter,
  dshAdapter,
  clineAdapter,
  roocodeAdapter,
  kilocodeAdapter,
  piAdapter
]

export interface LocalScanOutput {
  buckets: AggregatedBucket[]
  sources: SourceStatus[]
  updatedCache: FileScanCache
  /** Phase-1 archive containing newly promoted/upgraded vanished sessions WITHOUT deleting superseded live entries yet. */
  preDeleteEphemeralArchive: EphemeralSessionArchive
  ephemeralArchiveAdditionsChanged: boolean
  /** Final archive after both promotions and superseded-entry deletions/evictions. */
  updatedEphemeralArchive: EphemeralSessionArchive
  ephemeralArchiveDeletionsPending: boolean
  ephemeralArchiveChanged: boolean
  lastScanAt: number
}

export interface RunLocalScanOptions {
  machineId: string
  platform: NodeJS.Platform
  settings: PluginSettingsState
  cache: FileScanCache
  previousCacheForArchive?: FileScanCache
  ephemeralArchive?: EphemeralSessionArchive
  maxEphemeralArchiveEntries?: number
  orca?: Pick<OrcaWorkerApi, 'host'>
  discoveredPaths?: DiscoveredSourcePath[]
  adapters?: readonly UsageAdapter[]
}

export async function runLocalScan(options: RunLocalScanOptions): Promise<LocalScanOutput> {
  const {
    machineId,
    platform,
    settings,
    cache,
    previousCacheForArchive,
    ephemeralArchive,
    maxEphemeralArchiveEntries = MAX_EPHEMERAL_ARCHIVE_ENTRIES,
    orca,
    adapters = ALL_LOCAL_ADAPTERS
  } = options

  const archiveSourceCache = previousCacheForArchive ?? cache
  const initialEphemeralArchive = sanitizeEphemeralArchive(
    ephemeralArchive,
    maxEphemeralArchiveEntries
  )
  let preDeleteEphemeralArchive: EphemeralSessionArchive = { ...initialEphemeralArchive }
  let nextEphemeralArchive: EphemeralSessionArchive = { ...initialEphemeralArchive }
  let ephemeralArchiveAdditionsChanged = false
  let ephemeralArchiveDeletionsPending = false
  let ephemeralArchiveChanged = false

  const discovered =
    options.discoveredPaths ??
    (await discoverSystemLocalPathsAsync(settings.enableWslScan, settings.customPaths))

  const activeOpenCodeEnvs = new Set<string>()
  if (isLocalProviderEnabled('opencode', settings)) {
    for (const d of discovered) {
      if (
        d.provider === 'opencode' &&
        d.exists &&
        resolveSqliteDbPath(d.path, 'opencode.db') !== null
      ) {
        activeOpenCodeEnvs.add(d.env)
      }
    }
  }
  const hasActiveOpenCodeDb = activeOpenCodeEnvs.size > 0

  const sources: SourceStatus[] = []
  const nextCache: FileScanCache = {}
  const rawBuckets: AggregatedBucket[] = []
  const coveredSessionIds = new Set<string>()
  const now = Date.now()

  // Scan local adapters concurrently
  const adapterTasks = adapters.map(async (adapter) => {
    const providerPaths = discovered.filter((d) => d.provider === adapter.provider)
    const enabled = isLocalProviderEnabled(adapter.provider, settings)
    if (!enabled) {
      return {
        enabled: false,
        adapter,
        providerPaths,
        result: null
      }
    }
    const result = await adapter.scan({
      machineId,
      platform,
      sources: providerPaths,
      cache,
      hasActiveOpenCodeDb,
      activeOpenCodeEnvs
    })
    return {
      enabled: true,
      adapter,
      providerPaths,
      result
    }
  })

  // Fetch Orca host enrichment concurrently with local scanning
  const enrichmentPromise: Promise<OrcaEnrichmentData> = orca
    ? fetchOrcaEnrichment(orca, platform)
    : Promise.resolve({
        workspacesById: new Map(),
        workspacesByPath: new Map(),
        sessionsById: new Map(),
        sessions: [],
        warnings: []
      })

  const [adapterResults, enrichment] = await Promise.all([
    Promise.all(adapterTasks),
    enrichmentPromise
  ])

  let antigravityScanEnabled = false
  const liveAntigravityFileKeys = new Set<string>()
  const liveAntigravitySessionIds = new Set<string>()
  const liveAntigravityCoverage = new Map<string, SessionCoverage>()
  let antigravitySourceStatus: SourceStatus | null = null

  const addLiveAntigravityCoverage = (bucket: AggregatedBucket): void => {
    const tokens = bucketTotalTokens(bucket)
    for (const sid of bucket.sessionIds) {
      liveAntigravitySessionIds.add(sid)
      const prev = liveAntigravityCoverage.get(sid)
      if (prev) {
        prev.totalTokens += tokens
        prev.turns += bucket.turns
      } else {
        liveAntigravityCoverage.set(sid, { totalTokens: tokens, turns: bucket.turns })
      }
    }
  }

  for (const item of adapterResults) {
    if (!item.enabled || !item.result) {
      // Preserve prior cache entries (especially antigravity::orca::*) while a provider is disabled;
      // display suppression happens strictly at aggregation/output time, never by destroying cache/archive.
      const providerPrefix = `${item.adapter.provider}::`
      for (const [key, entry] of Object.entries(archiveSourceCache)) {
        if (
          key.startsWith(providerPrefix) ||
          (item.adapter.provider === 'antigravity' && key.startsWith('ag-sum::'))
        ) {
          nextCache[key] = entry
        }
      }
      sources.push({
        provider: item.adapter.provider,
        label: item.adapter.label,
        enabled: false,
        discoveredPaths: item.providerPaths.map((p) => ({
          id: p.id,
          path: p.path,
          label: p.label,
          env: p.env,
          origin: p.origin,
          exists: p.exists,
          custom: p.custom,
          fileCount: 0
        })),
        fileCount: 0,
        sessionCount: 0,
        lastScanAt: null,
        warnings: []
      })
      continue
    }

    const res = item.result
    const isAntigravity = res.provider === 'antigravity'
    if (isAntigravity) {
      antigravityScanEnabled = true
    }

    const freshBuckets = recordsToCompactBuckets(res.records, { splitBySession: true })
    let combined = [...res.cachedBuckets, ...freshBuckets]
    const parsedLiveSessionIds = new Set<string>()
    for (const b of combined) {
      for (const sid of b.sessionIds) {
        parsedLiveSessionIds.add(sid)
      }
    }

    const failedFileKeys = new Set(res.failedFileKeys ?? [])
    const recoveredSessionIds = new Set<string>()
    const downgradedSamePathSessionIds = new Set<string>()
    const upgradedSamePathBuckets: AggregatedBucket[] = []

    // Preserve unchanged cache entries that still exist, newly parsed ones,
    // prior cached entries for active files that failed/were unreadable (including on Full Rescan),
    // and fuller prior snapshots when an ephemeral antigravity::orca::* DB is partially rewritten or emptied.
    for (const key of res.activeFileKeys) {
      if (isAntigravity) liveAntigravityFileKeys.add(key)
      if (res.updatedCacheEntries[key]) {
        const freshEntry = res.updatedCacheEntries[key]!
        const priorEntry = cache[key] ?? archiveSourceCache[key]
        if (
          isAntigravity &&
          isEphemeralAntigravityCacheKey(key) &&
          priorEntry &&
          priorEntry.buckets.length > 0
        ) {
          const freshCov = computeBucketsCoverage(freshEntry.buckets)
          const priorCov = computeBucketsCoverage(priorEntry.buckets)
          if (!liveCoversArchived(freshCov, priorCov)) {
            nextCache[key] = {
              ...freshEntry,
              sessionCount: priorEntry.sessionCount,
              buckets: priorEntry.buckets,
              warnings: priorEntry.warnings
            }
            for (const b of freshEntry.buckets) {
              for (const sid of b.sessionIds) downgradedSamePathSessionIds.add(sid)
            }
            for (const b of priorEntry.buckets) {
              upgradedSamePathBuckets.push(b)
              for (const sid of b.sessionIds) {
                downgradedSamePathSessionIds.add(sid)
                if (!parsedLiveSessionIds.has(sid)) {
                  recoveredSessionIds.add(sid)
                }
              }
            }
            continue
          }
        }
        nextCache[key] = freshEntry
      } else if (cache[key]) {
        const prevEntry = cache[key]!
        nextCache[key] = prevEntry
        if (failedFileKeys.has(key)) {
          for (const b of prevEntry.buckets) {
            if (b.sessionIds.some((sid) => parsedLiveSessionIds.has(sid))) continue
            combined.push(b)
            for (const sid of b.sessionIds) recoveredSessionIds.add(sid)
          }
        }
      } else if (
        (failedFileKeys.has(key) || isEphemeralAntigravityCacheKey(key)) &&
        archiveSourceCache[key]
      ) {
        const prevEntry = archiveSourceCache[key]!
        nextCache[key] = prevEntry
        for (const b of prevEntry.buckets) {
          if (b.sessionIds.some((sid) => parsedLiveSessionIds.has(sid))) continue
          combined.push(b)
          for (const sid of b.sessionIds) recoveredSessionIds.add(sid)
        }
      }
    }

    if (downgradedSamePathSessionIds.size > 0) {
      combined = combined.filter(
        (b) =>
          !(
            b.sessionIds.length > 0 &&
            b.sessionIds.every((sid) => downgradedSamePathSessionIds.has(sid))
          )
      )
      combined.push(...upgradedSamePathBuckets)
    }

    for (const b of combined) {
      rawBuckets.push(b)
      for (const sid of b.sessionIds) {
        coveredSessionIds.add(sid)
      }
      if (isAntigravity) {
        addLiveAntigravityCoverage(b)
      }
    }

    const statusEntry: SourceStatus = {
      provider: res.provider,
      label: item.adapter.label,
      enabled: true,
      discoveredPaths: res.pathHealth,
      fileCount: res.fileCount,
      sessionCount: res.sessionCount + recoveredSessionIds.size,
      lastScanAt: now,
      warnings: res.warnings
    }
    if (isAntigravity) {
      antigravitySourceStatus = statusEntry
    }
    sources.push(statusEntry)
  }

  // If antigravity was disabled or omitted from adapter list, ensure any ephemeral Orca cache entries remain intact
  if (!antigravityScanEnabled) {
    for (const [key, entry] of Object.entries(archiveSourceCache)) {
      if (isEphemeralAntigravityCacheKey(key) && !(key in nextCache)) {
        nextCache[key] = entry
      }
    }
  }

  // Enrich local buckets with Orca project names, branches, and 'orca' origin attribution
  const enrichedLocalBuckets = enrichBucketsWithOrca(rawBuckets, enrichment, platform)

  // Persistent read-only archive for vanished Orca Antigravity ephemeral session directories
  // (%APPDATA%/orca/agy-sessions/<hash>), which Orca deletes when workers/worktrees are cleaned up.
  const archivedAntigravityBuckets: AggregatedBucket[] = []
  const supersededLiveAntigravitySessionIds = new Set<string>()
  if (antigravityScanEnabled) {
    const sumLiveCoverageForSids = (sids: ReadonlySet<string>): SessionCoverage => {
      let totalTokens = 0
      let turns = 0
      for (const sid of sids) {
        const cov = liveAntigravityCoverage.get(sid)
        if (cov) {
          totalTokens += cov.totalTokens
          turns += cov.turns
        }
      }
      return { totalTokens, turns }
    }

    const collectEntrySids = (
      archivedSid: string,
      entry: ArchivedEphemeralSession
    ): Set<string> => {
      const sids = new Set<string>([archivedSid])
      for (const b of entry.buckets) {
        for (const sid of b.sessionIds) sids.add(sid)
      }
      return sids
    }

    // 1. Identify archived entries strictly superseded by live on-disk DBs
    //    (live totalTokens >= archived totalTokens && live turns >= archived turns).
    //    Retain them in preDeleteEphemeralArchive until Phase 2 commits fileScanCache,
    //    and remove them in nextEphemeralArchive (Phase 3) so a cache-write failure never loses data.
    const supersededArchivedSids = new Set<string>()
    for (const [archivedSid, entry] of Object.entries(initialEphemeralArchive)) {
      const entrySids = collectEntrySids(archivedSid, entry)
      const overlappingLive = new Set<string>()
      for (const sid of entrySids) {
        if (liveAntigravitySessionIds.has(sid)) overlappingLive.add(sid)
      }
      if (overlappingLive.size === 0) continue

      const archivedCov = computeBucketsCoverage(entry.buckets)
      const liveCov = sumLiveCoverageForSids(overlappingLive)
      if (liveCoversArchived(liveCov, archivedCov)) {
        supersededArchivedSids.add(archivedSid)
      }
    }

    // 2. Promote newly vanished antigravity::orca::* cache entries into preDeleteEphemeralArchive
    const vanishedBySession = new Map<string, AggregatedBucket[]>()
    for (const [cacheKey, entry] of Object.entries(archiveSourceCache)) {
      if (!isEphemeralAntigravityCacheKey(cacheKey)) continue
      if (liveAntigravityFileKeys.has(cacheKey)) continue
      if (!entry || !Array.isArray(entry.buckets) || entry.buckets.length === 0) continue

      // Group buckets within this vanished file by sessionId
      const fileBucketsBySession = new Map<string, AggregatedBucket[]>()
      for (const rawBucket of entry.buckets) {
        const clean = sanitizeArchivedBucket(rawBucket)
        if (!clean) continue
        const primarySid = clean.sessionIds[0]!
        if (!primarySid || FORBIDDEN_ARCHIVE_KEYS.has(primarySid)) continue
        const list = fileBucketsBySession.get(primarySid)
        if (list) list.push(clean)
        else fileBucketsBySession.set(primarySid, [clean])
      }

      for (const [sid, fileBuckets] of fileBucketsBySession.entries()) {
        const fileCov = computeBucketsCoverage(fileBuckets)
        const liveCov = liveAntigravityCoverage.get(sid)
        if (liveCov && liveCoversArchived(liveCov, fileCov)) {
          continue
        }
        const existingVanished = vanishedBySession.get(sid)
        if (
          !existingVanished ||
          isRicherCoverage(fileCov, computeBucketsCoverage(existingVanished))
        ) {
          vanishedBySession.set(sid, fileBuckets)
        }
      }
    }

    for (const [sid, vanishedBuckets] of vanishedBySession.entries()) {
      const enrichedVanished = mergeBuckets(
        enrichBucketsWithOrca(vanishedBuckets, enrichment, platform).map((b) => ({
          ...b,
          origin: 'orca' as const
        }))
      )
      const vanishedCov = computeBucketsCoverage(enrichedVanished)
      const liveCov = liveAntigravityCoverage.get(sid)
      if (liveCov && liveCoversArchived(liveCov, vanishedCov)) {
        continue
      }
      const prevArchived = preDeleteEphemeralArchive[sid]
      if (
        !prevArchived ||
        isRicherCoverage(vanishedCov, computeBucketsCoverage(prevArchived.buckets))
      ) {
        preDeleteEphemeralArchive[sid] = {
          archivedAt: now,
          buckets: enrichedVanished
        }
        ephemeralArchiveAdditionsChanged = true
      }
    }

    // 3. Build final post-delete archive (removing superseded live entries) and enforce bounded size.
    //    Keep preDeleteEphemeralArchive padded by supersededArchivedSids.size so Phase 1 never
    //    prematurely evicts a superseded entry before Phase 2 durably commits fileScanCache.
    if (ephemeralArchiveAdditionsChanged) {
      const cappedPreDelete = capEphemeralArchive(
        preDeleteEphemeralArchive,
        maxEphemeralArchiveEntries + supersededArchivedSids.size
      )
      preDeleteEphemeralArchive = cappedPreDelete.archive
    }

    const postDeleteArchive: EphemeralSessionArchive = {}
    for (const [sid, entry] of Object.entries(preDeleteEphemeralArchive)) {
      if (supersededArchivedSids.has(sid)) continue
      postDeleteArchive[sid] = entry
    }
    const cappedFinal = capEphemeralArchive(postDeleteArchive, maxEphemeralArchiveEntries)
    nextEphemeralArchive = cappedFinal.archive
    ephemeralArchiveDeletionsPending =
      supersededArchivedSids.size > 0 ||
      cappedFinal.evicted ||
      Object.keys(nextEphemeralArchive).length < Object.keys(preDeleteEphemeralArchive).length
    ephemeralArchiveChanged = ephemeralArchiveAdditionsChanged || ephemeralArchiveDeletionsPending

    // 4. Emit archived vanished Orca Antigravity buckets.
    //    If a smaller live mirror shares sessionId with a fuller archived snapshot,
    //    emit ONLY the fuller archived copy and suppress the smaller live copy (zero double-counting).
    const emittedNonLiveArchivedSessions = new Set<string>()
    for (const [sid, entry] of Object.entries(nextEphemeralArchive)) {
      const entrySids = collectEntrySids(sid, entry)
      const overlappingLive = new Set<string>()
      for (const id of entrySids) {
        if (liveAntigravitySessionIds.has(id)) overlappingLive.add(id)
      }
      if (overlappingLive.size > 0) {
        const archivedCov = computeBucketsCoverage(entry.buckets)
        const liveCov = sumLiveCoverageForSids(overlappingLive)
        if (liveCoversArchived(liveCov, archivedCov)) {
          continue
        }
        for (const liveSid of overlappingLive) {
          supersededLiveAntigravitySessionIds.add(liveSid)
        }
      } else {
        emittedNonLiveArchivedSessions.add(sid)
      }
      const enrichedEntry = enrichBucketsWithOrca(entry.buckets, enrichment, platform)
      archivedAntigravityBuckets.push(...enrichedEntry)
      coveredSessionIds.add(sid)
      for (const b of enrichedEntry) {
        for (const id of b.sessionIds) coveredSessionIds.add(id)
      }
    }
    if (antigravitySourceStatus && emittedNonLiveArchivedSessions.size > 0) {
      antigravitySourceStatus.sessionCount += emittedNonLiveArchivedSessions.size
    }
  }

  const finalLocalBuckets =
    supersededLiveAntigravitySessionIds.size > 0
      ? enrichedLocalBuckets.filter(
          (b) =>
            !(
              b.provider === 'antigravity' &&
              b.sessionIds.length > 0 &&
              b.sessionIds.every((id) => supersededLiveAntigravitySessionIds.has(id))
            )
        )
      : enrichedLocalBuckets

  // Add Orca fallback summary buckets for agents not covered by dedicated local adapters
  const fallback = buildOrcaFallbackBuckets({
    enrichment,
    coveredSessionIds,
    machineId,
    platform
  })
  sources.push(fallback.sourceStatus)

  const mergedBuckets = mergeBuckets([
    ...finalLocalBuckets,
    ...archivedAntigravityBuckets,
    ...fallback.buckets
  ])

  return {
    buckets: mergedBuckets,
    sources,
    updatedCache: nextCache,
    preDeleteEphemeralArchive,
    ephemeralArchiveAdditionsChanged,
    updatedEphemeralArchive: nextEphemeralArchive,
    ephemeralArchiveDeletionsPending,
    ephemeralArchiveChanged,
    lastScanAt: now
  }
}

export function mergeBuckets(buckets: AggregatedBucket[]): AggregatedBucket[] {
  const map = new Map<string, AggregatedBucket>()
  for (const b of buckets) {
    const key = [
      b.day,
      b.hour,
      b.provider,
      b.model,
      b.origin,
      b.env,
      b.isSubagent ? '1' : '0',
      b.projectName,
      b.branch ?? '',
      b.granularity
    ].join('|')
    let acc = map.get(key)
    if (!acc) {
      acc = {
        ...b,
        sessionIds: [...b.sessionIds]
      }
      map.set(key, acc)
    } else {
      acc.inputTokens += b.inputTokens
      acc.cacheReadTokens += b.cacheReadTokens
      acc.cacheWriteTokens += b.cacheWriteTokens
      acc.outputTokens += b.outputTokens
      acc.reasoningTokens += b.reasoningTokens
      acc.turns += b.turns
      for (const sid of b.sessionIds) {
        if (!acc.sessionIds.includes(sid)) acc.sessionIds.push(sid)
      }
      if (!acc.workspacePath && b.workspacePath) acc.workspacePath = b.workspacePath
      if (b.firstTimestampMs < acc.firstTimestampMs) acc.firstTimestampMs = b.firstTimestampMs
      if (b.lastTimestampMs > acc.lastTimestampMs) acc.lastTimestampMs = b.lastTimestampMs
    }
  }
  return [...map.values()]
}

export function bucketTotalTokens(b: {
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}): number {
  return (
    b.inputTokens +
    b.cacheReadTokens +
    b.cacheWriteTokens +
    b.outputTokens +
    b.reasoningTokens
  )
}

export function resolveRangeBounds(range: TimeRangeId, nowMs: number = Date.now()): {
  fromMs: number
  toMs: number
  fromDay: string | null
} {
  const now = new Date(nowMs)
  const todayStartUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const dayMs = 86_400_000

  switch (range) {
    case 'today': {
      return {
        fromMs: todayStartUtc,
        toMs: nowMs,
        fromDay: new Date(todayStartUtc).toISOString().slice(0, 10)
      }
    }
    case '7d': {
      const fromMs = todayStartUtc - 6 * dayMs
      return { fromMs, toMs: nowMs, fromDay: new Date(fromMs).toISOString().slice(0, 10) }
    }
    case '30d': {
      const fromMs = todayStartUtc - 29 * dayMs
      return { fromMs, toMs: nowMs, fromDay: new Date(fromMs).toISOString().slice(0, 10) }
    }
    case '90d': {
      const fromMs = todayStartUtc - 89 * dayMs
      return { fromMs, toMs: nowMs, fromDay: new Date(fromMs).toISOString().slice(0, 10) }
    }
    case 'all':
      return { fromMs: 0, toMs: nowMs, fromDay: null }
  }
}

export function buildPeerUsageResponse(options: {
  machineId: string
  alias: string
  platform: string
  lastScanAt: number
  buckets: AggregatedBucket[]
  fromMs?: number
  toMs?: number
}): PeerUsageResponse {
  const from = options.fromMs ?? 0
  const to = options.toMs ?? Date.now()

  const filtered = options.buckets
    .filter((b) => b.lastTimestampMs >= from && b.firstTimestampMs <= to)
    .map((b) => {
      // Strip local filesystem paths before sending over Peer HTTP (privacy by design)
      const { workspacePath: _stripped, ...safeBucket } = b
      return safeBucket as AggregatedBucket
    })

  const totals = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    turns: 0,
    sessions: 0
  }
  const sessionSet = new Set<string>()
  const byProviderMap = new Map<string, number>()
  const byModelMap = new Map<string, number>()
  const byOriginMap = new Map<string, number>()
  const byProjectMap = new Map<string, number>()

  for (const b of filtered) {
    const t = bucketTotalTokens(b)
    totals.inputTokens += b.inputTokens
    totals.cacheReadTokens += b.cacheReadTokens
    totals.cacheWriteTokens += b.cacheWriteTokens
    totals.outputTokens += b.outputTokens
    totals.reasoningTokens += b.reasoningTokens
    totals.totalTokens += t
    totals.turns += b.turns
    for (const sid of b.sessionIds) sessionSet.add(sid)

    byProviderMap.set(b.provider, (byProviderMap.get(b.provider) ?? 0) + t)
    byModelMap.set(b.model, (byModelMap.get(b.model) ?? 0) + t)
    byOriginMap.set(b.origin, (byOriginMap.get(b.origin) ?? 0) + t)
    byProjectMap.set(b.projectName, (byProjectMap.get(b.projectName) ?? 0) + t)
  }
  totals.sessions = sessionSet.size

  return {
    machineId: options.machineId,
    alias: options.alias,
    platform: options.platform,
    version: PLUGIN_VERSION,
    generatedAt: Date.now(),
    lastScanAt: options.lastScanAt,
    range: { from, to },
    buckets: filtered,
    totals,
    byProvider: counterMapToRecord(byProviderMap),
    byModel: counterMapToRecord(byModelMap),
    byOrigin: counterMapToRecord(byOriginMap),
    byProject: counterMapToRecord(byProjectMap)
  }
}

export interface MachineBucketsInput {
  machine: MachineSummary
  buckets: AggregatedBucket[]
}

export function buildDashboardSnapshot(options: {
  query: Partial<DashboardQuery> | undefined
  localMachine: MachineSummary
  machineBuckets: MachineBucketsInput[]
  sources: SourceStatus[]
  peerServer: PeerServerStatus
  peers: PeerStatus[]
  pricing: PricingTable
  settings: PluginSettingsState
  lastScanAt: number | null
  secretsProtection: 'os-keyring' | 'unavailable'
  isWindows: boolean
  nowMs?: number
}): DashboardSnapshot {
  const nowMs = options.nowMs ?? Date.now()
  const query: DashboardQuery = {
    range: options.query?.range ?? '30d',
    machineId: options.query?.machineId ?? 'all',
    origin: options.query?.origin ?? 'all',
    includeSubagents: options.query?.includeSubagents ?? true
  }

  const { fromDay } = resolveRangeBounds(query.range, nowMs)
  const machines = options.machineBuckets.map((m) => m.machine)

  const selectedBuckets: { machineId: string; bucket: AggregatedBucket }[] = []
  const heatmapSourceBuckets: { machineId: string; bucket: AggregatedBucket }[] = []

  for (const entry of options.machineBuckets) {
    if (query.machineId !== 'all' && entry.machine.machineId !== query.machineId) {
      continue
    }
    for (const b of entry.buckets) {
      if (query.origin !== 'all' && b.origin !== query.origin) continue
      if (!query.includeSubagents && b.isSubagent) continue
      heatmapSourceBuckets.push({ machineId: entry.machine.machineId, bucket: b })
      if (fromDay && b.day < fromDay) continue
      selectedBuckets.push({ machineId: entry.machine.machineId, bucket: b })
    }
  }

  // Compute KPIs
  const kpis: KpiSummary = {
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    summaryOnlyTokens: 0,
    estimatedCostUsd: 0,
    activeDays: 0,
    cacheHitRate: 0,
    totalTurns: 0,
    totalSessions: 0
  }

  const activeDaySet = new Set<string>()
  const globalSessions = new Set<string>()
  let turnGranularityInputTotal = 0
  let turnGranularityCacheRead = 0

  // Groupings
  type ModelAcc = {
    model: string
    granularity: 'turn' | 'summary'
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
    estimatedCostUsd: number
    turns: number
    sessions: Set<string>
  }
  type ProviderAcc = {
    provider: ProviderId
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
    turnInputTotal: number
    turnCacheRead: number
    estimatedCostUsd: number
    turns: number
    sessions: Set<string>
    hasSummaryOnly: boolean
    models: Map<string, ModelAcc>
  }
  type ProjectAcc = {
    projectName: string
    workspacePath?: string
    branches: Set<string>
    origins: Set<UsageOrigin>
    providers: Set<ProviderId>
    totalTokens: number
    estimatedCostUsd: number
    sessions: Set<string>
    turns: number
    lastActivityMs: number
  }

  const providerMap = new Map<ProviderId, ProviderAcc>()
  const projectMap = new Map<string, ProjectAcc>()

  for (const { machineId, bucket: b } of selectedBuckets) {
    const total = bucketTotalTokens(b)
    const cost = estimateCostUsd(b.model, b, options.pricing)

    kpis.totalTokens += total
    kpis.inputTokens += b.inputTokens
    kpis.cacheReadTokens += b.cacheReadTokens
    kpis.cacheWriteTokens += b.cacheWriteTokens
    kpis.outputTokens += b.outputTokens
    kpis.reasoningTokens += b.reasoningTokens
    if (b.granularity === 'summary') {
      kpis.summaryOnlyTokens += total
    } else {
      turnGranularityInputTotal += b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
      turnGranularityCacheRead += b.cacheReadTokens
    }
    kpis.estimatedCostUsd += cost
    kpis.totalTurns += b.turns
    if (total > 0) activeDaySet.add(b.day)
    for (const sid of b.sessionIds) globalSessions.add(`${machineId}:${sid}`)

    // Provider accumulator
    let pAcc = providerMap.get(b.provider)
    if (!pAcc) {
      pAcc = {
        provider: b.provider,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        turnInputTotal: 0,
        turnCacheRead: 0,
        estimatedCostUsd: 0,
        turns: 0,
        sessions: new Set(),
        hasSummaryOnly: false,
        models: new Map()
      }
      providerMap.set(b.provider, pAcc)
    }
    pAcc.inputTokens += b.inputTokens
    pAcc.cacheReadTokens += b.cacheReadTokens
    pAcc.cacheWriteTokens += b.cacheWriteTokens
    pAcc.outputTokens += b.outputTokens
    pAcc.reasoningTokens += b.reasoningTokens
    if (b.granularity === 'summary') {
      pAcc.hasSummaryOnly = true
    } else {
      pAcc.turnInputTotal += b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
      pAcc.turnCacheRead += b.cacheReadTokens
    }
    pAcc.estimatedCostUsd += cost
    pAcc.turns += b.turns
    for (const sid of b.sessionIds) pAcc.sessions.add(`${machineId}:${sid}`)

    const mKey = `${b.model}::${b.granularity}`
    let mAcc = pAcc.models.get(mKey)
    if (!mAcc) {
      mAcc = {
        model: b.model,
        granularity: b.granularity,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        estimatedCostUsd: 0,
        turns: 0,
        sessions: new Set()
      }
      pAcc.models.set(mKey, mAcc)
    }
    mAcc.inputTokens += b.inputTokens
    mAcc.cacheReadTokens += b.cacheReadTokens
    mAcc.cacheWriteTokens += b.cacheWriteTokens
    mAcc.outputTokens += b.outputTokens
    mAcc.reasoningTokens += b.reasoningTokens
    mAcc.estimatedCostUsd += cost
    mAcc.turns += b.turns
    for (const sid of b.sessionIds) mAcc.sessions.add(`${machineId}:${sid}`)

    // Project accumulator
    const projKey = b.projectName || 'Unassigned'
    let proj = projectMap.get(projKey)
    if (!proj) {
      proj = {
        projectName: projKey,
        workspacePath: b.workspacePath,
        branches: new Set(),
        origins: new Set(),
        providers: new Set(),
        totalTokens: 0,
        estimatedCostUsd: 0,
        sessions: new Set(),
        turns: 0,
        lastActivityMs: b.lastTimestampMs
      }
      projectMap.set(projKey, proj)
    }
    if (!proj.workspacePath && b.workspacePath) proj.workspacePath = b.workspacePath
    if (b.branch) proj.branches.add(b.branch)
    proj.origins.add(b.origin)
    proj.providers.add(b.provider)
    proj.totalTokens += total
    proj.estimatedCostUsd += cost
    proj.turns += b.turns
    for (const sid of b.sessionIds) proj.sessions.add(`${machineId}:${sid}`)
    if (b.lastTimestampMs > proj.lastActivityMs) proj.lastActivityMs = b.lastTimestampMs
  }

  kpis.activeDays = activeDaySet.size
  kpis.totalSessions = globalSessions.size
  kpis.cacheHitRate =
    turnGranularityInputTotal > 0 ? turnGranularityCacheRead / turnGranularityInputTotal : 0

  // Build 365-day daily heatmap (respecting machine/origin/subagent filters)
  const dailyHeatmap = buildDailyHeatmap(heatmapSourceBuckets, options.pricing, nowMs, HEATMAP_DAYS)

  // Materialize providers
  const providers: ProviderBreakdownRow[] = [...providerMap.values()]
    .map((p) => {
      const models: ModelBreakdownRow[] = [...p.models.values()]
        .map((m) => {
          const mTotal = bucketTotalTokens(m)
          const mInTotal = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens
          return {
            model: m.model,
            granularity: m.granularity,
            inputTokens: m.inputTokens,
            cacheReadTokens: m.cacheReadTokens,
            cacheWriteTokens: m.cacheWriteTokens,
            outputTokens: m.outputTokens,
            reasoningTokens: m.reasoningTokens,
            totalTokens: mTotal,
            cacheHitRate:
              m.granularity === 'turn' && mInTotal > 0 ? m.cacheReadTokens / mInTotal : 0,
            estimatedCostUsd: m.estimatedCostUsd,
            turns: m.turns,
            sessions: m.sessions.size
          }
        })
        .sort((a, b) => b.totalTokens - a.totalTokens)

      return {
        provider: p.provider,
        label: formatProviderLabel(p.provider),
        totalTokens: bucketTotalTokens(p),
        inputTokens: p.inputTokens,
        cacheReadTokens: p.cacheReadTokens,
        cacheWriteTokens: p.cacheWriteTokens,
        outputTokens: p.outputTokens,
        reasoningTokens: p.reasoningTokens,
        cacheHitRate: p.turnInputTotal > 0 ? p.turnCacheRead / p.turnInputTotal : 0,
        estimatedCostUsd: p.estimatedCostUsd,
        turns: p.turns,
        sessions: p.sessions.size,
        hasSummaryOnly: p.hasSummaryOnly,
        models
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  // Materialize top projects
  const projects: ProjectBreakdownRow[] = [...projectMap.values()]
    .map((p) => ({
      projectName: p.projectName,
      ...(p.workspacePath ? { workspacePath: p.workspacePath } : {}),
      branches: [...p.branches].slice(0, 4),
      origins: [...p.origins],
      providers: [...p.providers],
      totalTokens: p.totalTokens,
      estimatedCostUsd: p.estimatedCostUsd,
      sessions: p.sessions.size,
      turns: p.turns,
      lastActivityMs: p.lastActivityMs
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 30)

  return {
    generatedAt: nowMs,
    lastScanAt: options.lastScanAt,
    query,
    localMachine: options.localMachine,
    machines,
    kpis,
    dailyHeatmap,
    providers,
    projects,
    sources: options.sources,
    peerServer: options.peerServer,
    peers: options.peers,
    pricing: options.pricing,
    settings: options.settings,
    secretsProtection: options.secretsProtection,
    isWindows: options.isWindows
  }
}

function buildDailyHeatmap(
  entries: { machineId: string; bucket: AggregatedBucket }[],
  pricing: PricingTable,
  nowMs: number,
  daysCount: number
): DailyHeatmapCell[] {
  const now = new Date(nowMs)
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const dayMs = 86_400_000
  const startUtc = todayUtc - (daysCount - 1) * dayMs

  const byDay = new Map<
    string,
    { totalTokens: number; cost: number; turns: number; sessions: Set<string> }
  >()
  for (let i = 0; i < daysCount; i++) {
    const dayKey = new Date(startUtc + i * dayMs).toISOString().slice(0, 10)
    byDay.set(dayKey, { totalTokens: 0, cost: 0, turns: 0, sessions: new Set() })
  }

  for (const { machineId, bucket: b } of entries) {
    const slot = byDay.get(b.day)
    if (!slot) continue
    slot.totalTokens += bucketTotalTokens(b)
    slot.cost += estimateCostUsd(b.model, b, pricing)
    slot.turns += b.turns
    for (const sid of b.sessionIds) slot.sessions.add(`${machineId}:${sid}`)
  }

  const nonZeroTotals = [...byDay.values()]
    .map((v) => v.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b)

  const percentile = (p: number): number => {
    if (nonZeroTotals.length === 0) return 0
    const idx = Math.min(
      nonZeroTotals.length - 1,
      Math.floor((nonZeroTotals.length - 1) * p)
    )
    return nonZeroTotals[idx]!
  }

  const q1 = percentile(0.25)
  const q2 = percentile(0.5)
  const q3 = percentile(0.8)

  const cells: DailyHeatmapCell[] = []
  for (const [day, slot] of byDay.entries()) {
    let level: 0 | 1 | 2 | 3 | 4 = 0
    if (slot.totalTokens > 0) {
      if (slot.totalTokens <= q1) level = 1
      else if (slot.totalTokens <= q2) level = 2
      else if (slot.totalTokens <= q3) level = 3
      else level = 4
    }
    cells.push({
      day,
      totalTokens: slot.totalTokens,
      estimatedCostUsd: slot.cost,
      sessions: slot.sessions.size,
      turns: slot.turns,
      level
    })
  }
  return cells
}

export function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return String(Math.round(tokens))
}

export function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd < 0.01) return `<$0.01`
  return `$${usd.toFixed(2)}`
}

export function formatSummaryText(snapshot: DashboardSnapshot): string {
  const { kpis, query, providers, settings } = snapshot
  const showCost = Boolean(settings.showCostEstimates)
  const totalLine = showCost
    ? `Total: ${formatTokensCompact(kpis.totalTokens)} tokens (${kpis.totalTokens.toLocaleString('en-US')}) | Est. Cost: ${formatCostUsd(kpis.estimatedCostUsd)}`
    : `Total: ${formatTokensCompact(kpis.totalTokens)} tokens (${kpis.totalTokens.toLocaleString('en-US')})`
  const lines = [
    `Orca Token Usage (${query.range}, machine=${query.machineId}, origin=${query.origin})`,
    totalLine,
    `Breakdown: Input ${formatTokensCompact(kpis.inputTokens)} | Cache Read ${formatTokensCompact(kpis.cacheReadTokens)} | Cache Write ${formatTokensCompact(kpis.cacheWriteTokens)} | Output ${formatTokensCompact(kpis.outputTokens)} | Reasoning ${formatTokensCompact(kpis.reasoningTokens)}`,
    `Cache Hit Rate: ${(kpis.cacheHitRate * 100).toFixed(1)}% | Active Days: ${kpis.activeDays} | Sessions: ${kpis.totalSessions}`
  ]
  if (providers.length > 0) {
    lines.push('Providers:')
    for (const p of providers) {
      lines.push(
        showCost
          ? `  - ${p.label}: ${formatTokensCompact(p.totalTokens)} (${formatCostUsd(p.estimatedCostUsd)}, ${p.sessions} sessions)`
          : `  - ${p.label}: ${formatTokensCompact(p.totalTokens)} (${p.sessions} sessions)`
      )
    }
  }
  return lines.join('\n')
}

function csvEscape(val: string | number): string {
  const s = String(val)
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

export function buildExportData(
  snapshot: DashboardSnapshot,
  format: 'csv' | 'json'
): ExportResult {
  const stamp = new Date(snapshot.generatedAt).toISOString().slice(0, 10)
  if (format === 'json') {
    return {
      filename: `orca-token-usage-${snapshot.query.range}-${stamp}.json`,
      mimeType: 'application/json',
      content: JSON.stringify(
        {
          generatedAt: snapshot.generatedAt,
          query: snapshot.query,
          kpis: snapshot.kpis,
          providers: snapshot.providers,
          projects: snapshot.projects,
          dailyHeatmap: snapshot.dailyHeatmap
        },
        null,
        2
      )
    }
  }

  const rows: string[] = [
    [
      'section',
      'provider_or_project',
      'model',
      'granularity',
      'total_tokens',
      'input_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'output_tokens',
      'reasoning_tokens',
      'cache_hit_rate',
      'estimated_cost_usd',
      'sessions',
      'turns'
    ].join(',')
  ]

  for (const p of snapshot.providers) {
    for (const m of p.models) {
      rows.push(
        [
          'model',
          p.label,
          m.model,
          m.granularity,
          m.totalTokens,
          m.inputTokens,
          m.cacheReadTokens,
          m.cacheWriteTokens,
          m.outputTokens,
          m.reasoningTokens,
          m.cacheHitRate.toFixed(4),
          m.estimatedCostUsd.toFixed(4),
          m.sessions,
          m.turns
        ]
          .map(csvEscape)
          .join(',')
      )
    }
  }

  for (const proj of snapshot.projects) {
    rows.push(
      [
        'project',
        proj.projectName,
        proj.providers.join(';'),
        'mixed',
        proj.totalTokens,
        '',
        '',
        '',
        '',
        '',
        '',
        proj.estimatedCostUsd.toFixed(4),
        proj.sessions,
        proj.turns
      ]
        .map(csvEscape)
        .join(',')
    )
  }

  return {
    filename: `orca-token-usage-${snapshot.query.range}-${stamp}.csv`,
    mimeType: 'text/csv',
    content: rows.join('\n')
  }
}
