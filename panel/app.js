import {
  HEATMAP_LAYOUT,
  buildPeerAddFeedback,
  computeHeatmapMonthLabels,
  computeHeatmapSvgSize,
  computeVisibleHeatmapWeeks,
  copyTextToClipboard,
  createAsyncQueue,
  createRequestSequencer,
  filterUnaddedDiscoveredPeers,
  formatDiscoveryToastMessage,
  formatPeerErrorBadge,
  formatPeerErrorReason,
  formatSuggestedHostLabel,
  isUnauthorizedPeerError,
  reconcileSelectedMachine,
  resolveTokenSectionExpanded,
  savePeerServerWithOptionalToken,
  sliceHeatmapCellsToWeeks
} from './panel-helpers.js'

const dashboardSequencer = createRequestSequencer()
const mutationQueue = createAsyncQueue()

const state = {
  tab: 'overview',
  query: {
    range: '30d',
    machineId: 'all',
    origin: 'all',
    includeSubagents: true
  },
  snapshot: null,
  loading: false,
  lastGeneratedToken: '',
  generatedTokenCopied: false,
  tokenSectionUserExpanded: null,
  tokenSectionExpanded: true,
  lastKnownHasToken: null,
  peerTestFeedback: {},
  peerAddFeedback: null,
  lastAddedPeerId: null,
  scrollToAddedPeerId: null,
  discoveredPeers: [],
  autoDiscoverAttempted: false,
  discoveringPeers: false,
  heatmapVisibleWeeks: null,
  heatmapResizeRaf: null,
  dirtyServerForm: false,
  dirtyPricingTable: false,
  undetectedSourcesOpen: false,
  toastTimer: null
}

const $ = (id) => document.getElementById(id)

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatTokens(n) {
  const num = Number(n) || 0
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`
  if (num >= 1e6) return `${(num / 1e6).toFixed(1)}M`
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`
  return String(Math.round(num))
}

function formatCost(usd) {
  const num = Number(usd) || 0
  if (num <= 0) return '$0.00'
  if (num < 0.01) return '<$0.01'
  return `$${num.toFixed(2)}`
}

function formatRelativeTime(ms) {
  if (!ms) return 'never'
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 15) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  return `${Math.floor(hr / 24)}d ago`
}

function showToast(msg, isError = false) {
  const el = $('toastBanner')
  el.textContent = msg
  el.classList.toggle('error', isError)
  el.classList.remove('hidden')
  if (state.toastTimer) clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => {
    el.classList.add('hidden')
  }, 3500)
}

function setLoading(loading) {
  state.loading = loading
  $('btnRefresh').classList.toggle('spinning', loading)
  $('btnRefresh').disabled = loading
}

async function fetchDashboard(
  forceRefresh = false,
  forceFull = false,
  isBackgroundUpdate = false,
  fetchOptions = {}
) {
  const { seq } = dashboardSequencer.begin()
  setLoading(true)
  if (!state.snapshot) {
    $('lastScanLabel').textContent = 'Scanning…'
    $('loadErrorBanner').classList.add('hidden')
  }
  let shouldRefetchReconciled = false
  try {
    const reqQuery = { ...state.query }
    const snap = forceRefresh
      ? await orca.plugin.request('usage.refresh', {
          forceFull,
          query: reqQuery
        })
      : await orca.plugin.request('usage.getDashboard', reqQuery)

    if (!dashboardSequencer.isCurrent(seq)) {
      return
    }

    const reconciled = reconcileSelectedMachine(state.query, snap.machines)
    if (reconciled.changed) {
      state.query = reconciled.query
      shouldRefetchReconciled = true
    }

    state.snapshot = snap

    // Clear stale test results once a peer transitions cleanly to online on refresh
    const preserveId = fetchOptions.preserveTestFeedbackForPeerId || null
    const now = Date.now()
    for (const p of snap.peers || []) {
      if (p.status === 'online') {
        const fb = state.peerTestFeedback[p.id]
        if (fb) {
          const keepFreshSuccess =
            p.id === preserveId ||
            (fb.ok === true && !forceRefresh && now - fb.ts < 5000)
          if (!keepFreshSuccess) {
            delete state.peerTestFeedback[p.id]
          }
        }
        if (
          state.peerAddFeedback &&
          state.peerAddFeedback.variant === 'warning' &&
          state.peerAddFeedback.peerId === p.id
        ) {
          state.peerAddFeedback = null
        }
      }
    }

    $('loadErrorBanner').classList.add('hidden')
    $('viewOverview').classList.toggle('hidden', state.tab !== 'overview')
    $('viewSources').classList.toggle('hidden', state.tab !== 'sources')
    renderAll({
      preserveInputs:
        isBackgroundUpdate || Boolean(fetchOptions.preserveInputs)
    })
  } catch (err) {
    if (!dashboardSequencer.isCurrent(seq)) {
      return
    }
    const msg = err?.message || String(err || 'Unknown error')
    showToast(`Failed to load usage: ${msg}`, true)
    if (!state.snapshot) {
      $('lastScanLabel').textContent = 'Load failed'
      $('loadErrorMessage').textContent = msg
      $('loadErrorBanner').classList.remove('hidden')
      $('viewOverview').classList.add('hidden')
    }
  } finally {
    const { inFlight, shouldReplayPending } = dashboardSequencer.end()
    setLoading(inFlight > 0)
    if (shouldRefetchReconciled) {
      void fetchDashboard(false, false, true)
    } else if (shouldReplayPending) {
      void fetchDashboard(false, false, true)
    }
  }
}

function renderAll(options = {}) {
  const snap = state.snapshot
  if (!snap) return

  $('lastScanLabel').textContent = snap.lastScanAt
    ? `Updated ${formatRelativeTime(snap.lastScanAt)}`
    : 'Not scanned yet'

  renderFilters(snap)
  renderKpis(snap)
  renderHeatmap(snap)
  renderDistribution(snap)
  renderProviders(snap)
  renderProjects(snap)
  renderSourcesAndPeers(snap, options)
}

function renderFilters(snap) {
  const machineSelect = $('machineSelect')
  const options = [
    `<option value="all"${state.query.machineId === 'all' ? ' selected' : ''}>All Machines (${snap.machines.length})</option>`
  ]
  for (const m of snap.machines) {
    const statusTag = m.isLocal
      ? 'local'
      : m.status === 'online'
        ? 'online'
        : 'offline'
    const sel = state.query.machineId === m.machineId ? ' selected' : ''
    options.push(
      `<option value="${escapeHtml(m.machineId)}"${sel}>${escapeHtml(m.alias)} (${statusTag})</option>`
    )
  }
  machineSelect.innerHTML = options.join('')

  $('originSelect').value = state.query.origin
  $('subagentsToggle').checked = state.query.includeSubagents

  for (const btn of $('rangePills').querySelectorAll('.pill')) {
    btn.classList.toggle('active', btn.dataset.range === state.query.range)
  }

  // Machine status strip (shown when >1 machine or any offline peer)
  const strip = $('machineStatusStrip')
  if (snap.machines.length <= 1 && snap.peers.length === 0) {
    strip.innerHTML = ''
  } else {
    const chips = snap.machines.map((m) => {
      const dotClass = m.status === 'online' ? 'dot-online' : 'dot-offline'
      const suffix =
        m.status === 'offline'
          ? ` · Offline (last synced ${formatRelativeTime(m.lastSyncedAt)})`
          : m.isLocal
            ? ' · Local'
            : ' · Online'
      return `<span class="machine-chip" title="${escapeHtml(m.machineId)} (${escapeHtml(m.platform)})">
        <span class="dot ${dotClass}"></span>
        <span>${escapeHtml(m.alias)}${escapeHtml(suffix)}</span>
      </span>`
    })
    strip.innerHTML = chips.join('')
  }
}

