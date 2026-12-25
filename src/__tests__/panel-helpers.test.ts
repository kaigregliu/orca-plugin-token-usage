import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildPeerAddFeedback,
  computeHeatmapMonthLabels,
  formatSuggestedHostLabel,
  savePeerServerWithOptionalToken
} from '../../panel/panel-helpers.js'
import { PLUGIN_VERSION } from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import * as workerMain from '../worker.ts'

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

      // Verify plugin version bump
      assert.equal(PLUGIN_VERSION, '0.1.2')
    } finally {
      await worker.deactivate()
    }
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

    // 2. Saved but currently unreachable with error -> amber warning with exact error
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
    assert.equal(errPeer.variant, 'warning')
    assert.equal(errPeer.peerId, 'peer-2')
    assert.ok(errPeer.title.includes('Linux Box'))
    assert.ok(errPeer.title.includes('unreachable'))
    assert.ok(errPeer.detail.includes('http://192.168.1.50:17831'))
    assert.ok(errPeer.detail.includes('HTTP 401 Unauthorized'))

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
})
