export interface ProtoField {
  fieldNumber: number
  wireType: 0 | 1 | 2 | 5
  varint?: bigint
  bytes?: Uint8Array
}

export interface DecodedAntigravityUsage {
  modelEnum?: number
  modelName: string
  hasExplicitModelName: boolean
  requestId?: string
  usageFingerprint: string
  canonicalUsageKey: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalOutputReported?: number
  warnings: string[]
}

export interface DecodedAntigravityStepInfo {
  timestampMs: number | null
  requestId?: string
  usageFingerprint?: string
  usageBytes?: Uint8Array
  hasUsageField: boolean
}

const KNOWN_MODEL_ENUMS: Record<number, string> = {
  1036: 'gemini-3.1-pro-low',
  1298: 'gemini-3.7-flash-exp-b',
  1318: 'gemini-3.8-flash',
  1322: 'gemini-3.8-flash-tiered',
  1401: 'claude-opus-5-5-medium',
  1427: 'gemini-4-carbon',
  1438: 'gemini-4-carbon',
  1525: 'gemini-4-hydrogen',
  1530: 'gemini-4-hydrogen-tiered-high',
  1532: 'gemini-4-neon',
  1533: 'gemini-4-neon',
  1534: 'gemini-4-neon',
  1535: 'gemini-4-neon-control',
  1556: 'gemini-4-helium',
  1557: 'gemini-4-helium'
}

const KNOWN_USAGE_VARINT_FIELDS = new Set([1, 2, 3, 5, 6, 9, 10])
const MIN_VALID_EPOCH_SEC = 1_577_836_800 // 2020-01-01T00:00:00Z
const MAX_VALID_EPOCH_SEC = 4_102_444_800 // 2100-01-01T00:00:00Z

export function decodeProtobufFields(buf: Uint8Array): { fields: ProtoField[]; truncated: boolean } {
  const fields: ProtoField[] = []
  let i = 0
  const len = buf.length

  const readVarint = (): bigint | null => {
    let value = 0n
    let shift = 0n
    let count = 0
    while (i < len && count < 10) {
      const byte = buf[i++]!
      value |= BigInt(byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return value
      shift += 7n
      count++
    }
    return null
  }

  while (i < len) {
    const tag = readVarint()
    if (tag === null) return { fields, truncated: true }
    const fieldNumber = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (fieldNumber <= 0) return { fields, truncated: true }

    if (wireType === 0) {
      const v = readVarint()
      if (v === null) return { fields, truncated: true }
      fields.push({ fieldNumber, wireType: 0, varint: v })
    } else if (wireType === 1) {
      if (i + 8 > len) return { fields, truncated: true }
      fields.push({ fieldNumber, wireType: 1, bytes: buf.subarray(i, i + 8) })
      i += 8
    } else if (wireType === 2) {
      const lengthBig = readVarint()
      if (lengthBig === null) return { fields, truncated: true }
      const byteLen = Number(lengthBig)
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || i + byteLen > len) {
        return { fields, truncated: true }
      }
      fields.push({ fieldNumber, wireType: 2, bytes: buf.subarray(i, i + byteLen) })
      i += byteLen
    } else if (wireType === 5) {
      if (i + 4 > len) return { fields, truncated: true }
      fields.push({ fieldNumber, wireType: 5, bytes: buf.subarray(i, i + 4) })
      i += 4
    } else {
      return { fields, truncated: true }
    }
  }

  return { fields, truncated: false }
}

function safeNonNegNumber(v: bigint | undefined): number | undefined {
  if (v === undefined) return undefined
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return Number(v)
}

function decodeUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

export function extractUsageRequestId(usageBytes: Uint8Array): string | undefined {
  const { fields } = decodeProtobufFields(usageBytes)
  const f7 = fields.find((f) => f.fieldNumber === 7 && f.wireType === 2 && f.bytes)
  if (!f7?.bytes || f7.bytes.length === 0) return undefined
  const id = decodeUtf8(f7.bytes).trim()
  return id || undefined
}