function showCostEnabled(snap) {
  return Boolean(snap?.settings?.showCostEstimates)
}

function renderKpis(snap) {
  const k = snap.kpis
  const showCost = showCostEnabled(snap)
  const cards = [
    {
      label: 'Total Tokens',
      value: formatTokens(k.totalTokens),
      sub: `${k.totalSessions.toLocaleString()} sessions · ${k.totalTurns.toLocaleString()} turns`
    },
    ...(showCost
      ? [
          {
            label: 'Est. Cost',
            value: formatCost(k.estimatedCostUsd),
            sub:
              k.summaryOnlyTokens > 0
                ? `Includes ${formatTokens(k.summaryOnlyTokens)} summary`
                : 'Based on model rates'
          }
        ]
      : []),
    {
      label: 'Active Days',
      value: String(k.activeDays),
      sub: `Range: ${snap.query.range}`
    },
    {
      label: 'Cache Hit Rate',
      value: `${(k.cacheHitRate * 100).toFixed(1)}%`,
      sub: `${formatTokens(k.cacheReadTokens)} cached read`
    },
    {
      label: 'Reasoning',
      value: formatTokens(k.reasoningTokens),
      sub: `${formatTokens(k.outputTokens)} visible output`
    }
  ]

  const grid = $('kpiGrid')
  grid.classList.toggle('kpi-grid-4', cards.length === 4)
  grid.innerHTML = cards
    .map(
      (c) => `<div class="kpi-card">
        <span class="kpi-label">${escapeHtml(c.label)}</span>
        <span class="kpi-value">${escapeHtml(c.value)}</span>
        <span class="kpi-sub">${escapeHtml(c.sub)}</span>
      </div>`
    )
    .join('')
}

function renderHeatmap(snap) {
  const allCells = snap.dailyHeatmap || []
  const container = $('heatmapContainer')
  const tooltip = $('heatmapTooltip')
  tooltip.classList.add('hidden')

  if (allCells.length === 0) {
    $('heatmapMeta').textContent = '0 active days'
    container.innerHTML = '<div class="empty-state">No activity recorded yet.</div>'
    return
  }

  const measuredWidth = container.clientWidth
  const visibleWeeks =
    measuredWidth > 0
      ? computeVisibleHeatmapWeeks(measuredWidth)
      : (state.heatmapVisibleWeeks ?? HEATMAP_LAYOUT.minWeeks)
  state.heatmapVisibleWeeks = visibleWeeks

  const cells = sliceHeatmapCellsToWeeks(allCells, visibleWeeks)
  const { cellSize, radius, leftPad, topPad } = HEATMAP_LAYOUT

  // Pad start to align first cell on its UTC day-of-week row (0=Sun..6=Sat)
  const firstDow = new Date(`${cells[0].day}T00:00:00Z`).getUTCDay()
  const totalSlots = firstDow + cells.length
  const cols = Math.ceil(totalSlots / 7)
  const { width, height, step } = computeHeatmapSvgSize(cols)

  const monthLabels = computeHeatmapMonthLabels(cells, 3).map((m) => {
    const x = leftPad + m.col * step
    return `<text x="${x}" y="11" font-size="10" fill="var(--tu-muted-fg, var(--orca-muted-foreground, #a1a1aa))">${escapeHtml(m.label)}</text>`
  })

  const rects = []
  cells.forEach((cell, idx) => {
    const slot = firstDow + idx
    const col = Math.floor(slot / 7)
    const row = slot % 7
    const x = leftPad + col * step
    const y = topPad + row * step

    const fill = `var(--tu-heat-${cell.level})`
    rects.push(
      `<rect class="heatmap-cell" data-idx="${idx}" x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" rx="${radius}" ry="${radius}" fill="${fill}" />`
    )
  })

  const dayLabels = [
    { row: 1, label: 'M' },
    { row: 3, label: 'W' },
    { row: 5, label: 'F' }
  ]
    .map(
      (d) =>
        `<text x="3" y="${topPad + d.row * step + cellSize - 2}" font-size="10" fill="var(--tu-muted-fg, var(--orca-muted-foreground, #a1a1aa))">${d.label}</text>`
    )
    .join('')

  const activeCount = cells.filter((c) => c.totalTokens > 0).length
  $('heatmapMeta').textContent = `${activeCount} active day${activeCount === 1 ? '' : 's'} · last ${cells.length}d`

  container.innerHTML = `
    <div class="heatmap-stage" style="width:${width}px">
      <svg class="heatmap-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="width:${width}px;height:${height}px" role="img" aria-label="Daily token usage heatmap">
        ${monthLabels.join('')}
        ${dayLabels}
        ${rects.join('')}
      </svg>
      <div class="heatmap-legend">
        <span>Less</span>
        <span class="heatmap-swatch" style="background:var(--tu-heat-0)"></span>
        <span class="heatmap-swatch" style="background:var(--tu-heat-1)"></span>
        <span class="heatmap-swatch" style="background:var(--tu-heat-2)"></span>
        <span class="heatmap-swatch" style="background:var(--tu-heat-3)"></span>
        <span class="heatmap-swatch" style="background:var(--tu-heat-4)"></span>
        <span>More</span>
      </div>
    </div>
  `

  const svg = container.querySelector('svg')
  const card = container.closest('.card')
  svg.addEventListener('mousemove', (ev) => {
    const target = ev.target.closest('.heatmap-cell')
    if (!target) {
      tooltip.classList.add('hidden')
      return
    }
    const cell = cells[Number(target.dataset.idx)]
    if (!cell) return
    const costPart = showCostEnabled(snap) ? ` · ${formatCost(cell.estimatedCostUsd)}` : ''
    tooltip.innerHTML = `<strong>${escapeHtml(cell.day)}</strong> · ${formatTokens(cell.totalTokens)} tok${costPart}<br><span class="muted-xs">${cell.sessions} session(s) · ${cell.turns} turn(s)</span>`
    tooltip.classList.remove('hidden')
    const cardRect = card.getBoundingClientRect()
    const left = Math.max(
      8,
      Math.min(cardRect.width - tooltip.offsetWidth - 8, ev.clientX - cardRect.left + 10)
    )
    const top = Math.max(8, ev.clientY - cardRect.top - tooltip.offsetHeight - 10)
    tooltip.style.left = `${left}px`
    tooltip.style.top = `${top}px`
  })
  svg.addEventListener('mouseleave', () => {
    tooltip.classList.add('hidden')
  })
}

function renderDistribution(snap) {
  const k = snap.kpis
  const segments = [
    { key: 'input', label: 'New Input', value: k.inputTokens, color: 'var(--tu-input)' },
    { key: 'cacheRead', label: 'Cache Read', value: k.cacheReadTokens, color: 'var(--tu-cache-read)' },
    { key: 'cacheWrite', label: 'Cache Write', value: k.cacheWriteTokens, color: 'var(--tu-cache-write)' },
    { key: 'output', label: 'Output', value: k.outputTokens, color: 'var(--tu-output)' },
    { key: 'reasoning', label: 'Reasoning', value: k.reasoningTokens, color: 'var(--tu-reasoning)' }
  ]

  const total = segments.reduce((acc, s) => acc + s.value, 0)
  $('distributionMeta').textContent = total > 0 ? `${total.toLocaleString()} total` : 'No tokens'

  if (total <= 0) {
    $('distributionContainer').innerHTML =
      '<div class="empty-state">No token usage in the selected window.</div>'
    return
  }

  let offset = 0
  const svgRects = segments
    .filter((s) => s.value > 0)
    .map((s) => {
      const pct = (s.value / total) * 100
      const rect = `<rect x="${offset.toFixed(3)}%" y="0" width="${pct.toFixed(3)}%" height="16" fill="${s.color}"><title>${s.label}: ${s.value.toLocaleString()} (${pct.toFixed(1)}%)</title></rect>`
      offset += pct
      return rect
    })
    .join('')

  const legend = segments
    .map((s) => {
      const pct = total > 0 ? ((s.value / total) * 100).toFixed(1) : '0.0'
      return `<div class="dist-item">
        <span class="dist-label">
          <span class="dist-swatch" style="background:${s.color}"></span>
          <span>${escapeHtml(s.label)}</span>
        </span>
        <span class="dist-val">${formatTokens(s.value)} <span class="muted-xs">(${pct}%)</span></span>
      </div>`
    })
    .join('')

  $('distributionContainer').innerHTML = `
    <svg class="dist-bar-svg" preserveAspectRatio="none" role="img" aria-label="Token distribution bar">
      <defs>
        <clipPath id="distClip"><rect x="0" y="0" width="100%" height="16" rx="4" /></clipPath>
      </defs>
      <g clip-path="url(#distClip)">${svgRects}</g>
    </svg>
    <div class="dist-legend">${legend}</div>
  `
}

