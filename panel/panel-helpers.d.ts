export declare const MONTH_NAMES: readonly string[]

export interface HeatmapLayoutConfig {
  readonly cellSize: number
  readonly gap: number
  readonly radius: number
  readonly leftPad: number
  readonly rightPad: number
  readonly topPad: number
  readonly bottomPad: number
  readonly minWeeks: number
  readonly maxWeeks: number
}

export declare const HEATMAP_LAYOUT: HeatmapLayoutConfig

export declare function computeHeatmapSvgSize(
  cols: number,
  options?: Partial<HeatmapLayoutConfig>
): { width: number; height: number; step: number }

export declare function computeVisibleHeatmapWeeks(
  containerWidth: number,
  options?: Partial<HeatmapLayoutConfig>
): number

export declare function sliceHeatmapCellsToWeeks<T extends { day: string }>(
  cells: ReadonlyArray<T>,
  visibleWeeks: number
): T[]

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
  request: (method: 'peer.setToken' | 'peer.updateServer', input?: unknown) => Promise<TRes>
  machineAlias: string
  enabled: boolean
  host: string
  port: number
  pendingToken: string
  lastGeneratedToken: string
  onTokenSaved?: () => void
}): Promise<{ savedToken: boolean; serverRes: TRes }>

export declare function reconcileSelectedMachine<TQuery extends { machineId: string }>(
  query: TQuery,
  machines: ReadonlyArray<{ machineId?: string }> | undefined
): { query: TQuery; changed: boolean }

export interface RequestSequencer {
  begin(): { seq: number; inFlight: number }
  isCurrent(seq: number): boolean
  markPendingBackground(): void
  end(): { inFlight: number; shouldReplayPending: boolean }
  readonly inFlight: number
}

export declare function createRequestSequencer(): RequestSequencer

export interface AsyncQueue {
  enqueue<T>(task: () => Promise<T>): Promise<T>
}

export declare function createAsyncQueue(): AsyncQueue

export declare function copyTextToClipboard(
  text: string,
  env?: {
    navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } }
    document?: {
      body?: { appendChild: (node: unknown) => void } | null
      documentElement?: { appendChild: (node: unknown) => void } | null
      activeElement?: { focus?: () => void } | null
      createElement?: (tag: string) => {
        value: string
        style: Record<string, string>
        parentNode?: { removeChild: (node: unknown) => void } | null
        setAttribute: (name: string, val: string) => void
        focus: () => void
        select: () => void
        setSelectionRange?: (start: number, end: number) => void
      }
      execCommand?: (cmd: string) => boolean
    }
    fallbackCopy?: (text: string) => Promise<boolean>
  }
): Promise<{ ok: boolean; method: 'clipboard-api' | 'exec-command' | 'worker-fallback' | 'none' }>

export declare const PEER_TOKEN_MISMATCH_MESSAGE: string

export declare function isUnauthorizedPeerError(error?: string | null): boolean

export declare function formatPeerErrorReason(error?: string | null): string

export declare function formatPeerErrorBadge(error?: string | null): string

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

export interface PeerUrlMatchKeys {
  normalizedBaseUrl: string
  origin: string | null
  hostPort: string | null
}

export declare function extractPeerUrlMatchKeys(raw: string): PeerUrlMatchKeys

export declare function filterUnaddedDiscoveredPeers<
  T extends { suggestedBaseUrl?: string; baseUrl?: string }
>(
  discovered: ReadonlyArray<T>,
  configured: ReadonlyArray<{ baseUrl?: string }>
): { unadded: T[]; alreadyAddedCount: number }

export declare function formatDiscoveryToastMessage(
  unaddedCount: number,
  alreadyAddedCount: number,
  warning?: string
): { message: string; isError: boolean }

export interface TokenSectionExpandedState {
  expanded: boolean
  userExpanded: boolean | null
  hasToken: boolean
}

export declare function resolveTokenSectionExpanded(options?: {
  hasToken?: boolean
  previousHasToken?: boolean | null
  userExpanded?: boolean | null
  hasGeneratedToken?: boolean
  hasPendingTokenInput?: boolean
}): TokenSectionExpandedState
