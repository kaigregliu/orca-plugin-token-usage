import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { PLUGIN_VERSION, buildPeerUsageResponse } from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import { PEER_TOKEN_MISMATCH_ERROR } from '../peer-client.ts'
import { PeerHttpServer } from '../peer-server.ts'
import { LOCAL_PROVIDER_IDS } from '../providers.ts'
import type { AggregatedBucket } from '../types.ts'
import * as workerMain from '../worker.ts'

const ALL_NEW_PROVIDERS_DISABLED_JSON = JSON.stringify(
  LOCAL_PROVIDER_IDS.filter(
    (id) => id !== 'antigravity' && id !== 'codex' && id !== 'kimi' && id !== 'claude'
  )
)

describe('Token Usage Orca Worker integration', () => {
  test('activates cleanly, serves dashboard & settings RPCs, updates status bar, and has zero host refusals', async () => {
    const host = mockHost({
      settings: {
        machineAlias: 'Test Rig',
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
        'project.list': {
          projects: [
            {
              id: 'proj-1',
              name: 'token-usage-repo',
              kind: 'git',
              hostId: 'local',
              path: '/tmp/token-usage-repo'
            }
          ],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'main',
              projectId: 'proj-1',
              project: 'token-usage-repo',
              path: '/tmp/token-usage-repo',
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'sess-muse-1',
              agent: 'muse',
              title: 'Refactor parser',
              workspaceId: 'ws-1',
              hostId: 'local',
              branch: 'main',
              createdAt: Date.now() - 10_000,
              updatedAt: Date.now(),
              messageCount: 4,
              totalTokens: 25000,
              running: false
            }
          ],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      const snap = await worker.request('usage.getDashboard', { range: 'today' })
      assert.deepEqual(worker.refusals, [])
      assertStrictJson(snap, 'worker.test.getDashboard')
      assert.equal(snap.localMachine.alias, 'Test Rig')
      assert.equal(snap.kpis.totalTokens, 25000)
      assert.equal(snap.projects[0]?.projectName, 'token-usage-repo')
      assert.equal(snap.dailyHeatmap.length, 365)

      // Status bar updated
      assert.ok(host.callsOf('statusBar.update').length >= 1)

      // Pricing save & reset
      const customPricing = {
        ...snap.pricing,
        'my-custom-model': {
          inputPer1M: 2.5,
          cacheReadPer1M: 0.25,
          cacheWritePer1M: 0.5,
          outputPer1M: 8.0,
          reasoningPer1M: 8.0
        }
      }
      const savedPricing = await worker.request('pricing.save', { pricing: customPricing })
      assert.equal(savedPricing.ok, true)
      assert.equal(savedPricing.pricing['my-custom-model']?.inputPer1M, 2.5)

      const resetPricing = await worker.request('pricing.reset')
      assert.equal(resetPricing.ok, true)
      assert.equal(resetPricing.pricing['my-custom-model'], undefined)

      // Generate Bearer token stored in secrets (never in settings)
      const gen = await worker.request('peer.generateToken')
      assert.equal(gen.ok, true)
      assert.ok(gen.token.length >= 20)
      assert.equal(host.data().secrets.peerAuthToken, gen.token)

      // Export CSV & JSON
      const csv = await worker.request('usage.export', { format: 'csv', query: { range: 'today' } })
      assert.equal(csv.mimeType, 'text/csv')
      assert.ok(csv.content.includes('muse (Orca summary)'))

      // Command: copySummary
      const summaryText = await worker.command('token-usage.copySummary')
      assert.equal(typeof summaryText, 'string')
      assert.ok((summaryText as string).includes('25.0K'))

      // Agent done event triggers debounced refresh cleanly
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-1',
        paneKey: 'pane-1',
        state: 'done',
        receivedAt: Date.now()
      })

      // Concurrent settings mutations + refresh coalesce without dropping the newer alias/settings
      await Promise.all([
        worker.request('usage.refresh', { forceFull: true }),
        worker.request('peer.updateServer', { machineAlias: 'Updated Rig' }),
        worker.request('sources.setEnabled', { provider: 'codex', enabled: false })
      ])
      const updatedSnap = await worker.request('usage.getDashboard', { range: 'today' })
      assert.equal(updatedSnap.localMachine.alias, 'Updated Rig')

      // Atomic generation-tagged chunked peer cache round-trips large bucket lists and cleans old chunks
      const { createPeerStorageAdapter } = await import('../worker.ts')
      const mem = new Map<string, unknown>()
      const fakeOrca = {
        storage: {
          async get(k: string) {
            return (mem.get(k) ?? null) as never
          },
          async set(k: string, v: unknown) {
            mem.set(k, v)
          },
          async delete(k: string) {
            mem.delete(k)
          },
          async keys() {
            return [...mem.keys()]
          },
          onDidChange() {
            return { dispose() {} }
          }
        },
        log() {}
      }
      const peerStore = createPeerStorageAdapter(fakeOrca as never)
      const largeBuckets = Array.from({ length: 1200 }, (_, i) => ({
        day: '2026-12-20',
        hour: i % 24,
        provider: 'antigravity' as const,
        model: `gemini-4-neon-${i}`,
        origin: 'orca' as const,
        env: 'native',
        isSubagent: false,
        projectName: `project-${i}`,
        granularity: 'turn' as const,
        inputTokens: 1000,
        cacheReadTokens: 2000,
        cacheWriteTokens: 0,
        outputTokens: 300,
        reasoningTokens: 100,
        turns: 1,
        sessionIds: [`s-${i}`],
        firstTimestampMs: 1797760000000,
        lastTimestampMs: 1797760001000
      }))
      await peerStore.setCached('peer-large', {
        peerId: 'peer-large',
        machineId: 'mac-big',
        alias: 'Mac Big',
        platform: 'darwin',
        lastSyncedAt: 1797760001000,
        buckets: largeBuckets
      })
      const gen1ChunkKeys = [...mem.keys()].filter((k) => k.startsWith('peerCacheChunk:v2:peer-large:1:'))
      assert.ok(gen1ChunkKeys.length >= 2)
      const loaded1 = await peerStore.getCached('peer-large')
      assert.equal(loaded1?.buckets.length, 1200)

      // Second write uses gen 2 and deletes gen 1 chunks
      await peerStore.setCached('peer-large', {
        peerId: 'peer-large',
        machineId: 'mac-big',
        alias: 'Mac Big',
        platform: 'darwin',
        lastSyncedAt: 1797760002000,
        buckets: largeBuckets.slice(0, 10)
      })
      const remainingGen1 = [...mem.keys()].filter((k) => k.startsWith('peerCacheChunk:v2:peer-large:1:'))
      assert.equal(remainingGen1.length, 0)
      const loaded2 = await peerStore.getCached('peer-large')
      assert.equal(loaded2?.buckets.length, 10)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('defaults hide cost estimates across settings, status bar, and summaries; display.setShowCost toggles both cleanly', async () => {
    const host = mockHost({
      settings: {
        machineAlias: 'Default Rig',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProvidersJson: ALL_NEW_PROVIDERS_DISABLED_JSON,
        enableWslScan: false,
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
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'sess-cost-toggle-1',
              agent: 'muse',
              title: 'Cost toggle test',
              workspaceId: null,
              hostId: 'local',
              branch: null,
              createdAt: Date.now() - 5_000,
              updatedAt: Date.now(),
              messageCount: 2,
              totalTokens: 50_000,
              running: false
            }
          ],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      // Defaults: both showCostEstimates and showCostInStatusBar are false
      const defaultSnap = await worker.request('usage.getDashboard', { range: 'today' })
      assertStrictJson(defaultSnap, 'costToggle.defaultSnap')
      assert.equal(defaultSnap.settings.showCostEstimates, false)
      assert.equal(defaultSnap.settings.showCostInStatusBar, false)

      // Status bar displays compact tokens only without USD cost
      const statusCallsDefault = host.callsOf('statusBar.update') as {
        text: string
        tooltip: string
      }[]
      assert.ok(statusCallsDefault.length >= 1)
      const latestDefaultStatus = statusCallsDefault[statusCallsDefault.length - 1]!
      assert.equal(latestDefaultStatus.text, '50.0K tok')
      assert.equal(latestDefaultStatus.text.includes('$'), false)
      assert.equal(latestDefaultStatus.tooltip.includes('$'), false)

      // Summary text & refresh message omit Est. Cost when hidden
      const hiddenSummary = (await worker.command('token-usage.copySummary')) as string
      assert.ok(hiddenSummary.includes('50.0K tokens'))
      assert.equal(hiddenSummary.includes('Est. Cost'), false)
      assert.equal(hiddenSummary.includes('$'), false)

      const hiddenRefresh = (await worker.command('token-usage.refresh')) as string
      assert.ok(hiddenRefresh.includes('50.0K tokens'))
      assert.equal(hiddenRefresh.includes('$'), false)

      // Toggle ON via display.setShowCost RPC
      const enabledRes = await worker.request('display.setShowCost', { enabled: true })
      assertStrictJson(enabledRes, 'costToggle.enabledRes')
      assert.deepEqual(enabledRes, {
        ok: true,
        showCostEstimates: true,
        showCostInStatusBar: true
      })

      const enabledSnap = await worker.request('usage.getDashboard', { range: 'today' })
      assert.equal(enabledSnap.settings.showCostEstimates, true)
      assert.equal(enabledSnap.settings.showCostInStatusBar, true)

      const statusCallsEnabled = host.callsOf('statusBar.update') as {
        text: string
        tooltip: string
      }[]
      const latestEnabledStatus = statusCallsEnabled[statusCallsEnabled.length - 1]!
      assert.ok(latestEnabledStatus.text.startsWith('50.0K · $'))
      assert.ok(latestEnabledStatus.tooltip.includes('$'))

      const visibleSummary = (await worker.command('token-usage.copySummary')) as string
      assert.ok(visibleSummary.includes('Est. Cost: $'))

      const visibleRefresh = (await worker.command('token-usage.refresh')) as string
      assert.ok(visibleRefresh.includes('($'))

      // Toggle OFF again
      const disabledRes = await worker.request('display.setShowCost', { enabled: false })
      assertStrictJson(disabledRes, 'costToggle.disabledRes')
      assert.deepEqual(disabledRes, {
        ok: true,
        showCostEstimates: false,
        showCostInStatusBar: false
      })

      const statusCallsDisabled = host.callsOf('statusBar.update') as {
        text: string
        tooltip: string
      }[]
      const latestDisabledStatus = statusCallsDisabled[statusCallsDisabled.length - 1]!
      assert.equal(latestDisabledStatus.text, '50.0K tok')
      assert.equal(latestDisabledStatus.tooltip.includes('$'), false)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('master showCostEstimates=false keeps status bar cost hidden even if showCostInStatusBar=true', async () => {
    const host = mockHost({
      settings: {
        machineAlias: 'Master Flag Rig',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProvidersJson: ALL_NEW_PROVIDERS_DISABLED_JSON,
        enableWslScan: false,
        showCostEstimates: false,
        showCostInStatusBar: true,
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
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'sess-master-1',
              agent: 'muse',
              title: 'Master flag test',
              workspaceId: null,
              hostId: 'local',
              branch: null,
              createdAt: Date.now() - 5_000,
              updatedAt: Date.now(),
              messageCount: 1,
              totalTokens: 12_000,
              running: false
            }
          ],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      await worker.request('usage.getDashboard', { range: 'today' })
      const calls = host.callsOf('statusBar.update') as { text: string; tooltip: string }[]
      const latest = calls[calls.length - 1]!
      assert.equal(latest.text, '12.0K tok')
      assert.equal(latest.tooltip.includes('$'), false)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('peer.setToken and peer.generateToken immediately re-pull configured remote peers so offline/401 flips to online without waiting for timer', async () => {
    const todayIso = new Date().toISOString().slice(0, 10)
    const nowMs = Date.now()
    const sharedToken = 'matching-shared-token-v014'
    const remoteBuckets: AggregatedBucket[] = [
      {
        day: todayIso,
        hour: new Date(nowMs).getUTCHours(),
        provider: 'codex',
        model: 'gpt-5',
        origin: 'orca',
        env: 'native',
        isSubagent: false,
        projectName: 'remote-project',
        granularity: 'turn',
        inputTokens: 12_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        outputTokens: 3_000,
        reasoningTokens: 1_000,
        turns: 2,
        sessionIds: ['remote-sess-1'],
        firstTimestampMs: nowMs - 2_000,
        lastTimestampMs: nowMs
      }
    ]

    const peerServer = new PeerHttpServer({
      getMeta: () => ({
        machineId: 'mac-mini-sync-test',
        alias: 'Mac Mini',
        platform: 'darwin',
        version: PLUGIN_VERSION,
        providers: ['codex'],
        lastScanAt: nowMs
      }),
      getUsage: (fromMs, toMs) =>
        buildPeerUsageResponse({
          machineId: 'mac-mini-sync-test',
          alias: 'Mac Mini',
          platform: 'darwin',
          lastScanAt: nowMs,
          buckets: remoteBuckets,
          fromMs,
          toMs
        })
    })

    const peerStatus = await peerServer.reconfigure({
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      token: sharedToken
    })
    assert.equal(peerStatus.state, 'listening')
    const peerUrl = `http://127.0.0.1:${peerStatus.port}`

    const host = mockHost({
      settings: {
        machineAlias: '9700x',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProvidersJson: ALL_NEW_PROVIDERS_DISABLED_JSON,
        enableWslScan: false,
        showCostEstimates: false,
        showCostInStatusBar: false,
        refreshIntervalSec: 3600,
        customPathsJson: '[]',
        peerServerEnabled: false,
        peerServerHost: '127.0.0.1',
        peerServerPort: 17831,
        remotePeersJson: JSON.stringify([
          { id: 'peer-mac', name: 'Mac Mini', baseUrl: peerUrl, enabled: true }
        ])
      },
      secrets: {
        peerAuthToken: 'wrong-initial-token'
      },
      results: {
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [], truncated: false },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      // Initial dashboard sees 401 error because token is mismatched
      const initialSnap = await worker.request('usage.getDashboard', { range: 'today' })
      assertStrictJson(initialSnap, 'setTokenSync.initialSnap')
      assert.equal(initialSnap.peers.length, 1)
      assert.equal(initialSnap.peers[0]!.status, 'error')
      assert.equal(initialSnap.peers[0]!.error, PEER_TOKEN_MISMATCH_ERROR)
      assert.equal(initialSnap.kpis.totalTokens, 0)

      // Calling peer.setToken with the matching token immediately pulls remote peers -> online & merged
      const setRes = await worker.request('peer.setToken', { token: sharedToken })
      assertStrictJson(setRes, 'setTokenSync.setRes')
      assert.equal(setRes.ok, true)
      assert.equal(setRes.hasToken, true)
      assert.equal(setRes.peers.length, 1)
      assert.equal(setRes.peers[0]!.status, 'online')
      assert.ok(setRes.peers[0]!.lastSyncedAt !== null)

      const onlineSnap = await worker.request('usage.getDashboard', { range: 'today' })
      assertStrictJson(onlineSnap, 'setTokenSync.onlineSnap')
      assert.equal(onlineSnap.peers[0]!.status, 'online')
      assert.equal(onlineSnap.kpis.totalTokens, 24_000)
      assert.equal(onlineSnap.machines.length, 2)

      // Calling peer.generateToken generates a new token and immediately re-pulls remote peers (which now mismatch -> offline w/ cached data + 401 reason)
      const genRes = await worker.request('peer.generateToken')
      assertStrictJson(genRes, 'setTokenSync.genRes')
      assert.equal(genRes.ok, true)
      assert.equal(genRes.peers.length, 1)
      assert.equal(genRes.peers[0]!.status, 'offline')
      assert.equal(genRes.peers[0]!.error, PEER_TOKEN_MISMATCH_ERROR)

      // Restoring matching token flips cached offline peer straight back to online
      const recoverRes = await worker.request('peer.setToken', { token: sharedToken })
      assertStrictJson(recoverRes, 'setTokenSync.recoverRes')
      assert.equal(recoverRes.peers[0]!.status, 'online')
      assert.equal(recoverRes.peers[0]!.error, undefined)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await peerServer.stop()
    }
  })

  test('peer.testConnection success immediately syncs configured peer so status flips to online and usage merges', async () => {
    const todayIso = new Date().toISOString().slice(0, 10)
    const nowMs = Date.now()
    const sharedToken = 'test-conn-sync-token-v014'
    const remoteBuckets: AggregatedBucket[] = [
      {
        day: todayIso,
        hour: new Date(nowMs).getUTCHours(),
        provider: 'antigravity',
        model: 'gemini-4-neon',
        origin: 'orca',
        env: 'native',
        isSubagent: false,
        projectName: 'peer-sync-repo',
        granularity: 'turn',
        inputTokens: 15_000,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        outputTokens: 5_000,
        reasoningTokens: 0,
        turns: 3,
        sessionIds: ['remote-test-conn-1'],
        firstTimestampMs: nowMs - 3_000,
        lastTimestampMs: nowMs
      }
    ]

    const peerServer = new PeerHttpServer({
      getMeta: () => ({
        machineId: 'win-13600kf-test',
        alias: '13600KF',
        platform: 'win32',
        version: PLUGIN_VERSION,
        providers: ['antigravity'],
        lastScanAt: nowMs
      }),
      getUsage: (fromMs, toMs) =>
        buildPeerUsageResponse({
          machineId: 'win-13600kf-test',
          alias: '13600KF',
          platform: 'win32',
          lastScanAt: nowMs,
          buckets: remoteBuckets,
          fromMs,
          toMs
        })
    })

    // Start with server listening on a known port, then stop it before worker activation so initial scan marks peer offline
    const initialBind = await peerServer.reconfigure({
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      token: sharedToken
    })
    const reservedPort = initialBind.port
    const peerUrl = `http://127.0.0.1:${reservedPort}`
    await peerServer.stop()

    const host = mockHost({
      settings: {
        machineAlias: '9700x',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProvidersJson: ALL_NEW_PROVIDERS_DISABLED_JSON,
        enableWslScan: false,
        showCostEstimates: false,
        showCostInStatusBar: false,
        refreshIntervalSec: 3600,
        customPathsJson: '[]',
        peerServerEnabled: false,
        peerServerHost: '127.0.0.1',
        peerServerPort: 17831,
        remotePeersJson: JSON.stringify([
          { id: 'peer-13600kf', name: '13600KF', baseUrl: peerUrl, enabled: true }
        ])
      },
      secrets: {
        peerAuthToken: sharedToken
      },
      results: {
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [], truncated: false },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      // Initial scan sees peer offline while server is stopped
      const offlineSnap = await worker.request('usage.getDashboard', { range: 'today' })
      assertStrictJson(offlineSnap, 'testConnSync.offlineSnap')
      assert.equal(offlineSnap.peers[0]!.status, 'offline')
      assert.equal(offlineSnap.peers[0]!.lastSyncedAt, null)
      assert.equal(offlineSnap.kpis.totalTokens, 0)

      // Bring peer server back up on the same port
      const restarted = await peerServer.reconfigure({
        enabled: true,
        host: '127.0.0.1',
        port: reservedPort,
        token: sharedToken
      })
      assert.equal(restarted.state, 'listening')

      // Click Test (even with trailing slash & without peerId, matching normalized baseUrl works too)
      const testRes = await worker.request('peer.testConnection', {
        baseUrl: `${peerUrl}/`,
        peerId: 'peer-13600kf'
      })
      assertStrictJson(testRes, 'testConnSync.testRes')
      assert.equal(testRes.ok, true)
      assert.equal(testRes.meta?.alias, '13600KF')
      assert.equal(testRes.peerStatus?.status, 'online')
      assert.ok(testRes.peerStatus?.lastSyncedAt !== null)

      // Dashboard immediately shows green online status AND merged remote usage without a separate manual refresh
      const syncedSnap = await worker.request('usage.getDashboard', { range: 'today' })
      assertStrictJson(syncedSnap, 'testConnSync.syncedSnap')
      assert.equal(syncedSnap.peers[0]!.status, 'online')
      assert.ok(syncedSnap.peers[0]!.lastSyncedAt !== null)
      assert.equal(syncedSnap.kpis.totalTokens, 30_000)
      assert.equal(syncedSnap.projects[0]?.projectName, 'peer-sync-repo')
      assert.equal(syncedSnap.machines.length, 2)
      assert.equal(syncedSnap.machines[1]!.status, 'online')

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await peerServer.stop()
    }
  })

  test('deactivate finishes cleanly within shutdown budget even while PeerHttpServer is listening', async () => {
    const host = mockHost({
      capabilities: [
        'workspace:read',
        'agent:read',
        'history:read',
        'storage:own',
        'settings:own',
        'secrets:own'
      ],
      settings: {
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        enableWslScan: false,
        peerServerEnabled: true,
        peerServerHost: '127.0.0.1',
        peerServerPort: 0
      },
      secrets: {
        peerAuthToken: 'shutdown-budget-token'
      },
      responses: {
        'secrets.protection': { status: 'os-keyring' },
        'statusBar.update': { ok: true },
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [], truncated: false },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    const startMs = Date.now()
    await worker.deactivate()
    const elapsedMs = Date.now() - startMs
    assert.ok(elapsedMs < 1500, `Expected deactivate() < 1500ms, got ${elapsedMs}ms`)
    assert.deepEqual(worker.refusals, [])
  })
})