function renderProviders(snap) {
  const providers = snap.providers || []
  const showCost = showCostEnabled(snap)
  $('providersMeta').textContent = `${providers.length} active`
  if (providers.length === 0) {
    $('providersContainer').innerHTML =
      '<div class="empty-state">No provider usage found for this filter.</div>'
    return
  }

  $('providersContainer').innerHTML = providers
    .map((p) => {
      const summaryBadge = p.hasSummaryOnly
        ? '<span class="badge badge-warn" title="Total tokens only (from Orca history fallback)">Orca Summary</span>'
        : ''
      const modelsHtml = p.models
        .map((m) => {
          const granBadge =
            m.granularity === 'summary'
              ? ' <span class="badge badge-muted">summary</span>'
              : ''
          const costPart = showCost ? ` · ${formatCost(m.estimatedCostUsd)}` : ''
          const cacheStr =
            m.granularity === 'turn'
              ? ` · ${(m.cacheHitRate * 100).toFixed(0)}% cache`
              : ''
          return `<div class="model-row">
            <div class="model-name" title="${escapeHtml(m.model)}">${escapeHtml(m.model)}${granBadge}</div>
            <div class="model-stats">${formatTokens(m.totalTokens)}${costPart}${cacheStr}</div>
          </div>`
        })
        .join('')

      const providerCostPart = showCost ? ` · ${formatCost(p.estimatedCostUsd)}` : ''
      return `<div class="provider-card">
        <div class="provider-head">
          <span class="provider-title">${escapeHtml(p.label)} ${summaryBadge}</span>
          <span class="provider-metrics">${formatTokens(p.totalTokens)}${providerCostPart}</span>
        </div>
        <div class="muted-xs">
          ${p.sessions} session(s) · ${p.turns} turn(s) · Cache ${(p.cacheHitRate * 100).toFixed(1)}% · Reasoning ${formatTokens(p.reasoningTokens)}
        </div>
        <div class="model-list">${modelsHtml}</div>
      </div>`
    })
    .join('')
}

