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

/**
 * Computes non-overlapping month header labels for the 91-day UTC activity heatmap.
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
  }

  const serverRes = await options.request('peer.updateServer', {
    machineAlias: String(options.machineAlias || '').trim(),
    enabled: Boolean(options.enabled),
    host: String(options.host || '').trim() || '127.0.0.1',
    port: Number(options.port) || 17831
  })

  return { savedToken, serverRes }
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
  const reason = st?.error
    ? st.error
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
