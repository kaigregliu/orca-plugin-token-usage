import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { assertStrictJson } from '../json.ts'
import { LOCAL_PROVIDER_IDS } from '../providers.ts'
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
})
