export const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
]

export const HEATMAP_LAYOUT = Object.freeze({
  cellSize: 11,
  gap: 3,
  radius: 2.5,
  leftPad: 22,
  rightPad: 14,
  topPad: 16,
  bottomPad: 4,
  minWeeks: 13,
  maxWeeks: 53
})

/**
 * Computes exact fixed pixel dimensions for a heatmap SVG with `cols` week columns.
 */
export function computeHeatmapSvgSize(cols, options = {}) {
  const cellSize = options.cellSize ?? HEATMAP_LAYOUT.cellSize
  const gap = options.gap ?? HEATMAP_LAYOUT.gap
  const leftPad = options.leftPad ?? HEATMAP_LAYOUT.leftPad
  const rightPad = options.rightPad ?? HEATMAP_LAYOUT.rightPad
  const topPad = options.topPad ?? HEATMAP_LAYOUT.topPad
  const bottomPad = options.bottomPad ?? HEATMAP_LAYOUT.bottomPad
  const step = cellSize + gap
  const safeCols = Math.max(1, Math.floor(Number(cols) || 1))
  const width = leftPad + safeCols * step - gap + rightPad
  const height = topPad + 7 * step - gap + bottomPad
  return { width, height, step }
}

/**
 * Calculates how many fixed-size week columns fit cleanly inside `containerWidth` pixels,
 * clamped to [minWeeks, maxWeeks]. Falls back to `minWeeks` when unmeasured.
 */
export function computeVisibleHeatmapWeeks(containerWidth, options = {}) {
  const cellSize = options.cellSize ?? HEATMAP_LAYOUT.cellSize
  const gap = options.gap ?? HEATMAP_LAYOUT.gap
  const leftPad = options.leftPad ?? HEATMAP_LAYOUT.leftPad
  const rightPad = options.rightPad ?? HEATMAP_LAYOUT.rightPad
  const minWeeks = options.minWeeks ?? HEATMAP_LAYOUT.minWeeks
  const maxWeeks = options.maxWeeks ?? HEATMAP_LAYOUT.maxWeeks
  const step = cellSize + gap

  const numericWidth = Number(containerWidth)
  if (!Number.isFinite(numericWidth) || numericWidth <= 0) {
    return minWeeks
  }

  const fitCols = Math.floor((numericWidth - leftPad - rightPad + gap) / step)
  return Math.max(minWeeks, Math.min(maxWeeks, fitCols))
}

/**
 * Slices a chronological UTC daily cell array to the trailing `visibleWeeks` columns,
 * right-aligned to the final cell so the rendered grid spans at most `visibleWeeks` columns
 * and begins on a Sunday whenever enough history is present.
 */
export function sliceHeatmapCellsToWeeks(cells, visibleWeeks) {
  if (!Array.isArray(cells) || cells.length === 0) return []
  const weeks = Math.max(1, Math.floor(Number(visibleWeeks) || HEATMAP_LAYOUT.minWeeks))
  const lastCell = cells[cells.length - 1]
  const parsedDow =
    lastCell && typeof lastCell.day === 'string'
      ? new Date(`${lastCell.day}T00:00:00Z`).getUTCDay()
      : 6
  const lastDow = Number.isInteger(parsedDow) && parsedDow >= 0 && parsedDow <= 6 ? parsedDow : 6
  const targetDays = (weeks - 1) * 7 + (lastDow + 1)
  if (targetDays >= cells.length) {
    return cells.slice()
  }
  return cells.slice(cells.length - targetDays)
}

/**
 * Computes non-overlapping month header labels for the UTC activity heatmap.
 * Enforces at least `minColGap` week columns between adjacent rendered labels.
 * If the leading partial-month label falls within `< minColGap` columns of the next month,
 * the leading partial-month label is omitted so labels never collide (e.g. "SepOct").
 */
export function computeHeatmapMonthLabels(cells, minColGap = 3) {
  if (!Array.isArray(cells) || cells.length === 0) return []

  const firstDow = new Date(`${cells[0].day}T00:00:00Z`).getUTCDay()
  const raw = []
  let lastMonthKey = ''

  for (let idx = 0; idx < cells.length; idx++) {
    const cell = cells[idx]
    if (!cell || typeof cell.day !== 'string' || cell.day.length < 7) continue
    const monthKey = cell.day.slice(0, 7)
    if (monthKey === lastMonthKey) continue
    lastMonthKey = monthKey

    const monthIndex = Number(cell.day.slice(5, 7)) - 1
    const col = Math.floor((firstDow + idx) / 7)
    raw.push({
      col,
      label: MONTH_NAMES[monthIndex] || '',
      monthKey
    })
  }

  if (raw.length >= 2 && raw[1].col - raw[0].col < minColGap) {
    raw.shift()
  }

  const kept = []
  for (const item of raw) {
    if (kept.length === 0 || item.col - kept[kept.length - 1].col >= minColGap) {
      kept.push(item)
    }
  }
  return kept
}

