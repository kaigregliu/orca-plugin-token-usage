import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as workerMain from '../worker.ts'

describe('Token Usage Orca Worker integration', () => {
  test('activates cleanly, serves dashboard & settings RPCs, updates status bar, and has zero host refusals', async () => {
    const host = mockHost({
      settings: {
        machineAlias: 'Test Rig',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        enableWslScan: false,
        showCostInStatusBar: true,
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
              sessionId: 'sess-opencode-1',
              agent: 'opencode',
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
      assert.equal(snap.localMachine.alias, 'Test Rig')
      assert.equal(snap.kpis.totalTokens, 25000)
      assert.equal(snap.projects[0]?.projectName, 'token-usage-repo')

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
      assert.ok(csv.content.includes('opencode (Orca summary)'))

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

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})
