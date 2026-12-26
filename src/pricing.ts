import type { ModelPricing, PricingTable, TokenCounts } from './types.ts'

export const DEFAULT_PRICING_TABLE: PricingTable = {
  // Gemini / Antigravity models (USD per 1M tokens)
  'gemini-4-neon': {
    inputPer1M: 1.5,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 0.375,
    outputPer1M: 10.0,
    reasoningPer1M: 10.0
  },
  'gemini-4-helium': {
    inputPer1M: 1.0,
    cacheReadPer1M: 0.1,
    cacheWritePer1M: 0.25,
    outputPer1M: 6.0,
    reasoningPer1M: 6.0
  },
  'gemini-4-carbon': {
    inputPer1M: 0.5,
    cacheReadPer1M: 0.05,
    cacheWritePer1M: 0.125,
    outputPer1M: 3.0,
    reasoningPer1M: 3.0
  },
  'gemini-4-hydrogen': {
    inputPer1M: 0.3,
    cacheReadPer1M: 0.03,
    cacheWritePer1M: 0.075,
    outputPer1M: 2.0,
    reasoningPer1M: 2.0
  },
  'gemini-3.8-flash': {
    inputPer1M: 0.15,
    cacheReadPer1M: 0.015,
    cacheWritePer1M: 0.04,
    outputPer1M: 0.6,
    reasoningPer1M: 0.6
  },
  'gemini-3.1-pro': {
    inputPer1M: 1.25,
    cacheReadPer1M: 0.125,
    cacheWritePer1M: 0.31,
    outputPer1M: 10.0,
    reasoningPer1M: 10.0
  },
  'gemini-2.5-pro': {
    inputPer1M: 1.25,
    cacheReadPer1M: 0.125,
    cacheWritePer1M: 0.31,
    outputPer1M: 10.0,
    reasoningPer1M: 10.0
  },
  'gemini-2.5-flash': {
    inputPer1M: 0.15,
    cacheReadPer1M: 0.015,
    cacheWritePer1M: 0.04,
    outputPer1M: 0.6,
    reasoningPer1M: 0.6
  },
  // OpenAI / Codex models
  'gpt-6': {
    inputPer1M: 2.0,
    cacheReadPer1M: 0.2,
    cacheWritePer1M: 0.5,
    outputPer1M: 12.0,
    reasoningPer1M: 12.0
  },
  'gpt-5': {
    inputPer1M: 1.25,
    cacheReadPer1M: 0.125,
    cacheWritePer1M: 0.31,
    outputPer1M: 10.0,
    reasoningPer1M: 10.0
  },
  'gpt-4.1': {
    inputPer1M: 2.0,
    cacheReadPer1M: 0.5,
    cacheWritePer1M: 0.5,
    outputPer1M: 8.0,
    reasoningPer1M: 8.0
  },
  'o3': {
    inputPer1M: 2.0,
    cacheReadPer1M: 0.5,
    cacheWritePer1M: 0.5,
    outputPer1M: 8.0,
    reasoningPer1M: 8.0
  },
  'o4-mini': {
    inputPer1M: 1.1,
    cacheReadPer1M: 0.275,
    cacheWritePer1M: 0.275,
    outputPer1M: 4.4,
    reasoningPer1M: 4.4
  },
  // Anthropic / Claude Code models
  'claude-opus-4': {
    inputPer1M: 15.0,
    cacheReadPer1M: 1.5,
    cacheWritePer1M: 18.75,
    outputPer1M: 75.0,
    reasoningPer1M: 75.0
  },
  'claude-sonnet-4': {
    inputPer1M: 3.0,
    cacheReadPer1M: 0.3,
    cacheWritePer1M: 3.75,
    outputPer1M: 15.0,
    reasoningPer1M: 15.0
  },
  'claude-3-7-sonnet': {
    inputPer1M: 3.0,
    cacheReadPer1M: 0.3,
    cacheWritePer1M: 3.75,
    outputPer1M: 15.0,
    reasoningPer1M: 15.0
  },
  'claude-haiku-4': {
    inputPer1M: 0.8,
    cacheReadPer1M: 0.08,
    cacheWritePer1M: 1.0,
    outputPer1M: 4.0,
    reasoningPer1M: 4.0
  },
  // Kimi CLI / Code models
  'kimi-for-coding': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.5,
    reasoningPer1M: 2.5
  },
  'kimi-k3': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.5,
    reasoningPer1M: 2.5
  },
  'k3.2': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.5,
    reasoningPer1M: 2.5
  },
  'k3.1': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.5,
    reasoningPer1M: 2.5
  },
  'kimi-k2.5': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.5,
    reasoningPer1M: 2.5
  },
  'kimi-k2': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.5,
    reasoningPer1M: 2.5
  },
  // xAI / Grok models
  'grok-4.7': {
    inputPer1M: 2.0,
    cacheReadPer1M: 0.5,
    cacheWritePer1M: 2.0,
    outputPer1M: 6.0,
    reasoningPer1M: 6.0
  },
  'grok-4': {
    inputPer1M: 3.0,
    cacheReadPer1M: 0.75,
    cacheWritePer1M: 3.0,
    outputPer1M: 15.0,
    reasoningPer1M: 15.0
  },
  'grok-3': {
    inputPer1M: 3.0,
    cacheReadPer1M: 0.75,
    cacheWritePer1M: 3.0,
    outputPer1M: 15.0,
    reasoningPer1M: 15.0
  },
  'grok-code': {
    inputPer1M: 0.2,
    cacheReadPer1M: 0.02,
    cacheWritePer1M: 0.2,
    outputPer1M: 1.5,
    reasoningPer1M: 1.5
  },
  // Zhipu / GLM models
  'glm-5': {
    inputPer1M: 1.0,
    cacheReadPer1M: 0.2,
    cacheWritePer1M: 1.0,
    outputPer1M: 3.2,
    reasoningPer1M: 3.2
  },
  'glm-4.7': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.11,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.2,
    reasoningPer1M: 2.2
  },
  'glm-4.5': {
    inputPer1M: 0.6,
    cacheReadPer1M: 0.11,
    cacheWritePer1M: 0.6,
    outputPer1M: 2.2,
    reasoningPer1M: 2.2
  },
  // MiniMax models
  'minimax-m2.7': {
    inputPer1M: 0.3,
    cacheReadPer1M: 0.03,
    cacheWritePer1M: 0.375,
    outputPer1M: 1.2,
    reasoningPer1M: 1.2
  },
  'minimax-m2': {
    inputPer1M: 0.3,
    cacheReadPer1M: 0.03,
    cacheWritePer1M: 0.375,
    outputPer1M: 1.2,
    reasoningPer1M: 1.2
  },
  // DeepSeek models
  'deepseek-v4': {
    inputPer1M: 0.55,
    cacheReadPer1M: 0.14,
    cacheWritePer1M: 0.55,
    outputPer1M: 2.19,
    reasoningPer1M: 2.19
  },
  'deepseek-r1': {
    inputPer1M: 0.55,
    cacheReadPer1M: 0.14,
    cacheWritePer1M: 0.55,
    outputPer1M: 2.19,
    reasoningPer1M: 2.19
  },
  'deepseek-v3': {
    inputPer1M: 0.27,
    cacheReadPer1M: 0.07,
    cacheWritePer1M: 0.27,
    outputPer1M: 1.1,
    reasoningPer1M: 1.1
  },
  // Xiaomi / MiMo models
  'mimo': {
    inputPer1M: 0.2,
    cacheReadPer1M: 0.04,
    cacheWritePer1M: 0.2,
    outputPer1M: 0.8,
    reasoningPer1M: 0.8
  },
  // Local / Open-weight models (default 0 unless customized)
  'qwen': {
    inputPer1M: 0.0,
    cacheReadPer1M: 0.0,
    cacheWritePer1M: 0.0,
    outputPer1M: 0.0,
    reasoningPer1M: 0.0
  },
  // Fallback default
  default: {
    inputPer1M: 1.0,
    cacheReadPer1M: 0.1,
    cacheWritePer1M: 0.25,
    outputPer1M: 4.0,
    reasoningPer1M: 4.0
  }
}

