import fs from 'node:fs'
import path from 'node:path'
import {
  type DecodedAntigravityUsage,
  decodeAntigravityGenMetadata,
  decodeAntigravityStepInfo,
  decodeAntigravityUsageBytes
} from '../protobuf.ts'
import { SqliteBackendUnavailableError, withReadOnlySqlite } from '../sqlite.ts'
import type {
  AggregatedBucket,
  SourcePathHealth,
  UsageOrigin,
  UsageRecord
} from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type CachedFileEntry,
  type UsageAdapter,
  buildFileCacheKey,
  canonicalizeFilePath,
  fileStatFingerprint,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  readWalStats,
  recordsToCompactBuckets,
  walkFiles
} from './index.ts'

const MIN_VALID_SUMMARY_TIMESTAMP_MS = 946_684_800_000 // 2000-01-01T00:00:00Z

interface ConversationSummaryMeta {
  conversationId: string
  lastModifiedMs?: number
  workspacePath?: string
  parentConversationId?: string
  source?: string
}

export function fileUriToLocalPath(uri: string): string | undefined {
  const trimmed = uri.trim()
  if (!trimmed) return undefined
  if (!trimmed.toLowerCase().startsWith('file://')) return trimmed
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname
    const decodedPath = decodeURIComponent(parsed.pathname)

    // Preserve UNC / WSL hostnames such as file://wsl.localhost/Ubuntu/home/dev -> \\wsl.localhost\Ubuntu\home\dev
    if (host && host.toLowerCase() !== 'localhost') {
      const winSubpath = decodedPath.replace(/\//g, '\\')
      return `\\\\${host}${winSubpath}`
    }

    // Windows drive path file:///c%3A/foo or file:///C:/foo -> c:/foo
    if (/^\/[a-zA-Z]:/.test(decodedPath)) {
      return decodedPath.slice(1)
    }
    return decodedPath
  } catch {
    return undefined
  }
}

function parseWorkspaceUris(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string') {
          const localPath = fileUriToLocalPath(item)
          if (localPath) return localPath
        }
      }
    }
  } catch {
    return fileUriToLocalPath(raw)
  }
  return undefined
}

function resolveSummariesRootDir(sourcePath: string): string {
  try {
    if (fs.statSync(sourcePath).isFile()) {
      const parent = path.dirname(sourcePath)
      return path.basename(parent) === 'conversations' ? path.dirname(parent) : parent
    }
  } catch {
    // Ignore stat errors; fall back to sourcePath
  }
  return sourcePath
}

function getSummariesFingerprint(rootDir: string): string {
  const candidates = [
    path.join(rootDir, 'conversation_summaries.db'),
    path.join(rootDir, 'conversations', 'conversation_summaries.db')
  ]
  return candidates
    .map((c) => `${fileStatFingerprint(c)}|${fileStatFingerprint(`${c}-wal`)}`)
    .join(';')
}

async function readConversationSummaries(
  rootDir: string,
  warnings: string[]
): Promise<{ summaries: Map<string, ConversationSummaryMeta>; ok: boolean }> {
  const map = new Map<string, ConversationSummaryMeta>()
  let ok = true
  const candidates = [
    path.join(rootDir, 'conversation_summaries.db'),
    path.join(rootDir, 'conversations', 'conversation_summaries.db')
  ]
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    try {
      await withReadOnlySqlite(candidate, (db) => {
        if (!db.hasTable('conversation_summaries')) return
        const rows = db.all<{
          conversation_id?: unknown
          last_modified_time?: unknown
          workspace_uris?: unknown
          parent_conversation_id?: unknown
          source?: unknown
        }>(
          'SELECT conversation_id, last_modified_time, workspace_uris, parent_conversation_id, source FROM conversation_summaries'
        )
        for (const r of rows) {
          const id = nonEmptyString(r.conversation_id)
          if (!id) continue
          const rawModified =
            typeof r.last_modified_time === 'string'
              ? r.last_modified_time.trim().replace(' ', 'T')
              : r.last_modified_time
          const parsedModified = parseTimestampMs(rawModified, -1)
          map.set(id, {
            conversationId: id,
            lastModifiedMs:
              parsedModified >= MIN_VALID_SUMMARY_TIMESTAMP_MS ? parsedModified : undefined,
            workspacePath: parseWorkspaceUris(r.workspace_uris),
            parentConversationId: nonEmptyString(r.parent_conversation_id),
            source: typeof r.source === 'string' ? r.source : undefined
          })
        }
      })
    } catch (err) {
      if (err instanceof SqliteBackendUnavailableError) throw err
      ok = false
      const msg = `Could not read Antigravity summaries DB (${path.basename(candidate)}): ${err instanceof Error ? err.message : String(err)}`
      if (!warnings.includes(msg)) warnings.push(msg)
    }
  }
  return { summaries: map, ok }
}