function renderProjects(snap) {
  const projects = snap.projects || []
  const showCost = showCostEnabled(snap)
  $('projectsMeta').textContent = `${projects.length} shown`
  if (projects.length === 0) {
    $('projectsContainer').innerHTML =
      '<div class="empty-state">No workspace or project attribution yet.</div>'
    return
  }

  const rows = projects
    .map((proj) => {
      const originBadges = proj.origins
        .map((o) =>
          o === 'orca'
            ? '<span class="badge badge-accent">orca</span>'
            : '<span class="badge badge-muted">ext</span>'
        )
        .join(' ')
      const branchText = proj.branches.length > 0 ? proj.branches.join(', ') : ''
      const costCell = showCost ? `<td class="num">${formatCost(proj.estimatedCostUsd)}</td>` : ''
      return `<tr>
        <td>
          <div style="font-weight:500">${escapeHtml(proj.projectName)}</div>
          <div class="muted-xs">${originBadges} ${escapeHtml(branchText)}</div>
        </td>
        <td class="num">${proj.sessions}</td>
        <td class="num">${formatTokens(proj.totalTokens)}</td>
        ${costCell}
      </tr>`
    })
    .join('')

  const costHeader = showCost ? '<th class="num">Cost</th>' : ''
  $('projectsContainer').innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Project</th>
            <th class="num">Sess.</th>
            <th class="num">Tokens</th>
            ${costHeader}
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `
}

function isFocusedInside(el) {
  return Boolean(el && document.activeElement && el.contains(document.activeElement))
}

function hasUnsavedBearerToken() {
  const token = $('inputBearerToken').value.trim()
  return Boolean(token && token !== state.lastGeneratedToken)
}

function syncTokenSectionVisibility(hasToken) {
  const next = resolveTokenSectionExpanded({
    hasToken,
    previousHasToken: state.lastKnownHasToken,
    userExpanded: state.tokenSectionUserExpanded,
    hasGeneratedToken: Boolean(state.lastGeneratedToken),
    hasPendingTokenInput: hasUnsavedBearerToken()
  })
  state.tokenSectionExpanded = next.expanded
  state.tokenSectionUserExpanded = next.userExpanded
  state.lastKnownHasToken = next.hasToken

  const body = $('tokenSectionBody')
  if (body) {
    body.classList.toggle('hidden', !next.expanded)
  }
  const toggleBtn = $('btnToggleTokenSection')
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(next.expanded))
    toggleBtn.title = next.expanded
      ? 'Click to collapse token configuration'
      : 'Click to edit or rotate the shared Bearer token'
  }
}

function updateServerDirtyIndicator() {
  const dirty = state.dirtyServerForm || hasUnsavedBearerToken()
  const btn = $('btnSaveServer')
  const pill = $('serverUnsavedPill')
  if (btn) {
    btn.textContent = dirty ? 'Save Server *' : 'Save Server'
    btn.classList.toggle('is-dirty', dirty)
  }
  if (pill) {
    pill.classList.toggle('hidden', !dirty)
  }
}

function updateSuggestedHostPillSelection() {
  const currentHost = $('inputPeerHost').value.trim()
  const row = $('suggestedHostsRow')
  if (!row) return
  for (const btn of row.querySelectorAll('.host-pill')) {
    btn.classList.toggle('active', btn.dataset.host === currentHost)
  }
}

function renderPeerAddFeedbackBanner() {
  const box = $('peerAddFeedback')
  const fb = state.peerAddFeedback
  if (!fb) {
    box.className = 'peer-feedback hidden'
    box.innerHTML = ''
    return
  }

  const variantClass =
    fb.variant === 'success'
      ? 'is-success'
      : fb.variant === 'error'
        ? 'is-error'
        : 'is-warning'

  const iconSvg =
    fb.variant === 'success'
      ? '<svg class="peer-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>'
      : fb.variant === 'error'
        ? '<svg class="peer-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>'
        : '<svg class="peer-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>'

  box.className = `peer-feedback ${variantClass}`
  box.innerHTML = `
    ${iconSvg}
    <div class="peer-feedback-body">
      <div class="peer-feedback-title">${escapeHtml(fb.title)}</div>
      <div class="peer-feedback-detail">${escapeHtml(fb.detail)}</div>
    </div>
    <button type="button" class="peer-feedback-close" aria-label="Dismiss notification" title="Dismiss">&times;</button>
  `
}

function renderSourcesAndPeers(snap, options = {}) {
  if (!snap) return
  const preserveInputs = Boolean(options.preserveInputs)
  // WSL toggle (only on Windows)
  const wslRow = $('wslRow')
  wslRow.classList.toggle('hidden', !snap.isWindows)
  $('wslToggle').checked = Boolean(snap.settings.enableWslScan)

  // Local sources: show active/detected/disabled sources prominently and collapse undetected ones
  const existingDetails = $('undetectedSourcesDetails')
  if (existingDetails) {
    state.undetectedSourcesOpen = Boolean(existingDetails.open)
  }

  const renderSourceItemHtml = (src) => {
    const isToggleable = src.provider !== 'orca'
    const pathsHtml = src.discoveredPaths
      .map((p) => {
        const existsBadge = p.exists
          ? `<span class="badge badge-ok">${p.fileCount} files</span>`
          : '<span class="badge badge-muted">not found</span>'
        const envBadge =
          p.env !== 'native' ? `<span class="badge badge-accent">${escapeHtml(p.env)}</span>` : ''
        return `<div class="path-line">
            <span class="path-text" title="${escapeHtml(p.path)}">${escapeHtml(p.label)}: ${escapeHtml(p.path)}</span>
            <span class="row-gap-xs">${envBadge}${existsBadge}</span>
          </div>`
      })
      .join('')

    const warnHtml =
      src.warnings.length > 0
        ? `<div class="alert-warn">${src.warnings.slice(0, 3).map(escapeHtml).join('<br>')}</div>`
        : ''

    return `<div class="source-item">
        <div class="source-head">
          <label class="toggle-inline">
            ${
              isToggleable
                ? `<input type="checkbox" class="source-toggle" data-provider="${escapeHtml(src.provider)}"${src.enabled ? ' checked' : ''} />`
                : ''
            }
            <strong style="color:var(--orca-foreground)">${escapeHtml(src.label)}</strong>
          </label>
          <span class="muted-xs">${src.sessionCount} sess · ${src.fileCount} files</span>
        </div>
        <div class="path-list">${pathsHtml}</div>
        ${warnHtml}
      </div>`
  }

  const activeSources = []
  const undetectedSources = []
  for (const src of snap.sources) {
    const hasPathOrCustom = (src.discoveredPaths || []).some((p) => p.exists || p.custom)
    const isActiveOrNotable =
      src.provider === 'orca' ||
      !src.enabled ||
      hasPathOrCustom ||
      src.sessionCount > 0 ||
      (src.warnings && src.warnings.length > 0)
    if (isActiveOrNotable) {
      activeSources.push(src)
    } else {
      undetectedSources.push(src)
    }
  }

  const undetectedHtml =
    undetectedSources.length > 0
      ? `<details id="undetectedSourcesDetails" class="undetected-sources"${state.undetectedSourcesOpen ? ' open' : ''}>
          <summary class="undetected-sources-summary">
            <span>Not detected on this machine (${undetectedSources.length})</span>
          </summary>
          <div class="stack-sm undetected-sources-body">
            ${undetectedSources.map(renderSourceItemHtml).join('')}
          </div>
        </details>`
      : ''

  $('sourcesList').innerHTML = activeSources.map(renderSourceItemHtml).join('') + undetectedHtml
  const nextDetails = $('undetectedSourcesDetails')
  if (nextDetails) {
    nextDetails.addEventListener('toggle', () => {
      state.undetectedSourcesOpen = Boolean(nextDetails.open)
    })
  }

  // Dynamically populate custom path provider select from snapshot local sources
  const providerSelect = $('customPathProvider')
  const localSources = snap.sources.filter((s) => s.provider !== 'orca')
  if (providerSelect && localSources.length > 0) {
    const nextOptionsHtml = localSources
      .map(
        (s) =>
          `<option value="${escapeHtml(s.provider)}">${escapeHtml(s.label)}</option>`
      )
      .join('')
    if (
      providerSelect.dataset.optionsSig !== nextOptionsHtml &&
      (!preserveInputs || providerSelect !== document.activeElement)
    ) {
      const prevValue = providerSelect.value
      providerSelect.innerHTML = nextOptionsHtml
      providerSelect.dataset.optionsSig = nextOptionsHtml
      if (prevValue && localSources.some((s) => s.provider === prevValue)) {
        providerSelect.value = prevValue
      }
    }
  }

  // Custom paths
  const customPaths = snap.settings.customPaths || []
  $('customPathsList').innerHTML =
    customPaths.length === 0
      ? '<div class="muted-xs">No custom paths configured.</div>'
      : customPaths
          .map(
            (cp) => `<div class="row-between source-item">
              <div style="min-width:0;flex:1">
                <div><strong>${escapeHtml(cp.label || cp.provider)}</strong> <span class="badge badge-muted">${escapeHtml(cp.provider)}</span></div>
                <div class="path-text muted-xs" title="${escapeHtml(cp.path)}">${escapeHtml(cp.path)}</div>
              </div>
              <button type="button" class="btn btn-danger btn-sm remove-custom-path" data-id="${escapeHtml(cp.id)}">Remove</button>
            </div>`
          )
          .join('')

  // Peer HTTP server (do not overwrite unsaved/focused inputs during background updates)
  const ps = snap.peerServer
  const serverFields = [
    $('inputMachineAlias'),
    $('inputPeerHost'),
    $('inputPeerPort'),
    $('peerServerEnabled')
  ]
  const editingServer =
    state.dirtyServerForm || serverFields.some((el) => el && el === document.activeElement)
  if (!preserveInputs || !editingServer) {
    $('inputMachineAlias').value = snap.settings.machineAlias || ''
    $('inputPeerHost').value = snap.settings.peerServerHost || '127.0.0.1'
    $('inputPeerPort').value = String(snap.settings.peerServerPort || 17831)
    $('peerServerEnabled').checked = Boolean(snap.settings.peerServerEnabled)
    state.dirtyServerForm = false
  }
  $('labelMachineId').textContent = snap.localMachine.machineId

  // Suggested bind hosts quick-fill pills
  const suggestedHosts = Array.isArray(ps.suggestedHosts) ? ps.suggestedHosts : []
  const suggestedWrap = $('suggestedHostsWrap')
  const suggestedRow = $('suggestedHostsRow')
  if (suggestedHosts.length === 0) {
    suggestedWrap.classList.add('hidden')
    suggestedRow.innerHTML = ''
  } else {
    const currentHost = $('inputPeerHost').value.trim()
    suggestedWrap.classList.remove('hidden')
    suggestedRow.innerHTML = suggestedHosts
      .map((host) => {
        const active = host === currentHost ? ' active' : ''
        return `<button type="button" class="host-pill${active}" data-host="${escapeHtml(host)}" title="Use ${escapeHtml(host)} as Bind Host">${escapeHtml(formatSuggestedHostLabel(host))}</button>`
      })
      .join('')
  }
  updateServerDirtyIndicator()

  const badge = $('peerServerBadge')
  if (ps.state === 'listening') {
    badge.className = 'badge badge-ok'
    badge.textContent = `Listening ${ps.host}:${ps.port}`
  } else if (ps.state === 'blocked_no_token') {
    badge.className = 'badge badge-warn'
    badge.textContent = 'Token Required'
  } else if (ps.state === 'error') {
    badge.className = 'badge badge-err'
    badge.textContent = 'Error'
  } else {
    badge.className = 'badge badge-muted'
    badge.textContent = 'Stopped'
  }

  const errBox = $('peerServerError')
  if (ps.error) {
    errBox.textContent = ps.error
    errBox.classList.remove('hidden')
  } else {
    errBox.classList.add('hidden')
  }

  const tokBadge = $('tokenStatusBadge')
  tokBadge.className = ps.hasToken ? 'badge badge-ok' : 'badge badge-warn'
  tokBadge.textContent = ps.hasToken ? 'Configured' : 'Not Set'
  $('secretsUnavailableWarn').classList.toggle('hidden', snap.secretsProtection !== 'unavailable')
  $('btnCopyGeneratedToken').classList.toggle('hidden', !state.lastGeneratedToken)
  $('generatedTokenBanner').classList.toggle('hidden', !state.lastGeneratedToken)
  const tokenDisplay = $('generatedTokenDisplay')
  if (tokenDisplay) {
    tokenDisplay.value = state.lastGeneratedToken || ''
  }
  syncTokenSectionVisibility(Boolean(ps.hasToken))

  // Discovered Orca peers (always filtered against currently configured remote peers)
  const remoteConfigs = snap.settings.remotePeers || []
  const { unadded: visibleDiscoveredPeers } = filterUnaddedDiscoveredPeers(
    state.discoveredPeers,
    remoteConfigs
  )
  state.discoveredPeers = visibleDiscoveredPeers
  const discBox = $('discoveredPeersBox')
  if (visibleDiscoveredPeers.length === 0) {
    discBox.classList.add('hidden')
    discBox.innerHTML = ''
  } else {
    discBox.classList.remove('hidden')
    discBox.innerHTML = visibleDiscoveredPeers
      .map(
        (d) => `<div class="row-between source-item">
          <div style="min-width:0;flex:1">
            <strong>${escapeHtml(d.name)}</strong> <span class="badge badge-muted">${escapeHtml(d.hostPlatform)}</span>
            <div class="muted-xs mono">${escapeHtml(d.suggestedBaseUrl)}</div>
          </div>
          <button type="button" class="btn btn-primary btn-sm add-discovered-peer" data-name="${escapeHtml(d.name)}" data-url="${escapeHtml(d.suggestedBaseUrl)}">+ Add</button>
        </div>`
      )
      .join('')
  }

  // Inline peer-add feedback banner
  renderPeerAddFeedbackBanner()

  // Remote peers list
  const peers = snap.peers || []
  const statusById = new Map(peers.map((p) => [p.id, p]))
  const remoteListEl = $('remotePeersList')
  remoteListEl.innerHTML =
    remoteConfigs.length === 0
      ? '<div class="muted-xs">No remote peers configured yet. Click Discover Paired Orca to add paired machines.</div>'
      : remoteConfigs
          .map((cfg) => {
            const st = statusById.get(cfg.id)
            const isJustAdded = Boolean(state.lastAddedPeerId && cfg.id === state.lastAddedPeerId)
            let statusHtml = '<span class="badge badge-muted">Pending</span>'
            let errorDetailHtml = ''
            if (!cfg.enabled || st?.status === 'disabled') {
              statusHtml = '<span class="badge badge-muted">Disabled</span>'
            } else if (st?.status === 'online') {
              statusHtml = `<span class="badge badge-ok">Online · ${formatRelativeTime(st.lastSyncedAt)}</span>`
            } else if (st?.status === 'offline') {
              statusHtml = `<span class="badge badge-warn">Offline (last synced ${formatRelativeTime(st.lastSyncedAt)})</span>`
              const reason = formatPeerErrorReason(st.error)
              if (reason) {
                const authCls = isUnauthorizedPeerError(st.error) ? ' is-auth-error' : ''
                errorDetailHtml = `<div class="peer-error-detail${authCls}">${escapeHtml(reason)}</div>`
              }
            } else if (st?.status === 'error') {
              const badgeText = formatPeerErrorBadge(st.error)
              statusHtml = `<span class="badge badge-err">${escapeHtml(badgeText)}</span>`
              const reason = formatPeerErrorReason(st.error)
              if (reason && (reason !== badgeText || isUnauthorizedPeerError(st.error))) {
                const authCls = isUnauthorizedPeerError(st.error) ? ' is-auth-error' : ''
                errorDetailHtml = `<div class="peer-error-detail${authCls}">${escapeHtml(reason)}</div>`
              }
            }
            const fb = state.peerTestFeedback[cfg.id]
            const fbClass = fb
              ? fb.ok === true
                ? ' is-ok'
                : fb.ok === false
                  ? ' is-err'
                  : ''
              : ''
            const fbHtml = fb?.text
              ? `<div class="peer-test-detail${fbClass}">${escapeHtml(fb.text)}</div>`
              : ''
            const addedBadge = isJustAdded
              ? '<span class="badge badge-just-added">Just added</span>'
              : ''
            return `<div class="source-item${isJustAdded ? ' peer-row-added' : ''}" data-peer-id="${escapeHtml(cfg.id)}">
              <div class="row-between">
                <label class="toggle-inline">
                  <input type="checkbox" class="peer-enable-toggle" data-id="${escapeHtml(cfg.id)}"${cfg.enabled ? ' checked' : ''} />
                  <strong style="color:var(--orca-foreground)">${escapeHtml(cfg.name)}</strong>
                  ${addedBadge}
                </label>
                ${statusHtml}
              </div>
              <div class="row-between">
                <span class="path-text muted-xs">${escapeHtml(cfg.baseUrl)}</span>
                <span class="row-gap-xs">
                  <button type="button" class="btn btn-ghost btn-sm test-peer-btn" data-id="${escapeHtml(cfg.id)}" data-url="${escapeHtml(cfg.baseUrl)}">Test</button>
                  <button type="button" class="btn btn-danger btn-sm remove-peer-btn" data-id="${escapeHtml(cfg.id)}">Remove</button>
                </span>
              </div>
              ${errorDetailHtml}
              ${fbHtml}
            </div>`
          })
          .join('')

  if (state.scrollToAddedPeerId) {
    const targetId = state.scrollToAddedPeerId
    state.scrollToAddedPeerId = null
    for (const row of remoteListEl.querySelectorAll('.source-item[data-peer-id]')) {
      if (row.dataset.peerId === targetId) {
        row.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        break
      }
    }
  }

  // Cost & Model Pricing visibility toggle
  const showCost = showCostEnabled(snap)
  $('showCostToggle').checked = showCost
  $('pricingCard').classList.toggle('hidden', !showCost)

  // Pricing table (preserve unsaved or focused pricing rate inputs during background updates)
  const pricingWrap = $('pricingTableWrap')
  if (!preserveInputs || (!state.dirtyPricingTable && !isFocusedInside(pricingWrap))) {
    state.dirtyPricingTable = false
    const pricingEntries = Object.entries(snap.pricing || {}).sort(([a], [b]) =>
      a === 'default' ? 1 : b === 'default' ? -1 : a.localeCompare(b)
    )
    pricingWrap.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>Model</th>
          <th class="num">In</th>
          <th class="num">C.Read</th>
          <th class="num">C.Write</th>
          <th class="num">Out</th>
          <th class="num">Reason</th>
        </tr>
      </thead>
      <tbody>
        ${pricingEntries
          .map(
            ([model, r]) => `<tr data-pricing-model="${escapeHtml(model)}">
              <td class="mono" style="font-size:11px">${escapeHtml(model)}</td>
              <td class="num"><input class="input-ctrl pricing-input" data-field="inputPer1M" type="number" step="0.01" min="0" value="${r.inputPer1M}" /></td>
              <td class="num"><input class="input-ctrl pricing-input" data-field="cacheReadPer1M" type="number" step="0.01" min="0" value="${r.cacheReadPer1M}" /></td>
              <td class="num"><input class="input-ctrl pricing-input" data-field="cacheWritePer1M" type="number" step="0.01" min="0" value="${r.cacheWritePer1M}" /></td>
              <td class="num"><input class="input-ctrl pricing-input" data-field="outputPer1M" type="number" step="0.01" min="0" value="${r.outputPer1M}" /></td>
              <td class="num"><input class="input-ctrl pricing-input" data-field="reasoningPer1M" type="number" step="0.01" min="0" value="${r.reasoningPer1M}" /></td>
            </tr>`
          )
          .join('')}
      </tbody>
    </table>
  `
  }
}

