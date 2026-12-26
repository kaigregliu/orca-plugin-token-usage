import type { JsonValue } from 'orca/worker'

/**
 * Recursively converts any JS value into a strict JSON-compatible value that satisfies
 * Orca's live Host API IPC and storage Zod schemas:
 * - Omits object keys whose values are `undefined`, `function`, or `symbol`
 * - Converts `bigint` to finite `number`
 * - Replaces non-finite numbers (`NaN`, `Infinity`, `-Infinity`) with `0`
 * - Converts `undefined` / illegal array items to `null`
 * - Ensures every object is a fresh plain object (`Object.prototype`)
 */
export function toStrictJson(value: unknown): JsonValue {
  if (value === null) return null

  const t = typeof value
  if (t === 'string' || t === 'boolean') return value as string | boolean
  if (t === 'number') {
    return Number.isFinite(value as number) ? (value as number) : 0
  }
  if (t === 'bigint') {
    const n = Number(value as bigint)
    return Number.isFinite(n) ? n : 0
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol') {
    return null
  }

  if (Array.isArray(value)) {
    const out: JsonValue[] = new Array(value.length)
    for (let i = 0; i < value.length; i++) {
      out[i] = i in value ? toStrictJson(value[i]) : null
    }
    return out
  }

  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? value.toISOString() : null
  }

  if (t === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const prop = (value as Record<string, unknown>)[key]
      const pt = typeof prop
      if (pt === 'undefined' || pt === 'function' || pt === 'symbol') {
        continue
      }
      const clean = toStrictJson(prop)
      if (key === '__proto__') {
        Object.defineProperty(out, key, {
          value: clean,
          enumerable: true,
          writable: true,
          configurable: true
        })
      } else {
        out[key] = clean
      }
    }
    return out
  }

  return null
}

/**
 * Strictly validates that `value` contains ONLY legal JSON primitives, arrays, and plain objects:
 * throws an Error naming the exact path on any `undefined` property value, `BigInt`, `NaN`,
 * `Infinity`, `-Infinity`, `Function`, `Symbol`, or non-plain object instance.
 */
export function assertStrictJson(value: unknown, path = '$'): void {
  if (value === null) return

  const t = typeof value
  if (t === 'string' || t === 'boolean') return

  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error(`Strict JSON violation at ${path}: non-finite number (${String(value)})`)
    }
    return
  }

  if (t === 'undefined' || t === 'bigint' || t === 'function' || t === 'symbol') {
    throw new Error(`Strict JSON violation at ${path}: illegal type "${t}"`)
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertStrictJson(value[i], `${path}[${i}]`)
    }
    return
  }

  if (t === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      const name = (proto as { constructor?: { name?: string } } | null)?.constructor?.name ?? 'unknown'
      throw new Error(`Strict JSON violation at ${path}: non-plain object (${name})`)
    }
    for (const key of Object.keys(value as Record<string, unknown>)) {
      assertStrictJson((value as Record<string, unknown>)[key], `${path}.${key}`)
    }
    return
  }

  throw new Error(`Strict JSON violation at ${path}: unsupported type "${t}"`)
}
