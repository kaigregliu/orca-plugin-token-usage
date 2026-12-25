import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { assert, describe, test } from 'orca/testing'
import {
  clineAdapter,
  kilocodeAdapter,
  roocodeAdapter
} from '../adapters/cline-family.ts'
import { dshAdapter } from '../adapters/dsh.ts'
import { kimiAdapter } from '../adapters/kimi.ts'
import { piAdapter } from '../adapters/pi.ts'
import { runLocalScan } from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import { discoverLocalPaths } from '../paths.ts'
import { cloneDefaultPricing, resolveModelPricing } from '../pricing.ts'
import { AGENT_TO_LOCAL_PROVIDER, LOCAL_PROVIDER_IDS } from '../providers.ts'
import type { DiscoveredSourcePath, PluginSettingsState } from '../types.ts'

function mkSource(
  provider: DiscoveredSourcePath['provider'],
  sourcePath: string,
  overrides: Partial<DiscoveredSourcePath> = {}
): DiscoveredSourcePath {
  return {
    id: `${provider}:test:0`,
    provider,
    path: sourcePath,
    label: provider,
    origin: 'external',
    env: 'native',
    custom: false,
    exists: true,
    ...overrides
  }
}

describe('Batch 2 harness adapters (Kimi Code v2, DeepSeek Harness, Cline family, Pi / OMP)', () => {
  test('Kimi Code v2 parses main & subagent wire.jsonl, counts turn+session scopes additively, resolves state.json, and stays v1-compatible', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-kimi-v2-'))
    try {
      const v2Sessions = path.join(tmpRoot, 'kimi-code', 'sessions')
      const v2SessDir = path.join(v2Sessions, 'wd_alpha', 'session_uuid-1234')
      const mainDir = path.join(v2SessDir, 'agents', 'main')
      const subDir = path.join(v2SessDir, 'agents', 'agent-3')
      fs.mkdirSync(mainDir, { recursive: true })
      fs.mkdirSync(subDir, { recursive: true })

      const statePath = path.join(v2SessDir, 'state.json')
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          id: 'session_uuid-1234',
          version: 2,
          cwd: '/repos/kimi-v2-app'
        }),
        'utf8'
      )

      // Main agent wire.jsonl: profile.bind fallback + both usageScope "turn" and "session" (additive!)
      fs.writeFileSync(
        path.join(mainDir, 'wire.jsonl'),
        [
          JSON.stringify({ type: 'profile.bind', modelAlias: 'kimi-code/k3.1-pro' }),
          JSON.stringify({
            type: 'usage.record',
            agentId: 'main',
            model: 'kimi-code/k3',
            usage: {
              inputOther: 1000,
              output: 250,
              inputCacheRead: 12000,
              inputCacheCreation: 500
            },
            usageScope: 'turn',
            time: 1789648096740
          }),
          // No explicit model -> falls back to profile.bind modelAlias; usageScope "session" is also additive
          JSON.stringify({
            type: 'usage.record',
            usage: {
              inputOther: 400,
              output: 100,
              inputCacheRead: 3000,
              inputCacheCreation: 0,
              reasoning: 80
            },
            usageScope: 'session',
            time: 1789648099999
          })
        ].join('\n'),
        'utf8'
      )

      // Subagent wire.jsonl: agent-3 attributed with parentSessionId = baseSessionId
      fs.writeFileSync(
        path.join(subDir, 'wire.jsonl'),
        JSON.stringify({
          type: 'usage.record',
          agentId: 'agent-3',
          model: 'kimi-code/k3',
          usage: {
            inputOther: 1344,
            output: 359,
            inputCacheRead: 17664,
            inputCacheCreation: 0
          },
          usageScope: 'turn',
          time: 1789648098000
        }),
        'utf8'
      )

      // Legacy v1 session alongside v2
      const v1Sessions = path.join(tmpRoot, 'kimi-v1', 'sessions')
      const v1SessDir = path.join(v1Sessions, 'hash1', 'legacy-sess-1')
      fs.mkdirSync(v1SessDir, { recursive: true })
      fs.writeFileSync(
        path.join(v1SessDir, 'wire.jsonl'),
        JSON.stringify({
          timestamp: 1789648000,
          message: {
            type: 'StatusUpdate',
            payload: {
              message_id: 'v1-msg-1',
              token_usage: {
                input_other: 200,
                output: 50,
                input_cache_read: 800,
                input_cache_creation: 0
              }
            }
          }
        }),
        'utf8'
      )

      const sources = [
        mkSource('kimi', v1Sessions, { id: 'kimi:v1:0', label: 'Kimi CLI Sessions' }),
        mkSource('kimi', v2Sessions, { id: 'kimi:v2:1', label: 'Kimi Code Sessions' })
      ]

      const cold = await kimiAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources,
        cache: {}
      })

      assert.equal(cold.fileCount, 3)
      assert.equal(cold.records.length, 4)
      assert.equal(cold.sessionCount, 3) // legacy-sess-1, session_uuid-1234, session_uuid-1234:agent-3

      const mainRecs = cold.records.filter((r) => r.sessionId === 'session_uuid-1234')
      assert.equal(mainRecs.length, 2)
      assert.equal(mainRecs[0]!.parentSessionId, undefined)
      assert.equal(mainRecs[0]!.workspacePath, '/repos/kimi-v2-app')
      assert.equal(mainRecs[0]!.projectName, 'kimi-v2-app')
      assert.equal(mainRecs[0]!.model, 'kimi-code/k3')
      assert.equal(mainRecs[0]!.inputTokens, 1000)
      assert.equal(mainRecs[0]!.cacheReadTokens, 12000)
      assert.equal(mainRecs[0]!.cacheWriteTokens, 500)
      assert.equal(mainRecs[0]!.outputTokens, 250)

      assert.equal(mainRecs[1]!.model, 'kimi-code/k3.1-pro')
      assert.equal(mainRecs[1]!.inputTokens, 400)
      assert.equal(mainRecs[1]!.reasoningTokens, 80)

      const subRec = cold.records.find((r) => r.sessionId === 'session_uuid-1234:agent-3')!
      assert.ok(subRec)
      assert.equal(subRec.parentSessionId, 'session_uuid-1234')
      assert.equal(subRec.workspacePath, '/repos/kimi-v2-app')
      assert.equal(subRec.inputTokens, 1344)
      assert.equal(subRec.cacheReadTokens, 17664)
      assert.equal(subRec.outputTokens, 359)

      const v1Rec = cold.records.find((r) => r.sessionId === 'legacy-sess-1')!
      assert.ok(v1Rec)
      assert.equal(v1Rec.dedupKey, 'kimi:legacy-sess-1:v1-msg-1')

      // Updating state.json cwd invalidates cached v2 buckets
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          id: 'session_uuid-1234',
          version: 2,
          cwd: '/repos/kimi-v2-renamed'
        }),
        'utf8'
      )
      const future = new Date(Date.now() + 5000)
      fs.utimesSync(statePath, future, future)

      const invalidated = await kimiAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources,
        cache: cold.updatedCacheEntries
      })
      // v1 file served from cache; both v2 files re-parsed with new projectName
      assert.equal(invalidated.cachedBuckets.length, 1)
      assert.equal(invalidated.records.length, 3)
      assert.ok(invalidated.records.every((r) => r.projectName === 'kimi-v2-renamed'))
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('DeepSeek Harness decompresses .jsonl.zstd turn events and falls back to session_projcache without double-counting on cold and warm scans', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-dsh-'))
    try {
      const zstdSessDir = path.join(tmpRoot, 'sessions', 'repo-alpha', 'dsh-sess-1')
      const projCacheDir = path.join(tmpRoot, 'storages', 'session_projcache', 'sessions')
      fs.mkdirSync(zstdSessDir, { recursive: true })
      fs.mkdirSync(projCacheDir, { recursive: true })

      // Session 1: compressed .jsonl.zstd with DSH camelCase turn + OpenAI-style turn
      const zstdLines = [
        JSON.stringify({
          type: 'session',
          id: 'dsh-sess-1',
          cwd: '/repos/dsh-alpha',
          createdAt: 1798114203907,
          model: 'deepseek-v4-pro'
        }),
        JSON.stringify({
          type: 'turn_usage',
          id: 'turn-1',
          timestamp: 1798114210000,
          usage: {
            uncachedInputTokens: 1200,
            cacheReadTokens: 8000,
            cacheWriteTokens: 400,
            outputTokens: 350,
            reasoningTokens: 150
          }
        }),
        JSON.stringify({
          type: 'assistant',
          id: 'turn-2',
          timestamp: 1798114220000,
          model: 'deepseek-r1',
          usage: {
            prompt_tokens: 5000,
            completion_tokens: 600,
            prompt_tokens_details: { cached_tokens: 3500 },
            completion_tokens_details: { reasoning_tokens: 200 }
          }
        })
      ].join('\n')
      fs.writeFileSync(
        path.join(zstdSessDir, 'session.v4.jsonl.zstd'),
        zlib.zstdCompressSync(Buffer.from(zstdLines, 'utf8'))
      )

      // Matching projcache file for dsh-sess-1 -> MUST NOT double-count!
      fs.writeFileSync(
        path.join(projCacheDir, 'dsh-sess-1.json'),
        JSON.stringify({
          version: 7,
          record: {
            identity: { formatVersion: 4, createdAt: 1798114203907, cwd: '/repos/dsh-alpha' },
            rows: {
              tokenUsage: {
                ver: 2,
                seq: 4,
                val: {
                  totals: {
                    uncachedInputTokens: 2700,
                    outputTokens: 750,
                    cacheReadTokens: 11500,
                    cacheWriteTokens: 400
                  },
                  last: null
                }
              },
              workingDirectory: { val: '/repos/dsh-alpha' },
              modelSelection: { val: { pending: { model: 'deepseek-v4-pro' } } }
            }
          }
        }),
        'utf8'
      )

      // Session 2: projcache-only fallback with non-zero totals + subagent parent
      fs.writeFileSync(
        path.join(projCacheDir, 'dsh-sess-fallback.json'),
        JSON.stringify({
          version: 7,
          record: {
            identity: { formatVersion: 4, createdAt: 1798115000000, cwd: '/repos/fallback-cwd' },
            rows: {
              tokenUsage: {
                ver: 2,
                seq: 2,
                val: {
                  totals: {
                    uncachedInputTokens: 900,
                    outputTokens: 220,
                    cacheReadTokens: 4100,
                    cacheWriteTokens: 100
                  },
                  last: null
                }
              },
              workingDirectory: { val: '/repos/dsh-beta' },
              modelSelection: {
                val: {
                  lastUsed: { model: 'deepseek-v4' },
                  pending: { model: 'deepseek-v4-pro' }
                }
              },
              subagent: { val: { parentSessionId: 'dsh-parent-0' } }
            }
          }
        }),
        'utf8'
      )

      // Session 3: zero-token projcache -> MUST be skipped
      fs.writeFileSync(
        path.join(projCacheDir, 'dsh-sess-empty.json'),
        JSON.stringify({
          version: 7,
          record: {
            identity: { formatVersion: 4, createdAt: 1798116000000, cwd: '/repos/empty' },
            rows: {
              tokenUsage: {
                val: {
                  totals: {
                    uncachedInputTokens: 0,
                    outputTokens: 0,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0
                  }
                }
              }
            }
          }
        }),
        'utf8'
      )

      const sources = [mkSource('dsh', tmpRoot)]
      const cold = await dshAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources,
        cache: {}
      })

      assert.equal(cold.records.length, 3) // 2 turns from dsh-sess-1 + 1 summary from dsh-sess-fallback
      assert.equal(cold.sessionCount, 2)

      const t1 = cold.records.find((r) => r.dedupKey === 'dsh:dsh-sess-1:turn-1')!
      assert.equal(t1.model, 'deepseek-v4-pro')
      assert.equal(t1.projectName, 'dsh-alpha')
      assert.equal(t1.inputTokens, 1200)
      assert.equal(t1.cacheReadTokens, 8000)
      assert.equal(t1.cacheWriteTokens, 400)
      assert.equal(t1.outputTokens, 350)
      assert.equal(t1.reasoningTokens, 150)
      assert.equal(t1.granularity, 'turn')

      const t2 = cold.records.find((r) => r.dedupKey === 'dsh:dsh-sess-1:turn-2')!
      assert.equal(t2.model, 'deepseek-r1')
      assert.equal(t2.inputTokens, 1500) // 5000 - 3500
      assert.equal(t2.cacheReadTokens, 3500)
      assert.equal(t2.outputTokens, 400) // 600 - 200
      assert.equal(t2.reasoningTokens, 200)

      const fb = cold.records.find((r) => r.sessionId === 'dsh-sess-fallback')!
      assert.ok(fb)
      assert.equal(fb.model, 'deepseek-v4')
      assert.equal(fb.projectName, 'dsh-beta')
      assert.equal(fb.parentSessionId, 'dsh-parent-0')
      assert.equal(fb.granularity, 'summary')
      assert.equal(fb.inputTokens, 900)
      assert.equal(fb.cacheReadTokens, 4100)
      assert.equal(fb.cacheWriteTokens, 100)
      assert.equal(fb.outputTokens, 220)

      // Warm scan: zero fresh parses, identical buckets, zero double-counting of dsh-sess-1
      const warm = await dshAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources,
        cache: cold.updatedCacheEntries
      })
      assert.equal(warm.records.length, 0)
      assert.equal(warm.sessionCount, 2)
      const warmTotalTokens = warm.cachedBuckets.reduce(
        (sum, b) =>
          sum +
          b.inputTokens +
          b.cacheReadTokens +
          b.cacheWriteTokens +
          b.outputTokens +
          b.reasoningTokens,
        0
      )
      assert.equal(warmTotalTokens, 10100 + 5600 + 5320)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('Cline, Roo Code, and Kilo Code parse ui_messages.json, enrich from taskHistory.json, and distinguish Anthropic disjoint vs OpenAI inclusive tokens', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-cline-'))
    try {
      const clineRoot = path.join(tmpRoot, 'cline')
      const taskDir = path.join(clineRoot, 'tasks', 'task-101')
      const stateDir = path.join(clineRoot, 'state')
      fs.mkdirSync(taskDir, { recursive: true })
      fs.mkdirSync(stateDir, { recursive: true })

      const historyPath = path.join(stateDir, 'taskHistory.json')
      fs.writeFileSync(
        historyPath,
        JSON.stringify([
          {
            id: 'task-101',
            workspace: '/repos/cline-service',
            model: 'claude-sonnet-4',
            ts: 1798120000000
          }
        ]),
        'utf8'
      )

      fs.writeFileSync(
        path.join(taskDir, 'ui_messages.json'),
        JSON.stringify([
          // Non-api_req_started message -> ignored
          { ts: 1798120001000, say: 'text', text: 'Hello' },
          // Non-JSON text -> gracefully skipped
          { ts: 1798120002000, say: 'api_req_started', text: 'not json' },
          // Partial 0-token entry -> skipped
          {
            ts: 1798120003000,
            say: 'api_req_started',
            partial: true,
            text: JSON.stringify({ tokensIn: 0, tokensOut: 0, cacheReads: 0, cacheWrites: 0 })
          },
          // Anthropic disjoint convention (tokensIn=800, cacheReads=4000, cacheWrites=500, tokensOut=200) + fallback model from taskHistory
          {
            ts: 1798120004000,
            say: 'api_req_started',
            text: JSON.stringify({
              tokensIn: 800,
              tokensOut: 200,
              cacheReads: 4000,
              cacheWrites: 500
            })
          },
          // OpenAI explicit apiProtocol inclusive (tokensIn=5000 includes cacheReads=3000)
          {
            ts: 1798120005000,
            say: 'api_req_started',
            text: JSON.stringify({
              apiProtocol: 'openai',
              model: 'gpt-5',
              tokensIn: 5000,
              tokensOut: 400,
              cacheReads: 3000,
              cacheWrites: 0,
              reasoningTokens: 120
            })
          },
          // Heuristic OpenAI inclusive (tokensIn + tokensOut === totalTokens with cacheReads > 0)
          {
            ts: 1798120006000,
            say: 'api_req_started',
            text: JSON.stringify({
              modelId: 'o3-mini',
              tokensIn: 2000,
              tokensOut: 300,
              cacheReads: 1200,
              totalTokens: 2300
            })
          }
        ]),
        'utf8'
      )

      const clineRes = await clineAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('cline', clineRoot)],
        cache: {}
      })

      assert.equal(clineRes.records.length, 3)
      assert.equal(clineRes.sessionCount, 1)

      const r1 = clineRes.records[0]!
      assert.equal(r1.provider, 'cline')
      assert.equal(r1.model, 'claude-sonnet-4')
      assert.equal(r1.projectName, 'cline-service')
      assert.equal(r1.inputTokens, 800)
      assert.equal(r1.cacheReadTokens, 4000)
      assert.equal(r1.cacheWriteTokens, 500)
      assert.equal(r1.outputTokens, 200)
      assert.equal(r1.dedupKey, 'cline:task-101:1798120004000')

      const r2 = clineRes.records[1]!
      assert.equal(r2.model, 'gpt-5')
      assert.equal(r2.inputTokens, 2000) // 5000 - 3000
      assert.equal(r2.cacheReadTokens, 3000)
      assert.equal(r2.outputTokens, 400)
      assert.equal(r2.reasoningTokens, 120)

      const r3 = clineRes.records[2]!
      assert.equal(r3.model, 'o3-mini')
      assert.equal(r3.inputTokens, 800) // 2000 - 1200
      assert.equal(r3.cacheReadTokens, 1200)
      assert.equal(r3.outputTokens, 300)

      // Roo Code and Kilo Code share the same factory with distinct provider IDs
      const rooTaskDir = path.join(tmpRoot, 'roocode', 'tasks', 'roo-t1')
      const kiloTaskDir = path.join(tmpRoot, 'kilocode', 'tasks', 'kilo-t1')
      fs.mkdirSync(rooTaskDir, { recursive: true })
      fs.mkdirSync(kiloTaskDir, { recursive: true })
      const sampleMsgs = JSON.stringify([
        {
          ts: 1798120010000,
          say: 'api_req_started',
          text: JSON.stringify({ model: 'claude-opus-4', tokensIn: 500, tokensOut: 150, cacheReads: 1000 })
        }
      ])
      fs.writeFileSync(path.join(rooTaskDir, 'ui_messages.json'), sampleMsgs, 'utf8')
      fs.writeFileSync(path.join(kiloTaskDir, 'ui_messages.json'), sampleMsgs, 'utf8')

      const rooRes = await roocodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('roocode', path.join(tmpRoot, 'roocode'))],
        cache: {}
      })
      const kiloRes = await kilocodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('kilocode', path.join(tmpRoot, 'kilocode'))],
        cache: {}
      })
      assert.equal(rooRes.records.length, 1)
      assert.equal(rooRes.records[0]!.provider, 'roocode')
      assert.equal(rooRes.records[0]!.dedupKey, 'roocode:roo-t1:1798120010000')
      assert.equal(kiloRes.records.length, 1)
      assert.equal(kiloRes.records[0]!.provider, 'kilocode')
      assert.equal(kiloRes.records[0]!.dedupKey, 'kilocode:kilo-t1:1798120010000')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('Pi / Oh-My-Pi adapter tracks session header, model_change, branched tree assistant usage in short and camelCase forms', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-pi-'))
    try {
      const piDir = path.join(tmpRoot, 'pi-sessions', 'project-x')
      fs.mkdirSync(piDir, { recursive: true })
      const sessFile = path.join(piDir, 'sess-pi-1.jsonl')

      fs.writeFileSync(
        sessFile,
        [
          JSON.stringify({
            type: 'session',
            id: 'pi-sess-abc',
            cwd: '/repos/pi-workspace',
            parentSession: 'pi-parent-0'
          }),
          JSON.stringify({ type: 'model_change', modelId: 'claude-sonnet-4' }),
          // User message -> ignored
          JSON.stringify({
            type: 'message',
            id: 'node-user-1',
            message: { role: 'user', content: 'hi' }
          }),
          // Branch A assistant turn (short keys, disjoint)
          JSON.stringify({
            type: 'message',
            id: 'node-a1',
            timestamp: '2026-12-22T10:00:00.000Z',
            message: {
              role: 'assistant',
              usage: {
                input: 1200,
                output: 300,
                cacheRead: 6000,
                cacheWrite: 400,
                reasoning: 90
              }
            }
          }),
          // Model switch + abandoned/branched turn (camelCase keys, STILL billed & counted!)
          JSON.stringify({ type: 'model_change', model: 'kimi-code/k3.1-pro' }),
          JSON.stringify({
            type: 'message',
            id: 'node-branch-b1',
            parentId: 'node-user-1',
            timestamp: '2026-12-22T10:02:00.000Z',
            message: {
              role: 'assistant',
              usage: {
                inputTokens: 900,
                outputTokens: 210,
                cacheReadTokens: 4500,
                cacheWriteTokens: 0,
                reasoningTokens: 40
              }
            }
          }),
          // Explicit totalTokens === inputTokens + outputTokens inclusive case
          JSON.stringify({
            type: 'message',
            id: 'node-b2',
            timestamp: '2026-12-22T10:03:00.000Z',
            message: {
              role: 'assistant',
              model: 'gpt-5',
              usage: {
                inputTokens: 3000,
                outputTokens: 250,
                cacheReadTokens: 2000,
                totalTokens: 3250
              }
            }
          })
        ].join('\n'),
        'utf8'
      )

      const sources = [mkSource('pi', path.join(tmpRoot, 'pi-sessions'))]
      const cold = await piAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources,
        cache: {}
      })

      assert.equal(cold.fileCount, 1)
      assert.equal(cold.sessionCount, 1)
      assert.equal(cold.records.length, 3)

      const r1 = cold.records[0]!
      assert.equal(r1.sessionId, 'pi-sess-abc')
      assert.equal(r1.parentSessionId, 'pi-parent-0')
      assert.equal(r1.projectName, 'pi-workspace')
      assert.equal(r1.model, 'claude-sonnet-4')
      assert.equal(r1.inputTokens, 1200)
      assert.equal(r1.cacheReadTokens, 6000)
      assert.equal(r1.cacheWriteTokens, 400)
      assert.equal(r1.outputTokens, 300)
      assert.equal(r1.reasoningTokens, 90)
      assert.equal(r1.dedupKey, 'pi:pi-sess-abc:node-a1')

      const r2 = cold.records[1]!
      assert.equal(r2.model, 'kimi-code/k3.1-pro')
      assert.equal(r2.inputTokens, 900)
      assert.equal(r2.cacheReadTokens, 4500)
      assert.equal(r2.outputTokens, 210)
      assert.equal(r2.reasoningTokens, 40)

      const r3 = cold.records[2]!
      assert.equal(r3.model, 'gpt-5')
      assert.equal(r3.inputTokens, 1000) // 3000 - 2000
      assert.equal(r3.cacheReadTokens, 2000)
      assert.equal(r3.outputTokens, 250)

      // Warm scan hits cache
      const warm = await piAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources,
        cache: cold.updatedCacheEntries
      })
      assert.equal(warm.records.length, 0)
      assert.equal(warm.cachedBuckets.length, 3)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('path discovery (Windows/macOS/WSL), pricing resolution, aliases, and end-to-end runLocalScan cover all Batch 2 harnesses', async () => {
    // 1. Windows + WSL path discovery
    const winExisting = new Set([
      'C:\\Users\\alice\\.kimi\\sessions',
      'C:\\Users\\alice\\.kimi-code\\sessions',
      'D:\\custom-dsh',
      'C:\\Users\\alice\\AppData\\Roaming\\Code\\User\\globalStorage\\saoudrizwan.claude-dev',
      'C:\\Users\\alice\\AppData\\Roaming\\Code\\User\\globalStorage\\cline.cline',
      'C:\\Users\\alice\\AppData\\Roaming\\Cursor\\User\\globalStorage\\rooveterinaryinc.roo-cline',
      'C:\\Users\\alice\\AppData\\Roaming\\Windsurf\\User\\globalStorage\\kilocode.kilo-code',
      'C:\\Users\\alice\\.pi\\agent\\sessions',
      'C:\\Users\\alice\\.omp\\agent\\sessions',
      '\\\\wsl.localhost\\Ubuntu',
      '\\\\wsl.localhost\\Ubuntu\\home',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.kimi-code\\sessions',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.dsh',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.vscode-server\\data\\User\\globalStorage\\saoudrizwan.claude-dev',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.config\\Code\\User\\globalStorage\\rooveterinaryinc.roo-cline',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.vscode-server\\data\\User\\globalStorage\\kilocode.kilo-code',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.pi\\agent\\sessions',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.omp\\agent\\sessions'
    ])
    const winPaths = discoverLocalPaths({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        DSH_HOME: 'D:\\custom-dsh'
      },
      enableWsl: true,
      existsSync: (p) => winExisting.has(p),
      isDirectory: (p) => winExisting.has(p),
      readdirSync: (p) => (p === '\\\\wsl.localhost\\Ubuntu\\home' ? ['alice'] : []),
      listWslDistros: () => ['Ubuntu']
    })

    assert.ok(winPaths.some((p) => p.provider === 'kimi' && p.path === 'C:\\Users\\alice\\.kimi-code\\sessions'))
    assert.ok(winPaths.some((p) => p.provider === 'dsh' && p.path === 'D:\\custom-dsh'))
    assert.ok(winPaths.some((p) => p.provider === 'cline' && p.path.endsWith('saoudrizwan.claude-dev') && p.env === 'native'))
    assert.ok(winPaths.some((p) => p.provider === 'cline' && p.path.endsWith('cline.cline') && p.env === 'native'))
    assert.ok(winPaths.some((p) => p.provider === 'roocode' && p.path.includes('Cursor') && p.exists))
    assert.ok(winPaths.some((p) => p.provider === 'kilocode' && p.path.includes('Windsurf') && p.exists))
    // Non-existent secondary editors are NOT pushed as noise
    assert.equal(winPaths.some((p) => p.provider === 'cline' && p.path.includes('VSCodium')), false)
    assert.ok(winPaths.some((p) => p.provider === 'pi' && p.path === 'C:\\Users\\alice\\.pi\\agent\\sessions'))
    assert.ok(winPaths.some((p) => p.provider === 'pi' && p.path === 'C:\\Users\\alice\\.omp\\agent\\sessions'))

    // WSL paths discovered cleanly
    assert.ok(winPaths.some((p) => p.provider === 'kimi' && p.env === 'wsl:Ubuntu' && p.path.includes('.kimi-code')))
    assert.ok(winPaths.some((p) => p.provider === 'dsh' && p.env === 'wsl:Ubuntu'))
    assert.ok(winPaths.some((p) => p.provider === 'cline' && p.env === 'wsl:Ubuntu' && p.path.includes('.vscode-server')))
    assert.ok(winPaths.some((p) => p.provider === 'roocode' && p.env === 'wsl:Ubuntu' && p.path.includes('.config')))
    assert.ok(winPaths.some((p) => p.provider === 'kilocode' && p.env === 'wsl:Ubuntu' && p.path.includes('.vscode-server')))
    assert.ok(winPaths.some((p) => p.provider === 'pi' && p.env === 'wsl:Ubuntu' && p.path.includes('.omp')))

    // 2. macOS path discovery with custom PI_CODING_AGENT_SESSION_DIR and no ~/.kimi-code
    const macExisting = new Set([
      '/Users/kai/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev',
      '/Users/kai/Library/Application Support/Antigravity/User/globalStorage/kilocode.kilo-code',
      '/Users/kai/custom-pi-sessions'
    ])
    const macPaths = discoverLocalPaths({
      platform: 'darwin',
      homeDir: '/Users/kai',
      env: { PI_CODING_AGENT_SESSION_DIR: '~/custom-pi-sessions' },
      enableWsl: false,
      existsSync: (p) => macExisting.has(p),
      isDirectory: () => false,
      readdirSync: () => []
    })
    assert.equal(macPaths.some((p) => p.provider === 'kimi' && p.path.includes('.kimi-code')), false)
    assert.ok(
      macPaths.some(
        (p) =>
          p.provider === 'cline' &&
          p.path === '/Users/kai/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev'
      )
    )
    assert.ok(
      macPaths.some(
        (p) =>
          p.provider === 'kilocode' &&
          p.path === '/Users/kai/Library/Application Support/Antigravity/User/globalStorage/kilocode.kilo-code'
      )
    )
    assert.ok(macPaths.some((p) => p.provider === 'pi' && p.path === '/Users/kai/custom-pi-sessions'))
    assert.equal(macPaths.some((p) => p.provider === 'pi' && p.path.includes('.omp')), false)

    // 3. Pricing resolution for Kimi Code v2/v3 and Zhipu GLM flash variants
    const pricing = cloneDefaultPricing()
    assert.equal(resolveModelPricing('kimi-code/k3.1-pro', pricing).inputPer1M, pricing['kimi-k3']!.inputPer1M)
    assert.equal(resolveModelPricing('kimi-code/k3', pricing).inputPer1M, pricing['kimi-k3']!.inputPer1M)
    assert.equal(resolveModelPricing('k3-preview', pricing).inputPer1M, pricing['kimi-k3']!.inputPer1M)
    assert.equal(resolveModelPricing('kimi-k2.5', pricing).inputPer1M, pricing['kimi-k2.5']!.inputPer1M)
    assert.equal(
      resolveModelPricing('Zhipu AI Coding Plan/glm-5.3-flash', pricing).inputPer1M,
      pricing['glm-5']!.inputPer1M
    )
    assert.equal(
      resolveModelPricing('Zhipu AI Coding Plan/glm-6-flash', pricing).inputPer1M,
      pricing['glm-5']!.inputPer1M
    )

    // 4. Agent aliases map cleanly to Batch 2 local providers
    assert.equal(AGENT_TO_LOCAL_PROVIDER['kimi-code'], 'kimi')
    assert.equal(AGENT_TO_LOCAL_PROVIDER.dsh, 'dsh')
    assert.equal(AGENT_TO_LOCAL_PROVIDER['deepseek-harness'], 'dsh')
    assert.equal(AGENT_TO_LOCAL_PROVIDER.cline, 'cline')
    assert.equal(AGENT_TO_LOCAL_PROVIDER['roo-code'], 'roocode')
    assert.equal(AGENT_TO_LOCAL_PROVIDER.kilo, 'kilocode')
    assert.equal(AGENT_TO_LOCAL_PROVIDER['oh-my-pi'], 'pi')

    // 5. End-to-end runLocalScan produces strict JSON across all registered providers
    const settings: PluginSettingsState = {
      machineAlias: 'Batch2 Rig',
      enableAntigravity: false,
      enableCodex: false,
      enableKimi: false,
      enableClaude: false,
      disabledProviders: LOCAL_PROVIDER_IDS.filter(
        (id) => id !== 'dsh' && id !== 'cline' && id !== 'roocode' && id !== 'kilocode' && id !== 'pi'
      ),
      enableWslScan: false,
      showCostEstimates: false,
      showCostInStatusBar: false,
      refreshIntervalSec: 120,
      customPaths: [],
      peerServerEnabled: false,
      peerServerHost: '127.0.0.1',
      peerServerPort: 17831,
      remotePeers: []
    }
    const scanOut = await runLocalScan({
      machineId: 'm-batch2',
      platform: process.platform,
      settings,
      cache: {},
      discoveredPaths: []
    })
    assertStrictJson(scanOut, 'batch2.runLocalScan')
    assert.equal(scanOut.sources.length, LOCAL_PROVIDER_IDS.length + 1)
  })

  test('review regression checks: Cline task_metadata.json model_usage, official env overrides, and per-env MiniMax OpenCode dedup', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-review-reg-'))
    try {
      // 1. Cline task_metadata.json supplies model when ui_messages.json & taskHistory.json omit it
      const clineRoot = path.join(tmpRoot, 'cline')
      const taskDir = path.join(clineRoot, 'tasks', 'task-meta-1')
      fs.mkdirSync(taskDir, { recursive: true })
      fs.writeFileSync(
        path.join(taskDir, 'task_metadata.json'),
        JSON.stringify({
          model_usage: [
            { ts: 1798120000000, model_id: 'claude-sonnet-4', model_provider_id: 'anthropic' },
            { ts: 1798120050000, model_id: 'claude-opus-4', model_provider_id: 'anthropic' }
          ]
        }),
        'utf8'
      )
      fs.writeFileSync(
        path.join(taskDir, 'ui_messages.json'),
        JSON.stringify([
          {
            ts: 1798120010000,
            say: 'api_req_started',
            text: JSON.stringify({ tokensIn: 400, tokensOut: 100, cacheReads: 1200 })
          },
          {
            ts: 1798120060000,
            say: 'api_req_started',
            text: JSON.stringify({ tokensIn: 600, tokensOut: 200, cacheReads: 2000 })
          }
        ]),
        'utf8'
      )

      const clineRes = await clineAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('cline', clineRoot)],
        cache: {}
      })
      assert.equal(clineRes.records.length, 2)
      assert.equal(clineRes.records[0]!.model, 'claude-sonnet-4')
      assert.equal(clineRes.records[1]!.model, 'claude-opus-4')

      // 2. Official env var overrides: GEMINI_CLI_HOME (.gemini/tmp), KIMI_SHARE_DIR, KIMI_CODE_HOME, PI_CODING_AGENT_DIR, CLINE_DIR
      const envExisting = new Set([
        '/custom/gemini-home/.gemini/tmp',
        '/custom/kimi-share/sessions',
        '/custom/kimi-code/sessions',
        '/custom/pi-agent/sessions',
        '/custom/cline-cli/data/tasks'
      ])
      const envPaths = discoverLocalPaths({
        platform: 'linux',
        homeDir: '/home/dev',
        env: {
          GEMINI_CLI_HOME: '/custom/gemini-home',
          KIMI_SHARE_DIR: '/custom/kimi-share',
          KIMI_CODE_HOME: '/custom/kimi-code',
          PI_CODING_AGENT_DIR: '/custom/pi-agent',
          CLINE_DIR: '/custom/cline-cli'
        },
        enableWsl: false,
        existsSync: (p) => envExisting.has(p),
        readdirSync: () => [],
        isDirectory: () => false
      })
      assert.ok(
        envPaths.some((p) => p.provider === 'gemini' && p.path === '/custom/gemini-home/.gemini/tmp' && p.exists)
      )
      assert.ok(
        envPaths.some((p) => p.provider === 'kimi' && p.path === '/custom/kimi-share/sessions' && p.exists)
      )
      assert.ok(
        envPaths.some((p) => p.provider === 'kimi' && p.path === '/custom/kimi-code/sessions' && p.exists)
      )
      assert.ok(
        envPaths.some((p) => p.provider === 'pi' && p.path === '/custom/pi-agent/sessions' && p.exists)
      )
      assert.ok(
        envPaths.some((p) => p.provider === 'cline' && p.path === '/custom/cline-cli/data' && p.exists)
      )

      // 3. MiniMax per-env activeOpenCodeEnvs: native OpenCode active does NOT suppress wsl:Ubuntu MiniMax
      const { DatabaseSync } = await import('node:sqlite')
      const { minimaxAdapter } = await import('../adapters/minimax.ts')
      const wslMmDir = path.join(tmpRoot, 'wsl-minimax')
      fs.mkdirSync(wslMmDir, { recursive: true })
      const db = new DatabaseSync(path.join(wslMmDir, 'sqlite.db'))
      db.exec(
        'CREATE TABLE token_usage (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, framework_type TEXT, model TEXT, ts INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER);'
      )
      db.prepare('INSERT INTO token_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1,
        'mm-wsl-1',
        'msg-wsl-1',
        'opencode',
        'minimax-m2.7',
        1798120000000,
        100,
        50,
        0,
        200,
        0
      )
      db.close()

      const wslRes = await minimaxAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [
          {
            ...mkSource('minimax', wslMmDir),
            env: 'wsl:Ubuntu'
          }
        ],
        cache: {},
        hasActiveOpenCodeDb: true,
        activeOpenCodeEnvs: new Set(['native'])
      })
      assert.equal(wslRes.records.length, 1)
      assert.equal(wslRes.records[0]!.env, 'wsl:Ubuntu')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