function switchTab(tab) {
  state.tab = tab
  $('tabOverview').classList.toggle('active', tab === 'overview')
  $('tabOverview').setAttribute('aria-selected', String(tab === 'overview'))
  $('tabSources').classList.toggle('active', tab === 'sources')
  $('tabSources').setAttribute('aria-selected', String(tab === 'sources'))
  $('viewOverview').classList.toggle('hidden', tab !== 'overview')
  $('viewSources').classList.toggle('hidden', tab !== 'sources')
  $('filterBar').classList.toggle('hidden', tab !== 'overview')
  if (tab === 'overview' && state.snapshot) {
    scheduleHeatmapResizeCheck()
  }
  if (tab === 'sources' && state.snapshot && !state.autoDiscoverAttempted) {
    state.autoDiscoverAttempted = true
    void discoverPairedPeers({ silent: true })
  }
}

async function discoverPairedPeers({ silent = false } = {}) {
  if (state.discoveringPeers) return
  state.discoveringPeers = true
  const btn = $('btnDiscoverPeers')
  if (btn) btn.disabled = true
  try {
    const res = await orca.plugin.request('peer.discoverOrca')
    const configured = state.snapshot?.settings?.remotePeers || []
    const { unadded, alreadyAddedCount: panelFilteredCount } = filterUnaddedDiscoveredPeers(
      res.peers || [],
      configured
    )
    const totalAlreadyAdded =
      (Number(res.alreadyConfiguredCount) || 0) + panelFilteredCount
    state.discoveredPeers = unadded
    if (state.snapshot) {
      renderSourcesAndPeers(state.snapshot, { preserveInputs: true })
    }
    if (!silent) {
      const toast = formatDiscoveryToastMessage(
        unadded.length,
        totalAlreadyAdded,
        res.warning
      )
      showToast(toast.message, toast.isError)
    }
  } catch (err) {
    if (!silent) {
      showToast(`Discovery failed: ${err?.message || err}`, true)
    }
  } finally {
    state.discoveringPeers = false
    if (btn) btn.disabled = false
  }
}

