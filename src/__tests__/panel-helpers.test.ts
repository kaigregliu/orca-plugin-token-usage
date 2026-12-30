import fs from 'node:fs'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  HEATMAP_LAYOUT,
  PEER_TOKEN_MISMATCH_MESSAGE,
  buildPeerAddFeedback,
  computeHeatmapMonthLabels,
  computeHeatmapSvgSize,
  computeVisibleHeatmapWeeks,
  filterUnaddedDiscoveredPeers,
  formatDiscoveryToastMessage,
  formatPeerErrorBadge,
  formatPeerErrorReason,
  formatSuggestedHostLabel,
  isUnauthorizedPeerError,
  resolveTokenSectionExpanded,
  savePeerServerWithOptionalToken,
  sliceHeatmapCellsToWeeks
} from '../../panel/panel-helpers.js'
import { HEATMAP_DAYS, PLUGIN_VERSION, buildDashboardSnapshot } from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import { cloneDefaultPricing } from '../pricing.ts'
import { LOCAL_PROVIDER_IDS } from '../providers.ts'
import * as workerMain from '../worker.ts'

const ALL_NEW_PROVIDERS_DISABLED_JSON = JSON.stringify(
  LOCAL_PROVIDER_IDS.filter(
    (id) => id !== 'antigravity' && id !== 'codex' && id !== 'kimi' && id !== 'claude'
  )
)

function buildDaysWindow(endIsoDay: string, daysCount: number): { day: string }[] {
  const endMs = Date.parse(`${endIsoDay}T00:00:00Z`)
  const dayMs = 86_400_000
  const startMs = endMs - (daysCount - 1) * dayMs
  const cells: { day: string }[] = []
  for (let i = 0; i < daysCount; i++) {
    cells.push({ day: new Date(startMs + i * dayMs).toISOString().slice(0, 10) })
  }
  return cells
}

