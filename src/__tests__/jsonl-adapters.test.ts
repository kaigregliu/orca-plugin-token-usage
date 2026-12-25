import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { claudeAdapter } from '../adapters/claude.ts'
import { codexAdapter } from '../adapters/codex.ts'
import { kimiAdapter } from '../adapters/kimi.ts'

describe('JSONL adapters (Codex, Kimi CLI, Claude Code)', () => {
  test('Codex adapter accumulates last_token_usage deltas without double-counting totals or duplicate snapshots', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-codex-'))
    try {
      const subDir = path.join(tmpDir, '2026', '12', '20')
      fs.mkdirSync(subDir, { recursive: true })
      const file = path.join(subDir, 'rollout-2026-12-20.jsonl')

      const lines = [
        JSON.stringify({
          timestamp: '2026-12-20T08:00:00.000Z',
          type: 'session_meta',
          payload: { id: 'codex-sess-1', cwd: '/repo/demo', git: { branch: 'feat/tokens' } }
        }),
        JSON.stringify({
          timestamp: '2026-12-20T08:00:01.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra', cwd: '/repo/demo' }
        }),
        // Turn 1: input_tokens (10000) includes cached (6000); output_tokens (300) includes reasoning (100)
        JSON.stringify({
          timestamp: '2026-12-20T08:00:05.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 6000,
                cache_write_input_tokens: 0,
                output_tokens: 300,
                reasoning_output_tokens: 100,
                total_tokens: 10300
              },
              total_token_usage: {
                input_tokens: 10000,
                output_tokens: 300,
                total_tokens: 10300
              }
            }
          }
        }),
        // Duplicate snapshot re-emit with identical total_token_usage: MUST be skipped!
        JSON.stringify({
          timestamp: '2026-12-20T08:00:06.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 6000,
                cache_write_input_tokens: 0,
                output_tokens: 300,
                reasoning_output_tokens: 100,
                total_tokens: 10300
              },
              total_token_usage: {
                input_tokens: 10000,
                output_tokens: 300,
                total_tokens: 10300
              }
            }
          }
        }),
        // Turn 2: cumulative total rises to 25700, delta is 15000 in (12000 cached), 400 out (50 reasoning)
        JSON.stringify({
          timestamp: '2026-12-20T08:01:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 15000,
                cached_input_tokens: 12000,
                cache_write_input_tokens: 0,
                output_tokens: 400,
                reasoning_output_tokens: 50,
                total_tokens: 15400
              },
              total_token_usage: {
                input_tokens: 25000,
                output_tokens: 700,
                total_tokens: 25700
              }
            }
          }
        })
      ]
      fs.writeFileSync(file, lines.join('\n'), 'utf8')

      const res = await codexAdapter.scan({
        machineId: 'm1',
        platform: 'darwin',
        sources: [
          {
            id: 'codex:native:0',
            provider: 'codex',
            path: tmpDir,
            label: 'Codex',
            origin: 'external',
            env: 'native',
            custom: false,
            exists: true
          }
        ],
        cache: {}
      })

      assert.equal(res.records.length, 2)
      assert.equal(res.sessionCount, 1)

      const r1 = res.records[0]!
      assert.equal(r1.model, 'gpt-6.3-astra')
      assert.equal(r1.branch, 'feat/tokens')
      assert.equal(r1.projectName, 'demo')
      assert.equal(r1.inputTokens, 4000)
      assert.equal(r1.cacheReadTokens, 6000)
      assert.equal(r1.outputTokens, 200)
      assert.equal(r1.reasoningTokens, 100)
      assert.equal(r1.dedupKey, 'codex:rollout-2026-12-20:1')

      const r2 = res.records[1]!
      assert.equal(r2.inputTokens, 3000)
      assert.equal(r2.cacheReadTokens, 12000)
      assert.equal(r2.outputTokens, 350)
      assert.equal(r2.reasoningTokens, 50)
      assert.equal(r2.dedupKey, 'codex:rollout-2026-12-20:2')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('Kimi CLI adapter deduplicates by message_id and resolves kimi.json workspace & config.toml model', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-kimi-'))
    try {
      const workPath = '/Users/dev/kimi-project'
      const wsHash = crypto.createHash('md5').update(workPath, 'utf8').digest('hex')
      const sessionsDir = path.join(tmpRoot, 'sessions')
      const sessionDir = path.join(sessionsDir, wsHash, 'sess-kimi-1')
      fs.mkdirSync(sessionDir, { recursive: true })

      fs.writeFileSync(
        path.join(tmpRoot, 'kimi.json'),
        JSON.stringify({ work_dirs: [{ path: workPath }] }),
        'utf8'
      )
      fs.writeFileSync(
        path.join(tmpRoot, 'config.toml'),
        'default_model = "kimi-code/kimi-for-coding"\n',
        'utf8'
      )

      const wireLines = [
        JSON.stringify({
          timestamp: 1797760800.5,
          message: {
            type: 'StatusUpdate',
            payload: {
              message_id: 'chatcmpl-dup-1',
              token_usage: {
                input_other: 1500,
                output: 200,
                input_cache_read: 9000,
                input_cache_creation: 100
              }
            }
          }
        }),
        // Duplicate message_id should replace/deduplicate rather than double count
        JSON.stringify({
          timestamp: 1797760801.0,
          message: {
            type: 'StatusUpdate',
            payload: {
              message_id: 'chatcmpl-dup-1',
              token_usage: {
                input_other: 1500,
                output: 250,
                input_cache_read: 9000,
                input_cache_creation: 100
              }
            }
          }
        }),
        JSON.stringify({
          timestamp: 1797760810.0,
          message: {
            type: 'StatusUpdate',
            payload: {
              message_id: 'chatcmpl-2',
              token_usage: {
                input_other: 800,
                output: 120,
                input_cache_read: 10500,
                input_cache_creation: 0
              }
            }
          }
        })
      ]
      fs.writeFileSync(path.join(sessionDir, 'wire.jsonl'), wireLines.join('\n'), 'utf8')

      const res = await kimiAdapter.scan({
        machineId: 'm1',
        platform: 'win32',
        sources: [
          {
            id: 'kimi:native:0',
            provider: 'kimi',
            path: sessionsDir,
            label: 'Kimi CLI',
            origin: 'external',
            env: 'native',
            custom: false,
            exists: true
          }
        ],
        cache: {}
      })

      assert.equal(res.records.length, 2)
      const first = res.records.find((r) => r.dedupKey === 'kimi:sess-kimi-1:chatcmpl-dup-1')!
      assert.ok(first)
      assert.equal(first.outputTokens, 250)
      assert.equal(first.inputTokens, 1500)
      assert.equal(first.cacheReadTokens, 9000)
      assert.equal(first.cacheWriteTokens, 100)
      assert.equal(first.model, 'kimi-for-coding')
      assert.equal(first.projectName, 'kimi-project')
      assert.equal(first.timestampMs, 1797760801000)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('Claude Code adapter deduplicates streaming chunks by message.id and marks sidechains as subagents', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-claude-'))
    try {
      const projDir = path.join(tmpDir, 'proj-a')
      fs.mkdirSync(projDir, { recursive: true })
      const file = path.join(projDir, 'sess-claude-1.jsonl')

      const lines = [
        // Partial streaming chunk for msg_1
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-claude-1',
          cwd: '/repos/web-app',
          gitBranch: 'main',
          isSidechain: false,
          timestamp: '2026-12-20T09:00:00.000Z',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4-20260514',
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 1200,
              output_tokens: 40
            }
          }
        }),
        // Final settled chunk for msg_1 with higher output_tokens + thinking_tokens
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-claude-1',
          cwd: '/repos/web-app',
          gitBranch: 'main',
          isSidechain: false,
          timestamp: '2026-12-20T09:00:04.000Z',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4-20260514',
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 1200,
              output_tokens: 340,
              output_tokens_details: { thinking_tokens: 140 }
            }
          }
        }),
        // Sidechain subagent message
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-claude-1',
          parentUuid: 'parent-uuid-9',
          cwd: '/repos/web-app',
          gitBranch: 'main',
          isSidechain: true,
          timestamp: '2026-12-20T09:01:00.000Z',
          message: {
            id: 'msg_2',
            model: 'claude-haiku-4',
            usage: {
              input_tokens: 50,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 0,
              output_tokens: 80
            }
          }
        })
      ]
      fs.writeFileSync(file, lines.join('\n'), 'utf8')

      const res = await claudeAdapter.scan({
        machineId: 'm1',
        platform: 'darwin',
        sources: [
          {
            id: 'claude:native:0',
            provider: 'claude',
            path: tmpDir,
            label: 'Claude Code',
            origin: 'external',
            env: 'native',
            custom: false,
            exists: true
          }
        ],
        cache: {}
      })

      assert.equal(res.records.length, 2)
      const mainMsg = res.records.find((r) => r.dedupKey === 'claude:sess-claude-1:msg_1')!
      assert.equal(mainMsg.inputTokens, 100)
      assert.equal(mainMsg.cacheReadTokens, 5000)
      assert.equal(mainMsg.cacheWriteTokens, 1200)
      assert.equal(mainMsg.outputTokens, 200)
      assert.equal(mainMsg.reasoningTokens, 140)
      assert.equal(mainMsg.parentSessionId, undefined)

      const subMsg = res.records.find((r) => r.dedupKey === 'claude:sess-claude-1:msg_2')!
      assert.equal(subMsg.parentSessionId, 'parent-uuid-9')
      assert.equal(subMsg.outputTokens, 80)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('Codex adapter captures subagent parentSessionId, ignores forked second session_meta, and respects last_usage_includes_reasoning=false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-codex-sub-'))
    try {
      const file = path.join(tmpDir, 'rollout-sub-1.jsonl')
      const lines = [
        // Line 0: subagent's own session_meta with parent_thread_id
        JSON.stringify({
          timestamp: '2026-12-20T08:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: 'sub-thread-111',
            cwd: '/repo/demo',
            source: { subagent: { thread_spawn: { parent_thread_id: 'parent-thread-999' } } }
          }
        }),
        // Line 1: forked parent context session_meta — MUST NOT overwrite sessionId or parentSessionId
        JSON.stringify({
          timestamp: '2026-12-20T07:55:00.000Z',
          type: 'session_meta',
          payload: {
            id: 'parent-thread-999',
            cwd: '/repo/other'
          }
        }),
        // Token event where reasoning is NOT included in output_tokens
        JSON.stringify({
          timestamp: '2026-12-20T08:00:10.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_usage_includes_reasoning: false,
              last_token_usage: {
                input_tokens: 5000,
                cached_input_tokens: 3000,
                output_tokens: 400,
                reasoning_output_tokens: 150,
                total_tokens: 5550
              },
              total_token_usage: { input_tokens: 5000, output_tokens: 400, total_tokens: 5550 }
            }
          }
        })
      ]
      fs.writeFileSync(file, lines.join('\n'), 'utf8')

      const res = await codexAdapter.scan({
        machineId: 'm1',
        platform: 'win32',
        sources: [
          {
            id: 'codex:0',
            provider: 'codex',
            path: tmpDir,
            label: 'Codex',
            origin: 'external',
            env: 'native',
            custom: false,
            exists: true
          }
        ],
        cache: {}
      })

      assert.equal(res.records.length, 1)
      assert.equal(res.records[0]!.sessionId, 'sub-thread-111')
      assert.equal(res.records[0]!.parentSessionId, 'parent-thread-999')
      assert.equal(res.records[0]!.outputTokens, 400)
      assert.equal(res.records[0]!.reasoningTokens, 150)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('deduplicates overlapping default and custom roots for Codex, Kimi, and Claude on cold and warm scans', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-overlap-'))
    try {
      // Codex nested directory overlapping custom subfolder
      const codexSub = path.join(tmpRoot, 'codex', '2026')
      fs.mkdirSync(codexSub, { recursive: true })
      fs.writeFileSync(
        path.join(codexSub, 'rollout-1.jsonl'),
        JSON.stringify({
          timestamp: '2026-12-20T08:00:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 },
              total_token_usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 }
            }
          }
        }),
        'utf8'
      )

      const codexSources = [
        { id: 'c1', provider: 'codex' as const, path: path.join(tmpRoot, 'codex'), label: 'Default', origin: 'external' as const, env: 'native', custom: false, exists: true },
        { id: 'c2', provider: 'codex' as const, path: codexSub, label: 'Custom', origin: 'external' as const, env: 'native', custom: true, exists: true }
      ]
      const cCold = await codexAdapter.scan({ machineId: 'm1', platform: process.platform, sources: codexSources, cache: {} })
      assert.equal(cCold.fileCount, 1)
      assert.equal(cCold.records.length, 1)
      const cWarm = await codexAdapter.scan({ machineId: 'm1', platform: process.platform, sources: codexSources, cache: cCold.updatedCacheEntries })
      assert.equal(cWarm.cachedBuckets.length, 1)

      // Claude overlapping roots
      const claudeSub = path.join(tmpRoot, 'claude', 'proj')
      fs.mkdirSync(claudeSub, { recursive: true })
      fs.writeFileSync(
        path.join(claudeSub, 's1.jsonl'),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'cl-1',
          timestamp: '2026-12-20T08:00:00.000Z',
          message: { id: 'm1', model: 'claude-sonnet-4', usage: { input_tokens: 500, output_tokens: 100 } }
        }),
        'utf8'
      )
      const claudeSources = [
        { id: 'cl1', provider: 'claude' as const, path: path.join(tmpRoot, 'claude'), label: 'Default', origin: 'external' as const, env: 'native', custom: false, exists: true },
        { id: 'cl2', provider: 'claude' as const, path: claudeSub, label: 'Custom', origin: 'external' as const, env: 'native', custom: true, exists: true }
      ]
      const clCold = await claudeAdapter.scan({ machineId: 'm1', platform: process.platform, sources: claudeSources, cache: {} })
      assert.equal(clCold.fileCount, 1)
      const clWarm = await claudeAdapter.scan({ machineId: 'm1', platform: process.platform, sources: claudeSources, cache: clCold.updatedCacheEntries })
      assert.equal(clWarm.cachedBuckets.length, 1)

      // Kimi overlapping roots + config.toml cache invalidation
      const kimiRoot = path.join(tmpRoot, 'kimi')
      const kimiSessDir = path.join(kimiRoot, 'sessions', 'hash1', 'ksess1')
      fs.mkdirSync(kimiSessDir, { recursive: true })
      fs.writeFileSync(path.join(kimiRoot, 'config.toml'), 'default_model = "kimi-for-coding"\n', 'utf8')
      fs.writeFileSync(
        path.join(kimiSessDir, 'wire.jsonl'),
        JSON.stringify({
          timestamp: 1797760800,
          message: { type: 'StatusUpdate', payload: { message_id: 'km1', token_usage: { input_other: 300, output: 50 } } }
        }),
        'utf8'
      )
      const kimiSources = [
        { id: 'k1', provider: 'kimi' as const, path: path.join(kimiRoot, 'sessions'), label: 'Default', origin: 'external' as const, env: 'native', custom: false, exists: true },
        { id: 'k2', provider: 'kimi' as const, path: kimiSessDir, label: 'Custom', origin: 'external' as const, env: 'native', custom: true, exists: true }
      ]
      const kCold = await kimiAdapter.scan({ machineId: 'm1', platform: process.platform, sources: kimiSources, cache: {} })
      assert.equal(kCold.fileCount, 1)
      assert.equal(kCold.records[0]!.model, 'kimi-for-coding')

      // Updating config.toml must invalidate the cached Kimi bucket
      fs.writeFileSync(path.join(kimiRoot, 'config.toml'), 'default_model = "kimi-code/kimi-k2-turbo"\n', 'utf8')
      const future = new Date(Date.now() + 5000)
      fs.utimesSync(path.join(kimiRoot, 'config.toml'), future, future)
      const kInvalidated = await kimiAdapter.scan({ machineId: 'm1', platform: process.platform, sources: [kimiSources[0]!], cache: kCold.updatedCacheEntries })
      assert.equal(kInvalidated.records.length, 1)
      assert.equal(kInvalidated.records[0]!.model, 'kimi-k2-turbo')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