function readPricingTableFromDom() {
  const table = {}
  for (const row of $('pricingTableWrap').querySelectorAll('tr[data-pricing-model]')) {
    const model = row.dataset.pricingModel
    if (!model) continue
    const rates = {}
    for (const inp of row.querySelectorAll('input[data-field]')) {
      const parsed = Number(inp.value)
      rates[inp.dataset.field] = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
    }
    table[model] = rates
  }
  return table
}

async function copyGeneratedToken() {
  const token = (state.lastGeneratedToken || $('inputBearerToken')?.value || '').trim()
  if (!token) return
  const result = await copyTextToClipboard(token, {
    fallbackCopy:
      token === state.lastGeneratedToken
        ? async () => {
            const res = await orca.plugin.request('peer.copyToken')
            return Boolean(res && res.ok)
          }
        : undefined
  })
  if (result.ok) {
    if (token === state.lastGeneratedToken) {
      state.generatedTokenCopied = true
    }
    showToast('Copied Bearer token — paste this exact token onto your other machines.')
    return
  }
  const display = $('generatedTokenDisplay')
  if (display && state.lastGeneratedToken) {
    display.focus()
    display.select()
    showToast('Press Ctrl+C (Cmd+C) to copy the selected Bearer token')
    return
  }
  showToast('Copy blocked by frame permissions; select the token manually', true)
}

function scheduleHeatmapResizeCheck() {
  if (state.heatmapResizeRaf !== null) {
    cancelAnimationFrame(state.heatmapResizeRaf)
  }
  state.heatmapResizeRaf = requestAnimationFrame(() => {
    state.heatmapResizeRaf = null
    if (!state.snapshot || state.tab !== 'overview') return
    const container = $('heatmapContainer')
    if (!container || container.clientWidth <= 0) return
    const nextWeeks = computeVisibleHeatmapWeeks(container.clientWidth)
    if (nextWeeks !== state.heatmapVisibleWeeks) {
      state.heatmapVisibleWeeks = nextWeeks
      renderHeatmap(state.snapshot)
    }
  })
}

function initHeatmapResizeObserver() {
  const container = $('heatmapContainer')
  if (!container || typeof ResizeObserver !== 'function') return
  const observer = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect?.width ?? container.clientWidth
    if (!width || width <= 0) return
    const nextWeeks = computeVisibleHeatmapWeeks(width)
    if (nextWeeks !== state.heatmapVisibleWeeks) {
      scheduleHeatmapResizeCheck()
    }
  })
  observer.observe(container)
}

async function handleExport(format) {
  try {
    const res = await orca.plugin.request('usage.export', { format, query: state.query })
    if (orca.files && typeof orca.files.saveAs === 'function') {
      const saved = await orca.files.saveAs({
        suggestedName: res.filename,
        mimeType: res.mimeType,
        data: res.content
      })
      if (saved.status === 'saved') {
        showToast(`Saved ${res.filename}`)
      }
    } else {
      const blob = new Blob([res.content], { type: res.mimeType })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = res.filename
      a.click()
      URL.revokeObjectURL(url)
      showToast(`Exported ${res.filename}`)
    }
  } catch (err) {
    showToast(`Export failed: ${err?.message || err}`, true)
  }
}

