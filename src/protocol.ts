import type {
  CustomSourcePath,
  DashboardQuery,
  DashboardSnapshot,
  ExportResult,
  LocalProviderId,
  PeerDiscoveryResult,
  PeerServerStatus,
  PeerStatus,
  PricingTable,
  RemotePeerConfig
} from './types.ts'

declare module 'orca' {
  interface PluginRequests {
    'usage.getDashboard': {
      input: Partial<DashboardQuery> | undefined
      output: DashboardSnapshot
    }
    'usage.refresh': {
      input: { forceFull?: boolean; query?: Partial<DashboardQuery> } | undefined
      output: DashboardSnapshot
    }
    'usage.export': {
      input: { format: 'csv' | 'json'; query?: Partial<DashboardQuery> }
      output: ExportResult
    }
    'sources.setEnabled': {
      input: { provider: LocalProviderId; enabled: boolean }
      output: { ok: true }
    }
    'sources.setWslEnabled': {
      input: { enabled: boolean }
      output: { ok: true }
    }
    'sources.saveCustomPaths': {
      input: { customPaths: CustomSourcePath[] }
      output: { ok: true }
    }
    'display.setShowCost': {
      input: { enabled: boolean }
      output: { ok: true; showCostEstimates: boolean; showCostInStatusBar: boolean }
    }
    'pricing.save': {
      input: { pricing: PricingTable }
      output: { ok: true; pricing: PricingTable }
    }
    'pricing.reset': {
      input: undefined
      output: { ok: true; pricing: PricingTable }
    }
    'peer.updateServer': {
      input: {
        enabled?: boolean
        host?: string
        port?: number
        machineAlias?: string
      }
      output: { ok: true; status: PeerServerStatus }
    }
    'peer.setToken': {
      input: { token: string }
      output: { ok: true; hasToken: boolean; status: PeerServerStatus; peers: PeerStatus[] }
    }
    'peer.generateToken': {
      input: undefined
      output: { ok: true; token: string; status: PeerServerStatus; peers: PeerStatus[] }
    }
    'peer.copyToken': {
      input: undefined
      output: { ok: boolean; error?: string }
    }
    'peer.saveRemotes': {
      input: { peers: RemotePeerConfig[] }
      output: { ok: true; peers: PeerStatus[] }
    }
    'peer.testConnection': {
      input: { baseUrl: string; peerId?: string }
      output: {
        ok: boolean
        latencyMs: number
        meta?: { machineId: string; alias: string; platform: string }
        error?: string
        peerStatus?: PeerStatus
      }
    }
    'peer.discoverOrca': {
      input: undefined
      output: PeerDiscoveryResult
    }
  }

  interface PluginPanelEvents {
    'usage.updated': { lastScanAt: number; todayTokens: number; todayCostUsd: number }
    'panel.focus': { reason: string }
  }
}

export {}
