import type { PluginSettingsState } from './types.ts'

export const LOCAL_PROVIDER_IDS = [
  'antigravity',
  'codex',
  'kimi',
  'claude',
  'grok',
  'opencode',
  'zcode',
  'hermes',
  'minimax',
  'mimocode',
  'gemini',
  'dsh',
  'cline',
  'roocode',
  'kilocode',
  'pi'
] as const

export const PROVIDER_IDS = [...LOCAL_PROVIDER_IDS, 'orca'] as const

export type LocalProviderId = (typeof LOCAL_PROVIDER_IDS)[number]
export type KnownProviderId = (typeof PROVIDER_IDS)[number]
export type ProviderId = KnownProviderId | (string & {})

const SAFE_REMOTE_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const FORBIDDEN_PROVIDER_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty'
])

export type LegacyProviderSettingKey =
  | 'enableAntigravity'
  | 'enableCodex'
  | 'enableKimi'
  | 'enableClaude'

export interface LocalProviderSpec {
  readonly id: LocalProviderId
  readonly label: string
  readonly legacySettingKey?: LegacyProviderSettingKey
  readonly orcaAgentAliases: readonly string[]
  readonly defaultEnabled: true
}

export const LOCAL_PROVIDER_SPECS = {
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    legacySettingKey: 'enableAntigravity',
    orcaAgentAliases: ['antigravity'],
    defaultEnabled: true
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    legacySettingKey: 'enableCodex',
    orcaAgentAliases: ['codex'],
    defaultEnabled: true
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi CLI / Code',
    legacySettingKey: 'enableKimi',
    orcaAgentAliases: ['kimi', 'kimi-cli', 'kimi-code'],
    defaultEnabled: true
  },
  claude: {
    id: 'claude',
    label: 'Claude Code',
    legacySettingKey: 'enableClaude',
    orcaAgentAliases: ['claude'],
    defaultEnabled: true
  },
  grok: {
    id: 'grok',
    label: 'Grok Build (Cursor)',
    orcaAgentAliases: ['grok', 'grok-build', 'cursor'],
    defaultEnabled: true
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    orcaAgentAliases: ['opencode'],
    defaultEnabled: true
  },
  zcode: {
    id: 'zcode',
    label: 'GLM / ZCode',
    orcaAgentAliases: ['zcode', 'glm'],
    defaultEnabled: true
  },
  hermes: {
    id: 'hermes',
    label: 'Hermes Agent',
    orcaAgentAliases: ['hermes'],
    defaultEnabled: true
  },
  minimax: {
    id: 'minimax',
    label: 'MiniMax Code',
    orcaAgentAliases: ['minimax'],
    defaultEnabled: true
  },
  mimocode: {
    id: 'mimocode',
    label: 'MiMo Code',
    orcaAgentAliases: ['mimocode'],
    defaultEnabled: true
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    orcaAgentAliases: ['gemini', 'gemini-cli'],
    defaultEnabled: true
  },
  dsh: {
    id: 'dsh',
    label: 'DeepSeek Harness',
    orcaAgentAliases: ['dsh', 'deepseek', 'deepseek-harness'],
    defaultEnabled: true
  },
  cline: {
    id: 'cline',
    label: 'Cline',
    orcaAgentAliases: ['cline'],
    defaultEnabled: true
  },
  roocode: {
    id: 'roocode',
    label: 'Roo Code',
    orcaAgentAliases: ['roocode', 'roo-code', 'roo'],
    defaultEnabled: true
  },
  kilocode: {
    id: 'kilocode',
    label: 'Kilo Code',
    orcaAgentAliases: ['kilocode', 'kilo-code', 'kilo'],
    defaultEnabled: true
  },
  pi: {
    id: 'pi',
    label: 'Pi / OMP',
    orcaAgentAliases: ['pi', 'omp', 'oh-my-pi'],
    defaultEnabled: true
  }
} as const satisfies Record<LocalProviderId, LocalProviderSpec>

export const VALID_LOCAL_PROVIDERS: ReadonlySet<LocalProviderId> = new Set<LocalProviderId>(
  LOCAL_PROVIDER_IDS
)

export const VALID_PROVIDERS: ReadonlySet<KnownProviderId> = new Set<KnownProviderId>(PROVIDER_IDS)

export function isLocalProviderId(value: unknown): value is LocalProviderId {
  return typeof value === 'string' && VALID_LOCAL_PROVIDERS.has(value as LocalProviderId)
}

export function isProviderId(value: unknown): value is KnownProviderId {
  return typeof value === 'string' && VALID_PROVIDERS.has(value as KnownProviderId)
}

export function isValidRemoteProviderId(value: unknown): value is ProviderId {
  if (typeof value !== 'string') return false
  if (VALID_PROVIDERS.has(value as KnownProviderId)) return true
  if (!SAFE_REMOTE_PROVIDER_RE.test(value)) return false
  return !FORBIDDEN_PROVIDER_KEYS.has(value)
}

export const PROVIDER_LABELS: Record<KnownProviderId, string> = {
  antigravity: LOCAL_PROVIDER_SPECS.antigravity.label,
  codex: LOCAL_PROVIDER_SPECS.codex.label,
  kimi: LOCAL_PROVIDER_SPECS.kimi.label,
  claude: LOCAL_PROVIDER_SPECS.claude.label,
  grok: LOCAL_PROVIDER_SPECS.grok.label,
  opencode: LOCAL_PROVIDER_SPECS.opencode.label,
  zcode: LOCAL_PROVIDER_SPECS.zcode.label,
  hermes: LOCAL_PROVIDER_SPECS.hermes.label,
  minimax: LOCAL_PROVIDER_SPECS.minimax.label,
  mimocode: LOCAL_PROVIDER_SPECS.mimocode.label,
  gemini: LOCAL_PROVIDER_SPECS.gemini.label,
  dsh: LOCAL_PROVIDER_SPECS.dsh.label,
  cline: LOCAL_PROVIDER_SPECS.cline.label,
  roocode: LOCAL_PROVIDER_SPECS.roocode.label,
  kilocode: LOCAL_PROVIDER_SPECS.kilocode.label,
  pi: LOCAL_PROVIDER_SPECS.pi.label,
  orca: 'Orca Session Fallback'
}

export function formatProviderLabel(provider: string): string {
  if (Object.hasOwn(PROVIDER_LABELS, provider)) {
    return PROVIDER_LABELS[provider as KnownProviderId]
  }
  const cleaned = String(provider || '').trim()
  if (!cleaned) return 'Unknown Provider'
  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function buildAgentToLocalProvider(): Readonly<Record<string, LocalProviderId>> {
  const map: Record<string, LocalProviderId> = Object.create(null)
  for (const id of LOCAL_PROVIDER_IDS) {
    const spec = LOCAL_PROVIDER_SPECS[id]
    for (const alias of spec.orcaAgentAliases) {
      map[alias.toLowerCase()] = id
    }
  }
  return Object.freeze(map)
}

export const AGENT_TO_LOCAL_PROVIDER: Readonly<Record<string, LocalProviderId>> =
  buildAgentToLocalProvider()

export type ProviderToggleSettings = Pick<
  PluginSettingsState,
  'enableAntigravity' | 'enableCodex' | 'enableKimi' | 'enableClaude' | 'disabledProviders'
>

export function isLocalProviderEnabled(
  provider: LocalProviderId,
  settings: ProviderToggleSettings
): boolean {
  const spec: LocalProviderSpec = LOCAL_PROVIDER_SPECS[provider]
  if (spec.legacySettingKey) {
    return settings[spec.legacySettingKey]
  }
  return !settings.disabledProviders.includes(provider)
}