function wireEvents() {
  $('tabOverview').addEventListener('click', () => switchTab('overview'))
  $('tabSources').addEventListener('click', () => switchTab('sources'))

  $('btnRefresh').addEventListener('click', () => fetchDashboard(true, false))
  $('btnRetryLoad').addEventListener('click', () => fetchDashboard(true, false))
  $('btnForceRescan').addEventListener('click', () => fetchDashboard(true, true))
  $('btnExportCsv').addEventListener('click', () => handleExport('csv'))
  $('btnExportJson').addEventListener('click', () => handleExport('json'))

  $('machineSelect').addEventListener('change', (ev) => {
    state.query.machineId = ev.target.value
    void fetchDashboard(false)
  })
  $('originSelect').addEventListener('change', (ev) => {
    state.query.origin = ev.target.value
    void fetchDashboard(false)
  })
  $('subagentsToggle').addEventListener('change', (ev) => {
    state.query.includeSubagents = ev.target.checked
    void fetchDashboard(false)
  })
  $('rangePills').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.pill')
    if (!btn || !btn.dataset.range) return
    state.query.range = btn.dataset.range
    void fetchDashboard(false)
  })

  $('wslToggle').addEventListener('change', async (ev) => {
    const enabled = ev.target.checked
    try {
      await orca.plugin.request('sources.setWslEnabled', { enabled })
      await fetchDashboard(false, false, true)
      showToast('Updated WSL discovery setting')
    } catch (err) {
      ev.target.checked = !enabled
      showToast(`Update failed: ${err?.message || err}`, true)
    }
  })

  $('sourcesList').addEventListener('change', async (ev) => {
    const input = ev.target.closest('.source-toggle')
    if (!input) return
    const enabled = input.checked
    try {
      await orca.plugin.request('sources.setEnabled', {
        provider: input.dataset.provider,
        enabled
      })
      await fetchDashboard(false, false, true)
    } catch (err) {
      input.checked = !enabled
      showToast(`Toggle failed: ${err?.message || err}`, true)
    }
  })

  $('addCustomPathForm').addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const p = $('customPathInput').value.trim()
    const provider = $('customPathProvider').value
    const label = $('customPathLabel').value.trim()
    if (!p || !provider) return
    await mutationQueue.enqueue(async () => {
      if (!state.snapshot) return
      const entry = {
        id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        provider,
        path: p,
        ...(label ? { label } : {}),
        enabled: true
      }
      const next = [...(state.snapshot.settings.customPaths || []), entry]
      try {
        await orca.plugin.request('sources.saveCustomPaths', { customPaths: next })
        if (state.snapshot?.settings) {
          state.snapshot.settings.customPaths = next
        }
        $('customPathInput').value = ''
        $('customPathLabel').value = ''
        await fetchDashboard(false, false, true)
        showToast('Added custom path')
      } catch (err) {
        showToast(`Failed to save custom path: ${err?.message || err}`, true)
      }
    })
  })

  $('customPathsList').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.remove-custom-path')
    if (!btn) return
    const removeId = btn.dataset.id
    btn.disabled = true
    await mutationQueue.enqueue(async () => {
      if (!state.snapshot) return
      const next = (state.snapshot.settings.customPaths || []).filter((c) => c.id !== removeId)
      try {
        await orca.plugin.request('sources.saveCustomPaths', { customPaths: next })
        if (state.snapshot?.settings) {
          state.snapshot.settings.customPaths = next
        }
        await fetchDashboard(false, false, true)
        showToast('Removed custom path')
      } catch (err) {
        showToast(`Remove failed: ${err?.message || err}`, true)
      } finally {
        btn.disabled = false
      }
    })
  })

  for (const id of ['inputMachineAlias', 'inputPeerHost', 'inputPeerPort', 'peerServerEnabled']) {
    $(id).addEventListener('input', () => {
      state.dirtyServerForm = true
      if (id === 'inputPeerHost') updateSuggestedHostPillSelection()
      updateServerDirtyIndicator()
    })
    $(id).addEventListener('change', () => {
      state.dirtyServerForm = true
      if (id === 'inputPeerHost') updateSuggestedHostPillSelection()
      updateServerDirtyIndicator()
    })
  }

  $('inputBearerToken').addEventListener('input', () => {
    updateServerDirtyIndicator()
  })

  $('btnToggleTokenSection').addEventListener('click', () => {
    state.tokenSectionUserExpanded = !state.tokenSectionExpanded
    syncTokenSectionVisibility(Boolean(state.snapshot?.peerServer?.hasToken))
  })

  $('suggestedHostsRow').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.host-pill')
    if (!btn || !btn.dataset.host) return
    $('inputPeerHost').value = btn.dataset.host
    state.dirtyServerForm = true
    updateSuggestedHostPillSelection()
    updateServerDirtyIndicator()
  })

  $('pricingTableWrap').addEventListener('input', () => {
    state.dirtyPricingTable = true
  })

  $('btnSaveServer').addEventListener('click', async () => {
    const btn = $('btnSaveServer')
    btn.disabled = true
    await mutationQueue.enqueue(async () => {
      const clearSavedTokenUi = () => {
        $('inputBearerToken').value = ''
        state.lastGeneratedToken = ''
        state.generatedTokenCopied = false
        state.tokenSectionUserExpanded = null
        state.peerTestFeedback = {}
        updateServerDirtyIndicator()
      }
      try {
        const { savedToken, serverRes } = await savePeerServerWithOptionalToken({
          request: (method, input) => orca.plugin.request(method, input),
          machineAlias: $('inputMachineAlias').value.trim(),
          enabled: $('peerServerEnabled').checked,
          host: $('inputPeerHost').value.trim() || '127.0.0.1',
          port: Number($('inputPeerPort').value) || 17831,
          pendingToken: $('inputBearerToken').value,
          lastGeneratedToken: state.lastGeneratedToken,
          onTokenSaved: clearSavedTokenUi
        })
        if (
          !savedToken &&
          state.lastGeneratedToken &&
          state.generatedTokenCopied &&
          !serverRes?.status?.error
        ) {
          clearSavedTokenUi()
        }
        if (serverRes?.status?.state === 'blocked_no_token') {
          state.tokenSectionUserExpanded = null
        }
        state.dirtyServerForm = false
        updateServerDirtyIndicator()
        await fetchDashboard(false, false, true)
        if (serverRes?.status?.error) {
          showToast(serverRes.status.error, true)
        } else {
          showToast(
            savedToken
              ? 'Saved Bearer token and Peer HTTP server settings'
              : 'Saved Peer HTTP server settings'
          )
        }
      } catch (err) {
        if (err?.savedToken) {
          await fetchDashboard(false, false, true)
        }
        showToast(`Server update failed: ${err?.message || err}`, true)
      } finally {
        btn.disabled = false
      }
    })
  })

  $('btnSaveToken').addEventListener('click', async () => {
    const token = $('inputBearerToken').value.trim()
    await mutationQueue.enqueue(async () => {
      try {
        await orca.plugin.request('peer.setToken', { token })
        $('inputBearerToken').value = ''
        state.lastGeneratedToken = ''
        state.generatedTokenCopied = false
        state.tokenSectionUserExpanded = null
        state.peerTestFeedback = {}
        updateServerDirtyIndicator()
        await fetchDashboard(false, false, true)
        showToast(token ? 'Saved Bearer token to encrypted Secrets' : 'Cleared Bearer token')
      } catch (err) {
        showToast(`Failed to save secret: ${err?.message || err}`, true)
      }
    })
  })

  $('btnGenerateToken').addEventListener('click', async () => {
    const btn = $('btnGenerateToken')
    btn.disabled = true
    await mutationQueue.enqueue(async () => {
      try {
        const res = await orca.plugin.request('peer.generateToken')
        state.lastGeneratedToken = res.token
        state.generatedTokenCopied = false
        state.tokenSectionUserExpanded = null
        state.peerTestFeedback = {}
        $('inputBearerToken').value = res.token
        updateServerDirtyIndicator()
        await fetchDashboard(false, false, true)
        showToast(
          'Generated & saved Bearer token. Copy and paste this exact token onto your other machines.'
        )
      } catch (err) {
        showToast(`Token generation failed: ${err?.message || err}`, true)
      } finally {
        btn.disabled = false
      }
    })
  })

  $('btnCopyGeneratedToken').addEventListener('click', () => void copyGeneratedToken())
  $('btnCopyGeneratedBannerToken').addEventListener('click', () => void copyGeneratedToken())
  const generatedTokenDisplay = $('generatedTokenDisplay')
  if (generatedTokenDisplay) {
    generatedTokenDisplay.addEventListener('click', () => {
      generatedTokenDisplay.select()
    })
  }

  $('btnDiscoverPeers').addEventListener('click', () => {
    state.autoDiscoverAttempted = true
    void discoverPairedPeers({ silent: false })
  })

  $('showCostToggle').addEventListener('change', async (ev) => {
    const enabled = ev.target.checked
    try {
      await orca.plugin.request('display.setShowCost', { enabled })
      await fetchDashboard(false)
      showToast(
        enabled
          ? 'Enabled estimated cost and model pricing'
          : 'Hid estimated cost and model pricing'
      )
    } catch (err) {
      ev.target.checked = !enabled
      showToast(`Update failed: ${err?.message || err}`, true)
    }
  })

  $('peerAddFeedback').addEventListener('click', (ev) => {
    if (!ev.target.closest('.peer-feedback-close')) return
    state.peerAddFeedback = null
    renderPeerAddFeedbackBanner()
  })

  async function addRemotePeer({ name, baseUrl, fromDiscovered = false }) {
    const cleanName = String(name || '').trim()
    const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '')
    if (!cleanName || !cleanUrl) return false

    return mutationQueue.enqueue(async () => {
      if (!state.snapshot) return false
      const newPeer = {
        id: `peer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        baseUrl: cleanUrl,
        enabled: true
      }
      const next = [...(state.snapshot.settings.remotePeers || []), newPeer]
      try {
        const saveRes = await orca.plugin.request('peer.saveRemotes', { peers: next })
        if (state.snapshot?.settings) {
          state.snapshot.settings.remotePeers = next
        }
        if (fromDiscovered || state.discoveredPeers.length > 0) {
          state.discoveredPeers = filterUnaddedDiscoveredPeers(
            state.discoveredPeers,
            next
          ).unadded
        }
        await fetchDashboard(false, false, true)
        const savedPeers = state.snapshot?.settings?.remotePeers || []
        const statuses = state.snapshot?.peers || saveRes?.peers || []
        const feedback = buildPeerAddFeedback(newPeer, statuses, savedPeers)
        state.peerAddFeedback = feedback
        state.lastAddedPeerId = feedback.peerId
        state.scrollToAddedPeerId = feedback.peerId
        renderSourcesAndPeers(state.snapshot, { preserveInputs: true })
        showToast(feedback.title, feedback.variant === 'error')
        return feedback.variant !== 'error'
      } catch (err) {
        const msg = err?.message || String(err || 'Unknown error')
        state.peerAddFeedback = {
          variant: 'error',
          peerId: null,
          title: `Failed to add "${cleanName}"`,
          detail: `${cleanUrl} · ${msg}`
        }
        renderPeerAddFeedbackBanner()
        showToast(`Failed to add peer: ${msg}`, true)
        return false
      }
    })
  }

  $('discoveredPeersBox').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.add-discovered-peer')
    if (!btn || !state.snapshot) return
    btn.disabled = true
    try {
      await addRemotePeer({
        name: btn.dataset.name,
        baseUrl: btn.dataset.url,
        fromDiscovered: true
      })
    } finally {
      btn.disabled = false
    }
  })

  $('remotePeersList').addEventListener('click', async (ev) => {
    if (!state.snapshot) return
    const removeBtn = ev.target.closest('.remove-peer-btn')
    if (removeBtn) {
      const removedId = removeBtn.dataset.id
      removeBtn.disabled = true
      await mutationQueue.enqueue(async () => {
        if (!state.snapshot) return
        try {
          const next = (state.snapshot.settings.remotePeers || []).filter(
            (p) => p.id !== removedId
          )
          if (state.lastAddedPeerId === removedId) {
            state.lastAddedPeerId = null
            state.peerAddFeedback = null
          }
          delete state.peerTestFeedback[removedId]
          await orca.plugin.request('peer.saveRemotes', { peers: next })
          if (state.snapshot?.settings) {
            state.snapshot.settings.remotePeers = next
          }
          await fetchDashboard(false, false, true)
          showToast('Removed peer')
        } catch (err) {
          showToast(`Failed to remove peer: ${err?.message || err}`, true)
        } finally {
          removeBtn.disabled = false
        }
      })
      return
    }
    const testBtn = ev.target.closest('.test-peer-btn')
    if (testBtn) {
      const id = testBtn.dataset.id
      state.peerTestFeedback[id] = { text: 'Testing…', ok: null, ts: Date.now() }
      renderSourcesAndPeers(state.snapshot, { preserveInputs: true })
      try {
        const res = await orca.plugin.request('peer.testConnection', {
          baseUrl: testBtn.dataset.url,
          peerId: id
        })
        if (res.ok) {
          state.peerTestFeedback[id] = {
            text: `Connected to ${res.meta?.alias || 'peer'} (${res.meta?.platform}) in ${res.latencyMs}ms`,
            ok: true,
            ts: Date.now()
          }
          await fetchDashboard(false, false, false, {
            preserveTestFeedbackForPeerId: id
          })
          return
        }
        state.peerTestFeedback[id] = {
          text: `Failed: ${formatPeerErrorReason(res.error || 'Unreachable')}`,
          ok: false,
          ts: Date.now()
        }
      } catch (err) {
        const msg = formatPeerErrorReason(err?.message || err)
        state.peerTestFeedback[id] = {
          text: `Failed: ${msg}`,
          ok: false,
          ts: Date.now()
        }
        showToast(`Peer connection test failed: ${msg}`, true)
      }
      renderSourcesAndPeers(state.snapshot, { preserveInputs: true })
    }
  })

  $('remotePeersList').addEventListener('change', async (ev) => {
    const toggle = ev.target.closest('.peer-enable-toggle')
    if (!toggle) return
    const peerId = toggle.dataset.id
    const enabled = toggle.checked
    await mutationQueue.enqueue(async () => {
      if (!state.snapshot) return
      try {
        const next = (state.snapshot.settings.remotePeers || []).map((p) =>
          p.id === peerId ? { ...p, enabled } : p
        )
        await orca.plugin.request('peer.saveRemotes', { peers: next })
        if (state.snapshot?.settings) {
          state.snapshot.settings.remotePeers = next
        }
        await fetchDashboard(false, false, true)
      } catch (err) {
        toggle.checked = !enabled
        showToast(`Failed to update peer toggle: ${err?.message || err}`, true)
      }
    })
  })

  $('btnSavePricing').addEventListener('click', async () => {
    const btn = $('btnSavePricing')
    btn.disabled = true
    await mutationQueue.enqueue(async () => {
      const table = readPricingTableFromDom()
      try {
        const res = await orca.plugin.request('pricing.save', { pricing: table })
        if (state.snapshot && res?.pricing) {
          state.snapshot.pricing = res.pricing
        }
        state.dirtyPricingTable = false
        await fetchDashboard(false, false, true)
        showToast('Saved model pricing rates')
      } catch (err) {
        showToast(`Save failed: ${err?.message || err}`, true)
      } finally {
        btn.disabled = false
      }
    })
  })

  $('btnResetPricing').addEventListener('click', async () => {
    const btn = $('btnResetPricing')
    btn.disabled = true
    await mutationQueue.enqueue(async () => {
      try {
        const res = await orca.plugin.request('pricing.reset')
        if (state.snapshot && res?.pricing) {
          state.snapshot.pricing = res.pricing
        }
        state.dirtyPricingTable = false
        await fetchDashboard(false, false, true)
        showToast('Reset model pricing to defaults')
      } catch (err) {
        showToast(`Reset failed: ${err?.message || err}`, true)
      } finally {
        btn.disabled = false
      }
    })
  })

  $('addPricingRowForm').addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const model = $('newPricingModel').value.trim().toLowerCase()
    if (!model) return
    if (model === '__proto__' || model === 'constructor' || model === 'prototype') {
      showToast(`Invalid model key "${model}"`, true)
      return
    }
    await mutationQueue.enqueue(async () => {
      if (!state.snapshot) return
      const existingPricing = state.dirtyPricingTable
        ? readPricingTableFromDom()
        : { ...(state.snapshot.pricing || {}) }
      if (Object.hasOwn(existingPricing, model)) {
        const existingRow = $('pricingTableWrap').querySelector(
          `tr[data-pricing-model="${CSS.escape(model)}"] input`
        )
        if (existingRow) existingRow.focus()
        showToast(`Pricing rule for "${model}" already exists`, true)
        return
      }
      try {
        const next = {
          ...existingPricing,
          [model]: {
            inputPer1M: 1.0,
            cacheReadPer1M: 0.1,
            cacheWritePer1M: 0.25,
            outputPer1M: 4.0,
            reasoningPer1M: 4.0
          }
        }
        const res = await orca.plugin.request('pricing.save', { pricing: next })
        if (state.snapshot && res?.pricing) {
          state.snapshot.pricing = res.pricing
        }
        $('newPricingModel').value = ''
        state.dirtyPricingTable = false
        await fetchDashboard(false, false, true)
        showToast(`Added pricing rule for ${model}`)
      } catch (err) {
        showToast(`Failed to add pricing model: ${err?.message || err}`, true)
      }
    })
  })
}

function initOrcaBridge() {
  orca.on('theme', () => {
    if (state.snapshot) renderAll({ preserveInputs: true })
  })

  orca.plugin.on('usage.updated', () => {
    if (dashboardSequencer.inFlight > 0) {
      dashboardSequencer.markPendingBackground()
    } else {
      void fetchDashboard(false, false, true)
    }
  })

  orca.plugin.on('panel.focus', () => {
    switchTab('overview')
    void fetchDashboard(false, false, true)
  })
}

wireEvents()
initHeatmapResizeObserver()
initOrcaBridge()
void fetchDashboard(false)