function parseIpv4Octets(host) {
  const parts = String(host || '').trim().split('.')
  if (parts.length !== 4) return null
  const out = []
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const n = Number(p)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out.push(n)
  }
  return out
}

export function formatSuggestedHostLabel(host) {
  const h = String(host || '').trim()
  if (!h) return ''
  if (h === '0.0.0.0') return 'All 0.0.0.0'
  if (h === '127.0.0.1') return 'Local 127.0.0.1'
  const o = parseIpv4Octets(h)
  if (o) {
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) {
      return `Tailscale ${h}`
    }
    if (
      (o[0] === 192 && o[1] === 168) ||
      o[0] === 10 ||
      (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
    ) {
      return `LAN ${h}`
    }
  }
  return h
}

/**
 * Combined one-click Peer HTTP server save flow:
 * If an unsaved Bearer token is present in the token input, saves it via `peer.setToken` first
 * so that enabling a non-loopback host in `peer.updateServer` succeeds in a single click.
 */
export async function savePeerServerWithOptionalToken(options) {
  const pendingToken = String(options.pendingToken || '').trim()
  const lastGeneratedToken = String(options.lastGeneratedToken || '').trim()
  let savedToken = false

  if (pendingToken && pendingToken !== lastGeneratedToken) {
    await options.request('peer.setToken', { token: pendingToken })
    savedToken = true
    if (typeof options.onTokenSaved === 'function') {
      options.onTokenSaved()
    }
  }

  try {
    const serverRes = await options.request('peer.updateServer', {
      machineAlias: String(options.machineAlias || '').trim(),
      enabled: Boolean(options.enabled),
      host: String(options.host || '').trim() || '127.0.0.1',
      port: Number(options.port) || 17831
    })

    return { savedToken, serverRes }
  } catch (err) {
    if (savedToken && err && typeof err === 'object') {
      err.savedToken = true
    }
    throw err
  }
}

/**
 * Ensures the currently selected `machineId` still exists in `machines`.
 * When a selected remote peer is removed or disappears, resets back to `'all'`.
 */
export function reconcileSelectedMachine(query, machines) {
  const currentId = String(query?.machineId || 'all')
  if (currentId === 'all') {
    return { query, changed: false }
  }
  const list = Array.isArray(machines) ? machines : []
  const exists = list.some((m) => m && m.machineId === currentId)
  if (exists) {
    return { query, changed: false }
  }
  return {
    query: { ...query, machineId: 'all' },
    changed: true
  }
}

/**
 * Tracks monotonic dashboard request sequence numbers and in-flight count so out-of-order
 * responses never overwrite newer queries and background updates arriving mid-flight are
 * coalesced instead of dropped.
 */
export function createRequestSequencer() {
  let latestSeq = 0
  let inFlight = 0
  let pendingBackground = false

  return {
    begin() {
      latestSeq += 1
      inFlight += 1
      return { seq: latestSeq, inFlight }
    },
    isCurrent(seq) {
      return seq === latestSeq
    },
    markPendingBackground() {
      pendingBackground = true
    },
    end() {
      inFlight = Math.max(0, inFlight - 1)
      const shouldReplayPending = inFlight === 0 && pendingBackground
      if (shouldReplayPending) {
        pendingBackground = false
      }
      return { inFlight, shouldReplayPending }
    },
    get inFlight() {
      return inFlight
    }
  }
}

/**
 * Serializes async UI mutations (add/remove/toggle peers, custom paths, token generation)
 * so overlapping clicks never read stale snapshots and overwrite each other.
 */
export function createAsyncQueue() {
  let tail = Promise.resolve()
  return {
    enqueue(task) {
      const next = tail.then(
        () => task(),
        () => task()
      )
      tail = next.then(
        () => undefined,
        () => undefined
      )
      return next
    }
  }
}

/**
 * Copies text to the system clipboard.
 * Order:
 * 1. Synchronous `document.execCommand('copy')` (preserves user gesture in sandboxed iframes).
 * 2. Async `navigator.clipboard.writeText(value)`.
 * 3. Optional `env.fallbackCopy(value)` (e.g., worker OS clipboard RPC when iframe blocks all browser APIs).
 */