export async function parseAntigravityConversationDb(options: {
  dbPath: string
  conversationId: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  summary?: ConversationSummaryMeta
  fallbackTimestampMs: number
}): Promise<{ records: UsageRecord[]; warnings: string[] }> {
  const warnings: string[] = []
  const records: UsageRecord[] = []

  await withReadOnlySqlite(options.dbPath, (db) => {
    const hasGenMetadata = db.hasTable('gen_metadata')
    const hasSteps = db.hasTable('steps')
    if (!hasGenMetadata && !hasSteps) return

    interface ParsedGenTurn {
      rowIdx: number
      rowOrder: number
      decoded: DecodedAntigravityUsage
      modelName: string
    }

    interface ParsedStepTurn {
      stepIdx: number
      rowOrder: number
      timestampMs: number | null
      decoded: DecodedAntigravityUsage
    }

    const genRows = hasGenMetadata
      ? db.all<{ idx?: unknown; data?: unknown }>(
          'SELECT idx, data FROM gen_metadata ORDER BY idx ASC'
        )
      : []

    // Pass 0a: decode gen_metadata rows and learn modelEnum -> modelName ONLY from explicit field-19 names
    const modelNameByEnum = new Map<number, string>()
    const genTurns: ParsedGenTurn[] = []

    for (let i = 0; i < genRows.length; i++) {
      const row = genRows[i]!
      const rowIdx = typeof row.idx === 'number' ? row.idx : i
      const data = row.data
      if (!(data instanceof Uint8Array) || data.byteLength === 0) continue

      const decoded = decodeAntigravityGenMetadata(data)
      if (!decoded) continue
      for (const w of decoded.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }

      if (decoded.modelEnum !== undefined && decoded.hasExplicitModelName) {
        modelNameByEnum.set(decoded.modelEnum, decoded.modelName)
      }

      genTurns.push({
        rowIdx,
        rowOrder: i,
        decoded,
        modelName: decoded.modelName
      })
    }

    // Pass 0b: resolve any unnamed gen_metadata rows using DB-learned explicit field-19 model names
    for (const turn of genTurns) {
      if (
        !turn.decoded.hasExplicitModelName &&
        turn.decoded.modelEnum !== undefined &&
        modelNameByEnum.has(turn.decoded.modelEnum)
      ) {
        turn.modelName = modelNameByEnum.get(turn.decoded.modelEnum)!
      }
    }

    // Extract per-turn timestamps and field-9 usage payloads from steps.metadata
    const orderedField9Timestamps: number[] = []
    const allStepTimestamps: number[] = []
    const stepTurns: ParsedStepTurn[] = []
    const stepIndexByRequestId = new Map<string, number>()

    if (hasSteps) {
      const srows = db.all<{ idx?: unknown; metadata?: unknown }>(
        'SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC'
      )
      for (let i = 0; i < srows.length; i++) {
        const sr = srows[i]!
        if (!(sr.metadata instanceof Uint8Array)) continue
        const stepIdx = typeof sr.idx === 'number' ? sr.idx : i
        const stepInfo = decodeAntigravityStepInfo(sr.metadata)

        if (stepInfo.timestampMs !== null) {
          allStepTimestamps.push(stepInfo.timestampMs)
          if (stepInfo.hasUsageField) {
            orderedField9Timestamps.push(stepInfo.timestampMs)
          }
        }

        if (!stepInfo.hasUsageField || !stepInfo.usageBytes) continue

        const decoded = decodeAntigravityUsageBytes(stepInfo.usageBytes, {
          fallbackModelNameByEnum: modelNameByEnum
        })
        if (!decoded) continue

        // Deduplicate duplicate step rows that explicitly share the same non-empty requestId
        if (decoded.requestId) {
          const existingStepPos = stepIndexByRequestId.get(decoded.requestId)
          if (existingStepPos !== undefined) {
            const existingStep = stepTurns[existingStepPos]!
            if (existingStep.timestampMs === null && stepInfo.timestampMs !== null) {
              existingStep.timestampMs = stepInfo.timestampMs
            }
            continue
          }
          stepIndexByRequestId.set(decoded.requestId, stepTurns.length)
        }

        stepTurns.push({
          stepIdx,
          rowOrder: i,
          timestampMs: stepInfo.timestampMs,
          decoded
        })
      }
    }

    // One-to-one multiset pairing between gen_metadata turns and steps.metadata field-9 turns
    const genMatchedStep: (number | null)[] = new Array(genTurns.length).fill(null)
    const stepMatchedGen: (number | null)[] = new Array(stepTurns.length).fill(null)

    // Pass 1: exact one-to-one matching by requestId when present on both sides
    for (let g = 0; g < genTurns.length; g++) {
      const reqId = genTurns[g]!.decoded.requestId
      if (!reqId) continue
      const s = stepIndexByRequestId.get(reqId)
      if (s !== undefined && stepMatchedGen[s] === null) {
        genMatchedStep[g] = s
        stepMatchedGen[s] = g
      }
    }

    // Pass 2: exact order-preserving dynamic program within each segment between adjacent
    // exact-requestId anchors (including virtual start/end bounds).
    // Maximizes matched (gen, step) cardinality on compatible pairs (same canonicalUsageKey,
    // at least one side lacking requestId), breaking ties by minimum order/timestamp distance.
    const rawAnchors: { g: number; s: number }[] = []
    for (let g = 0; g < genTurns.length; g++) {
      const s = genMatchedStep[g]
      if (s !== null && s !== undefined) {
        rawAnchors.push({ g, s })
      }
    }

    // Extract longest strictly increasing anchor subsequence in step index so segments are disjoint
    // even if concurrent completions caused an occasional out-of-order requestId anchor.
    const monotonicAnchors: { g: number; s: number }[] = []
    if (rawAnchors.length > 0) {
      const lisLen = new Int32Array(rawAnchors.length).fill(1)
      const lisPrev = new Int32Array(rawAnchors.length).fill(-1)
      let bestEnd = 0
      for (let i = 0; i < rawAnchors.length; i++) {
        const curS = rawAnchors[i]!.s
        for (let prev = 0; prev < i; prev++) {
          if (rawAnchors[prev]!.s < curS && lisLen[prev]! + 1 > lisLen[i]!) {
            lisLen[i] = lisLen[prev]! + 1
            lisPrev[i] = prev
          }
        }
        if (lisLen[i]! > lisLen[bestEnd]!) {
          bestEnd = i
        }
      }
      const chain: { g: number; s: number }[] = []
      for (let idx = bestEnd; idx !== -1; idx = lisPrev[idx]!) {
        chain.push(rawAnchors[idx]!)
      }
      chain.reverse()
      monotonicAnchors.push(...chain)
    }

    const segmentBounds: { g: number; s: number }[] = [
      { g: -1, s: -1 },
      ...monotonicAnchors,
      { g: genTurns.length, s: stepTurns.length }
    ]

    // Small segments (<= 65,536 cells, <1 MB) use direct flat-array DP; larger segments use
    // exact linear-space Hirschberg divide-and-conquer optimal alignment (O(min(m, n)) memory).
    const SMALL_DP_CELLS = 65_536

    for (let segIdx = 0; segIdx < segmentBounds.length - 1; segIdx++) {
      const left = segmentBounds[segIdx]!
      const right = segmentBounds[segIdx + 1]!

      const segGens: number[] = []
      for (let g = left.g + 1; g < right.g; g++) {
        if (genMatchedStep[g] === null) segGens.push(g)
      }
      const segSteps: number[] = []
      for (let s = left.s + 1; s < right.s; s++) {
        if (stepMatchedGen[s] === null) segSteps.push(s)
      }

      const m = segGens.length
      const n = segSteps.length
      if (m === 0 || n === 0) continue

      const leftIsReal = left.g >= 0 && left.s >= 0
      const rightIsReal = right.g < genTurns.length && right.s < stepTurns.length
      const leftTs = leftIsReal ? stepTurns[left.s]!.timestampMs : null
      const rightTs = rightIsReal ? stepTurns[right.s]!.timestampMs : null
      const tsSpan =
        leftTs !== null && rightTs !== null && rightTs > leftTs ? rightTs - leftTs : null

      const expectedStepPos = new Float64Array(m)
      const expectedStepTs = new Float64Array(m)
      const hasExpectedTs = new Uint8Array(m)

      for (let i = 0; i < m; i++) {
        const g = segGens[i]!
        if (leftIsReal && rightIsReal) {
          const ratio = (g - left.g) / (right.g - left.g)
          expectedStepPos[i] = left.s + ratio * (right.s - left.s)
          if (tsSpan !== null && leftTs !== null) {
            expectedStepTs[i] = leftTs + ratio * tsSpan
            hasExpectedTs[i] = 1
          }
        } else if (leftIsReal) {
          expectedStepPos[i] = left.s + (g - left.g)
        } else if (rightIsReal) {
          expectedStepPos[i] = right.s - (right.g - g)
        } else {
          expectedStepPos[i] =
            genTurns.length > 1
              ? (g / (genTurns.length - 1)) * Math.max(0, stepTurns.length - 1)
              : 0
        }
      }

      const isCompatiblePair = (gIdx: number, sIdx: number): boolean => {
        const genTurn = genTurns[gIdx]!
        const stepTurn = stepTurns[sIdx]!
        // Never merge two turns carrying distinct non-empty requestIds
        if (genTurn.decoded.requestId && stepTurn.decoded.requestId) return false
        return genTurn.decoded.canonicalUsageKey === stepTurn.decoded.canonicalUsageKey
      }

      const computePairCost = (segI: number, sIdx: number): number => {
        const indexDist = Math.abs(sIdx - expectedStepPos[segI]!)
        const stepTs = stepTurns[sIdx]!.timestampMs
        const tsPenalty =
          hasExpectedTs[segI] === 1 && tsSpan !== null && stepTs !== null
            ? (Math.abs(stepTs - expectedStepTs[segI]!) / tsSpan) * 1e-3
            : 0
        return indexDist + tsPenalty + sIdx * 1e-9
      }

      const solveSmallDp = (g0: number, g1: number, s0: number, s1: number): void => {
        const lenG = g1 - g0
        const lenS = s1 - s0
        const width = lenS + 1
        const totalCells = (lenG + 1) * width
        const dpCount = new Int32Array(totalCells)
        const dpCost = new Float64Array(totalCells)
        const choice = new Uint8Array(totalCells) // 1 = skip gen, 2 = skip step, 3 = match

        for (let i = 1; i <= lenG; i++) {
          const segI = g0 + i - 1
          const g = segGens[segI]!
          const rowOff = i * width
          const prevRowOff = (i - 1) * width

          for (let j = 1; j <= lenS; j++) {
            const s = segSteps[s0 + j - 1]!

            let bestCount = dpCount[prevRowOff + j]!
            let bestCost = dpCost[prevRowOff + j]!
            let bestChoice = 1

            const skipStepCount = dpCount[rowOff + j - 1]!
            const skipStepCost = dpCost[rowOff + j - 1]!
            if (
              skipStepCount > bestCount ||
              (skipStepCount === bestCount && skipStepCost < bestCost)
            ) {
              bestCount = skipStepCount
              bestCost = skipStepCost
              bestChoice = 2
            }

            if (isCompatiblePair(g, s)) {
              const matchCount = dpCount[prevRowOff + j - 1]! + 1
              const matchCost = dpCost[prevRowOff + j - 1]! + computePairCost(segI, s)
              if (
                matchCount > bestCount ||
                (matchCount === bestCount && matchCost < bestCost)
              ) {
                bestCount = matchCount
                bestCost = matchCost
                bestChoice = 3
              }
            }

            dpCount[rowOff + j] = bestCount
            dpCost[rowOff + j] = bestCost
            choice[rowOff + j] = bestChoice
          }
        }

        let i = lenG
        let j = lenS
        while (i > 0 && j > 0) {
          const ch = choice[i * width + j]!
          if (ch === 3) {
            const g = segGens[g0 + i - 1]!
            const s = segSteps[s0 + j - 1]!
            genMatchedStep[g] = s
            stepMatchedGen[s] = g
            i--
            j--
          } else if (ch === 1) {
            i--
          } else {
            j--
          }
        }
      }

      const alignHirschberg = (g0: number, g1: number, s0: number, s1: number): void => {
        const lenG = g1 - g0
        const lenS = s1 - s0
        if (lenG <= 0 || lenS <= 0) return

        if (lenG === 1) {
          const g = segGens[g0]!
          let bestS = -1
          let bestCost = Infinity
          for (let j = s0; j < s1; j++) {
            const s = segSteps[j]!
            if (!isCompatiblePair(g, s)) continue
            const cost = computePairCost(g0, s)
            if (cost < bestCost) {
              bestCost = cost
              bestS = s
            }
          }
          if (bestS !== -1) {
            genMatchedStep[g] = bestS
            stepMatchedGen[bestS] = g
          }
          return
        }

        if (lenS === 1) {
          const s = segSteps[s0]!
          let bestG = -1
          let bestCost = Infinity
          for (let i = g0; i < g1; i++) {
            const g = segGens[i]!
            if (!isCompatiblePair(g, s)) continue
            const cost = computePairCost(i, s)
            if (cost < bestCost) {
              bestCost = cost
              bestG = g
            }
          }
          if (bestG !== -1) {
            genMatchedStep[bestG] = s
            stepMatchedGen[s] = bestG
          }
          return
        }

        if (lenG * lenS <= SMALL_DP_CELLS) {
          solveSmallDp(g0, g1, s0, s1)
          return
        }

        // Split along the longer axis so rolling DP buffers always use O(min(lenG, lenS)) memory
        if (lenG >= lenS) {
          const gMid = g0 + (lenG >> 1)
          const bufLen = lenS + 1

          // Forward pass over [g0, gMid) x [s0, s1)
          let fwdPrevCount = new Int32Array(bufLen)
          let fwdPrevCost = new Float64Array(bufLen)
          let fwdCurrCount = new Int32Array(bufLen)
          let fwdCurrCost = new Float64Array(bufLen)

          for (let i = g0; i < gMid; i++) {
            const g = segGens[i]!
            fwdCurrCount[0] = 0
            fwdCurrCost[0] = 0
            for (let k = 1; k <= lenS; k++) {
              const s = segSteps[s0 + k - 1]!
              let bestCount = fwdPrevCount[k]!
              let bestCost = fwdPrevCost[k]!

              const skipStepCount = fwdCurrCount[k - 1]!
              const skipStepCost = fwdCurrCost[k - 1]!
              if (
                skipStepCount > bestCount ||
                (skipStepCount === bestCount && skipStepCost < bestCost)
              ) {
                bestCount = skipStepCount
                bestCost = skipStepCost
              }

              if (isCompatiblePair(g, s)) {
                const matchCount = fwdPrevCount[k - 1]! + 1
                const matchCost = fwdPrevCost[k - 1]! + computePairCost(i, s)
                if (
                  matchCount > bestCount ||
                  (matchCount === bestCount && matchCost < bestCost)
                ) {
                  bestCount = matchCount
                  bestCost = matchCost
                }
              }

              fwdCurrCount[k] = bestCount
              fwdCurrCost[k] = bestCost
            }
            const tmpC = fwdPrevCount
            fwdPrevCount = fwdCurrCount
            fwdCurrCount = tmpC
            const tmpW = fwdPrevCost
            fwdPrevCost = fwdCurrCost
            fwdCurrCost = tmpW
          }

          // Reverse pass over [gMid, g1) x [s0, s1)
          let revPrevCount = new Int32Array(bufLen)
          let revPrevCost = new Float64Array(bufLen)
          let revCurrCount = new Int32Array(bufLen)
          let revCurrCost = new Float64Array(bufLen)

          for (let i = g1 - 1; i >= gMid; i--) {
            const g = segGens[i]!
            revCurrCount[lenS] = 0
            revCurrCost[lenS] = 0
            for (let k = lenS - 1; k >= 0; k--) {
              const s = segSteps[s0 + k]!
              let bestCount = revPrevCount[k]!
              let bestCost = revPrevCost[k]!

              const skipStepCount = revCurrCount[k + 1]!
              const skipStepCost = revCurrCost[k + 1]!
              if (
                skipStepCount > bestCount ||
                (skipStepCount === bestCount && skipStepCost < bestCost)
              ) {
                bestCount = skipStepCount
                bestCost = skipStepCost
              }

              if (isCompatiblePair(g, s)) {
                const matchCount = revPrevCount[k + 1]! + 1
                const matchCost = revPrevCost[k + 1]! + computePairCost(i, s)
                if (
                  matchCount > bestCount ||
                  (matchCount === bestCount && matchCost < bestCost)
                ) {
                  bestCount = matchCount
                  bestCost = matchCost
                }
              }

              revCurrCount[k] = bestCount
              revCurrCost[k] = bestCost
            }
            const tmpC = revPrevCount
            revPrevCount = revCurrCount
            revCurrCount = tmpC
            const tmpW = revPrevCost
            revPrevCost = revCurrCost
            revCurrCost = tmpW
          }

          let bestK = 0
          let bestCount = -1
          let bestCost = Infinity
          for (let k = 0; k <= lenS; k++) {
            const totalCount = fwdPrevCount[k]! + revPrevCount[k]!
            const totalCost = fwdPrevCost[k]! + revPrevCost[k]!
            if (
              totalCount > bestCount ||
              (totalCount === bestCount && totalCost < bestCost)
            ) {
              bestCount = totalCount
              bestCost = totalCost
              bestK = k
            }
          }

          const sSplit = s0 + bestK
          alignHirschberg(g0, gMid, s0, sSplit)
          alignHirschberg(gMid, g1, sSplit, s1)
        } else {
          const sMid = s0 + (lenS >> 1)
          const bufLen = lenG + 1

          // Forward pass over [g0, g1) x [s0, sMid)
          let fwdPrevCount = new Int32Array(bufLen)
          let fwdPrevCost = new Float64Array(bufLen)
          let fwdCurrCount = new Int32Array(bufLen)
          let fwdCurrCost = new Float64Array(bufLen)

          for (let j = s0; j < sMid; j++) {
            const s = segSteps[j]!
            fwdCurrCount[0] = 0
            fwdCurrCost[0] = 0
            for (let k = 1; k <= lenG; k++) {
              const segI = g0 + k - 1
              const g = segGens[segI]!
              let bestCount = fwdPrevCount[k]!
              let bestCost = fwdPrevCost[k]!

              const skipGenCount = fwdCurrCount[k - 1]!
              const skipGenCost = fwdCurrCost[k - 1]!
              if (
                skipGenCount > bestCount ||
                (skipGenCount === bestCount && skipGenCost < bestCost)
              ) {
                bestCount = skipGenCount
                bestCost = skipGenCost
              }

              if (isCompatiblePair(g, s)) {
                const matchCount = fwdPrevCount[k - 1]! + 1
                const matchCost = fwdPrevCost[k - 1]! + computePairCost(segI, s)
                if (
                  matchCount > bestCount ||
                  (matchCount === bestCount && matchCost < bestCost)
                ) {
                  bestCount = matchCount
                  bestCost = matchCost
                }
              }

              fwdCurrCount[k] = bestCount
              fwdCurrCost[k] = bestCost
            }
            const tmpC = fwdPrevCount
            fwdPrevCount = fwdCurrCount
            fwdCurrCount = tmpC
            const tmpW = fwdPrevCost
            fwdPrevCost = fwdCurrCost
            fwdCurrCost = tmpW
          }

          // Reverse pass over [g0, g1) x [sMid, s1)
          let revPrevCount = new Int32Array(bufLen)
          let revPrevCost = new Float64Array(bufLen)
          let revCurrCount = new Int32Array(bufLen)
          let revCurrCost = new Float64Array(bufLen)

          for (let j = s1 - 1; j >= sMid; j--) {
            const s = segSteps[j]!
            revCurrCount[lenG] = 0
            revCurrCost[lenG] = 0
            for (let k = lenG - 1; k >= 0; k--) {
              const segI = g0 + k
              const g = segGens[segI]!
              let bestCount = revPrevCount[k]!
              let bestCost = revPrevCost[k]!

              const skipGenCount = revCurrCount[k + 1]!
              const skipGenCost = revCurrCost[k + 1]!
              if (
                skipGenCount > bestCount ||
                (skipGenCount === bestCount && skipGenCost < bestCost)
              ) {
                bestCount = skipGenCount
                bestCost = skipGenCost
              }

              if (isCompatiblePair(g, s)) {
                const matchCount = revPrevCount[k + 1]! + 1
                const matchCost = revPrevCost[k + 1]! + computePairCost(segI, s)
                if (
                  matchCount > bestCount ||
                  (matchCount === bestCount && matchCost < bestCost)
                ) {
                  bestCount = matchCount
                  bestCost = matchCost
                }
              }

              revCurrCount[k] = bestCount
              revCurrCost[k] = bestCost
            }
            const tmpC = revPrevCount
            revPrevCount = revCurrCount
            revCurrCount = tmpC
            const tmpW = revPrevCost
            revPrevCost = revCurrCost
            revCurrCost = tmpW
          }

          let bestK = 0
          let bestCount = -1
          let bestCost = Infinity
          for (let k = 0; k <= lenG; k++) {
            const totalCount = fwdPrevCount[k]! + revPrevCount[k]!
            const totalCost = fwdPrevCost[k]! + revPrevCost[k]!
            if (
              totalCount > bestCount ||
              (totalCount === bestCount && totalCost < bestCost)
            ) {
              bestCount = totalCount
              bestCost = totalCost
              bestK = k
            }
          }

          const gSplit = g0 + bestK
          alignHirschberg(g0, gSplit, s0, sMid)
          alignHirschberg(gSplit, g1, sMid, s1)
        }
      }

      alignHirschberg(0, m, 0, n)
    }

    const fallbackTs = options.summary?.lastModifiedMs ?? options.fallbackTimestampMs
    const totalGenRows = genRows.length

    // Emit all gen_metadata turns using matched step timestamp or fallback timestamp
    for (let g = 0; g < genTurns.length; g++) {
      const turn = genTurns[g]!
      const matchedStepIdx = genMatchedStep[g]
      let timestampMs: number | undefined

      if (matchedStepIdx !== null && matchedStepIdx !== undefined) {
        const matchedTs = stepTurns[matchedStepIdx]!.timestampMs
        if (matchedTs !== null) {
          timestampMs = matchedTs
        }
      }
      if (timestampMs === undefined && orderedField9Timestamps.length > 0) {
        const pos = Math.min(orderedField9Timestamps.length - 1, turn.rowOrder)
        timestampMs = orderedField9Timestamps[pos]
      }
      if (timestampMs === undefined && allStepTimestamps.length > 0) {
        const pos =
          totalGenRows > 1
            ? Math.min(
                allStepTimestamps.length - 1,
                Math.floor((turn.rowOrder / (totalGenRows - 1)) * (allStepTimestamps.length - 1))
              )
            : allStepTimestamps.length - 1
        timestampMs = allStepTimestamps[pos]
      }
      if (timestampMs === undefined) {
        timestampMs = fallbackTs
      }

      records.push({
        provider: 'antigravity',
        origin: options.origin,
        machineId: options.machineId,
        platform: options.platform,
        env: options.env,
        sessionId: options.conversationId,
        parentSessionId: options.summary?.parentConversationId,
        workspacePath: options.summary?.workspacePath,
        projectName: inferProjectNameFromPath(options.summary?.workspacePath),
        model: turn.modelName,
        timestampMs,
        inputTokens: turn.decoded.inputTokens,
        cacheReadTokens: turn.decoded.cacheReadTokens,
        cacheWriteTokens: turn.decoded.cacheWriteTokens,
        outputTokens: turn.decoded.outputTokens,
        reasoningTokens: turn.decoded.reasoningTokens,
        granularity: 'turn',
        dedupKey: `antigravity:${options.conversationId}:${turn.rowIdx}`
      })
    }

    // Pass 3: emit every distinct unmatched step turn without collapsing identical ID-less turns
    const seenStepDedupKeys = new Set<string>()
    for (let s = 0; s < stepTurns.length; s++) {
      if (stepMatchedGen[s] !== null) continue
      const stepTurn = stepTurns[s]!
      for (const w of stepTurn.decoded.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }

      let dedupKey = `antigravity:${options.conversationId}:step:${stepTurn.stepIdx}`
      if (seenStepDedupKeys.has(dedupKey)) {
        dedupKey = `${dedupKey}:${stepTurn.rowOrder}`
      }
      seenStepDedupKeys.add(dedupKey)

      records.push({
        provider: 'antigravity',
        origin: options.origin,
        machineId: options.machineId,
        platform: options.platform,
        env: options.env,
        sessionId: options.conversationId,
        parentSessionId: options.summary?.parentConversationId,
        workspacePath: options.summary?.workspacePath,
        projectName: inferProjectNameFromPath(options.summary?.workspacePath),
        model: stepTurn.decoded.modelName,
        timestampMs: stepTurn.timestampMs ?? fallbackTs,
        inputTokens: stepTurn.decoded.inputTokens,
        cacheReadTokens: stepTurn.decoded.cacheReadTokens,
        cacheWriteTokens: stepTurn.decoded.cacheWriteTokens,
        outputTokens: stepTurn.decoded.outputTokens,
        reasoningTokens: stepTurn.decoded.reasoningTokens,
        granularity: 'turn',
        dedupKey
      })
    }
  })

  return { records, warnings }
}

