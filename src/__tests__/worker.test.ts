import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { antigravityAdapter } from '../adapters/antigravity.ts'
import {
  type EphemeralSessionArchive,
  PLUGIN_VERSION,
  buildPeerUsageResponse,
  runLocalScan,
  sanitizeEphemeralArchive
} from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import { PEER_TOKEN_MISMATCH_ERROR } from '../peer-client.ts'
import { PeerHttpServer } from '../peer-server.ts'
import { encodeProtoBytesField, encodeProtoVarintField } from '../protobuf.ts'
import { LOCAL_PROVIDER_IDS } from '../providers.ts'
import type { AggregatedBucket, PluginSettingsState } from '../types.ts'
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
      results: {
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

  test('archives vanished Orca Antigravity ephemeral sessions across incremental scan and Full Rescan without double-counting on mirroring/reappearance', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-agy-archive-'))

    const writeAgyConvDb = (dir: string, convId: string, inputTokens: number, cacheRead: number, tsSec: number) => {
      const convDir = path.join(dir, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })
      const dbPath = path.join(convDir, `${convId}.db`)
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      const usage = Buffer.concat([
        encodeProtoVarintField(1, 1532),
        encodeProtoVarintField(2, inputTokens),
        encodeProtoVarintField(3, 500),
        encodeProtoVarintField(5, cacheRead),
        encodeProtoBytesField(7, `req-${convId}`),
        encodeProtoVarintField(9, 100),
        encodeProtoVarintField(10, 400)
      ])
      const f1 = Buffer.concat([
        encodeProtoBytesField(4, usage),
        encodeProtoBytesField(19, 'gemini-4-neon')
      ])
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, encodeProtoBytesField(1, f1))
      const tsMsg = Buffer.concat([encodeProtoVarintField(1, tsSec), encodeProtoVarintField(2, 0)])
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
        0,
        Buffer.concat([encodeProtoBytesField(8, tsMsg), encodeProtoBytesField(9, usage)])
      )
      db.close()
      return dbPath
    }

    const baseSettings: PluginSettingsState = {
      machineAlias: 'Archive Test',
      enableAntigravity: true,
      enableCodex: false,
      enableKimi: false,
      enableClaude: false,
      disabledProviders: [],
      enableWslScan: false,
      showCostEstimates: false,
      showCostInStatusBar: false,
      refreshIntervalSec: 300,
      customPaths: [],
      peerServerEnabled: false,
      peerServerHost: '127.0.0.1',
      peerServerPort: 17831,
      remotePeers: []
    }

    try {
      const orcaHashA = path.join(tmpRoot, 'agy-sessions', 'hashA')
      const orcaHashB = path.join(tmpRoot, 'agy-sessions', 'hashB')
      const extIdeRoot = path.join(tmpRoot, 'ext-ide')
      const nowSec = Math.floor(Date.now() / 1000)

      writeAgyConvDb(orcaHashA, 'conv-ephemeral-1', 10_000, 40_000, nowSec - 100)
      writeAgyConvDb(orcaHashB, 'conv-ephemeral-2', 5_000, 20_000, nowSec - 50)
      // Mirrored conversation exists in both Orca and external IDE
      writeAgyConvDb(orcaHashA, 'conv-mirrored', 2_000, 8_000, nowSec - 30)
      writeAgyConvDb(extIdeRoot, 'conv-mirrored', 2_000, 8_000, nowSec - 30)

      const makeSources = () => [
        {
          id: 'ag:orca:a',
          provider: 'antigravity' as const,
          path: orcaHashA,
          label: 'Orca AGY A',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(orcaHashA)
        },
        {
          id: 'ag:orca:b',
          provider: 'antigravity' as const,
          path: orcaHashB,
          label: 'Orca AGY B',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(orcaHashB)
        },
        {
          id: 'ag:ext:ide',
          provider: 'antigravity' as const,
          path: extIdeRoot,
          label: 'Antigravity IDE',
          origin: 'external' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(extIdeRoot)
        }
      ]

      const sumTokens = (buckets: AggregatedBucket[]) =>
        buckets.reduce(
          (s, b) =>
            s + b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens + b.reasoningTokens,
          0
        )

      // 1. Initial scan: all 3 sessions live (50.5K + 25.5K + 10.5K = 86,500)
      const scan1 = await runLocalScan({
        machineId: 'm-arch',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths: makeSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(scan1.buckets), 86_500)
      assert.deepEqual(scan1.updatedEphemeralArchive, {})
      assert.equal(scan1.ephemeralArchiveChanged, false)

      // 2. Orca cleans up worktree hashA (deleting conv-ephemeral-1 & Orca copy of conv-mirrored)
      fs.rmSync(orcaHashA, { recursive: true, force: true })

      const scan2 = await runLocalScan({
        machineId: 'm-arch',
        platform: process.platform,
        settings: baseSettings,
        cache: scan1.updatedCache,
        ephemeralArchive: scan1.updatedEphemeralArchive,
        discoveredPaths: makeSources(),
        adapters: [antigravityAdapter]
      })
      // conv-ephemeral-1 is archived and retained; conv-mirrored still exists in extIdeRoot -> zero double-count!
      assert.equal(sumTokens(scan2.buckets), 86_500)
      assert.equal(scan2.ephemeralArchiveChanged, true)
      assert.ok(scan2.updatedEphemeralArchive['conv-ephemeral-1'])
      assert.equal(scan2.updatedEphemeralArchive['conv-mirrored'], undefined)
      assertStrictJson(scan2.updatedEphemeralArchive, 'ephemeralArchive.scan2')

      // 3. Delete hashB right before Full Rescan (cache: {}, previousCacheForArchive: scan2.updatedCache)
      fs.rmSync(orcaHashB, { recursive: true, force: true })
      const fullRescan = await runLocalScan({
        machineId: 'm-arch',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        previousCacheForArchive: scan2.updatedCache,
        ephemeralArchive: scan2.updatedEphemeralArchive,
        discoveredPaths: makeSources(),
        adapters: [antigravityAdapter]
      })
      // Both archived sessions (conv-ephemeral-1 and newly vanished conv-ephemeral-2) survive Full Rescan!
      assert.equal(sumTokens(fullRescan.buckets), 86_500)
      assert.ok(fullRescan.updatedEphemeralArchive['conv-ephemeral-1'])
      assert.ok(fullRescan.updatedEphemeralArchive['conv-ephemeral-2'])

      // 4. Temporarily disabling Antigravity hides archived tokens without wiping archive; re-enabling restores them
      const disabledScan = await runLocalScan({
        machineId: 'm-arch',
        platform: process.platform,
        settings: { ...baseSettings, enableAntigravity: false },
        cache: fullRescan.updatedCache,
        ephemeralArchive: fullRescan.updatedEphemeralArchive,
        discoveredPaths: makeSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(disabledScan.buckets), 0)
      assert.ok(disabledScan.updatedEphemeralArchive['conv-ephemeral-1'])
      assert.ok(disabledScan.updatedEphemeralArchive['conv-ephemeral-2'])

      // 5. Reappearing DB on disk supersedes archive with zero double-counting
      writeAgyConvDb(orcaHashA, 'conv-ephemeral-1', 12_000, 40_000, nowSec - 10)
      const reappearedScan = await runLocalScan({
        machineId: 'm-arch',
        platform: process.platform,
        settings: baseSettings,
        cache: fullRescan.updatedCache,
        ephemeralArchive: disabledScan.updatedEphemeralArchive,
        discoveredPaths: makeSources(),
        adapters: [antigravityAdapter]
      })
      // Live conv-ephemeral-1 grew by +2,000 -> total 88,500 (not 88,500 + 50,500!)
      assert.equal(sumTokens(reappearedScan.buckets), 88_500)
      assert.equal(reappearedScan.updatedEphemeralArchive['conv-ephemeral-1'], undefined)
      assert.ok(reappearedScan.updatedEphemeralArchive['conv-ephemeral-2'])

      // 6. Bounded eviction keeps newest sessions and malformed archive entries degrade cleanly
      const dirtyArchive = JSON.parse(
        JSON.stringify({
          __proto__: { archivedAt: 1, buckets: [] },
          constructor: { archivedAt: 1, buckets: [] },
          corrupt: 'not-an-object',
          emptyBuckets: { archivedAt: 1, buckets: [] },
          oldSess: {
            archivedAt: 1000,
            buckets: [
              {
                day: '2026-12-01',
                hour: 1,
                provider: 'antigravity',
                model: 'gemini-4-neon',
                origin: 'orca',
                env: 'native',
                isSubagent: false,
                projectName: 'old-proj',
                granularity: 'turn',
                inputTokens: 100,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 10,
                reasoningTokens: 0,
                turns: 1,
                sessionIds: ['oldSess'],
                firstTimestampMs: 1_796_086_800_000,
                lastTimestampMs: 1_796_086_800_000
              }
            ]
          },
          newSess: {
            archivedAt: 2000,
            buckets: [
              {
                day: '2026-12-30',
                hour: 1,
                provider: 'antigravity',
                model: 'gemini-4-neon',
                origin: 'orca',
                env: 'native',
                isSubagent: false,
                projectName: 'new-proj',
                granularity: 'turn',
                inputTokens: 200,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 20,
                reasoningTokens: 0,
                turns: 1,
                sessionIds: ['newSess'],
                firstTimestampMs: 1_798_592_400_000,
                lastTimestampMs: 1_798_592_400_000
              }
            ]
          }
        })
      ) as EphemeralSessionArchive
      const sanitizedCapped = sanitizeEphemeralArchive(dirtyArchive, 1)
      assertStrictJson(sanitizedCapped, 'ephemeralArchive.sanitizedCapped')
      assert.deepEqual(Object.keys(sanitizedCapped), ['newSess'])

      // 7. Storage round-trip via worker loadEphemeralArchive / saveEphemeralArchive with strict JSON
      const mem = new Map<string, unknown>()
      const fakeOrca = {
        storage: {
          async get(k: string) {
            return (mem.get(k) ?? null) as never
          },
          async set(k: string, v: unknown) {
            assertStrictJson(v, `ephemeralArchive.storage.set(${k})`)
            mem.set(k, v)
          },
          async delete(k: string) {
            mem.delete(k)
          }
        },
        log() {}
      }
      await workerMain.saveEphemeralArchive(fakeOrca as never, fullRescan.updatedEphemeralArchive)
      const roundTripped = await workerMain.loadEphemeralArchive(fakeOrca as never)
      assert.ok(roundTripped['conv-ephemeral-1'])
      assert.ok(roundTripped['conv-ephemeral-2'])
      assert.equal(sumTokens(roundTripped['conv-ephemeral-1']!.buckets), 50_500)
      assert.equal(sumTokens(roundTripped['conv-ephemeral-2']!.buckets), 25_500)

      // 8. End-to-end mountWorker test: Orca deletes agy-sessions/<hash> -> survives incremental & Full Rescan!
      const envBackup = {
        ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA
      }
      const isolatedHome = path.join(tmpRoot, 'e2e-home')
      const isolatedUserData = path.join(tmpRoot, 'e2e-orca-data')
      const e2eHashDir = path.join(isolatedUserData, 'agy-sessions', 'deadbeef12345678')
      fs.mkdirSync(isolatedHome, { recursive: true })
      writeAgyConvDb(e2eHashDir, 'conv-e2e-worker-1', 15_000, 30_000, nowSec - 5)

      process.env.ORCA_USER_DATA_PATH = isolatedUserData
      process.env.HOME = isolatedHome
      process.env.USERPROFILE = isolatedHome
      process.env.APPDATA = path.join(isolatedHome, 'AppData', 'Roaming')

      const e2eHost = mockHost({
        settings: {
          machineAlias: 'E2E Archive Rig',
          enableAntigravity: true,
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
          remotePeersJson: '[]'
        },
        results: {
          'project.list': { projects: [], truncated: false },
          'workspace.list': { workspaces: [], truncated: false },
          'agent.listSessions': { sessions: [], truncated: false }
        }
      })
      const e2eWorker = await mountWorker(workerMain, { host: e2eHost })
      try {
        const snapLive = await e2eWorker.request('usage.getDashboard', { range: 'all' })
        assertStrictJson(snapLive, 'e2eArchive.snapLive')
        assert.equal(snapLive.kpis.totalTokens, 45_500)

        // Simulate Orca deleting agy-sessions/<hash> when worker worktree is cleaned up
        fs.rmSync(e2eHashDir, { recursive: true, force: true })

        const snapAfterDelete = await e2eWorker.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assertStrictJson(snapAfterDelete, 'e2eArchive.snapAfterDelete')
        assert.equal(snapAfterDelete.kpis.totalTokens, 45_500)

        const snapAfterFullRescan = await e2eWorker.request('usage.refresh', {
          forceFull: true,
          query: { range: 'all' }
        })
        assertStrictJson(snapAfterFullRescan, 'e2eArchive.snapAfterFullRescan')
        assert.equal(snapAfterFullRescan.kpis.totalTokens, 45_500)
        assert.deepEqual(e2eWorker.refusals, [])
      } finally {
        await e2eWorker.deactivate()
        for (const [k, v] of Object.entries(envBackup)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