export function cloneDefaultPricing(): PricingTable {
  const out: PricingTable = {}
  for (const [k, v] of Object.entries(DEFAULT_PRICING_TABLE)) {
    out[k] = { ...v }
  }
  return out
}

const FORBIDDEN_PRICING_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function parsePricingRate(x: unknown, fallback: number): number {
  if (typeof x === 'number') {
    return Number.isFinite(x) && x >= 0 ? x : fallback
  }
  if (typeof x === 'string') {
    const trimmed = x.trim()
    if (!trimmed) return fallback
    const n = Number(trimmed)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  return fallback
}

export function sanitizePricingTable(raw: unknown): PricingTable {
  const base = cloneDefaultPricing()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const canonKey = key.trim().toLowerCase()
    if (
      !canonKey ||
      FORBIDDEN_PRICING_KEYS.has(canonKey) ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      continue
    }
    const v = value as Record<string, unknown>
    const existing = Object.hasOwn(base, canonKey)
      ? base[canonKey]!
      : DEFAULT_PRICING_TABLE.default!
    base[canonKey] = {
      inputPer1M: parsePricingRate(v.inputPer1M, existing.inputPer1M),
      cacheReadPer1M: parsePricingRate(v.cacheReadPer1M, existing.cacheReadPer1M),
      cacheWritePer1M: parsePricingRate(v.cacheWritePer1M, existing.cacheWritePer1M),
      outputPer1M: parsePricingRate(v.outputPer1M, existing.outputPer1M),
      reasoningPer1M: parsePricingRate(v.reasoningPer1M, existing.reasoningPer1M)
    }
  }
  return base
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesModelKey(normModel: string, normKey: string): boolean {
  if (normModel === normKey) return true
  const escaped = escapeRegExp(normKey)
  const boundaryRe = new RegExp(`(^|[-_/.:\\s])${escaped}($|[-_/.:\\s])`)
  if (boundaryRe.test(normModel)) return true
  // Allow version suffixes directly attached to family names (with or without vendor prefix),
  // e.g. "qwen3.8-flash" or "ollama/qwen3.8-flash" -> "qwen".
  if (normKey.length >= 4) {
    const attachedVersionRe = new RegExp(`(^|[-_/.:\\s])${escaped}[0-9._:/-]`)
    if (attachedVersionRe.test(normModel)) return true
  }
  return false
}

export function resolveModelPricing(model: string, table: PricingTable): ModelPricing {
  const norm = model.trim().toLowerCase()
  if (!norm) return table.default ?? DEFAULT_PRICING_TABLE.default!

  // 1. Exact match (case-insensitive)
  for (const [key, pricing] of Object.entries(table)) {
    if (key.toLowerCase() === norm) return pricing
  }

  // 2. Longest token-boundary / prefix match (excluding 'default')
  let bestKey = ''
  let bestPricing: ModelPricing | undefined
  for (const [key, pricing] of Object.entries(table)) {
    if (key === 'default') continue
    const k = key.toLowerCase()
    if (matchesModelKey(norm, k)) {
      if (k.length > bestKey.length) {
        bestKey = k
        bestPricing = pricing
      }
    }
  }
  if (bestPricing) return bestPricing

  // 3. Family heuristics (token-boundary aware; check vendor/family prefixes before generic tier names like "flash")
  if (matchesModelKey(norm, 'opus')) return table['claude-opus-4'] ?? DEFAULT_PRICING_TABLE['claude-opus-4']!
  if (matchesModelKey(norm, 'sonnet')) return table['claude-sonnet-4'] ?? DEFAULT_PRICING_TABLE['claude-sonnet-4']!
  if (matchesModelKey(norm, 'haiku')) return table['claude-haiku-4'] ?? DEFAULT_PRICING_TABLE['claude-haiku-4']!
  if (matchesModelKey(norm, 'kimi') || matchesModelKey(norm, 'k3')) {
    return table['kimi-k3'] ?? table['kimi-for-coding'] ?? DEFAULT_PRICING_TABLE['kimi-k3']!
  }
  if (matchesModelKey(norm, 'grok')) return table['grok-4'] ?? DEFAULT_PRICING_TABLE['grok-4']!
  if (matchesModelKey(norm, 'glm')) return table['glm-5'] ?? DEFAULT_PRICING_TABLE['glm-5']!
  if (matchesModelKey(norm, 'minimax')) return table['minimax-m2'] ?? DEFAULT_PRICING_TABLE['minimax-m2']!
  if (matchesModelKey(norm, 'deepseek')) return table['deepseek-v3'] ?? DEFAULT_PRICING_TABLE['deepseek-v3']!
  if (matchesModelKey(norm, 'mimo')) return table['mimo'] ?? DEFAULT_PRICING_TABLE['mimo']!
  if (matchesModelKey(norm, 'qwen')) return table['qwen'] ?? DEFAULT_PRICING_TABLE['qwen']!
  if (matchesModelKey(norm, 'flash')) return table['gemini-3.8-flash'] ?? DEFAULT_PRICING_TABLE['gemini-3.8-flash']!
  if (matchesModelKey(norm, 'gemini')) return table['gemini-4-neon'] ?? DEFAULT_PRICING_TABLE['gemini-4-neon']!
  if (matchesModelKey(norm, 'codex') || matchesModelKey(norm, 'gpt')) {
    return table['gpt-5'] ?? DEFAULT_PRICING_TABLE['gpt-5']!
  }

  return table.default ?? DEFAULT_PRICING_TABLE.default!
}

export function estimateCostUsd(
  model: string,
  counts: TokenCounts,
  table: PricingTable = DEFAULT_PRICING_TABLE
): number {
  const p = resolveModelPricing(model, table)
  const cost =
    (counts.inputTokens * p.inputPer1M +
      counts.cacheReadTokens * p.cacheReadPer1M +
      counts.cacheWriteTokens * p.cacheWritePer1M +
      counts.outputTokens * p.outputPer1M +
      counts.reasoningTokens * p.reasoningPer1M) /
    1_000_000
  return Number.isFinite(cost) && cost >= 0 ? cost : 0
}
