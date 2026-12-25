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
})