describe('Panel helpers (heatmap labels, host formatting, combined Peer Server save)', () => {
  test('computeHeatmapMonthLabels omits colliding leading partial month (SepOct repro) and guarantees >= 3 col spacing across all 365 start dates', () => {
    // Exact reproduction of 2026-12-25 (91-day window starts 2026-09-26 -> previously rendered colliding SepOct)
    const dec25Cells = buildDaysWindow('2026-12-25', 91)
    assert.equal(dec25Cells[0]!.day, '2026-09-26')
    const dec25Labels = computeHeatmapMonthLabels(dec25Cells, 3)
    assert.deepEqual(
      dec25Labels.map((l) => l.label),
      ['Oct', 'Nov', 'Dec']
    )
    for (let i = 1; i < dec25Labels.length; i++) {
      assert.ok(
        dec25Labels[i]!.col - dec25Labels[i - 1]!.col >= 3,
        `Expected >= 3 column gap between ${dec25Labels[i - 1]!.label} and ${dec25Labels[i]!.label}`
      )
    }

    // Full leading month (starts on Sep 1) keeps Sep and Oct cleanly
    const nov30Cells = buildDaysWindow('2026-11-30', 91)
    assert.equal(nov30Cells[0]!.day, '2026-09-01')
    const nov30Labels = computeHeatmapMonthLabels(nov30Cells, 3)
    assert.deepEqual(
      nov30Labels.map((l) => l.label),
      ['Sep', 'Oct', 'Nov']
    )

    // Exhaustive check across all 365 days of a full year (including Dec -> Jan year wrap)
    const yearStart = Date.parse('2026-01-01T00:00:00Z')
    for (let offset = 0; offset < 365; offset++) {
      const endIso = new Date(yearStart + offset * 86_400_000).toISOString().slice(0, 10)
      const cells = buildDaysWindow(endIso, 91)
      const labels = computeHeatmapMonthLabels(cells, 3)
      assert.ok(labels.length >= 2 && labels.length <= 4, `Unexpected label count for ${endIso}`)
      for (let i = 1; i < labels.length; i++) {
        assert.ok(
          labels[i]!.col - labels[i - 1]!.col >= 3,
          `Collision on ${endIso}: ${labels[i - 1]!.label}@${labels[i - 1]!.col} vs ${labels[i]!.label}@${labels[i]!.col}`
        )
      }
    }
  })

  test('formatSuggestedHostLabel labels Tailscale, LAN, All, and Local addresses clearly', () => {
    assert.equal(formatSuggestedHostLabel('100.113.22.38'), 'Tailscale 100.113.22.38')
    assert.equal(formatSuggestedHostLabel('192.168.14.15'), 'LAN 192.168.14.15')
    assert.equal(formatSuggestedHostLabel('10.0.0.4'), 'LAN 10.0.0.4')
    assert.equal(formatSuggestedHostLabel('172.16.5.2'), 'LAN 172.16.5.2')
    assert.equal(formatSuggestedHostLabel('0.0.0.0'), 'All 0.0.0.0')
    assert.equal(formatSuggestedHostLabel('127.0.0.1'), 'Local 127.0.0.1')
    assert.equal(formatSuggestedHostLabel('203.0.113.10'), '203.0.113.10')
  })

  test('combined Save Server saves unsaved Bearer token first so non-loopback bind succeeds in one click with strict JSON', async () => {
    const host = mockHost({
      settings: {
        machineAlias: 'Mac Mini',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProvidersJson: ALL_NEW_PROVIDERS_DISABLED_JSON,
        enableWslScan: false,
        showCostEstimates: false,
        showCostInStatusBar: false,
        refreshIntervalSec: 300,
        customPathsJson: '[]',
        peerServerEnabled: false,
        peerServerHost: '127.0.0.1',
        peerServerPort: 17831,
        remotePeersJson: '[]'
      },
      results: {
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [], truncated: false },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      const rpcOrder: string[] = []
      const result = await savePeerServerWithOptionalToken({
        request: async (method, input) => {
          rpcOrder.push(method)
          return worker.request(method as never, input as never)
        },
        machineAlias: 'Mac Mini',
        enabled: true,
        host: '0.0.0.0',
        port: 17899,
        pendingToken: 'shared-secret-token-v11',
        lastGeneratedToken: ''
      })

      assert.equal(result.savedToken, true)
      assert.deepEqual(rpcOrder, ['peer.setToken', 'peer.updateServer'])
      const serverRes = result.serverRes as {
        ok: boolean
        status: {
          hasToken: boolean
          state: string
          host: string
          suggestedHosts: string[]
        }
      }
      assertStrictJson(serverRes, 'combinedSave.serverRes')
      assert.equal(serverRes.ok, true)
      assert.equal(serverRes.status.hasToken, true)
      assert.notEqual(serverRes.status.state, 'blocked_no_token')
      assert.equal(serverRes.status.host, '0.0.0.0')
      assert.ok(serverRes.status.suggestedHosts.includes('0.0.0.0'))
      assert.ok(serverRes.status.suggestedHosts.includes('127.0.0.1'))
      assert.equal(host.data().secrets.peerAuthToken, 'shared-secret-token-v11')

      // When pendingToken matches lastGeneratedToken, peer.setToken is not called redundantly
      rpcOrder.length = 0
      const second = await savePeerServerWithOptionalToken({
        request: async (method, input) => {
          rpcOrder.push(method)
          return worker.request(method as never, input as never)
        },
        machineAlias: 'Mac Mini',
        enabled: false,
        host: '127.0.0.1',
        port: 17899,
        pendingToken: 'already-saved-generated-tok',
        lastGeneratedToken: 'already-saved-generated-tok'
      })
      assert.equal(second.savedToken, false)
      assert.deepEqual(rpcOrder, ['peer.updateServer'])

      // Verify PLUGIN_VERSION tracks orca-plugin.json as single source of truth
      const manifest = JSON.parse(
        fs.readFileSync(new URL('../../orca-plugin.json', import.meta.url), 'utf8')
      ) as { version: string }
      assert.equal(PLUGIN_VERSION, manifest.version)
    } finally {
      await worker.deactivate()
    }
  })

  test('buildDashboardSnapshot generates 365 trailing UTC dailyHeatmap cells with strict JSON compliance', () => {
    const nowMs = Date.parse('2026-12-25T15:30:00Z')
    const snap = buildDashboardSnapshot({
      query: { range: '30d', machineId: 'all', origin: 'all', includeSubagents: true },
      localMachine: {
        machineId: 'win-1',
        alias: 'Win',
        platform: 'win32',
        isLocal: true,
        status: 'online',
        lastSyncedAt: nowMs
      },
      machineBuckets: [
        {
          machine: {
            machineId: 'win-1',
            alias: 'Win',
            platform: 'win32',
            isLocal: true,
            status: 'online',
            lastSyncedAt: nowMs
          },
          buckets: [
            {
              day: '2025-12-26',
              hour: 9,
              provider: 'codex',
              model: 'gpt-5',
              origin: 'orca',
              env: 'native',
              isSubagent: false,
              projectName: 'repo-a',
              granularity: 'turn',
              inputTokens: 1000,
              cacheReadTokens: 500,
              cacheWriteTokens: 0,
              outputTokens: 200,
              reasoningTokens: 0,
              turns: 2,
              sessionIds: ['s-old'],
              firstTimestampMs: Date.parse('2025-12-26T09:00:00Z'),
              lastTimestampMs: Date.parse('2025-12-26T09:05:00Z')
            },
            {
              day: '2026-12-25',
              hour: 12,
              provider: 'antigravity',
              model: 'gemini-4-neon',
              origin: 'orca',
              env: 'native',
              isSubagent: false,
              projectName: 'repo-a',
              granularity: 'turn',
              inputTokens: 10000,
              cacheReadTokens: 20000,
              cacheWriteTokens: 0,
              outputTokens: 3000,
              reasoningTokens: 1000,
              turns: 4,
              sessionIds: ['s-today'],
              firstTimestampMs: Date.parse('2026-12-25T12:00:00Z'),
              lastTimestampMs: Date.parse('2026-12-25T12:10:00Z')
            }
          ]
        }
      ],
      sources: [],
      peerServer: {
        enabled: false,
        running: false,
        host: '127.0.0.1',
        port: 17831,
        hasToken: false,
        state: 'stopped',
        suggestedHosts: ['0.0.0.0', '127.0.0.1']
      },
      peers: [],
      pricing: cloneDefaultPricing(),
      settings: {
        machineAlias: 'Win',
        enableAntigravity: true,
        enableCodex: true,
        enableKimi: true,
        enableClaude: true,
        disabledProviders: [],
        enableWslScan: false,
        showCostEstimates: false,
        showCostInStatusBar: false,
        refreshIntervalSec: 120,
        customPaths: [],
        peerServerEnabled: false,
        peerServerHost: '127.0.0.1',
        peerServerPort: 17831,
        remotePeers: []
      },
      lastScanAt: nowMs,
      secretsProtection: 'os-keyring',
      isWindows: true,
      nowMs
    })

    assertStrictJson(snap, 'dashboardSnapshot.365dHeatmap')
    assert.equal(HEATMAP_DAYS, 365)
    assert.equal(snap.dailyHeatmap.length, 365)
    assert.equal(snap.dailyHeatmap[0]!.day, '2025-12-26')
    assert.equal(snap.dailyHeatmap[364]!.day, '2026-12-25')
    assert.equal(snap.dailyHeatmap[0]!.totalTokens, 1700)
    assert.ok(snap.dailyHeatmap[0]!.level >= 1)
    assert.equal(snap.dailyHeatmap[364]!.totalTokens, 34000)
    assert.equal(snap.dailyHeatmap[364]!.level, 4)
  })

  test('computeVisibleHeatmapWeeks, sliceHeatmapCellsToWeeks, and month-label anti-collision work across 13w, 26w, 52w, and 53w', () => {
    // Unmeasured / tiny width floors to minWeeks (13)
    assert.equal(computeVisibleHeatmapWeeks(0), HEATMAP_LAYOUT.minWeeks)
    assert.equal(computeVisibleHeatmapWeeks(-50), HEATMAP_LAYOUT.minWeeks)
    assert.equal(computeVisibleHeatmapWeeks(150), HEATMAP_LAYOUT.minWeeks)

    // Narrow sidebar (~270px inner width -> ~16w), medium (~400px -> ~26w), wide (~800px+ -> 52-53w)
    const narrowWeeks = computeVisibleHeatmapWeeks(270)
    assert.ok(narrowWeeks >= 14 && narrowWeeks <= 20, `Expected narrowWeeks 14..20, got ${narrowWeeks}`)
    assert.ok(computeHeatmapSvgSize(narrowWeeks).width <= 270)

    const mediumWeeks = computeVisibleHeatmapWeeks(400)
    assert.ok(mediumWeeks >= 24 && mediumWeeks <= 28, `Expected mediumWeeks 24..28, got ${mediumWeeks}`)
    assert.ok(computeHeatmapSvgSize(mediumWeeks).width <= 400)

    const wideWeeks = computeVisibleHeatmapWeeks(820)
    assert.equal(wideWeeks, HEATMAP_LAYOUT.maxWeeks)
    assert.ok(computeHeatmapSvgSize(wideWeeks).width <= 820)

    // Very wide container caps cleanly at maxWeeks (53)
    assert.equal(computeVisibleHeatmapWeeks(2000), HEATMAP_LAYOUT.maxWeeks)

    // Verify slicing & month-label anti-collision across 13w, 26w, 52w, and 53w on a 365-day array
    const fullYear = buildDaysWindow('2026-12-25', 365)
    for (const targetWeeks of [13, 26, 52, 53]) {
      const sliced = sliceHeatmapCellsToWeeks(fullYear, targetWeeks)
      assert.ok(sliced.length > 0 && sliced.length <= 365)
      assert.equal(sliced[sliced.length - 1]!.day, '2026-12-25')

      const firstDow = new Date(`${sliced[0]!.day}T00:00:00Z`).getUTCDay()
      const cols = Math.ceil((firstDow + sliced.length) / 7)
      assert.equal(cols, targetWeeks, `Expected exact ${targetWeeks} columns`)

      const labels = computeHeatmapMonthLabels(sliced, 3)
      assert.ok(labels.length >= 2)
      for (let i = 1; i < labels.length; i++) {
        assert.ok(
          labels[i]!.col - labels[i - 1]!.col >= 3,
          `Month label collision at ${targetWeeks}w: ${labels[i - 1]!.label}@${labels[i - 1]!.col} vs ${labels[i]!.label}@${labels[i]!.col}`
        )
      }
    }

    // Exhaustive check across 365 end dates for 13w, 26w, and 52w slices
    const yearStart = Date.parse('2026-01-01T00:00:00Z')
    for (let offset = 0; offset < 365; offset += 7) {
      const endIso = new Date(yearStart + offset * 86_400_000).toISOString().slice(0, 10)
      const full = buildDaysWindow(endIso, 365)
      for (const weeks of [13, 26, 52]) {
        const sliced = sliceHeatmapCellsToWeeks(full, weeks)
        const firstDow = new Date(`${sliced[0]!.day}T00:00:00Z`).getUTCDay()
        assert.equal(Math.ceil((firstDow + sliced.length) / 7), weeks)
        const labels = computeHeatmapMonthLabels(sliced, 3)
        for (let i = 1; i < labels.length; i++) {
          assert.ok(labels[i]!.col - labels[i - 1]!.col >= 3)
        }
      }
    }
  })

  test('filterUnaddedDiscoveredPeers normalizes URLs, filters already-added peers, and formats discovery toasts', () => {
    const discovered = [
      {
        environmentId: 'env-1',
        name: 'mac-mini',
        hostPlatform: 'darwin',
        suggestedBaseUrl: 'http://100.113.22.38:17831',
        sourceEndpoint: 'ws://100.113.22.38:6768'
      },
      {
        environmentId: 'env-2',
        name: 'linux-box',
        hostPlatform: 'linux',
        suggestedBaseUrl: 'HTTP://LINUX-BOX.LOCAL:17831///',
        sourceEndpoint: 'ws://linux-box.local:6768'
      },
      {
        environmentId: 'env-3',
        name: 'studio-mac',
        hostPlatform: 'darwin',
        suggestedBaseUrl: 'http://100.113.22.99:17831',
        sourceEndpoint: 'ws://100.113.22.99:6768'
      },
      {
        environmentId: 'env-4',
        name: 'mac-mini-alt-port',
        hostPlatform: 'darwin',
        suggestedBaseUrl: 'http://100.113.22.38:17832',
        sourceEndpoint: 'ws://100.113.22.38:6768'
      }
    ]

    const configured = [
      { id: 'p1', name: 'Mac Mini', baseUrl: '  HTTP://100.113.22.38:17831/  ', enabled: true },
      { id: 'p2', name: 'Linux', baseUrl: 'https://linux-box.local:17831', enabled: false }
    ]

    const res = filterUnaddedDiscoveredPeers(discovered, configured)
    assert.equal(res.alreadyAddedCount, 2)
    assert.deepEqual(
      res.unadded.map((d) => d.name),
      ['studio-mac', 'mac-mini-alt-port']
    )

    // All already added case
    const allAdded = filterUnaddedDiscoveredPeers([discovered[0]!], configured)
    assert.equal(allAdded.unadded.length, 0)
    assert.equal(allAdded.alreadyAddedCount, 1)

    // Toast messages
    assert.deepEqual(formatDiscoveryToastMessage(0, 1), {
      message: 'All paired Orca servers are already added (1 configured)',
      isError: false
    })
    assert.deepEqual(formatDiscoveryToastMessage(1, 1), {
      message: 'Found 1 new paired Orca server (1 already added)',
      isError: false
    })
    assert.deepEqual(formatDiscoveryToastMessage(2, 1), {
      message: 'Found 2 new paired Orca servers (1 already added)',
      isError: false
    })
    assert.deepEqual(formatDiscoveryToastMessage(0, 0), {
      message: 'No paired Orca environments found',
      isError: false
    })
    assert.deepEqual(formatDiscoveryToastMessage(2, 0), {
      message: 'Discovered 2 paired Orca servers',
      isError: false
    })
    assert.deepEqual(formatDiscoveryToastMessage(0, 0, 'CLI unavailable'), {
      message: 'CLI unavailable',
      isError: true
    })
  })

  test('buildPeerAddFeedback classifies online, unreachable/error, offline, and rejected peer adds clearly', () => {
    // 1. Reachable / online peer -> green success variant with alias & platform
    const online = buildPeerAddFeedback(
      { id: 'peer-1', name: 'Mac Mini', baseUrl: 'http://100.64.0.2:17831' },
      [
        {
          id: 'peer-1',
          baseUrl: 'http://100.64.0.2:17831',
          status: 'online',
          alias: 'Mac Mini Studio',
          platform: 'darwin'
        }
      ],
      [{ id: 'peer-1' }]
    )
    assert.equal(online.variant, 'success')
    assert.equal(online.peerId, 'peer-1')
    assert.ok(online.title.includes('Mac Mini'))
    assert.ok(online.title.includes('Online'))
    assert.ok(online.detail.includes('http://100.64.0.2:17831'))
    assert.ok(online.detail.includes('Mac Mini Studio'))
    assert.ok(online.detail.includes('darwin'))

    // 2. Saved but currently unreachable with 401 -> amber warning with explicit token-mismatch guidance
    const errPeer = buildPeerAddFeedback(
      { id: 'peer-2', name: 'Linux Box', baseUrl: 'http://192.168.1.50:17831' },
      [
        {
          id: 'peer-2',
          baseUrl: 'http://192.168.1.50:17831',
          status: 'error',
          error: 'HTTP 401 Unauthorized'
        }
      ],
      [{ id: 'peer-2' }]
    )
    assertStrictJson(errPeer, 'buildPeerAddFeedback.errPeer401')
    assert.equal(errPeer.variant, 'warning')
    assert.equal(errPeer.peerId, 'peer-2')
    assert.ok(errPeer.title.includes('Linux Box'))
    assert.ok(errPeer.title.includes('unreachable'))
    assert.ok(errPeer.detail.includes('http://192.168.1.50:17831'))
    assert.ok(errPeer.detail.includes(PEER_TOKEN_MISMATCH_MESSAGE))
    assert.ok(errPeer.detail.includes('Token mismatch'))
    assert.ok(errPeer.detail.includes('exact same Shared Bearer Token'))

    // 2b. Non-401 error preserves original reason verbatim
    const timeoutPeer = buildPeerAddFeedback(
      { id: 'peer-2b', name: 'Slow Box', baseUrl: 'http://100.64.0.22:17831' },
      [
        {
          id: 'peer-2b',
          baseUrl: 'http://100.64.0.22:17831',
          status: 'offline',
          error: 'Request timed out after 10000ms'
        }
      ],
      [{ id: 'peer-2b' }]
    )
    assertStrictJson(timeoutPeer, 'buildPeerAddFeedback.timeoutPeer')
    assert.equal(timeoutPeer.variant, 'warning')
    assert.ok(timeoutPeer.detail.includes('Request timed out after 10000ms'))

    // 3. Saved and offline (no error message) -> amber warning noting offline cache fallback
    const offlinePeer = buildPeerAddFeedback(
      { id: 'peer-3', name: 'Laptop', baseUrl: 'http://100.64.0.9:17831' },
      [{ id: 'peer-3', baseUrl: 'http://100.64.0.9:17831', status: 'offline' }],
      [{ id: 'peer-3' }]
    )
    assert.equal(offlinePeer.variant, 'warning')
    assert.equal(offlinePeer.peerId, 'peer-3')
    assert.ok(offlinePeer.detail.includes('offline'))

    // 4. Saved with no status entry yet -> amber warning with troubleshooting guidance
    const pendingPeer = buildPeerAddFeedback(
      { id: 'peer-4', name: 'New Host', baseUrl: 'http://100.64.0.12:17831' },
      [],
      [{ id: 'peer-4' }]
    )
    assert.equal(pendingPeer.variant, 'warning')
    assert.equal(pendingPeer.peerId, 'peer-4')
    assert.ok(pendingPeer.detail.includes('Bearer token'))

    // 5. Rejected invalid URL (dropped by server validation) -> red error variant
    const rejected = buildPeerAddFeedback(
      { id: 'peer-bad', name: 'Bad URL', baseUrl: 'ftp://10.0.0.1' },
      [],
      [{ id: 'peer-1' }]
    )
    assert.equal(rejected.variant, 'error')
    assert.equal(rejected.peerId, null)
    assert.ok(rejected.title.includes('Could not add'))
    assert.ok(rejected.detail.includes('http://'))
  })

  test('401 mismatch error formatting helpers produce explicit guidance and strict JSON', () => {
    assert.equal(isUnauthorizedPeerError('Unauthorized (401)'), true)
    assert.equal(isUnauthorizedPeerError('HTTP 401'), true)
    assert.equal(isUnauthorizedPeerError('unauthorized token'), true)
    assert.equal(isUnauthorizedPeerError('Request timed out after 10000ms'), false)
    assert.equal(isUnauthorizedPeerError(''), false)

    assert.equal(formatPeerErrorReason('Unauthorized (401)'), PEER_TOKEN_MISMATCH_MESSAGE)
    assert.equal(formatPeerErrorReason('HTTP 401 Unauthorized'), PEER_TOKEN_MISMATCH_MESSAGE)
    assert.equal(formatPeerErrorReason('ECONNREFUSED'), 'ECONNREFUSED')
    assert.equal(formatPeerErrorReason('   '), '')

    assert.equal(formatPeerErrorBadge('Unauthorized (401)'), 'Unauthorized (401)')
    assert.equal(formatPeerErrorBadge(PEER_TOKEN_MISMATCH_MESSAGE), 'Unauthorized (401)')
    assert.equal(formatPeerErrorBadge('HTTP 503'), 'HTTP 503')
    assert.equal(
      formatPeerErrorBadge('A very long network error message that exceeds twenty eight chars'),
      'Error'
    )
    assert.equal(formatPeerErrorBadge(''), 'Error')

    assertStrictJson(
      {
        reason: formatPeerErrorReason('HTTP 401'),
        badge: formatPeerErrorBadge('HTTP 401')
      },
      'peer401Formatting'
    )
  })

  test('resolveTokenSectionExpanded collapses configured tokens by default while preserving generated-token copy and manual toggles', () => {
    // 1. Already configured on initial load -> collapsed
    const initConfigured = resolveTokenSectionExpanded({ hasToken: true })
    assertStrictJson(initConfigured, 'tokenSection.initConfigured')
    assert.deepEqual(initConfigured, {
      expanded: false,
      userExpanded: null,
      hasToken: true
    })

    // 2. Not configured on initial load -> expanded
    const initUnconfigured = resolveTokenSectionExpanded({ hasToken: false })
    assert.deepEqual(initUnconfigured, {
      expanded: true,
      userExpanded: null,
      hasToken: false
    })

    // 3. User expands a configured section -> stays expanded across background refreshes
    const manuallyExpanded = resolveTokenSectionExpanded({
      hasToken: true,
      previousHasToken: true,
      userExpanded: true
    })
    assert.deepEqual(manuallyExpanded, {
      expanded: true,
      userExpanded: true,
      hasToken: true
    })

    // 4. Token transitions false -> true after pasting & saving -> collapses automatically
    const savedFromUnconfigured = resolveTokenSectionExpanded({
      hasToken: true,
      previousHasToken: false,
      userExpanded: true,
      hasGeneratedToken: false,
      hasPendingTokenInput: false
    })
    assert.deepEqual(savedFromUnconfigured, {
      expanded: false,
      userExpanded: null,
      hasToken: true
    })

    // 5. Newly generated token stays expanded so user can copy it, but still respects explicit collapse
    const justGenerated = resolveTokenSectionExpanded({
      hasToken: true,
      previousHasToken: false,
      userExpanded: null,
      hasGeneratedToken: true
    })
    assert.deepEqual(justGenerated, {
      expanded: true,
      userExpanded: null,
      hasToken: true
    })

    const manuallyCollapsedWithGenerated = resolveTokenSectionExpanded({
      hasToken: true,
      previousHasToken: true,
      userExpanded: false,
      hasGeneratedToken: true
    })
    assert.deepEqual(manuallyCollapsedWithGenerated, {
      expanded: false,
      userExpanded: false,
      hasToken: true
    })

    // 6. Token cleared (true -> false) auto-expands even if user had previously collapsed it
    const clearedToken = resolveTokenSectionExpanded({
      hasToken: false,
      previousHasToken: true,
      userExpanded: false
    })
    assert.deepEqual(clearedToken, {
      expanded: true,
      userExpanded: null,
      hasToken: false
    })

    // 7. Unsaved token draft keeps section expanded by default
    const draftInput = resolveTokenSectionExpanded({
      hasToken: true,
      previousHasToken: true,
      userExpanded: null,
      hasPendingTokenInput: true
    })
    assert.deepEqual(draftInput, {
      expanded: true,
      userExpanded: null,
      hasToken: true
    })
  })
})
