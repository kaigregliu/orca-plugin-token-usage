import type { KnownProviderId, LocalProviderId, ProviderId } from './providers.ts'

export type { KnownProviderId, LocalProviderId, ProviderId }
export type UsageOrigin = 'orca' | 'external'
export type UsageGranularity = 'turn' | 'summary'
export type TimeRangeId = 'today' | '7d' | '30d' | '90d' | 'all'

export interface UsageRecord {
  provider: ProviderId
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  sessionId: string
  parentSessionId?: string
  workspacePath?: string
  projectName?: string
  branch?: string
  model: string
  timestampMs: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  granularity?: UsageGranularity
  dedupKey: string
}

export interface TokenCounts {
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface AggregatedBucket extends TokenCounts {
  day: string // YYYY-MM-DD (UTC)
  hour: number // 0-23 (UTC)
  provider: ProviderId
  model: string
  origin: UsageOrigin
  env: string
  isSubagent: boolean
  projectName: string
  workspacePath?: string
  branch?: string
  granularity: UsageGranularity
  turns: number
  sessionIds: string[]
  firstTimestampMs: number
  lastTimestampMs: number
}

export interface MachineUsagePayload {
  machineId: string
  alias: string
  platform: string
  version: string
  generatedAt: number
  lastScanAt: number
  buckets: AggregatedBucket[]
}

export interface PeerMetaResponse {
  machineId: string
  alias: string
  platform: string
  version: string
  providers: ProviderId[]
  lastScanAt: number
}

export interface PeerUsageResponse {
  machineId: string
  alias: string
  platform: string
  version: string
  generatedAt: number
  lastScanAt: number
  range: { from: number; to: number }
  buckets: AggregatedBucket[]
  totals: {
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
    totalTokens: number
    turns: number
    sessions: number
  }
  byProvider: Record<string, number>
  byModel: Record<string, number>
  byOrigin: Record<string, number>
  byProject: Record<string, number>
}

export interface CustomSourcePath {
  id: string
  provider: LocalProviderId
  path: string
  label?: string
  enabled: boolean
}

export interface DiscoveredSourcePath {
  id: string
  provider: LocalProviderId
  path: string
  label: string
  origin: UsageOrigin
  env: string
  custom: boolean
  exists: boolean
}

export interface SourcePathHealth {
  id: string
  path: string
  label: string
  env: string
  origin: UsageOrigin
  exists: boolean
  custom: boolean
  fileCount: number
}

export interface SourceStatus {
  provider: ProviderId
  label: string
  enabled: boolean
  discoveredPaths: SourcePathHealth[]
  fileCount: number
  sessionCount: number
  lastScanAt: number | null
  warnings: string[]
}

export interface RemotePeerConfig {
  id: string
  name: string
  baseUrl: string
  enabled: boolean
}

export interface PeerStatus {
  id: string
  name: string
  baseUrl: string
  enabled: boolean
  machineId?: string
  alias?: string
  platform?: string
  status: 'online' | 'offline' | 'disabled' | 'error'
  lastSyncedAt: number | null
  error?: string
}

export interface DiscoveredOrcaPeer {
  environmentId: string
  name: string
  hostPlatform: string
  suggestedBaseUrl: string
  sourceEndpoint: string
}

export interface PeerDiscoveryResult {
  peers: DiscoveredOrcaPeer[]
  alreadyConfiguredCount: number
  warning?: string
}

export interface PeerServerStatus {
  enabled: boolean
  running: boolean
  host: string
  port: number
  hasToken: boolean
  state: 'listening' | 'stopped' | 'blocked_no_token' | 'error'
  suggestedHosts: string[]
  error?: string
}

export interface ModelPricing {
  inputPer1M: number
  cacheReadPer1M: number
  cacheWritePer1M: number
  outputPer1M: number
  reasoningPer1M: number
}

export type PricingTable = Record<string, ModelPricing>

export interface PluginSettingsState {
  machineAlias: string
  enableAntigravity: boolean
  enableCodex: boolean
  enableKimi: boolean
  enableClaude: boolean
  disabledProviders: LocalProviderId[]
  enableWslScan: boolean
  showCostEstimates: boolean
  showCostInStatusBar: boolean
  refreshIntervalSec: number
  customPaths: CustomSourcePath[]
  peerServerEnabled: boolean
  peerServerHost: string
  peerServerPort: number
  remotePeers: RemotePeerConfig[]
}

export interface DashboardQuery {
  range: TimeRangeId
  machineId: string // 'all' or specific machineId
  origin: 'all' | UsageOrigin
  includeSubagents: boolean
}

export interface MachineSummary {
  machineId: string
  alias: string
  platform: string
  isLocal: boolean
  status: 'online' | 'offline'
  lastSyncedAt: number | null
}

export interface KpiSummary {
  totalTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  summaryOnlyTokens: number
  estimatedCostUsd: number
  activeDays: number
  cacheHitRate: number
  totalTurns: number
  totalSessions: number
}

export interface DailyHeatmapCell {
  day: string
  totalTokens: number
  estimatedCostUsd: number
  sessions: number
  turns: number
  level: 0 | 1 | 2 | 3 | 4
}

export interface ModelBreakdownRow {
  model: string
  granularity: UsageGranularity
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number
  estimatedCostUsd: number
  turns: number
  sessions: number
}

export interface ProviderBreakdownRow {
  provider: ProviderId
  label: string
  totalTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheHitRate: number
  estimatedCostUsd: number
  turns: number
  sessions: number
  hasSummaryOnly: boolean
  models: ModelBreakdownRow[]
}

export interface ProjectBreakdownRow {
  projectName: string
  workspacePath?: string
  branches: string[]
  origins: UsageOrigin[]
  providers: ProviderId[]
  totalTokens: number
  estimatedCostUsd: number
  sessions: number
  turns: number
  lastActivityMs: number
}

export interface DashboardSnapshot {
  generatedAt: number
  lastScanAt: number | null
  query: DashboardQuery
  localMachine: MachineSummary
  machines: MachineSummary[]
  kpis: KpiSummary
  dailyHeatmap: DailyHeatmapCell[]
  providers: ProviderBreakdownRow[]
  projects: ProjectBreakdownRow[]
  sources: SourceStatus[]
  peerServer: PeerServerStatus
  peers: PeerStatus[]
  pricing: PricingTable
  settings: PluginSettingsState
  secretsProtection: 'os-keyring' | 'unavailable'
  isWindows: boolean
}

export interface ExportResult {
  filename: string
  mimeType: string
  content: string
}