function listConversationDbs(sourcePath: string): string[] {
  let targetPath = sourcePath
  try {
    const st = fs.statSync(sourcePath)
    if (st.isDirectory()) {
      const convDir = path.join(sourcePath, 'conversations')
      if (fs.existsSync(convDir) && fs.statSync(convDir).isDirectory()) {
        targetPath = convDir
      }
    }
  } catch {
    return []
  }

  return walkFiles(
    targetPath,
    (fileName) => {
      const lower = fileName.toLowerCase()
      return lower.endsWith('.db') && lower !== 'conversation_summaries.db'
    },
    {
      maxDepth: 2,
      matchDir: (dirName) =>
        dirName !== 'brain' && dirName !== 'node_modules' && dirName !== '.git'
    }
  )
}

function bucketsCoverage(buckets: readonly AggregatedBucket[]): {
  totalTokens: number
  turns: number
} {
  let totalTokens = 0
  let turns = 0
  for (const b of buckets) {
    totalTokens +=
      b.inputTokens +
      b.cacheReadTokens +
      b.cacheWriteTokens +
      b.outputTokens +
      b.reasoningTokens
    turns += b.turns
  }
  return { totalTokens, turns }
}

function summaryMetaFingerprint(meta: ConversationSummaryMeta | undefined): string {
  if (!meta) return ''
  return `${meta.workspacePath ?? ''}|${meta.parentConversationId ?? ''}|${meta.lastModifiedMs ?? 0}`
}