export async function copyTextToClipboard(text, env = {}) {
  const value = String(text || '')
  if (!value) return { ok: false, method: 'none' }

  const nav = env.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined)
  const doc = env.document ?? (typeof document !== 'undefined' ? document : undefined)

  if (doc && typeof doc.createElement === 'function' && typeof doc.execCommand === 'function') {
    const parent = doc.body || doc.documentElement
    if (parent && typeof parent.appendChild === 'function') {
      const ta = doc.createElement('textarea')
      ta.value = value
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.top = '0'
      ta.style.left = '0'
      ta.style.width = '1px'
      ta.style.height = '1px'
      ta.style.opacity = '0'
      const prevActive = doc.activeElement
      parent.appendChild(ta)
      try {
        ta.focus()
        ta.select()
        if (typeof ta.setSelectionRange === 'function') {
          ta.setSelectionRange(0, value.length)
        }
        const copied = Boolean(doc.execCommand('copy'))
        if (copied) {
          return { ok: true, method: 'exec-command' }
        }
      } catch {
        // Fall through
      } finally {
        if (ta.parentNode && typeof ta.parentNode.removeChild === 'function') {
          ta.parentNode.removeChild(ta)
        }
        if (prevActive && typeof prevActive.focus === 'function') {
          try {
            prevActive.focus()
          } catch {
            // Ignore focus restoration error
          }
        }
      }
    }
  }

  if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(value)
      return { ok: true, method: 'clipboard-api' }
    } catch {
      // Fall through to worker fallback
    }
  }

  if (typeof env.fallbackCopy === 'function') {
    try {
      const ok = Boolean(await env.fallbackCopy(value))
      if (ok) {
        return { ok: true, method: 'worker-fallback' }
      }
    } catch {
      // Fall through
    }
  }

  return { ok: false, method: 'none' }
}

export const PEER_TOKEN_MISMATCH_MESSAGE =
  'Unauthorized (401) — Token mismatch. Paste the exact same Shared Bearer Token on both machines.'

export function isUnauthorizedPeerError(error) {
  return /\b401\b|unauthorized/i.test(String(error || ''))
}

/**
 * Formats a peer sync or connection error into a clear, actionable reason.
 * Upgrades any 401 / Unauthorized message into explicit token-mismatch guidance.
 */
export function formatPeerErrorReason(error) {
  const raw = String(error || '').trim()
  if (!raw) return ''
  if (isUnauthorizedPeerError(raw)) {
    return PEER_TOKEN_MISMATCH_MESSAGE
  }
  return raw
}

/**
 * Produces a concise status badge label for a peer in `error` state while full detail
 * renders cleanly on the row below.
 */
export function formatPeerErrorBadge(error) {
  const raw = String(error || '').trim()
  if (!raw) return 'Error'
  if (isUnauthorizedPeerError(raw)) return 'Unauthorized (401)'
  return raw.length <= 28 ? raw : 'Error'
}

/**
 * Builds high-visibility inline feedback for the Remote Peer Machines card after adding a peer.
 * Distinguishes online peers (success), saved-but-unreachable/offline peers (warning),
 * and rejected/invalid entries (error).
 */
export function buildPeerAddFeedback(addedPeer, peerStatuses, savedRemotePeers) {
  const name =
    String(addedPeer?.name || '').trim() ||
    String(addedPeer?.baseUrl || '').trim() ||
    'Peer'
  const baseUrl = String(addedPeer?.baseUrl || '').trim()
  const peerId = String(addedPeer?.id || '').trim()

  if (Array.isArray(savedRemotePeers) && peerId) {
    const persisted = savedRemotePeers.some((p) => p && p.id === peerId)
    if (!persisted) {
      return {
        variant: 'error',
        peerId: null,
        title: `Could not add "${name}"`,
        detail: `${baseUrl || 'Invalid URL'} — enter a valid http:// or https:// peer URL.`
      }
    }
  }

  const statuses = Array.isArray(peerStatuses) ? peerStatuses : []
  const st =
    (peerId && statuses.find((p) => p && p.id === peerId)) ||
    (baseUrl && statuses.find((p) => p && p.baseUrl === baseUrl)) ||
    null

  if (st?.status === 'online') {
    const aliasNote = st.alias && st.alias !== name ? ` (${st.alias})` : ''
    const platformNote = st.platform ? ` · ${st.platform}` : ''
    return {
      variant: 'success',
      peerId: st.id || peerId || null,
      title: `Added "${name}" — Online`,
      detail: `Connected to ${st.baseUrl || baseUrl}${aliasNote}${platformNote}. Usage totals synced.`
    }
  }

  const resolvedUrl = st?.baseUrl || baseUrl
  const formattedError = formatPeerErrorReason(st?.error)
  const reason = formattedError
    ? formattedError
    : st?.status === 'offline'
      ? 'Peer is offline; cached data will be used when available.'
      : 'Peer did not respond yet. Verify its Peer HTTP server and shared Bearer token, then click Test.'

  return {
    variant: 'warning',
    peerId: st?.id || peerId || null,
    title: `Added "${name}" — Currently unreachable`,
    detail: resolvedUrl ? `${resolvedUrl} · ${reason}` : reason
  }
}