export function decodeProtobufTimestampMs(bytes: Uint8Array): number | null {
  const { fields } = decodeProtobufFields(bytes)
  let seconds: number | undefined
  let nanos = 0
  for (const f of fields) {
    if (f.fieldNumber === 1 && f.wireType === 0) {
      seconds = safeNonNegNumber(f.varint)
    } else if (f.fieldNumber === 2 && f.wireType === 0) {
      nanos = safeNonNegNumber(f.varint) ?? 0
    }
  }
  if (seconds === undefined) return null
  if (seconds < MIN_VALID_EPOCH_SEC || seconds > MAX_VALID_EPOCH_SEC) return null
  return seconds * 1000 + Math.floor(nanos / 1_000_000)
}

export function decodeAntigravityStepTimestampMs(bytes: Uint8Array): number | null {
  return decodeAntigravityStepInfo(bytes).timestampMs
}

export function decodeAntigravityStepInfo(bytes: Uint8Array): DecodedAntigravityStepInfo {
  const { fields } = decodeProtobufFields(bytes)
  let timestampMs: number | null = null
  // Prefer field 8 (completedAt), fall back to field 1 (createdAt) or field 7
  for (const targetField of [8, 1, 7]) {
    const found = fields.find((f) => f.fieldNumber === targetField && f.wireType === 2 && f.bytes)
    if (found?.bytes) {
      const ts = decodeProtobufTimestampMs(found.bytes)
      if (ts !== null) {
        timestampMs = ts
        break
      }
    }
  }

  // Field 9 embeds the exact usage message (same bytes as gen_metadata field 1.4, including field 7 requestId)
  const f9 = fields.find((f) => f.fieldNumber === 9 && f.wireType === 2 && f.bytes && f.bytes.length > 0)
  if (f9?.bytes) {
    return {
      timestampMs,
      requestId: extractUsageRequestId(f9.bytes),
      usageFingerprint: toBase64(f9.bytes),
      usageBytes: f9.bytes,
      hasUsageField: true
    }
  }

  return { timestampMs, hasUsageField: false }
}

export function buildCanonicalAntigravityUsageKey(usage: {
  modelEnum?: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalOutputReported?: number
}): string {
  return [
    usage.modelEnum ?? '',
    usage.inputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.outputTokens,
    usage.reasoningTokens,
    usage.totalOutputReported ?? ''
  ].join('|')
}

