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
