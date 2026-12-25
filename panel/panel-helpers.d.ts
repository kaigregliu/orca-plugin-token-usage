export declare const MONTH_NAMES: readonly string[]

export interface HeatmapMonthLabel {
  col: number
  label: string
  monthKey: string
}

export declare function computeHeatmapMonthLabels(
  cells: ReadonlyArray<{ day: string }>,
  minColGap?: number
): HeatmapMonthLabel[]

export declare function formatSuggestedHostLabel(host: string): string

export declare function savePeerServerWithOptionalToken<TRes = unknown>(options: {
  request: (method: string, input?: unknown) => Promise<TRes>
  machineAlias: string
  enabled: boolean
  host: string
  port: number
  pendingToken: string
  lastGeneratedToken: string
}): Promise<{ savedToken: boolean; serverRes: TRes }>

export interface PeerAddFeedback {
  variant: 'success' | 'warning' | 'error'
  peerId: string | null
  title: string
  detail: string
}

export declare function buildPeerAddFeedback(
  addedPeer: { id?: string; name?: string; baseUrl?: string },
  peerStatuses?: ReadonlyArray<{
    id?: string
    baseUrl?: string
    status?: string
    alias?: string
    platform?: string
    error?: string
  }>,
  savedRemotePeers?: ReadonlyArray<{ id?: string }>
): PeerAddFeedback