export function decodeAntigravityUsageBytes(
  usageBytes: Uint8Array,
  options: {
    explicitModelName?: string
    fallbackModelNameByEnum?: ReadonlyMap<number, string>
    initialWarnings?: string[]
  } = {}
): DecodedAntigravityUsage | null {
  const warnings = options.initialWarnings ? [...options.initialWarnings] : []
  const usage = decodeProtobufFields(usageBytes)
  if (usage.truncated) {
    warnings.push('Antigravity usage protobuf message (field 1.4) was truncated')
  }

  let modelEnum: number | undefined
  let uncachedInput: number | undefined
  let totalOutput: number | undefined
  let cacheRead: number | undefined
  let thinking: number | undefined
  let visibleOutput: number | undefined
  let requestId: string | undefined

  for (const uf of usage.fields) {
    if (uf.fieldNumber === 7 && uf.wireType === 2 && uf.bytes && uf.bytes.length > 0) {
      const id = decodeUtf8(uf.bytes).trim()
      if (id) requestId = id
      continue
    }
    if (uf.wireType !== 0) continue
    const num = safeNonNegNumber(uf.varint)
    if (num === undefined) continue

    switch (uf.fieldNumber) {
      case 1:
        modelEnum = num
        break
      case 2:
        uncachedInput = num
        break
      case 3:
        totalOutput = num
        break
      case 5:
        cacheRead = num
        break
      case 9:
        thinking = num
        break
      case 10:
        visibleOutput = num
        break
      default:
        if (!KNOWN_USAGE_VARINT_FIELDS.has(uf.fieldNumber)) {
          warnings.push(
            `Unknown Antigravity usage varint field ${uf.fieldNumber}=${num}`
          )
        }
        break
    }
  }

  const inputTokens = uncachedInput ?? 0
  const cacheReadTokens = cacheRead ?? 0
  const cacheWriteTokens = 0
  let reasoningTokens = thinking ?? 0

  let outputTokens: number
  if (visibleOutput !== undefined) {
    outputTokens = visibleOutput
    if (totalOutput !== undefined && thinking !== undefined) {
      if (thinking + visibleOutput !== totalOutput) {
        warnings.push(
          `Antigravity output schema mismatch: thinking(${thinking}) + visible(${visibleOutput}) !== totalOutput(${totalOutput})`
        )
      }
    } else if (totalOutput !== undefined && thinking === undefined && visibleOutput !== totalOutput) {
      const impliedReasoning = totalOutput - visibleOutput
      if (impliedReasoning > 0) {
        reasoningTokens = impliedReasoning
      } else {
        warnings.push(
          `Antigravity output schema mismatch: visible(${visibleOutput}) > totalOutput(${totalOutput})`
        )
      }
    }
  } else if (totalOutput !== undefined) {
    if (reasoningTokens > totalOutput) {
      warnings.push(
        `Antigravity output schema mismatch: thinking(${reasoningTokens}) > totalOutput(${totalOutput})`
      )
    }
    outputTokens = Math.max(0, totalOutput - reasoningTokens)
  } else {
    outputTokens = 0
  }

  if (
    inputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    outputTokens === 0 &&
    reasoningTokens === 0
  ) {
    return null
  }

  const explicitModelName = options.explicitModelName?.trim() || ''
  const hasExplicitModelName = explicitModelName.length > 0
  let modelName = explicitModelName
  if (!modelName) {
    if (modelEnum !== undefined && options.fallbackModelNameByEnum?.has(modelEnum)) {
      modelName = options.fallbackModelNameByEnum.get(modelEnum)!
    } else if (modelEnum !== undefined && KNOWN_MODEL_ENUMS[modelEnum]) {
      modelName = KNOWN_MODEL_ENUMS[modelEnum]!
    } else if (modelEnum !== undefined) {
      modelName = `antigravity-model-${modelEnum}`
    } else {
      modelName = 'antigravity-unknown'
    }
  }

  return {
    modelEnum,
    modelName,
    hasExplicitModelName,
    requestId,
    usageFingerprint: toBase64(usageBytes),
    canonicalUsageKey: buildCanonicalAntigravityUsageKey({
      modelEnum,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalOutputReported: totalOutput
    }),
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalOutputReported: totalOutput,
    warnings
  }
}

export function decodeAntigravityGenMetadata(
  raw: Uint8Array,
  options: { fallbackModelNameByEnum?: ReadonlyMap<number, string> } = {}
): DecodedAntigravityUsage | null {
  const warnings: string[] = []
  const top = decodeProtobufFields(raw)
  if (top.truncated) {
    warnings.push('Antigravity gen_metadata protobuf top-level message was truncated')
  }

  const f1 = top.fields.find((f) => f.fieldNumber === 1 && f.wireType === 2 && f.bytes)
  if (!f1?.bytes) {
    return null
  }

  const inner = decodeProtobufFields(f1.bytes)
  if (inner.truncated) {
    warnings.push('Antigravity gen_metadata field 1 message was truncated')
  }

  let modelName = ''
  let usageBytes: Uint8Array | undefined

  for (const field of inner.fields) {
    if (field.fieldNumber === 19 && field.wireType === 2 && field.bytes) {
      const candidate = decodeUtf8(field.bytes).trim()
      if (candidate) modelName = candidate
    } else if (field.fieldNumber === 4 && field.wireType === 2 && field.bytes) {
      usageBytes = field.bytes
    }
  }

  if (!usageBytes) {
    return null
  }

  return decodeAntigravityUsageBytes(usageBytes, {
    explicitModelName: modelName,
    fallbackModelNameByEnum: options.fallbackModelNameByEnum,
    initialWarnings: warnings
  })
}

export function encodeVarint(value: number | bigint): Uint8Array {
  let v = typeof value === 'bigint' ? value : BigInt(value)
  const out: number[] = []
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return Uint8Array.from(out)
}

export function encodeProtoVarintField(fieldNumber: number, value: number | bigint): Uint8Array {
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 0n)
  const val = encodeVarint(value)
  return Buffer.concat([tag, val])
}

export function encodeProtoBytesField(fieldNumber: number, payload: Uint8Array | string): Uint8Array {
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 2n)
  const len = encodeVarint(bytes.length)
  return Buffer.concat([tag, len, bytes])
}
