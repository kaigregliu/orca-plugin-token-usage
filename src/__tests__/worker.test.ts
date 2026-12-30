import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { antigravityAdapter } from '../adapters/antigravity.ts'
import {
  type EphemeralSessionArchive,
  PLUGIN_VERSION,
  buildDashboardSnapshot,
  buildPeerUsageResponse,
  runLocalScan,
  sanitizeEphemeralArchive
} from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import { PEER_TOKEN_MISMATCH_ERROR } from '../peer-client.ts'
import { PeerHttpServer } from '../peer-server.ts'
import { cloneDefaultPricing } from '../pricing.ts'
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

  test('preserves ephemeral sessions when Antigravity is disabled or active DB is unreadable on Full Rescan, and keeps fuller archive over smaller mirror (P1-2, P1-4)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-agy-p1-2-4-'))
    const writeMultiTurnAgyDb = (
      dir: string,
      convId: string,
      turns: { input: number; cache: number; output: number; tsSec: number }[]
    ) => {
      const convDir = path.join(dir, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })
      const dbPath = path.join(convDir, `${convId}.db`)
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      turns.forEach((t, idx) => {
        const usage = Buffer.concat([
          encodeProtoVarintField(1, 1532),
          encodeProtoVarintField(2, t.input),
          encodeProtoVarintField(3, t.output),
          encodeProtoVarintField(5, t.cache),
          encodeProtoBytesField(7, `req-${convId}-${idx}`)
        ])
        const f1 = Buffer.concat([
          encodeProtoBytesField(4, usage),
          encodeProtoBytesField(19, 'gemini-4-neon')
        ])
        db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, encodeProtoBytesField(1, f1))
        const tsMsg = Buffer.concat([encodeProtoVarintField(1, t.tsSec), encodeProtoVarintField(2, 0)])
        db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
          idx,
          Buffer.concat([encodeProtoBytesField(8, tsMsg), encodeProtoBytesField(9, usage)])
        )
      })
      db.close()
      return dbPath
    }

    const baseSettings: PluginSettingsState = {
      machineAlias: 'Retention Rig',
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

    const sumTokens = (buckets: AggregatedBucket[]) =>
      buckets.reduce(
        (s, b) =>
          s + b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens + b.reasoningTokens,
        0
      )

    try {
      const nowSec = Math.floor(Date.now() / 1000)

      // --- P1-2(a): disable Antigravity -> refresh -> delete dir -> re-enable Antigravity -> session retained ---
      const dirDisable = path.join(tmpRoot, 'agy-sessions', 'hash-disable')
      writeMultiTurnAgyDb(dirDisable, 'conv-disable-survive', [
        { input: 10_000, cache: 20_000, output: 1_000, tsSec: nowSec - 200 }
      ])
      const disableSources = () => [
        {
          id: 'ag:orca:disable',
          provider: 'antigravity' as const,
          path: dirDisable,
          label: 'Orca AGY',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(dirDisable)
        }
      ]

      const live1 = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths: disableSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(live1.buckets), 31_000)

      // Disable Antigravity and refresh (both incremental & full) -> hidden from output, cache NOT destroyed!
      const whileDisabled = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: { ...baseSettings, enableAntigravity: false },
        cache: live1.updatedCache,
        ephemeralArchive: live1.updatedEphemeralArchive,
        discoveredPaths: disableSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(whileDisabled.buckets), 0)
      assert.ok(
        Object.keys(whileDisabled.updatedCache).some((k) => k.startsWith('antigravity::orca::')),
        'Disabling Antigravity must NOT wipe cached antigravity::orca::* entries'
      )

      // Delete directory while disabled, then re-enable Antigravity
      fs.rmSync(dirDisable, { recursive: true, force: true })
      const reenabled = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: whileDisabled.updatedCache,
        ephemeralArchive: whileDisabled.updatedEphemeralArchive,
        discoveredPaths: disableSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(reenabled.buckets), 31_000)
      assert.ok(reenabled.updatedEphemeralArchive['conv-disable-survive'])

      // --- P1-2(b): Full Rescan with unreadable active DB preserves prior cached session ---
      const dirUnreadable = path.join(tmpRoot, 'agy-sessions', 'hash-unreadable')
      const unreadableDbPath = writeMultiTurnAgyDb(dirUnreadable, 'conv-unreadable-fullrescan', [
        { input: 8_000, cache: 12_000, output: 500, tsSec: nowSec - 150 }
      ])
      const unreadableSources = () => [
        {
          id: 'ag:orca:unreadable',
          provider: 'antigravity' as const,
          path: dirUnreadable,
          label: 'Orca AGY',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(dirUnreadable)
        }
      ]
      const initialOk = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths: unreadableSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(initialOk.buckets), 20_500)

      // Corrupt active DB file so SQLite read throws during Full Rescan
      fs.writeFileSync(unreadableDbPath, 'NOT-A-VALID-SQLITE-DATABASE')
      const fullRescanFailedDb = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        previousCacheForArchive: initialOk.updatedCache,
        ephemeralArchive: initialOk.updatedEphemeralArchive,
        discoveredPaths: unreadableSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(
        sumTokens(fullRescanFailedDb.buckets),
        20_500,
        'Full Rescan with unreadable active DB must preserve prior cached session tokens'
      )
      assert.ok(
        Object.keys(fullRescanFailedDb.updatedCache).some((k) => k.startsWith('antigravity::orca::')),
        'Full Rescan with unreadable active DB must preserve cache entry for future archive promotion'
      )
      // Deleting the unreadable DB afterwards still promotes the preserved cache entry into archive
      fs.rmSync(dirUnreadable, { recursive: true, force: true })
      const afterUnreadableDeleted = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: fullRescanFailedDb.updatedCache,
        ephemeralArchive: fullRescanFailedDb.updatedEphemeralArchive,
        discoveredPaths: unreadableSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(afterUnreadableDeleted.buckets), 20_500)
      assert.ok(afterUnreadableDeleted.updatedEphemeralArchive['conv-unreadable-fullrescan'])

      // --- P1-4: Reappearing smaller mirror must NOT delete fuller archive or regress/double-count ---
      const dirFull = path.join(tmpRoot, 'agy-sessions', 'hash-fuller')
      const dirSmallMirror = path.join(tmpRoot, 'ext-smaller-mirror')
      writeMultiTurnAgyDb(dirFull, 'conv-full-vs-small', [
        { input: 10_000, cache: 20_000, output: 500, tsSec: nowSec - 120 },
        { input: 10_000, cache: 10_000, output: 500, tsSec: nowSec - 100 },
        { input: 5_000, cache: 5_000, output: 500, tsSec: nowSec - 80 }
      ]) // Total: 61,500 tokens, 3 turns

      const mirrorSources = () => [
        {
          id: 'ag:orca:full',
          provider: 'antigravity' as const,
          path: dirFull,
          label: 'Orca AGY',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(dirFull)
        },
        {
          id: 'ag:ext:small',
          provider: 'antigravity' as const,
          path: dirSmallMirror,
          label: 'External Mirror',
          origin: 'external' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(dirSmallMirror)
        }
      ]

      const fullScan = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths: mirrorSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(fullScan.buckets), 61_500)

      // Delete Orca dir -> archived with 61,500 tokens / 3 turns
      fs.rmSync(dirFull, { recursive: true, force: true })
      const archivedScan = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: fullScan.updatedCache,
        ephemeralArchive: fullScan.updatedEphemeralArchive,
        discoveredPaths: mirrorSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(archivedScan.buckets), 61_500)
      assert.ok(archivedScan.updatedEphemeralArchive['conv-full-vs-small'])

      // Now a SMALLER mirror reappears with the same sessionId (10,500 tokens / 1 turn)
      writeMultiTurnAgyDb(dirSmallMirror, 'conv-full-vs-small', [
        { input: 5_000, cache: 5_000, output: 500, tsSec: nowSec - 120 }
      ])
      const smallMirrorScan = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: archivedScan.updatedCache,
        ephemeralArchive: archivedScan.updatedEphemeralArchive,
        discoveredPaths: mirrorSources(),
        adapters: [antigravityAdapter]
      })
      // Must emit ONLY the fuller single copy (61,500 — no regression to 10,500, no double-count 72,000)
      assert.equal(sumTokens(smallMirrorScan.buckets), 61_500)
      assert.equal(
        smallMirrorScan.buckets.reduce((s, b) => s + b.turns, 0),
        3
      )
      assert.ok(
        smallMirrorScan.updatedEphemeralArchive['conv-full-vs-small'],
        'Fuller archived snapshot must NOT be deleted by smaller mirror'
      )
      const agStatus = smallMirrorScan.sources.find((s) => s.provider === 'antigravity')
      assert.equal(agStatus?.sessionCount, 1, 'Session count must not double-count superseded smaller mirror')

      // When a genuinely fuller live DB appears (>= tokens and >= turns), live supersedes and cleans archive
      writeMultiTurnAgyDb(dirFull, 'conv-full-vs-small', [
        { input: 10_000, cache: 20_000, output: 500, tsSec: nowSec - 120 },
        { input: 10_000, cache: 10_000, output: 500, tsSec: nowSec - 100 },
        { input: 5_000, cache: 5_000, output: 500, tsSec: nowSec - 80 },
        { input: 4_000, cache: 6_000, output: 500, tsSec: nowSec - 60 }
      ]) // Total: 72,000 tokens, 4 turns
      const supersededScan = await runLocalScan({
        machineId: 'm-ret',
        platform: process.platform,
        settings: baseSettings,
        cache: smallMirrorScan.updatedCache,
        ephemeralArchive: smallMirrorScan.updatedEphemeralArchive,
        discoveredPaths: mirrorSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(supersededScan.buckets), 72_000)
      assert.equal(supersededScan.updatedEphemeralArchive['conv-full-vs-small'], undefined)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('refuses destructive archive overwrite on chunk read failure, commits archive before fileCache, and cleans up failed generation chunks (P1-3)', async () => {
    // --- P1-3(a): Injected chunk read failure throws on loadEphemeralArchive and refuses destructive overwrite ---
    const mem = new Map<string, unknown>()
    const makeFakeStorage = (opts?: { failGetKey?: string; failSetKey?: string }) => ({
      storage: {
        async get(k: string) {
          if (opts?.failGetKey && k === opts.failGetKey) {
            throw new Error(`injected-read-failure:${k}`)
          }
          return (mem.get(k) ?? null) as never
        },
        async set(k: string, v: unknown) {
          if (opts?.failSetKey && k === opts.failSetKey) {
            throw new Error(`injected-write-failure:${k}`)
          }
          assertStrictJson(v, `storage.set(${k})`)
          mem.set(k, v)
        },
        async delete(k: string) {
          mem.delete(k)
        }
      },
      log() {}
    })

    // Populate a multi-chunk archive (600 sessions -> spans multiple 120KB chunks)
    const bigArchive: EphemeralSessionArchive = {}
    for (let i = 0; i < 600; i++) {
      bigArchive[`sess-${String(i).padStart(4, '0')}`] = {
        archivedAt: 1_798_500_000_000 + i,
        buckets: [
          {
            day: '2026-12-30',
            hour: i % 24,
            provider: 'antigravity',
            model: 'gemini-4-neon',
            origin: 'orca',
            env: 'native',
            isSubagent: false,
            projectName: `project-long-name-${i}`,
            granularity: 'turn',
            inputTokens: 1000 + i,
            cacheReadTokens: 2000,
            cacheWriteTokens: 0,
            outputTokens: 300,
            reasoningTokens: 100,
            turns: 1,
            sessionIds: [`sess-${String(i).padStart(4, '0')}`],
            firstTimestampMs: 1_798_500_000_000 + i,
            lastTimestampMs: 1_798_500_000_500 + i
          }
        ]
      }
    }

    await workerMain.saveEphemeralArchive(makeFakeStorage() as never, bigArchive)
    const gen1Keys = [...mem.keys()].filter((k) => k.startsWith('ephemeralArchiveChunk:v1:1:'))
    assert.ok(gen1Keys.length >= 2, `Expected multi-chunk archive, got ${gen1Keys.length} chunk(s)`)

    // Injected chunk read failure MUST reject instead of silently returning truncated archive
    let loadErr: Error | null = null
    try {
      await workerMain.loadEphemeralArchive(
        makeFakeStorage({ failGetKey: 'ephemeralArchiveChunk:v1:1:0' }) as never
      )
    } catch (err) {
      loadErr = err as Error
    }
    assert.ok(loadErr !== null, 'Expected loadEphemeralArchive to throw on chunk read failure')
    assert.ok(loadErr!.message.includes('incomplete'))

    // Verify all 600 sessions are still completely intact in storage
    const intact = await workerMain.loadEphemeralArchive(makeFakeStorage() as never)
    assert.equal(Object.keys(intact).length, 600)

    // Injected chunk write failure on gen 2 MUST throw, clean up ALL gen 2 chunks, and preserve gen 1
    let writeErr: Error | null = null
    try {
      await workerMain.saveEphemeralArchive(
        makeFakeStorage({ failSetKey: 'ephemeralArchiveChunk:v1:2:1' }) as never,
        bigArchive
      )
    } catch (err) {
      writeErr = err as Error
    }
    assert.ok(writeErr !== null, 'Expected saveEphemeralArchive to propagate write failure')
    const leakedGen2Keys = [...mem.keys()].filter((k) => k.startsWith('ephemeralArchiveChunk:v1:2:'))
    assert.equal(leakedGen2Keys.length, 0, 'Partial failed gen-2 chunks must be cleaned up')
    const afterFailedWrite = await workerMain.loadEphemeralArchive(makeFakeStorage() as never)
    assert.equal(Object.keys(afterFailedWrite).length, 600, 'Previous gen-1 archive must remain intact')

    // --- P1-3(b): End-to-end worker test: write failure preserves vanished session in fileScanCache & read failure refuses archive overwrite ---
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-worker-p1-3-'))
    const envBackup = {
      ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA
    }
    try {
      const isolatedHome = path.join(tmpRoot, 'home')
      const isolatedUserData = path.join(tmpRoot, 'orca-data')
      const hashDir1 = path.join(isolatedUserData, 'agy-sessions', 'aaaa1111')
      const hashDir2 = path.join(isolatedUserData, 'agy-sessions', 'bbbb2222')
      fs.mkdirSync(path.join(hashDir1, 'conversations'), { recursive: true })
      fs.mkdirSync(path.join(hashDir2, 'conversations'), { recursive: true })
      fs.mkdirSync(isolatedHome, { recursive: true })

      const writeSimpleAgy = (dir: string, convId: string, tokens: number) => {
        const db = new DatabaseSync(path.join(dir, 'conversations', `${convId}.db`))
        db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
        const usage = Buffer.concat([
          encodeProtoVarintField(1, 1532),
          encodeProtoVarintField(2, tokens),
          encodeProtoBytesField(7, `req-${convId}`)
        ])
        const f1 = Buffer.concat([
          encodeProtoBytesField(4, usage),
          encodeProtoBytesField(19, 'gemini-4-neon')
        ])
        db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, encodeProtoBytesField(1, f1))
        db.close()
      }
      writeSimpleAgy(hashDir1, 'conv-durable-1', 11_000)
      writeSimpleAgy(hashDir2, 'conv-durable-2', 22_000)

      process.env.ORCA_USER_DATA_PATH = isolatedUserData
      process.env.HOME = isolatedHome
      process.env.USERPROFILE = isolatedHome
      process.env.APPDATA = path.join(isolatedHome, 'AppData', 'Roaming')

      const backingStore = new Map<string, unknown>()
      let failArchiveWrites = false
      let failArchiveReads = false
      const writeOrder: string[] = []

      const host = mockHost({
        settings: {
          machineAlias: 'Durable Rig',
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
          'agent.listSessions': { sessions: [], truncated: false },
          'storage.get': (params: { key: string }) => {
            if (failArchiveReads && params.key.startsWith('ephemeralArchiveChunk:')) {
              throw new Error(`injected-archive-read-fail:${params.key}`)
            }
            return { value: (backingStore.get(params.key) ?? null) as never }
          },
          'storage.set': (params: { key: string; value: unknown }) => {
            writeOrder.push(params.key)
            if (failArchiveWrites && params.key.startsWith('ephemeralArchive')) {
              throw new Error(`injected-archive-write-fail:${params.key}`)
            }
            assertStrictJson(params.value, `e2e.storage.set(${params.key})`)
            backingStore.set(params.key, params.value)
            return { ok: true }
          },
          'storage.delete': (params: { key: string }) => {
            backingStore.delete(params.key)
            return { ok: true }
          },
          'storage.keys': () => ({ keys: [...backingStore.keys()] })
        }
      })

      const worker = await mountWorker(workerMain, { host })
      try {
        const snap1 = await worker.request('usage.getDashboard', { range: 'all' })
        assert.equal(snap1.kpis.totalTokens, 33_000)

        // Delete hashDir1 while archive writes fail -> vanished session MUST remain preserved in fileScanCache
        fs.rmSync(hashDir1, { recursive: true, force: true })
        failArchiveWrites = true
        writeOrder.length = 0
        const snapFailWrite = await worker.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(snapFailWrite.kpis.totalTokens, 33_000)

        // Verify archive write was attempted BEFORE fileScanCache write
        const firstArchiveWriteIdx = writeOrder.findIndex((k) => k.startsWith('ephemeralArchive'))
        const firstCacheWriteIdx = writeOrder.findIndex((k) => k.startsWith('fileScanCache'))
        assert.ok(firstArchiveWriteIdx !== -1, 'Expected archive write attempt')
        assert.ok(firstCacheWriteIdx !== -1, 'Expected fileScanCache write')
        assert.ok(
          firstArchiveWriteIdx < firstCacheWriteIdx,
          `Archive write must precede fileScanCache write (order: ${writeOrder.join(', ')})`
        )

        // Verify no orphan archive chunks were left behind after failed archive write
        const orphanKeys = [...backingStore.keys()].filter((k) =>
          k.startsWith('ephemeralArchiveChunk:')
        )
        assert.equal(orphanKeys.length, 0)

        // Re-enable archive writes -> next refresh MUST still find conv-durable-1 in fileScanCache and archive it!
        assert.ok(
          worker.logs.some((l) => l.includes('Ephemeral archive write failed')),
          'Expected archive write failure log to confirm failure path fired'
        )
        failArchiveWrites = false
        const snapRecovered = await worker.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(snapRecovered.kpis.totalTokens, 33_000)
        assert.ok(backingStore.get('ephemeralArchiveMeta:v1'), 'Archive should now be committed')

        // Now delete hashDir2 while archive chunk reads fail -> persisted gen-1 archive must NOT be overwritten/truncated
        fs.rmSync(hashDir2, { recursive: true, force: true })
        const metaBeforeReadFail = JSON.stringify(backingStore.get('ephemeralArchiveMeta:v1'))
        failArchiveReads = true
        await worker.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
        assert.ok(
          worker.logs.some((l) => l.includes('Ephemeral archive load incomplete')),
          'Expected archive load failure log to confirm read failure path fired'
        )
        assert.equal(
          JSON.stringify(backingStore.get('ephemeralArchiveMeta:v1')),
          metaBeforeReadFail,
          'Persisted archive metadata must NOT be overwritten when archive chunk read failed'
        )

        // Once archive chunk reads recover, both conv-durable-1 (from archive) and conv-durable-2 (preserved in cache) survive!
        failArchiveReads = false
        const snapFinal = await worker.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(snapFinal.kpis.totalTokens, 33_000)

        // Also test P1-2(a) end-to-end via mounted worker: disable Antigravity -> refresh -> delete dir -> re-enable
        const hashDir3 = path.join(isolatedUserData, 'agy-sessions', 'cccc3333')
        fs.mkdirSync(path.join(hashDir3, 'conversations'), { recursive: true })
        writeSimpleAgy(hashDir3, 'conv-e2e-disable', 7_000)
        const snapWith3 = await worker.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(snapWith3.kpis.totalTokens, 40_000)

        await worker.request('sources.setEnabled', { provider: 'antigravity', enabled: false })
        const snapDisabled = await worker.request('usage.getDashboard', { range: 'all' })
        assert.equal(snapDisabled.kpis.totalTokens, 0, 'Disabled Antigravity must be suppressed in output')

        fs.rmSync(hashDir3, { recursive: true, force: true })
        await worker.request('sources.setEnabled', { provider: 'antigravity', enabled: true })
        const snapReenabled = await worker.request('usage.getDashboard', { range: 'all' })
        assert.equal(
          snapReenabled.kpis.totalTokens,
          40_000,
          'Re-enabling Antigravity after directory deletion while disabled must retain all sessions'
        )
      } finally {
        await worker.deactivate()
      }
    } finally {
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('aggregates prototype-special project names (__proto__, constructor) safely without empty breakdown or prototype pollution (P2-8)', () => {
    const nowMs = 1_798_624_900_000
    const protoBuckets: AggregatedBucket[] = [
      {
        day: '2026-12-30',
        hour: 10,
        provider: 'antigravity',
        model: 'gemini-4-neon',
        origin: 'orca',
        env: 'native',
        isSubagent: false,
        projectName: '__proto__',
        granularity: 'turn',
        inputTokens: 1000,
        cacheReadTokens: 2000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        turns: 2,
        sessionIds: ['s-proto'],
        firstTimestampMs: nowMs - 1000,
        lastTimestampMs: nowMs
      },
      {
        day: '2026-12-30',
        hour: 11,
        provider: 'codex',
        model: 'constructor',
        origin: 'external',
        env: 'native',
        isSubagent: false,
        projectName: 'constructor',
        granularity: 'turn',
        inputTokens: 400,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        reasoningTokens: 0,
        turns: 1,
        sessionIds: ['s-ctor'],
        firstTimestampMs: nowMs - 500,
        lastTimestampMs: nowMs
      }
    ]

    const peerResp = buildPeerUsageResponse({
      machineId: 'm-proto',
      alias: 'Proto Rig',
      platform: 'win32',
      lastScanAt: nowMs,
      buckets: protoBuckets,
      fromMs: 0,
      toMs: nowMs
    })
    assertStrictJson(peerResp, 'peerResp.prototypeKeys')
    assert.equal(Object.hasOwn(peerResp.byProject, '__proto__'), true)
    assert.equal(peerResp.byProject['__proto__'], 3500)
    assert.equal(Object.hasOwn(peerResp.byProject, 'constructor'), true)
    assert.equal(peerResp.byProject['constructor'], 500)
    assert.equal(Object.hasOwn(peerResp.byModel, 'constructor'), true)
    assert.equal(peerResp.byModel['constructor'], 500)
    assert.ok(Object.keys(peerResp.byProject).includes('__proto__'))
    assert.ok(Object.keys(peerResp.byProject).includes('constructor'))
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined)

    // Dashboard snapshot also preserves both projects cleanly
    const snap = buildDashboardSnapshot({
      query: { range: 'all', machineId: 'all', origin: 'all', includeSubagents: true },
      localMachine: {
        machineId: 'm-proto',
        alias: 'Proto Rig',
        platform: 'win32',
        isLocal: true,
        status: 'online',
        lastSyncedAt: nowMs
      },
      machineBuckets: [
        {
          machine: {
            machineId: 'm-proto',
            alias: 'Proto Rig',
            platform: 'win32',
            isLocal: true,
            status: 'online',
            lastSyncedAt: nowMs
          },
          buckets: protoBuckets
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
        suggestedHosts: ['127.0.0.1']
      },
      peers: [],
      pricing: cloneDefaultPricing(),
      settings: {
        machineAlias: 'Proto Rig',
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
    assertStrictJson(snap, 'dashboardSnapshot.prototypeKeys')
    assert.equal(snap.projects.find((p) => p.projectName === '__proto__')?.totalTokens, 3500)
    assert.equal(snap.projects.find((p) => p.projectName === 'constructor')?.totalTokens, 500)
  })

  test('rejects incomplete fileScanCache chunk reads without truncating persisted cache, commits archive in two phases around saveFileCache, and protects same-path partial/empty ephemeral DBs (R2 P1-2, P1-3, P1-4)', async () => {
    // --- R2 P1-2: Multi-chunk fileScanCache chunk 0 read failure rejects & refuses destructive overwrite ---
    const cacheMem = new Map<string, unknown>()
    const makeCacheOrca = (opts?: { failGetKey?: string; failSetKey?: string }) => ({
      storage: {
        async get(k: string) {
          if (opts?.failGetKey && k === opts.failGetKey) {
            throw new Error(`injected-cache-read-fail:${k}`)
          }
          return (cacheMem.get(k) ?? null) as never
        },
        async set(k: string, v: unknown) {
          if (opts?.failSetKey && k === opts.failSetKey) {
            throw new Error(`injected-cache-write-fail:${k}`)
          }
          assertStrictJson(v, `cacheStore.set(${k})`)
          cacheMem.set(k, v)
        },
        async delete(k: string) {
          cacheMem.delete(k)
        }
      },
      log() {}
    })

    const bigFileCache: Record<string, {
      mtimeMs: number
      size: number
      sessionCount: number
      buckets: AggregatedBucket[]
      warnings: string[]
    }> = {}
    for (let i = 0; i < 600; i++) {
      bigFileCache[`antigravity::orca::native::/tmp/hash-${i}/conversations/conv-${i}.db`] = {
        mtimeMs: 1_798_500_000_000 + i,
        size: 4096 + i,
        sessionCount: 1,
        buckets: [
          {
            day: '2026-12-30',
            hour: i % 24,
            provider: 'antigravity',
            model: 'gemini-4-neon',
            origin: 'orca',
            env: 'native',
            isSubagent: false,
            projectName: `proj-${i}`,
            granularity: 'turn',
            inputTokens: 100 + i,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            turns: 1,
            sessionIds: [`conv-${i}`],
            firstTimestampMs: 1_798_500_000_000 + i,
            lastTimestampMs: 1_798_500_000_500 + i
          }
        ],
        warnings: []
      }
    }

    await workerMain.saveFileCache(makeCacheOrca() as never, bigFileCache)
    const cacheGen1Keys = [...cacheMem.keys()].filter((k) => k.startsWith('fileScanCacheChunk:v2:1:'))
    assert.ok(cacheGen1Keys.length >= 2, `Expected multi-chunk fileScanCache, got ${cacheGen1Keys.length}`)

    // Direct loadFileCache rejects when chunk 0 read fails
    let cacheLoadErr: Error | null = null
    try {
      await workerMain.loadFileCache(
        makeCacheOrca({ failGetKey: 'fileScanCacheChunk:v2:1:0' }) as never
      )
    } catch (err) {
      cacheLoadErr = err as Error
    }
    assert.ok(cacheLoadErr !== null, 'loadFileCache must throw on chunk 0 read failure')
    assert.ok(cacheLoadErr!.message.includes('incomplete'))

    // Direct saveFileCache propagates write errors (never swallows) and cleans partial gen-2 chunks
    let cacheWriteErr: Error | null = null
    try {
      await workerMain.saveFileCache(
        makeCacheOrca({ failSetKey: 'fileScanCacheChunk:v2:2:1' }) as never,
        bigFileCache
      )
    } catch (err) {
      cacheWriteErr = err as Error
    }
    assert.ok(cacheWriteErr !== null, 'saveFileCache must propagate write errors')
    assert.equal(
      [...cacheMem.keys()].filter((k) => k.startsWith('fileScanCacheChunk:v2:2:')).length,
      0,
      'Failed gen-2 fileScanCache chunks must be cleaned up'
    )

    // Mounted worker with multi-chunk fileScanCache + chunk 0 read failure + disabled Antigravity must NOT truncate persisted cache
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-r2-p1-'))
    const envBackup = {
      ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA
    }

    const writeAgyTokensDb = (dir: string, convId: string, tokenValues: number[]) => {
      const convDir = path.join(dir, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })
      const dbPath = path.join(convDir, `${convId}.db`)
      if (fs.existsSync(dbPath)) fs.rmSync(dbPath, { force: true })
      if (fs.existsSync(`${dbPath}-wal`)) fs.rmSync(`${dbPath}-wal`, { force: true })
      if (fs.existsSync(`${dbPath}-shm`)) fs.rmSync(`${dbPath}-shm`, { force: true })
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      tokenValues.forEach((tok, idx) => {
        const usage = Buffer.concat([
          encodeProtoVarintField(1, 1532),
          encodeProtoVarintField(2, tok),
          encodeProtoBytesField(7, `req-${convId}-${idx}`)
        ])
        const f1 = Buffer.concat([
          encodeProtoBytesField(4, usage),
          encodeProtoBytesField(19, 'gemini-4-neon')
        ])
        db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, encodeProtoBytesField(1, f1))
      })
      db.close()
      return dbPath
    }

    try {
      const isolatedHome = path.join(tmpRoot, 'home')
      const isolatedUserData = path.join(tmpRoot, 'orca-data')
      fs.mkdirSync(isolatedHome, { recursive: true })
      process.env.ORCA_USER_DATA_PATH = isolatedUserData
      process.env.HOME = isolatedHome
      process.env.USERPROFILE = isolatedHome
      process.env.APPDATA = path.join(isolatedHome, 'AppData', 'Roaming')

      // Part A: Disabled scan after chunk 0 fileScanCache read failure must NOT overwrite/truncate persisted 600-entry cache
      const backingA = new Map<string, unknown>(cacheMem)
      const metaBeforeDisabled = JSON.stringify(backingA.get('fileScanCacheMeta:v2'))
      let failChunk0Read = true
      const hostA = mockHost({
        settings: {
          machineAlias: 'Cache Safety Rig',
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
          remotePeersJson: '[]'
        },
        results: {
          'project.list': { projects: [], truncated: false },
          'workspace.list': { workspaces: [], truncated: false },
          'agent.listSessions': { sessions: [], truncated: false },
          'storage.get': (params: { key: string }) => {
            if (failChunk0Read && params.key === 'fileScanCacheChunk:v2:1:0') {
              throw new Error('injected-filecache-chunk0-read-fail')
            }
            return { value: (backingA.get(params.key) ?? null) as never }
          },
          'storage.set': (params: { key: string; value: unknown }) => {
            backingA.set(params.key, params.value)
            return { ok: true }
          },
          'storage.delete': (params: { key: string }) => {
            backingA.delete(params.key)
            return { ok: true }
          },
          'storage.keys': () => ({ keys: [...backingA.keys()] })
        }
      })

      const workerA = await mountWorker(workerMain, { host: hostA })
      try {
        await workerA.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
        assert.equal(
          JSON.stringify(backingA.get('fileScanCacheMeta:v2')),
          metaBeforeDisabled,
          'Persisted multi-chunk fileScanCache must NOT be overwritten/truncated when chunk 0 read failed'
        )
        failChunk0Read = false
        const reloadedCache = await workerMain.loadFileCache({
          storage: {
            async get(k: string) {
              return (backingA.get(k) ?? null) as never
            }
          }
        })
        assert.equal(Object.keys(reloadedCache).length, 600)
      } finally {
        await workerA.deactivate()
      }

      // --- R2 P1-3: Two-phase archive commit around saveFileCache ---
      // Archived 100 + live 120 + injected fileScanCache write failure -> archive 100 NOT deleted -> DB deleted -> still retains 100!
      const hashTwoPhase = path.join(isolatedUserData, 'agy-sessions', 'twophase01')
      writeAgyTokensDb(hashTwoPhase, 'conv-two-phase', [100])

      const backingB = new Map<string, unknown>()
      let failFileCacheWrites = false
      let failArchiveDeleteWrites = false
      const hostB = mockHost({
        settings: {
          machineAlias: 'TwoPhase Rig',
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
          'agent.listSessions': { sessions: [], truncated: false },
          'storage.get': (params: { key: string }) => ({
            value: (backingB.get(params.key) ?? null) as never
          }),
          'storage.set': (params: { key: string; value: unknown }) => {
            if (failFileCacheWrites && params.key.startsWith('fileScanCache')) {
              throw new Error(`injected-filecache-write-fail:${params.key}`)
            }
            if (failArchiveDeleteWrites && params.key.startsWith('ephemeralArchive')) {
              throw new Error(`injected-archive-delete-fail:${params.key}`)
            }
            assertStrictJson(params.value, `backingB.set(${params.key})`)
            backingB.set(params.key, params.value)
            return { ok: true }
          },
          'storage.delete': (params: { key: string }) => {
            backingB.delete(params.key)
            return { ok: true }
          },
          'storage.keys': () => ({ keys: [...backingB.keys()] })
        }
      })

      const workerB = await mountWorker(workerMain, { host: hostB })
      try {
        // 1. Live 100 scanned -> delete dir -> archived 100 durably on storage
        const s1 = await workerB.request('usage.getDashboard', { range: 'all' })
        assert.equal(s1.kpis.totalTokens, 100)
        fs.rmSync(hashTwoPhase, { recursive: true, force: true })
        const s2 = await workerB.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
        assert.equal(s2.kpis.totalTokens, 100)

        const archivedBeforeReappear = await workerMain.loadEphemeralArchive({
          storage: {
            async get(k: string) {
              return (backingB.get(k) ?? null) as never
            }
          }
        })
        assert.ok(archivedBeforeReappear['conv-two-phase'], 'conv-two-phase (100) must be archived')

        // 2. Reappear fuller live 120 while fileScanCache writes FAIL -> archive 100 MUST NOT be deleted!
        writeAgyTokensDb(hashTwoPhase, 'conv-two-phase', [120])
        failFileCacheWrites = true
        const sLiveFailCache = await workerB.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(sLiveFailCache.kpis.totalTokens, 120)
        assert.ok(
          workerB.logs.some((l) => l.includes('Failed to persist file cache')),
          'saveFileCache failure must propagate and be logged'
        )
        const archiveStillIntact = await workerMain.loadEphemeralArchive({
          storage: {
            async get(k: string) {
              return (backingB.get(k) ?? null) as never
            }
          }
        })
        assert.ok(
          archiveStillIntact['conv-two-phase'],
          'Archived 100 must NOT be deleted when fileScanCache save fails'
        )

        // 3. Delete live 120 DB immediately (without fileScanCache ever having saved 120) -> MUST retain archived 100, NOT 0!
        failFileCacheWrites = false
        fs.rmSync(hashTwoPhase, { recursive: true, force: true })
        const sAfterDelete = await workerB.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(
          sAfterDelete.kpis.totalTokens,
          100,
          'Deleting live 120 after failed fileScanCache save must retain archived 100 (not 0)'
        )

        // 4. Also verify Step 3 failure safety: fileScanCache saves 120, Phase 3 archive delete fails -> single 120 emitted (no double-count)
        writeAgyTokensDb(hashTwoPhase, 'conv-two-phase', [120])
        failArchiveDeleteWrites = true
        const sStep3Fail = await workerB.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(sStep3Fail.kpis.totalTokens, 120)
        failArchiveDeleteWrites = false
        const sStep3Next = await workerB.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(sStep3Next.kpis.totalTokens, 120)
      } finally {
        await workerB.deactivate()
      }

      // --- R2 P1-4: Same-path partial (100 -> 50) and empty (100 -> 0) ephemeral DB coverage protection ---
      const baseSettings: PluginSettingsState = {
        machineAlias: 'SamePath Rig',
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
      const sumTokens = (buckets: AggregatedBucket[]) =>
        buckets.reduce(
          (s, b) =>
            s + b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens + b.reasoningTokens,
          0
        )

      // Case 1: Same-path partial rewrite (100 -> 50) then deleted -> stays 100 throughout
      const hashPartial = path.join(tmpRoot, 'agy-sessions', 'samepath-partial')
      const partialDbPath = writeAgyTokensDb(hashPartial, 'conv-samepath-partial', [100])
      const partialSources = () => [
        {
          id: 'ag:orca:partial',
          provider: 'antigravity' as const,
          path: hashPartial,
          label: 'Orca AGY Partial',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(hashPartial)
        }
      ]
      const p1 = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths: partialSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(p1.buckets), 100)

      // Rewrite same path with strictly fewer tokens (50) and advance mtime to force cache miss
      writeAgyTokensDb(hashPartial, 'conv-samepath-partial', [50])
      const future1 = new Date(Date.now() + 5000)
      fs.utimesSync(partialDbPath, future1, future1)

      const p2Inc = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: p1.updatedCache,
        ephemeralArchive: p1.updatedEphemeralArchive,
        discoveredPaths: partialSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(p2Inc.buckets), 100, 'Incremental scan must not downgrade same-path 100 -> 50')

      const p2Full = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        previousCacheForArchive: p2Inc.updatedCache,
        ephemeralArchive: p2Inc.updatedEphemeralArchive,
        discoveredPaths: partialSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(p2Full.buckets), 100, 'Full Rescan must not downgrade same-path 100 -> 50')

      fs.rmSync(hashPartial, { recursive: true, force: true })
      const p3Del = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: p2Full.updatedCache,
        ephemeralArchive: p2Full.updatedEphemeralArchive,
        discoveredPaths: partialSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(p3Del.buckets), 100, 'Deleted same-path partial DB must archive and retain 100')
      assert.ok(p3Del.updatedEphemeralArchive['conv-samepath-partial'])
      assert.equal(sumTokens(p3Del.updatedEphemeralArchive['conv-samepath-partial']!.buckets), 100)

      // Case 2: Same-path emptied to 0 tokens (empty DB), then deleted -> stays 100 throughout
      const hashEmpty = path.join(tmpRoot, 'agy-sessions', 'samepath-empty')
      const emptyDbPath = writeAgyTokensDb(hashEmpty, 'conv-samepath-empty', [100])
      const emptySources = () => [
        {
          id: 'ag:orca:empty',
          provider: 'antigravity' as const,
          path: hashEmpty,
          label: 'Orca AGY Empty',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(hashEmpty)
        }
      ]
      const e1 = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths: emptySources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(e1.buckets), 100)

      // Rewrite same path with empty tables (0 tokens)
      writeAgyTokensDb(hashEmpty, 'conv-samepath-empty', [])
      const future2 = new Date(Date.now() + 10000)
      fs.utimesSync(emptyDbPath, future2, future2)

      const e2Inc = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: e1.updatedCache,
        ephemeralArchive: e1.updatedEphemeralArchive,
        discoveredPaths: emptySources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(e2Inc.buckets), 100, 'Incremental scan must not downgrade same-path 100 -> 0')

      const e2Full = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        previousCacheForArchive: e2Inc.updatedCache,
        ephemeralArchive: e2Inc.updatedEphemeralArchive,
        discoveredPaths: emptySources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(e2Full.buckets), 100, 'Full Rescan must not downgrade same-path 100 -> 0')

      fs.rmSync(hashEmpty, { recursive: true, force: true })
      const e3Del = await runLocalScan({
        machineId: 'm-sp',
        platform: process.platform,
        settings: baseSettings,
        cache: e2Full.updatedCache,
        ephemeralArchive: e2Full.updatedEphemeralArchive,
        discoveredPaths: emptySources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(e3Del.buckets), 100, 'Deleted emptied same-path DB must archive and retain 100')
      assert.ok(e3Del.updatedEphemeralArchive['conv-samepath-empty'])
      assert.equal(sumTokens(e3Del.updatedEphemeralArchive['conv-samepath-empty']!.buckets), 100)
    } finally {
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('preserves uncapped 2001-entry Phase-1 staged archive, recomputes supersession after promotion (100/150/120), and persists >180KB 500-hour entries across split chunks without silent drops (R3 P1-2, P1-3, P1-4)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-r3-p1-'))
    const envBackup = {
      ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA
    }

    const sumTokens = (buckets: AggregatedBucket[]) =>
      buckets.reduce(
        (s, b) =>
          s + b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens + b.reasoningTokens,
        0
      )

    const writeAgyHourlyDb = (
      dir: string,
      convId: string,
      turns: { input: number; tsSec: number }[]
    ) => {
      const convDir = path.join(dir, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })
      const dbPath = path.join(convDir, `${convId}.db`)
      if (fs.existsSync(dbPath)) fs.rmSync(dbPath, { force: true })
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      db.exec('BEGIN;')
      const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')
      const insStep = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
      turns.forEach((t, idx) => {
        const usage = Buffer.concat([
          encodeProtoVarintField(1, 1532),
          encodeProtoVarintField(2, t.input),
          encodeProtoBytesField(7, `req-${convId}-${idx}`)
        ])
        const f1 = Buffer.concat([
          encodeProtoBytesField(4, usage),
          encodeProtoBytesField(19, 'gemini-4-neon')
        ])
        insGen.run(idx, encodeProtoBytesField(1, f1))
        const tsMsg = Buffer.concat([encodeProtoVarintField(1, t.tsSec), encodeProtoVarintField(2, 0)])
        insStep.run(idx, Buffer.concat([encodeProtoBytesField(8, tsMsg), encodeProtoBytesField(9, usage)]))
      })
      db.exec('COMMIT;')
      db.close()
      return dbPath
    }

    const baseSettings: PluginSettingsState = {
      machineAlias: 'R3 Rig',
      enableAntigravity: true,
      enableCodex: false,
      enableKimi: false,
      enableClaude: false,
      disabledProviders: [],
      enableWslScan: false,
      showCostEstimates: false,
      showCostInStatusBar: false,
      refreshIntervalSec: 3600,
      customPaths: [],
      peerServerEnabled: false,
      peerServerHost: '127.0.0.1',
      peerServerPort: 17831,
      remotePeers: []
    }

    try {
      const isolatedHome = path.join(tmpRoot, 'home')
      const isolatedUserData = path.join(tmpRoot, 'orca-data')
      fs.mkdirSync(isolatedHome, { recursive: true })
      process.env.ORCA_USER_DATA_PATH = isolatedUserData
      process.env.HOME = isolatedHome
      process.env.USERPROFILE = isolatedHome
      process.env.APPDATA = path.join(isolatedHome, 'AppData', 'Roaming')

      const nowSec = Math.floor(Date.now() / 1000)

      // --- R3 P1-3: Single sid with archived 100 + vanished richer cache 150 + live mirror 120 ---
      // Must emit single 150 (not 120), MUST NOT delete 150 in Phase 3, and retains 150 after live mirror deletion.
      const dirLiveMirror = path.join(tmpRoot, 'ext-mirror-120')
      writeAgyHourlyDb(dirLiveMirror, 'conv-100-150-120', [{ input: 120, tsSec: nowSec - 60 }])
      const mkBucket = (sid: string, tokens: number, tsMs: number): AggregatedBucket => ({
        day: new Date(tsMs).toISOString().slice(0, 10),
        hour: new Date(tsMs).getUTCHours(),
        provider: 'antigravity',
        model: 'gemini-4-neon',
        origin: 'orca',
        env: 'native',
        isSubagent: false,
        projectName: 'r3-proj',
        granularity: 'turn',
        inputTokens: tokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        turns: 1,
        sessionIds: [sid],
        firstTimestampMs: tsMs,
        lastTimestampMs: tsMs
      })
      const existingArchive100: EphemeralSessionArchive = {
        'conv-100-150-120': {
          archivedAt: (nowSec - 300) * 1000,
          buckets: [mkBucket('conv-100-150-120', 100, (nowSec - 300) * 1000)]
        }
      }
      const vanishedCache150 = {
        'antigravity::orca::native::/vanished/hash/conversations/conv-100-150-120.db': {
          mtimeMs: (nowSec - 120) * 1000,
          size: 8192,
          sessionCount: 1,
          buckets: [mkBucket('conv-100-150-120', 150, (nowSec - 120) * 1000)],
          warnings: []
        }
      }
      const mirrorSources = () => [
        {
          id: 'ag:ext:mirror120',
          provider: 'antigravity' as const,
          path: dirLiveMirror,
          label: 'External Mirror',
          origin: 'external' as const,
          env: 'native',
          custom: false,
          exists: fs.existsSync(dirLiveMirror)
        }
      ]

      const scanPromo = await runLocalScan({
        machineId: 'm-r3',
        platform: process.platform,
        settings: baseSettings,
        cache: vanishedCache150,
        ephemeralArchive: existingArchive100,
        discoveredPaths: mirrorSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(scanPromo.buckets), 150, 'Must emit single promoted 150 (not live mirror 120)')
      assert.equal(scanPromo.ephemeralArchiveAdditionsChanged, true)
      assert.equal(
        scanPromo.ephemeralArchiveDeletionsPending,
        false,
        'Promoted 150 must NOT be marked for Phase-3 deletion by smaller live mirror 120'
      )
      assert.ok(scanPromo.updatedEphemeralArchive['conv-100-150-120'])
      assert.equal(sumTokens(scanPromo.updatedEphemeralArchive['conv-100-150-120']!.buckets), 150)

      // Deleting the live mirror 120 still retains 150
      fs.rmSync(dirLiveMirror, { recursive: true, force: true })
      const scanAfterMirrorDel = await runLocalScan({
        machineId: 'm-r3',
        platform: process.platform,
        settings: baseSettings,
        cache: scanPromo.updatedCache,
        ephemeralArchive: scanPromo.updatedEphemeralArchive,
        discoveredPaths: mirrorSources(),
        adapters: [antigravityAdapter]
      })
      assert.equal(sumTokens(scanAfterMirrorDel.buckets), 150)
      assert.ok(scanAfterMirrorDel.updatedEphemeralArchive['conv-100-150-120'])

      // --- R3 P1-2: 2000 archived sessions (oldest is superseded sid) + 1 newly vanished promotion + fileScanCache write failure ---
      const store2001 = new Map<string, unknown>()
      const makeStoreOrca = (opts?: { failFileCacheSet?: boolean }) => ({
        storage: {
          async get(k: string) {
            return (store2001.get(k) ?? null) as never
          },
          async set(k: string, v: unknown) {
            if (opts?.failFileCacheSet && k.startsWith('fileScanCache')) {
              throw new Error(`injected-cache-fail:${k}`)
            }
            assertStrictJson(v, `store2001.set(${k})`)
            const bytes = Buffer.byteLength(JSON.stringify(v), 'utf8')
            assert.ok(bytes <= 125_000, `Chunk ${k} exceeded safe limit (${bytes} bytes)`)
            store2001.set(k, v)
          },
          async delete(k: string) {
            store2001.delete(k)
          }
        },
        log() {}
      })

      // Seed 2000 archived sessions where 'conv-oldest-sid' is strictly the oldest
      const seedArchive2000: EphemeralSessionArchive = {}
      const oldestTsMs = (nowSec - 100_000) * 1000
      seedArchive2000['conv-oldest-sid'] = {
        archivedAt: oldestTsMs,
        buckets: [mkBucket('conv-oldest-sid', 100, oldestTsMs)]
      }
      for (let i = 1; i < 2000; i++) {
        const sid = `conv-arch-${String(i).padStart(4, '0')}`
        const tsMs = oldestTsMs + i * 1000
        seedArchive2000[sid] = {
          archivedAt: tsMs,
          buckets: [mkBucket(sid, 10, tsMs)]
        }
      }
      await workerMain.saveEphemeralArchive(makeStoreOrca() as never, seedArchive2000)

      // Seed fileScanCache with 1 newly vanished session ('conv-new-vanished')
      await workerMain.saveFileCache(makeStoreOrca() as never, {
        'antigravity::orca::native::/vanished/new/conversations/conv-new-vanished.db': {
          mtimeMs: (nowSec - 10) * 1000,
          size: 4096,
          sessionCount: 1,
          buckets: [mkBucket('conv-new-vanished', 75, (nowSec - 10) * 1000)],
          warnings: []
        }
      })

      // Place live DB for oldest superseded 'conv-oldest-sid' (120 tokens, newer timestamp) on disk
      const hashOldest = path.join(isolatedUserData, 'agy-sessions', 'oldest2001')
      writeAgyHourlyDb(hashOldest, 'conv-oldest-sid', [{ input: 120, tsSec: nowSec }])

      let failCache2001 = true
      const host2001 = mockHost({
        settings: {
          machineAlias: 'Cap2001 Rig',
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
          'agent.listSessions': { sessions: [], truncated: false },
          'storage.get': (params: { key: string }) => ({
            value: (store2001.get(params.key) ?? null) as never
          }),
          'storage.set': (params: { key: string; value: unknown }) => {
            if (failCache2001 && params.key.startsWith('fileScanCache')) {
              throw new Error(`injected-cache-fail:${params.key}`)
            }
            assertStrictJson(params.value, `host2001.set(${params.key})`)
            store2001.set(params.key, params.value)
            return { ok: true }
          },
          'storage.delete': (params: { key: string }) => {
            store2001.delete(params.key)
            return { ok: true }
          },
          'storage.keys': () => ({ keys: [...store2001.keys()] })
        }
      })

      const worker2001 = await mountWorker(workerMain, { host: host2001 })
      try {
        await worker2001.request('usage.refresh', { forceFull: false, query: { range: 'all' } })

        // Phase-1 staged archive MUST preserve ALL 2001 entries (including oldest superseded 'conv-oldest-sid') across reload!
        const reloaded2001 = await workerMain.loadEphemeralArchive(makeStoreOrca())
        assert.equal(
          Object.keys(reloaded2001).length,
          2001,
          'Phase-1 staged archive must preserve all 2001 entries without premature 2000-entry cap'
        )
        assert.ok(reloaded2001['conv-oldest-sid'], 'Oldest superseded sid must survive Phase-1 staging')
        assert.ok(reloaded2001['conv-new-vanished'], 'Newly promoted session must be in Phase-1 staged archive')

        // Even if live DB is deleted immediately while cache writes still fail, reload still retains 'conv-oldest-sid'
        fs.rmSync(hashOldest, { recursive: true, force: true })
        await worker2001.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
        const reloadedAfterDelete = await workerMain.loadEphemeralArchive(makeStoreOrca())
        assert.equal(Object.keys(reloadedAfterDelete).length, 2001)
        assert.ok(reloadedAfterDelete['conv-oldest-sid'])

        // When live DB (120, newest ts) is present and fileScanCache recovers, Phase 3 trims archive to 2000 cleanly,
        // and subsequently deleting the live DB promotes & retains 'conv-oldest-sid' (120)
        writeAgyHourlyDb(hashOldest, 'conv-oldest-sid', [{ input: 120, tsSec: nowSec }])
        failCache2001 = false
        await worker2001.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
        const trimmed2000 = await workerMain.loadEphemeralArchive(makeStoreOrca())
        assert.equal(Object.keys(trimmed2000).length, 2000, 'Phase 3 must apply 2000-entry cap after saveFileCache succeeds')
        assert.equal(trimmed2000['conv-oldest-sid'], undefined)

        fs.rmSync(hashOldest, { recursive: true, force: true })
        await worker2001.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
        const afterCleanDelete = await workerMain.loadEphemeralArchive(makeStoreOrca())
        assert.ok(afterCleanDelete['conv-oldest-sid'], 'Deleting live DB after clean cache commit must retain sid')
        assert.equal(sumTokens(afterCleanDelete['conv-oldest-sid']!.buckets), 120)
      } finally {
        await worker2001.deactivate()
      }

      // --- R3 P1-4: 500-hour SQLite fixture producing >180KB single cache entry replacing archived 100 ---
      const store500h = new Map<string, unknown>()
      const hash500h = path.join(isolatedUserData, 'agy-sessions', 'big500h')
      // Seed archived 100 for 'conv-500h' first
      const seed500hArchive: EphemeralSessionArchive = {
        'conv-500h': {
          archivedAt: (nowSec - 1_000_000) * 1000,
          buckets: [mkBucket('conv-500h', 100, (nowSec - 1_000_000) * 1000)]
        }
      }
      await workerMain.saveEphemeralArchive(
        {
          storage: {
            async get(k: string) {
              return (store500h.get(k) ?? null) as never
            },
            async set(k: string, v: unknown) {
              store500h.set(k, v)
            },
            async delete(k: string) {
              store500h.delete(k)
            }
          },
          log() {}
        },
        seed500hArchive
      )

      // Write a 500-hour live DB (500 distinct hourly buckets -> ~185KB+ single fileScanCache & archive entry!)
      const turns500h = Array.from({ length: 500 }, (_, h) => ({
        input: 50,
        tsSec: nowSec - (500 - h) * 3600
      })) // Total: 25,000 tokens across 500 distinct hours
      writeAgyHourlyDb(hash500h, 'conv-500h', turns500h)

      let maxObservedChunkBytes = 0
      let splitChunksWritten = 0
      const host500h = mockHost({
        settings: {
          machineAlias: 'Big500h Rig',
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
          'agent.listSessions': { sessions: [], truncated: false },
          'storage.get': (params: { key: string }) => ({
            value: (store500h.get(params.key) ?? null) as never
          }),
          'storage.set': (params: { key: string; value: unknown }) => {
            assertStrictJson(params.value, `host500h.set(${params.key})`)
            const bytes = Buffer.byteLength(JSON.stringify(params.value), 'utf8')
            if (bytes > maxObservedChunkBytes) maxObservedChunkBytes = bytes
            assert.ok(bytes <= 120_000, `Chunk ${params.key} (${bytes} bytes) must stay <= 120,000 bytes`)
            if (
              params.value &&
              typeof params.value === 'object' &&
              !Array.isArray(params.value) &&
              (params.value as Record<string, unknown>).__orcaSplitEntry === 2
            ) {
              assert.equal(
                typeof (params.value as Record<string, unknown>).checksum,
                'string'
              )
              assert.equal(
                ((params.value as Record<string, unknown>).checksum as string).length,
                64
              )
              splitChunksWritten++
            }
            store500h.set(params.key, params.value)
            return { ok: true }
          },
          'storage.delete': (params: { key: string }) => {
            store500h.delete(params.key)
            return { ok: true }
          },
          'storage.keys': () => ({ keys: [...store500h.keys()] })
        }
      })

      const worker500h = await mountWorker(workerMain, { host: host500h })
      try {
        const snapLive500h = await worker500h.request('usage.getDashboard', { range: 'all' })
        assert.equal(snapLive500h.kpis.totalTokens, 25_000)

        // Verify the oversized >180KB cache entry was persisted cleanly across split chunks (NOT silently skipped!)
        const reloadedCache500h = await workerMain.loadFileCache({
          storage: {
            async get(k: string) {
              return (store500h.get(k) ?? null) as never
            }
          }
        })
        const cacheEntryKey = Object.keys(reloadedCache500h).find((k) => k.includes('conv-500h'))
        assert.ok(cacheEntryKey, 'Oversized 500-hour cache entry must be persisted and reloadable')
        const serializedEntryBytes = Buffer.byteLength(
          JSON.stringify({ [cacheEntryKey!]: reloadedCache500h[cacheEntryKey!] }),
          'utf8'
        )
        assert.ok(
          serializedEntryBytes > 160_000,
          `Expected oversized entry >160KB, got ${serializedEntryBytes} bytes`
        )
        assert.equal(reloadedCache500h[cacheEntryKey!]!.buckets.length, 500)
        assert.ok(splitChunksWritten >= 2, 'Oversized entry must be split across multiple bounded chunks')
        assert.ok(maxObservedChunkBytes <= 120_000)

        // Now DELETE the 500-hour DB -> promotes full 500-hour entry (>160KB) into ephemeralArchive across split chunks!
        fs.rmSync(hash500h, { recursive: true, force: true })
        const snapAfterDelete500h = await worker500h.request('usage.refresh', {
          forceFull: false,
          query: { range: 'all' }
        })
        assert.equal(
          snapAfterDelete500h.kpis.totalTokens,
          25_000,
          'Deleting 500-hour DB must retain full 25,000 tokens (NOT 0!)'
        )

        const reloadedArch500h = await workerMain.loadEphemeralArchive({
          storage: {
            async get(k: string) {
              return (store500h.get(k) ?? null) as never
            }
          }
        })
        assert.ok(reloadedArch500h['conv-500h'])
        assert.equal(reloadedArch500h['conv-500h']!.buckets.length, 500)
        assert.equal(sumTokens(reloadedArch500h['conv-500h']!.buckets), 25_000)

        // Full Rescan after deletion also retains all 25,000 tokens
        const snapFullRescan500h = await worker500h.request('usage.refresh', {
          forceFull: true,
          query: { range: 'all' }
        })
        assert.equal(snapFullRescan500h.kpis.totalTokens, 25_000)

        // --- R4 P1: Split-chunk valid-JSON corruption & shape corruption (misspelled buckets) ---
        // 1. Valid-JSON split corruption: remove one complete bucket + comma from part 0 of 500-hour archived split entry
        //    (keeping valid JSON syntax & part numbering) -> MUST reject via sha256 checksum mismatch and preserve persisted gen!
        const archMeta = store500h.get('ephemeralArchiveMeta:v1') as { gen: number; chunks: number }
        assert.ok(archMeta && archMeta.chunks >= 2)
        const part0Key = `ephemeralArchiveChunk:v1:${archMeta.gen}:0`
        const origPart0 = JSON.parse(JSON.stringify(store500h.get(part0Key))) as {
          __orcaSplitEntry: 2
          key: string
          part: number
          totalParts: number
          checksum: string
          data: string
        }
        assert.equal(origPart0.__orcaSplitEntry, 2)
        // Splice out the first complete bucket object + trailing comma inside "buckets":[{...},...]
        const bucketsStart = origPart0.data.indexOf('"buckets":[')
        assert.ok(bucketsStart !== -1)
        const firstObjStart = origPart0.data.indexOf('{', bucketsStart)
        const firstObjEnd = origPart0.data.indexOf('},', firstObjStart)
        assert.ok(firstObjStart !== -1 && firstObjEnd !== -1)
        const corruptedPart0 = {
          ...origPart0,
          data:
            origPart0.data.slice(0, firstObjStart) +
            origPart0.data.slice(firstObjEnd + 2)
        }
        // Sanity check: concatenated reconstructed JSON is STILL syntactically valid JSON with 499 buckets!
        let reassembledCorrupt = corruptedPart0.data
        for (let p = 1; p < archMeta.chunks; p++) {
          const pk = `ephemeralArchiveChunk:v1:${archMeta.gen}:${p}`
          reassembledCorrupt += (store500h.get(pk) as { data: string }).data
        }
        const parsed499 = JSON.parse(reassembledCorrupt) as { buckets: unknown[] }
        assert.equal(parsed499.buckets.length, 499, 'Corrupted split entry must still be valid 499-bucket JSON')

        store500h.set(part0Key, corruptedPart0)
        let splitChecksumErr: Error | null = null
        try {
          await workerMain.loadEphemeralArchive({
            storage: {
              async get(k: string) {
                return (store500h.get(k) ?? null) as never
              }
            }
          })
        } catch (err) {
          splitChecksumErr = err as Error
        }
        assert.ok(splitChecksumErr !== null, 'Split entry valid-JSON bucket removal must reject load')
        assert.ok(splitChecksumErr!.message.includes('checksum mismatch'))

        // Running worker refresh while split chunk is corrupted MUST refuse destructive overwrite (generation untouched!)
        const metaBeforeCorruptRefresh = JSON.stringify(store500h.get('ephemeralArchiveMeta:v1'))
        await worker500h.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
        assert.equal(
          JSON.stringify(store500h.get('ephemeralArchiveMeta:v1')),
          metaBeforeCorruptRefresh,
          'Worker must NOT overwrite persisted archive generation with 499-hour corrupted split entry'
        )
        // Restore intact part 0 -> full 500 hours load cleanly again
        store500h.set(part0Key, origPart0)
        const restored500 = await workerMain.loadEphemeralArchive({
          storage: {
            async get(k: string) {
              return (store500h.get(k) ?? null) as never
            }
          }
        })
        assert.equal(restored500['conv-500h']!.buckets.length, 500)

        // 2. Valid-JSON shape corruption: misspell `buckets` property on BOTH normal chunk AND split chunk (even with matching checksum)
        // 2a. Normal (non-split) archive chunk with misspelled `bucktes`
        const normalCorruptStore = new Map<string, unknown>([
          ['ephemeralArchiveMeta:v1', { gen: 1, chunks: 1 }],
          [
            'ephemeralArchiveChunk:v1:1:0',
            {
              'conv-misspelled': {
                archivedAt: nowSec * 1000,
                bucktes: [mkBucket('conv-misspelled', 100, nowSec * 1000)]
              }
            }
          ]
        ])
        let normalShapeErr: Error | null = null
        try {
          await workerMain.loadEphemeralArchive({
            storage: {
              async get(k: string) {
                return (normalCorruptStore.get(k) ?? null) as never
              }
            }
          })
        } catch (err) {
          normalShapeErr = err as Error
        }
        assert.ok(
          normalShapeErr !== null,
          'Misspelled buckets property in normal archive chunk must reject as incomplete (never return empty {})'
        )
        assert.ok(normalShapeErr!.message.includes('incomplete'))

        // 2b. Split archive chunk with misspelled `bucktes` AND a matching recomputed sha256 checksum
        const badSplitPayload = JSON.stringify({
          archivedAt: nowSec * 1000,
          bucktes: [mkBucket('conv-split-misspelled', 100, nowSec * 1000)]
        })
        const badSplitKey = 'conv-split-misspelled'
        const badSplitChecksum = crypto
          .createHash('sha256')
          .update('orca-token-usage:split-entry:v2\0')
          .update(String(Buffer.byteLength(badSplitKey, 'utf8')))
          .update(':')
          .update(badSplitKey)
          .update('\0')
          .update(badSplitPayload)
          .digest('hex')
        const splitShapeStore = new Map<string, unknown>([
          ['ephemeralArchiveMeta:v1', { gen: 1, chunks: 1 }],
          [
            'ephemeralArchiveChunk:v1:1:0',
            {
              __orcaSplitEntry: 2,
              key: badSplitKey,
              part: 0,
              totalParts: 1,
              checksum: badSplitChecksum,
              data: badSplitPayload
            }
          ]
        ])
        let splitShapeErr: Error | null = null
        try {
          await workerMain.loadEphemeralArchive({
            storage: {
              async get(k: string) {
                return (splitShapeStore.get(k) ?? null) as never
              }
            }
          })
        } catch (err) {
          splitShapeErr = err as Error
        }
        assert.ok(
          splitShapeErr !== null,
          'Misspelled buckets property in split archive chunk must reject as incomplete'
        )
        assert.ok(splitShapeErr!.message.includes('incomplete'))

        // 2c. Misspelled `bucktes` in fileScanCache entry also rejects as incomplete
        const badCacheShapeStore = new Map<string, unknown>([
          ['fileScanCacheMeta:v2', { gen: 1, chunks: 1 }],
          [
            'fileScanCacheChunk:v2:1:0',
            {
              'antigravity::orca::native::/tmp/c.db': {
                mtimeMs: nowSec * 1000,
                size: 4096,
                sessionCount: 1,
                bucktes: [mkBucket('c', 100, nowSec * 1000)],
                warnings: []
              }
            }
          ]
        ])
        let cacheShapeErr: Error | null = null
        try {
          await workerMain.loadFileCache({
            storage: {
              async get(k: string) {
                return (badCacheShapeStore.get(k) ?? null) as never
              }
            }
          })
        } catch (err) {
          cacheShapeErr = err as Error
        }
        assert.ok(
          cacheShapeErr !== null,
          'Misspelled buckets property in fileScanCache chunk must reject as incomplete'
        )
        assert.ok(cacheShapeErr!.message.includes('incomplete'))

        // 2d. Mounted worker with misspelled buckets in persisted archive refuses destructive overwrite (preserves gen 1)
        const hostMisspelled = mockHost({
          settings: {
            machineAlias: 'Shape Guard Rig',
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
            'agent.listSessions': { sessions: [], truncated: false },
            'storage.get': (params: { key: string }) => ({
              value: (normalCorruptStore.get(params.key) ?? null) as never
            }),
            'storage.set': (params: { key: string; value: unknown }) => {
              normalCorruptStore.set(params.key, params.value)
              return { ok: true }
            },
            'storage.delete': (params: { key: string }) => {
              normalCorruptStore.delete(params.key)
              return { ok: true }
            },
            'storage.keys': () => ({ keys: [...normalCorruptStore.keys()] })
          }
        })
        const metaBeforeShapeRefresh = JSON.stringify(normalCorruptStore.get('ephemeralArchiveMeta:v1'))
        const workerShape = await mountWorker(workerMain, { host: hostMisspelled })
        try {
          await workerShape.request('usage.refresh', { forceFull: false, query: { range: 'all' } })
          assert.equal(
            JSON.stringify(normalCorruptStore.get('ephemeralArchiveMeta:v1')),
            metaBeforeShapeRefresh,
            'Mounted worker must preserve previous archive generation when shape corruption is detected'
          )
        } finally {
          await workerShape.deactivate()
        }
      } finally {
        await worker500h.deactivate()
      }
    } finally {
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