export function extractPeerUrlMatchKeys(raw) {
  const cleaned = String(raw || '').trim().replace(/\/+$/, '')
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

/**
 * Filters out discovered paired Orca peers that are already present in configured remote peers,
 * normalizing case, whitespace, trailing slashes, origin, and hostname:port.
 */
export function filterUnaddedDiscoveredPeers(discovered, configured) {
  const baseUrls = new Set()
  const origins = new Set()
  const hostPorts = new Set()

  if (Array.isArray(configured)) {
    for (const peer of configured) {
      if (!peer || typeof peer.baseUrl !== 'string') continue
      const keys = extractPeerUrlMatchKeys(peer.baseUrl)
      if (keys.normalizedBaseUrl) baseUrls.add(keys.normalizedBaseUrl)
      if (keys.origin) origins.add(keys.origin)
      if (keys.hostPort) hostPorts.add(keys.hostPort)
    }
  }

  const unadded = []
  let alreadyAddedCount = 0

  if (Array.isArray(discovered)) {
    for (const item of discovered) {
      const rawUrl =
        item && typeof item.suggestedBaseUrl === 'string'
          ? item.suggestedBaseUrl
          : item && typeof item.baseUrl === 'string'
            ? item.baseUrl
            : ''
      if (!rawUrl) continue
      const keys = extractPeerUrlMatchKeys(rawUrl)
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
  }

  return { unadded, alreadyAddedCount }
}

/**
 * Builds the toast status message shown after running Discover Paired Orca.
 */
export function formatDiscoveryToastMessage(unaddedCount, alreadyAddedCount, warning) {
  if (warning) {
    return { message: String(warning), isError: true }
  }
  const added = Math.max(0, Math.floor(Number(alreadyAddedCount) || 0))
  const fresh = Math.max(0, Math.floor(Number(unaddedCount) || 0))

  if (fresh === 0 && added > 0) {
    return {
      message: `All paired Orca servers are already added (${added} configured)`,
      isError: false
    }
  }
  if (fresh === 0) {
    return {
      message: 'No paired Orca environments found',
      isError: false
    }
  }
  if (added > 0) {
    return {
      message: `Found ${fresh} new paired Orca server${fresh === 1 ? '' : 's'} (${added} already added)`,
      isError: false
    }
  }
  return {
    message: `Discovered ${fresh} paired Orca server${fresh === 1 ? '' : 's'}`,
    isError: false
  }
}

/**
 * Resolves whether the Shared Bearer Token configuration section should be expanded.
 * - Collapsed by default when a token is already configured (`hasToken === true`) and neither a
 *   newly generated token banner nor an unsaved token input draft needs attention.
 * - Expanded by default when no token is configured (`hasToken === false`).
 * - Honors explicit user toggle overrides (`userExpanded: true | false`) while `hasToken` stays
 *   unchanged, and resets stale overrides when `hasToken` transitions.
 */
export function resolveTokenSectionExpanded({
  hasToken,
  previousHasToken = null,
  userExpanded = null,
  hasGeneratedToken = false,
  hasPendingTokenInput = false
} = {}) {
  const configured = Boolean(hasToken)
  let nextUserExpanded = typeof userExpanded === 'boolean' ? userExpanded : null

  if (typeof previousHasToken === 'boolean' && previousHasToken !== configured) {
    if (!configured) {
      nextUserExpanded = null
    } else if (!hasGeneratedToken && !hasPendingTokenInput) {
      nextUserExpanded = null
    }
  }

  if (nextUserExpanded !== null) {
    return {
      expanded: nextUserExpanded,
      userExpanded: nextUserExpanded,
      hasToken: configured
    }
  }

  const expanded = !configured || Boolean(hasGeneratedToken) || Boolean(hasPendingTokenInput)
  return {
    expanded,
    userExpanded: null,
    hasToken: configured
  }
}