export const antigravityAdapter: UsageAdapter = {
  provider: 'antigravity',
  label: 'Antigravity',

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const allRecords: UsageRecord[] = []
    const cachedBuckets: AggregatedBucket[] = []
    const updatedCacheEntries: Record<string, CachedFileEntry> = {}
    const activeFileKeys: string[] = []
    const failedFileKeys: string[] = []
    const pathHealth: SourcePathHealth[] = []
    const warnings: string[] = []
    const seenSessionIds = new Set<string>()
    const platform = ctx.platform as NodeJS.Platform
    let fileCount = 0

    interface CandidateDb {
      src: (typeof ctx.sources)[number]
      rootKey: string
      dbPath: string
      canonPath: string
      conversationId: string
      stat: fs.Stats
      walMtimeMs: number
      walSize: number
      origin: UsageOrigin
    }

    interface RootSummaryState {
      rootDir: string
      sumCacheKey: string
      curFp: string
      changed: boolean
    }

    const bestByConversationId = new Map<string, CandidateDb>()
    const rootStates = new Map<string, RootSummaryState>()

    for (const src of ctx.sources) {
      if (!src.exists) {
        pathHealth.push({
          id: src.id,
          path: src.path,
          label: src.label,
          env: src.env,
          origin: src.origin,
          exists: false,
          custom: src.custom,
          fileCount: 0
        })
        continue
      }

      const dbFiles = listConversationDbs(src.path)
      pathHealth.push({
        id: src.id,
        path: src.path,
        label: src.label,
        env: src.env,
        origin: src.origin,
        exists: true,
        custom: src.custom,
        fileCount: dbFiles.length
      })

      const summariesRootDir = resolveSummariesRootDir(src.path)
      const rootKey = `${src.env}::${canonicalizeFilePath(summariesRootDir, platform)}`
      if (!rootStates.has(rootKey)) {
        const curFp = getSummariesFingerprint(summariesRootDir)
        const sumCacheKey = `ag-sum::${rootKey}`
        activeFileKeys.push(sumCacheKey)
        const prevSumEntry = ctx.cache[sumCacheKey]
        const changed = !prevSumEntry || (prevSumEntry.auxFingerprint ?? '') !== curFp
        rootStates.set(rootKey, {
          rootDir: summariesRootDir,
          sumCacheKey,
          curFp,
          changed
        })
      }

      for (const dbPath of dbFiles) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(dbPath)
        } catch {
          continue
        }
        const { walMtimeMs, walSize } = readWalStats(dbPath)
        const canonPath = canonicalizeFilePath(dbPath, platform)
        const conversationId = path.basename(dbPath, path.extname(dbPath))
        const candidate: CandidateDb = {
          src,
          rootKey,
          dbPath,
          canonPath,
          conversationId,
          stat,
          walMtimeMs,
          walSize,
          origin: src.origin
        }

        const existing = bestByConversationId.get(conversationId)
        if (!existing) {
          bestByConversationId.set(conversationId, candidate)
        } else {
          const mergedOrigin: UsageOrigin =
            existing.origin === 'orca' || candidate.origin === 'orca' ? 'orca' : 'external'
          const existingScore = existing.stat.size + existing.walSize
          const candidateScore = candidate.stat.size + candidate.walSize
          if (
            candidateScore > existingScore ||
            (candidateScore === existingScore &&
              Math.max(candidate.stat.mtimeMs, candidate.walMtimeMs) >
                Math.max(existing.stat.mtimeMs, existing.walMtimeMs))
          ) {
            bestByConversationId.set(conversationId, { ...candidate, origin: mergedOrigin })
          } else {
            bestByConversationId.set(conversationId, { ...existing, origin: mergedOrigin })
          }
        }
      }
    }

    fileCount = bestByConversationId.size

    const summariesByRoot = new Map<string, Map<string, ConversationSummaryMeta>>()
    const summariesFailedRoots = new Set<string>()
    const failedConvRoots = new Set<string>()
    let sqliteUnavailable = false

    const ensureSummariesForRoot = async (
      rootKey: string
    ): Promise<Map<string, ConversationSummaryMeta>> => {
      const existing = summariesByRoot.get(rootKey)
      if (existing) return existing
      const rootState = rootStates.get(rootKey)
      if (!rootState) {
        const empty = new Map<string, ConversationSummaryMeta>()
        summariesByRoot.set(rootKey, empty)
        return empty
      }
      try {
        const res = await readConversationSummaries(rootState.rootDir, warnings)
        if (!res.ok) {
          summariesFailedRoots.add(rootKey)
        }
        summariesByRoot.set(rootKey, res.summaries)
        return res.summaries
      } catch (err) {
        summariesFailedRoots.add(rootKey)
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
        }
        const empty = new Map<string, ConversationSummaryMeta>()
        summariesByRoot.set(rootKey, empty)
        return empty
      }
    }

    const replayCached = (cached: CachedFileEntry, conversationId: string) => {
      cachedBuckets.push(...cached.buckets)
      if (cached.sessionCount > 0) seenSessionIds.add(conversationId)
      for (const w of cached.warnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }
    }

    for (const candidate of bestByConversationId.values()) {
      const { src, rootKey, dbPath, canonPath, conversationId, stat, walMtimeMs, walSize, origin } =
        candidate
      const cacheKey = buildFileCacheKey('antigravity', origin, src.env, canonPath)
      activeFileKeys.push(cacheKey)
      const cached = ctx.cache[cacheKey]

      const fileStatsMatch =
        Boolean(cached) &&
        cached!.mtimeMs === stat.mtimeMs &&
        cached!.size === stat.size &&
        (cached!.walMtimeMs ?? 0) === walMtimeMs &&
        (cached!.walSize ?? 0) === walSize

      // Fast path: neither the DB file nor its root's conversation_summaries.db changed
      if (fileStatsMatch && !rootStates.get(rootKey)?.changed) {
        replayCached(cached!, conversationId)
        continue
      }

      if (sqliteUnavailable) {
        if (fileStatsMatch) {
          replayCached(cached!, conversationId)
        } else {
          failedFileKeys.push(cacheKey)
        }
        failedConvRoots.add(rootKey)
        continue
      }

      const summaries = await ensureSummariesForRoot(rootKey)
      if (sqliteUnavailable) {
        if (fileStatsMatch) {
          replayCached(cached!, conversationId)
        } else {
          failedFileKeys.push(cacheKey)
        }
        failedConvRoots.add(rootKey)
        continue
      }

      // If summaries DB failed to read, avoid clobbering already-cached metadata for unchanged files
      if (summariesFailedRoots.has(rootKey) && fileStatsMatch) {
        replayCached(cached!, conversationId)
        continue
      }

      const summary = summaries.get(conversationId)
      const perConvSummaryFp = summaryMetaFingerprint(summary)

      // Per-conversation summary check: if conversation_summaries.db changed for another conversation,
      // this conversation's own summary metadata is unchanged -> keep cache hit without re-parsing DB!
      if (fileStatsMatch && (cached!.auxFingerprint ?? '') === perConvSummaryFp) {
        replayCached(cached!, conversationId)
        continue
      }

      try {
        const parsed = await parseAntigravityConversationDb({
          dbPath,
          conversationId,
          origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          summary,
          fallbackTimestampMs: stat.mtimeMs
        })
        const freshBuckets = recordsToCompactBuckets(parsed.records, { splitBySession: true })

        // Protect ephemeral Orca sessions from same-path partial or empty DB downgrades
        if (origin === 'orca' && cached && cached.buckets.length > 0) {
          const freshCov = bucketsCoverage(freshBuckets)
          const cachedCov = bucketsCoverage(cached.buckets)
          if (freshCov.totalTokens < cachedCov.totalTokens || freshCov.turns < cachedCov.turns) {
            replayCached(cached, conversationId)
            updatedCacheEntries[cacheKey] = {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              walMtimeMs,
              walSize,
              auxFingerprint: perConvSummaryFp,
              sessionCount: cached.sessionCount,
              buckets: cached.buckets,
              warnings: cached.warnings
            }
            continue
          }
        }

        allRecords.push(...parsed.records)
        if (parsed.records.length > 0) seenSessionIds.add(conversationId)
        for (const w of parsed.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          walMtimeMs,
          walSize,
          auxFingerprint: perConvSummaryFp,
          sessionCount: parsed.records.length > 0 ? 1 : 0,
          buckets: freshBuckets,
          warnings: parsed.warnings
        }
      } catch (err) {
        failedConvRoots.add(rootKey)
        failedFileKeys.push(cacheKey)
        if (err instanceof SqliteBackendUnavailableError) {
          if (!warnings.includes(err.message)) warnings.push(err.message)
          sqliteUnavailable = true
          continue
        }
        warnings.push(
          `Antigravity DB parse failed (${conversationId}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    // Commit per-root summary fingerprints ONLY after summaries and all conversation DBs under that root succeeded
    for (const [rootKey, state] of rootStates.entries()) {
      if (
        state.changed &&
        !summariesFailedRoots.has(rootKey) &&
        !failedConvRoots.has(rootKey)
      ) {
        updatedCacheEntries[state.sumCacheKey] = {
          mtimeMs: 0,
          size: 0,
          auxFingerprint: state.curFp,
          sessionCount: 0,
          buckets: [],
          warnings: []
        }
      }
    }

    return {
      provider: 'antigravity',
      records: allRecords,
      cachedBuckets,
      updatedCacheEntries,
      activeFileKeys,
      failedFileKeys,
      pathHealth,
      fileCount,
      sessionCount: seenSessionIds.size,
      warnings
    }
  }
}
