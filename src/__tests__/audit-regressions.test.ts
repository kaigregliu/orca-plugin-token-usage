import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { enrichBucketsWithOrca } from '../adapters/orca-fallback.ts'
import { assertStrictJson, toStrictJson } from '../json.ts'
import { discoverLocalPaths } from '../paths.ts'
import {
  isValidHttpBaseUrl,
  parseOrcaEnvironmentsJson,
  resolveOrcaCliCandidates
} from '../peer-client.ts'
import { cloneDefaultPricing, resolveModelPricing, sanitizePricingTable } from '../pricing.ts'
import { decodeAntigravityGenMetadata } from '../protobuf.ts'
import { withReadOnlySqlite } from '../sqlite.ts'

function encodeVarint(value: number): Buffer {
  const bytes: number[] = []
  let v = value >>> 0
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  bytes.push(v)
  return Buffer.from(bytes)
}

function encodeFieldVarint(fieldNum: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)])
}

function encodeFieldBytes(fieldNum: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload])
}

function wrapGenMetadata(usagePayload: Buffer): Buffer {
  const inner = encodeFieldBytes(4, usagePayload)
  return encodeFieldBytes(1, inner)
}

describe('Core audit regression pins', () => {
  test('parseOrcaEnvironmentsJson does not double-bracket IPv6 hosts', () => {
    const raw = JSON.stringify({
      result: {
        environments: [
          {
            id: 'env-v6',
            name: 'IPv6 Box',
            hostPlatform: 'linux',
            preferredEndpointId: 'ep-1',
            endpoints: [{ id: 'ep-1', endpoint: 'ws://[fd7a:115c:a1e0::1]:6768' }]
          }
        ]
      }
    })
    const peers = parseOrcaEnvironmentsJson(raw, 17831)
    assert.equal(peers.length, 1)
    assert.equal(peers[0]!.suggestedBaseUrl, 'http://[fd7a:115c:a1e0::1]:17831')
    assert.equal(isValidHttpBaseUrl(peers[0]!.suggestedBaseUrl), true)
  })

  test('resolveOrcaCliCandidates on Linux prefers execPath and orca-ide over GNOME /usr/bin/orca', () => {
    const existing = new Set([
      '/opt/Orca/resources/bin/orca',
      '/usr/bin/orca',
      '/usr/local/bin/orca-ide'
    ])
    const candidates = resolveOrcaCliCandidates({
      platform: 'linux',
      env: { PATH: '/usr/bin:/usr/local/bin' },
      execPath: '/opt/Orca/orca',
      homeDir: '/home/alice',
      existsSync: (p) => existing.has(p)
    })
    assert.equal(candidates[0], '/opt/Orca/resources/bin/orca')
    assert.ok(candidates.includes('/usr/local/bin/orca-ide'))
    assert.ok(!candidates.includes('/usr/bin/orca'))
  })

  test('sanitizePricingTable rejects null/empty/boolean/prototype keys, canonicalizes case, and matches vendor-prefixed qwen', () => {
    const raw = JSON.parse(
      '{"__proto__":{"inputPer1M":999},"toString":{"inputPer1M":5},"Gemini-4-Neon":{"inputPer1M":42},"claude-opus-4":{"inputPer1M":"","cacheReadPer1M":null,"outputPer1M":false}}'
    )
    const table = sanitizePricingTable(raw)
    assertStrictJson(table)
    assert.equal(Object.getPrototypeOf(table), Object.prototype)

    const defaults = cloneDefaultPricing()
    assert.equal(table['claude-opus-4']!.inputPer1M, defaults['claude-opus-4']!.inputPer1M)
    assert.equal(table['claude-opus-4']!.cacheReadPer1M, defaults['claude-opus-4']!.cacheReadPer1M)
    assert.equal(table['claude-opus-4']!.outputPer1M, defaults['claude-opus-4']!.outputPer1M)

    const neon = resolveModelPricing('gemini-4-neon', table)
    assert.equal(neon.inputPer1M, 42)

    const ollamaQwen = resolveModelPricing('ollama/qwen3.8-flash', defaults)
    assert.equal(ollamaQwen.inputPer1M, 0)
    assert.equal(ollamaQwen.outputPer1M, 0)
  })

  test('decodeAntigravityGenMetadata preserves implied reasoning tokens when field 9 is omitted and warns if thinking > totalOutput', () => {
    // Usage field 2 (uncachedInput=100), field 3 (totalOutput=500), field 10 (visibleOutput=100), no field 9 (thinking)
    const impliedBuf = wrapGenMetadata(
      Buffer.concat([
        encodeFieldVarint(2, 100),
        encodeFieldVarint(3, 500),
        encodeFieldVarint(10, 100)
      ])
    )
    const res1 = decodeAntigravityGenMetadata(impliedBuf)
    assert.ok(res1)
    assert.equal(res1!.outputTokens, 100)
    assert.equal(res1!.reasoningTokens, 400)
    assert.equal(res1!.warnings.length, 0)

    // Usage field 2 (uncachedInput=10), field 3 (totalOutput=50), field 9 (thinking=120), no field 10 (visibleOutput)
    const overBuf = wrapGenMetadata(
      Buffer.concat([
        encodeFieldVarint(2, 10),
        encodeFieldVarint(3, 50),
        encodeFieldVarint(9, 120)
      ])
    )
    const res2 = decodeAntigravityGenMetadata(overBuf)
    assert.ok(res2)
    assert.equal(res2!.outputTokens, 0)
    assert.equal(res2!.reasoningTokens, 120)
    assert.ok(res2!.warnings.some((w) => w.includes('thinking(120) > totalOutput(50)')))
  })

  test('toStrictJson produces valid strict JSON for sparse arrays and own __proto__ keys', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3]
    const cleanArr = toStrictJson(sparse)
    assertStrictJson(cleanArr)
    assert.deepEqual(cleanArr, [1, null, 3])

    const withProto = JSON.parse('{"__proto__":{"a":1},"ok":2}')
    const cleanObj = toStrictJson(withProto)
    assertStrictJson(cleanObj)
    assert.equal(Object.getPrototypeOf(cleanObj), Object.prototype)
  })

  test('discoverLocalPaths expands Linux XDG_CONFIG_HOME tilde, avoids bogus exists:false with ORCA_USER_DATA_PATH, and uses platform basename', () => {
    const existing = new Set(['/custom/orca/agy-sessions'])
    const found = discoverLocalPaths({
      platform: 'linux',
      homeDir: '/home/bob',
      env: {
        ORCA_USER_DATA_PATH: '/custom/orca',
        XDG_CONFIG_HOME: '~/.myconfig'
      },
      enableWsl: false,
      customPaths: [
        { id: 'c1', provider: 'codex', path: '/tmp/foo/my-codex-dir', enabled: true }
      ],
      existsSync: (p) => existing.has(p),
      isDirectory: () => false,
      readdirSync: () => []
    })
    const agOrca = found.filter((d) => d.provider === 'antigravity' && d.origin === 'orca')
    assert.equal(agOrca.length, 1)
    assert.equal(agOrca[0]!.path, '/custom/orca/agy-sessions')
    assert.equal(agOrca[0]!.exists, true)

    const custom = found.find((d) => d.custom)
    assert.ok(custom)
    assert.equal(custom!.label, 'Custom (my-codex-dir)')
  })

  test('enrichBucketsWithOrca preserves exact workspaceId projectName over path-based lookup', () => {
    const wsA = {
      id: 'ws-a',
      name: 'ws-a',
      projectName: 'ExactProject',
      path: '/repos/shared',
      branch: 'feat/exact'
    }
    const wsB = {
      id: 'ws-b',
      name: 'ws-b',
      projectName: 'OtherProject',
      path: '/repos/shared',
      branch: 'main'
    }
    const enriched = enrichBucketsWithOrca(
      [
        {
          day: '2026-12-25',
          hour: 8,
          provider: 'codex',
          model: 'gpt-5',
          origin: 'external',
          env: 'native',
          isSubagent: false,
          projectName: 'shared',
          workspacePath: '/repos/shared',
          granularity: 'turn',
          inputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 50,
          reasoningTokens: 0,
          turns: 1,
          sessionIds: ['sess-1'],
          firstTimestampMs: 1000,
          lastTimestampMs: 1000
        }
      ],
      {
        workspacesById: new Map([
          ['ws-a', wsA],
          ['ws-b', wsB]
        ]),
        workspacesByPath: new Map([['/repos/shared', wsB]]),
        sessionsById: new Map([
          [
            'sess-1',
            {
              sessionId: 'sess-1',
              agent: 'codex',
              workspaceId: 'ws-a',
              hostId: 'local',
              branch: null,
              createdAt: 1000,
              updatedAt: 1000,
              totalTokens: 150,
              running: false
            }
          ]
        ]),
        sessions: [],
        warnings: []
      },
      'linux'
    )
    assert.equal(enriched[0]!.projectName, 'ExactProject')
    assert.equal(enriched[0]!.origin, 'orca')
  })

  test('withReadOnlySqlite recovers WAL temp copy even when -shm is absent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-wal-noshm-'))
    const dbPath = path.join(tmpDir, 'test.db')
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbPath)
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);')
      db.exec("INSERT INTO items (val) VALUES ('from-wal');")
      // Keep db open so -wal has uncheckpointed frames, then copy only db + -wal to a separate dir without -shm
      const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-wal-iso-'))
      const isoDb = path.join(isolatedDir, 'test.db')
      try {
        fs.copyFileSync(dbPath, isoDb)
        if (fs.existsSync(`${dbPath}-wal`)) {
          fs.copyFileSync(`${dbPath}-wal`, `${isoDb}-wal`)
        }
        // Explicitly ensure -shm does not exist alongside isoDb
        assert.equal(fs.existsSync(`${isoDb}-shm`), false)

        const rows = await withReadOnlySqlite(isoDb, (reader) =>
          reader.all<{ val: string }>('SELECT val FROM items')
        )
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.val, 'from-wal')
      } finally {
        db.close()
        fs.rmSync(isolatedDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
