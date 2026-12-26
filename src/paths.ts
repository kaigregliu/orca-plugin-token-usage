import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CustomSourcePath, DiscoveredSourcePath, LocalProviderId } from './types.ts'

export interface PathDiscoveryDeps {
  platform: NodeJS.Platform
  homeDir: string
  env: Record<string, string | undefined>
  enableWsl: boolean
  customPaths?: CustomSourcePath[]
  existsSync?: (p: string) => boolean
  readdirSync?: (p: string) => string[]
  isDirectory?: (p: string) => boolean
  listWslDistros?: () => string[]
}

function defaultIsDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function defaultReaddirSync(p: string): string[] {
  try {
    return fs.readdirSync(p)
  } catch {
    return []
  }
}

export function listRunningWslDistrosAsync(): Promise<string[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  return new Promise((resolve) => {
    execFile(
      'wsl.exe',
      ['-l', '-q', '--running'],
      { timeout: 2500, windowsHide: true, encoding: 'buffer' },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([])
          return
        }
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
        const decoded = buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8')
        const distros = decoded
          .split(/\r?\n/)
          .map((line) => line.replace(/\0/g, '').trim())
          .filter((line) => line.length > 0)
        resolve(distros)
      }
    )
  })
}

export function normalizePathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const cleaned = p.replace(/[\\/]+$/, '')
  return platform === 'win32' ? cleaned.toLowerCase().replace(/\//g, '\\') : cleaned
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts)
}

function editorGlobalStorageRoot(
  platform: NodeJS.Platform,
  homeDir: string,
  env: Record<string, string | undefined>,
  editor: string
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA || joinForPlatform(platform, homeDir, 'AppData', 'Roaming')
    return joinForPlatform(platform, appData, editor, 'User', 'globalStorage')
  }
  if (platform === 'darwin') {
    return joinForPlatform(
      platform,
      homeDir,
      'Library',
      'Application Support',
      editor,
      'User',
      'globalStorage'
    )
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
    ? expandLeadingTilde(env.XDG_CONFIG_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.config')
  return joinForPlatform(platform, xdgConfig, editor, 'User', 'globalStorage')
}

export function expandLeadingTilde(
  rawPath: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const rest = trimmed.slice(2)
    return joinForPlatform(platform, homeDir, rest)
  }
  return trimmed
}

export function discoverLocalPaths(deps: PathDiscoveryDeps): DiscoveredSourcePath[] {
  const {
    platform,
    homeDir,
    env,
    enableWsl,
    customPaths = [],
    existsSync = fs.existsSync,
    readdirSync = defaultReaddirSync,
    isDirectory = defaultIsDirectory,
    listWslDistros = () => []
  } = deps

  const results: DiscoveredSourcePath[] = []
  const seen = new Set<string>()

  const pushPath = (entry: Omit<DiscoveredSourcePath, 'id'>): void => {
    const key = `${entry.provider}::${normalizePathKey(entry.path, platform)}`
    if (seen.has(key)) return
    seen.add(key)
    results.push({
      ...entry,
      id: `${entry.provider}:${entry.env}:${results.length}`
    })
  }

  // 1. Antigravity: Orca internal agy-sessions/<hash> (custom ORCA_USER_DATA_PATH profile + OS default)
  const orcaAgyRoots: string[] = []
  const addOrcaAgyRoot = (root: string): void => {
    const norm = normalizePathKey(root, platform)
    if (!orcaAgyRoots.some((r) => normalizePathKey(r, platform) === norm)) {
      orcaAgyRoots.push(root)
    }
  }

  if (env.ORCA_USER_DATA_PATH && env.ORCA_USER_DATA_PATH.trim()) {
    const customUserData = expandLeadingTilde(env.ORCA_USER_DATA_PATH, homeDir, platform)
    addOrcaAgyRoot(joinForPlatform(platform, customUserData, 'agy-sessions'))
  }

  if (platform === 'win32') {
    const appData = env.APPDATA || joinForPlatform(platform, homeDir, 'AppData', 'Roaming')
    addOrcaAgyRoot(joinForPlatform(platform, appData, 'orca', 'agy-sessions'))
  } else if (platform === 'darwin') {
    addOrcaAgyRoot(
      joinForPlatform(
        platform,
        homeDir,
        'Library',
        'Application Support',
        'orca',
        'agy-sessions'
      )
    )
  } else {
    const xdgConfig =
      env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
        ? expandLeadingTilde(env.XDG_CONFIG_HOME, homeDir, platform)
        : joinForPlatform(platform, homeDir, '.config')
    addOrcaAgyRoot(joinForPlatform(platform, xdgConfig, 'orca', 'agy-sessions'))
  }

  let anyOrcaRootExists = false
  for (const orcaAgyRoot of orcaAgyRoots) {
    if (existsSync(orcaAgyRoot)) {
      anyOrcaRootExists = true
      const hashes = readdirSync(orcaAgyRoot)
      let addedAny = false
      for (const h of hashes) {
        const hashDir = joinForPlatform(platform, orcaAgyRoot, h)
        if (!isDirectory(hashDir)) continue
        const convDir = joinForPlatform(platform, hashDir, 'conversations')
        if (
          existsSync(convDir) ||
          existsSync(joinForPlatform(platform, hashDir, 'conversation_summaries.db'))
        ) {
          pushPath({
            provider: 'antigravity',
            path: hashDir,
            label: `Orca Antigravity (${h.slice(0, 8)})`,
            origin: 'orca',
            env: 'native',
            custom: false,
            exists: true
          })
          addedAny = true
        }
      }
      if (!addedAny) {
        pushPath({
          provider: 'antigravity',
          path: orcaAgyRoot,
          label: 'Orca Antigravity',
          origin: 'orca',
          env: 'native',
          custom: false,
          exists: true
        })
      }
    }
  }
  if (!anyOrcaRootExists && orcaAgyRoots.length > 0) {
    pushPath({
      provider: 'antigravity',
      path: orcaAgyRoots[0]!,
      label: 'Orca Antigravity',
      origin: 'orca',
      env: 'native',
      custom: false,
      exists: false
    })
  }

  // Antigravity External IDE & CLI
  const agyIde = joinForPlatform(platform, homeDir, '.gemini', 'antigravity')
  pushPath({
    provider: 'antigravity',
    path: agyIde,
    label: 'Antigravity IDE',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(agyIde)
  })

  const agyCli = joinForPlatform(platform, homeDir, '.gemini', 'antigravity-cli')
  pushPath({
    provider: 'antigravity',
    path: agyCli,
    label: 'Antigravity CLI',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(agyCli)
  })

  // 2. Codex: $CODEX_HOME/sessions or ~/.codex/sessions (supports leading ~)
  const codexHome = env.CODEX_HOME?.trim()
    ? expandLeadingTilde(env.CODEX_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.codex')
  const codexSessions = joinForPlatform(platform, codexHome, 'sessions')
  pushPath({
    provider: 'codex',
    path: codexSessions,
    label: env.CODEX_HOME?.trim() ? 'Codex ($CODEX_HOME)' : 'Codex Sessions',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(codexSessions)
  })

  // 3. Kimi CLI / Code: $KIMI_SHARE_DIR/sessions (~/.kimi/sessions) and $KIMI_CODE_HOME/sessions (~/.kimi-code/sessions)
  const kimiShareDir = env.KIMI_SHARE_DIR?.trim()
    ? expandLeadingTilde(env.KIMI_SHARE_DIR, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.kimi')
  const kimiSessions = joinForPlatform(platform, kimiShareDir, 'sessions')
  pushPath({
    provider: 'kimi',
    path: kimiSessions,
    label: env.KIMI_SHARE_DIR?.trim() ? 'Kimi CLI ($KIMI_SHARE_DIR)' : 'Kimi CLI Sessions',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(kimiSessions)
  })
  const kimiCodeHome = env.KIMI_CODE_HOME?.trim()
    ? expandLeadingTilde(env.KIMI_CODE_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.kimi-code')
  const kimiCodeSessions = joinForPlatform(platform, kimiCodeHome, 'sessions')
  if (env.KIMI_CODE_HOME?.trim() || existsSync(kimiCodeSessions)) {
    pushPath({
      provider: 'kimi',
      path: kimiCodeSessions,
      label: env.KIMI_CODE_HOME?.trim() ? 'Kimi Code ($KIMI_CODE_HOME)' : 'Kimi Code Sessions',
      origin: 'external',
      env: 'native',
      custom: false,
      exists: existsSync(kimiCodeSessions)
    })
  }

  // 4. Claude Code: $CLAUDE_CONFIG_DIR/projects or ~/.claude/projects (supports leading ~)
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim()
    ? expandLeadingTilde(env.CLAUDE_CONFIG_DIR, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.claude')
  const claudeProjects = joinForPlatform(platform, claudeHome, 'projects')
  pushPath({
    provider: 'claude',
    path: claudeProjects,
    label: env.CLAUDE_CONFIG_DIR?.trim() ? 'Claude Code ($CLAUDE_CONFIG_DIR)' : 'Claude Code Projects',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(claudeProjects)
  })

  const xdgDataHome = env.XDG_DATA_HOME?.trim()
    ? expandLeadingTilde(env.XDG_DATA_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.local', 'share')

  // 5. Grok Build (Cursor): $GROK_HOME/sessions or ~/.grok/sessions
  const grokHome = env.GROK_HOME?.trim()
    ? expandLeadingTilde(env.GROK_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.grok')
  const grokSessions = joinForPlatform(platform, grokHome, 'sessions')
  pushPath({
    provider: 'grok',
    path: grokSessions,
    label: env.GROK_HOME?.trim() ? 'Grok Build ($GROK_HOME)' : 'Grok Build Sessions',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(grokSessions)
  })

  // 6. OpenCode: $OPENCODE_DATA_DIR else $XDG_DATA_HOME/opencode or ~/.local/share/opencode
  const opencodeDir = env.OPENCODE_DATA_DIR?.trim()
    ? expandLeadingTilde(env.OPENCODE_DATA_DIR, homeDir, platform)
    : joinForPlatform(platform, xdgDataHome, 'opencode')
  pushPath({
    provider: 'opencode',
    path: opencodeDir,
    label: env.OPENCODE_DATA_DIR?.trim() ? 'OpenCode ($OPENCODE_DATA_DIR)' : 'OpenCode Data',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(opencodeDir)
  })

  // 7. GLM / ZCode: $ZCODE_HOME/cli/db or ~/.zcode/cli/db
  const zcodeHome = env.ZCODE_HOME?.trim()
    ? expandLeadingTilde(env.ZCODE_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.zcode')
  const zcodeDb = joinForPlatform(platform, zcodeHome, 'cli', 'db')
  pushPath({
    provider: 'zcode',
    path: zcodeDb,
    label: env.ZCODE_HOME?.trim() ? 'GLM / ZCode ($ZCODE_HOME)' : 'GLM / ZCode DB',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(zcodeDb)
  })

  // 8. Hermes Agent: $HERMES_HOME else Windows %LOCALAPPDATA%\hermes (+ ~/.hermes if exists) or macOS/Linux ~/.hermes
  if (env.HERMES_HOME?.trim()) {
    const hermesHome = expandLeadingTilde(env.HERMES_HOME, homeDir, platform)
    pushPath({
      provider: 'hermes',
      path: hermesHome,
      label: 'Hermes Agent ($HERMES_HOME)',
      origin: 'external',
      env: 'native',
      custom: false,
      exists: existsSync(hermesHome)
    })
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || joinForPlatform(platform, homeDir, 'AppData', 'Local')
    const hermesLocal = joinForPlatform(platform, localAppData, 'hermes')
    pushPath({
      provider: 'hermes',
      path: hermesLocal,
      label: 'Hermes Agent',
      origin: 'external',
      env: 'native',
      custom: false,
      exists: existsSync(hermesLocal)
    })
    const hermesDot = joinForPlatform(platform, homeDir, '.hermes')
    if (existsSync(hermesDot)) {
      pushPath({
        provider: 'hermes',
        path: hermesDot,
        label: 'Hermes Agent (~/.hermes)',
        origin: 'external',
        env: 'native',
        custom: false,
        exists: true
      })
    }
  } else {
    const hermesDot = joinForPlatform(platform, homeDir, '.hermes')
    pushPath({
      provider: 'hermes',
      path: hermesDot,
      label: 'Hermes Agent',
      origin: 'external',
      env: 'native',
      custom: false,
      exists: existsSync(hermesDot)
    })
  }

  // 9. MiniMax Code: $MINIMAX_HOME or ~/.minimax
  const minimaxHome = env.MINIMAX_HOME?.trim()
    ? expandLeadingTilde(env.MINIMAX_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.minimax')
  pushPath({
    provider: 'minimax',
    path: minimaxHome,
    label: env.MINIMAX_HOME?.trim() ? 'MiniMax Code ($MINIMAX_HOME)' : 'MiniMax Code',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(minimaxHome)
  })

  // 10. MiMo Code: $MIMOCODE_DATA_DIR else $XDG_DATA_HOME/mimocode or ~/.local/share/mimocode
  const mimocodeDir = env.MIMOCODE_DATA_DIR?.trim()
    ? expandLeadingTilde(env.MIMOCODE_DATA_DIR, homeDir, platform)
    : joinForPlatform(platform, xdgDataHome, 'mimocode')
  pushPath({
    provider: 'mimocode',
    path: mimocodeDir,
    label: env.MIMOCODE_DATA_DIR?.trim() ? 'MiMo Code ($MIMOCODE_DATA_DIR)' : 'MiMo Code Data',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(mimocodeDir)
  })

  // 11. Gemini CLI: $GEMINI_CLI_HOME/.gemini/tmp (per official GEMINI_CLI_HOME semantics) or ~/.gemini/tmp
  let geminiTmp: string
  if (env.GEMINI_CLI_HOME?.trim()) {
    const expanded = expandLeadingTilde(env.GEMINI_CLI_HOME, homeDir, platform).replace(/[\\/]+$/, '')
    const base = path.posix.basename(expanded.replace(/\\/g, '/')).toLowerCase()
    if (base === '.gemini') {
      geminiTmp = joinForPlatform(platform, expanded, 'tmp')
    } else {
      const nestedTmp = joinForPlatform(platform, expanded, '.gemini', 'tmp')
      const directTmp = joinForPlatform(platform, expanded, 'tmp')
      geminiTmp = !existsSync(nestedTmp) && existsSync(directTmp) ? directTmp : nestedTmp
    }
  } else {
    geminiTmp = joinForPlatform(platform, homeDir, '.gemini', 'tmp')
  }
  pushPath({
    provider: 'gemini',
    path: geminiTmp,
    label: env.GEMINI_CLI_HOME?.trim() ? 'Gemini CLI ($GEMINI_CLI_HOME)' : 'Gemini CLI Sessions',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(geminiTmp)
  })

  // 12. DeepSeek Harness (dsh): $DSH_HOME or ~/.dsh
  const dshHome = env.DSH_HOME?.trim()
    ? expandLeadingTilde(env.DSH_HOME, homeDir, platform)
    : joinForPlatform(platform, homeDir, '.dsh')
  pushPath({
    provider: 'dsh',
    path: dshHome,
    label: env.DSH_HOME?.trim() ? 'DeepSeek Harness ($DSH_HOME)' : 'DeepSeek Harness',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(dshHome)
  })

  // 13. Cline / Roo Code / Kilo Code (VS Code primary + secondary editor globalStorage)
  const secondaryEditors = [
    'Code - Insiders',
    'Cursor',
    'Windsurf',
    'Antigravity',
    'VSCodium'
  ] as const
  const clineFamilySpecs: readonly {
    provider: 'cline' | 'roocode' | 'kilocode'
    name: string
    primaryExtId: string
    secondaryExtIds: readonly string[]
  }[] = [
    {
      provider: 'cline',
      name: 'Cline',
      primaryExtId: 'saoudrizwan.claude-dev',
      secondaryExtIds: ['cline.cline']
    },
    {
      provider: 'roocode',
      name: 'Roo Code',
      primaryExtId: 'rooveterinaryinc.roo-cline',
      secondaryExtIds: []
    },
    {
      provider: 'kilocode',
      name: 'Kilo Code',
      primaryExtId: 'kilocode.kilo-code',
      secondaryExtIds: []
    }
  ]

  const primaryGlobalStorage = editorGlobalStorageRoot(platform, homeDir, env, 'Code')
  for (const spec of clineFamilySpecs) {
    const primaryExtPath = joinForPlatform(platform, primaryGlobalStorage, spec.primaryExtId)
    pushPath({
      provider: spec.provider,
      path: primaryExtPath,
      label: `${spec.name} (VS Code)`,
      origin: 'external',
      env: 'native',
      custom: false,
      exists: existsSync(primaryExtPath)
    })

    for (const secExtId of spec.secondaryExtIds) {
      const altPath = joinForPlatform(platform, primaryGlobalStorage, secExtId)
      if (existsSync(altPath)) {
        pushPath({
          provider: spec.provider,
          path: altPath,
          label: `${spec.name} (VS Code · ${secExtId})`,
          origin: 'external',
          env: 'native',
          custom: false,
          exists: true
        })
      }
    }

    const allExtIds = [spec.primaryExtId, ...spec.secondaryExtIds]
    for (const editor of secondaryEditors) {
      const editorStorage = editorGlobalStorageRoot(platform, homeDir, env, editor)
      for (const extId of allExtIds) {
        const extPath = joinForPlatform(platform, editorStorage, extId)
        if (existsSync(extPath)) {
          pushPath({
            provider: spec.provider,
            path: extPath,
            label: `${spec.name} (${editor})`,
            origin: 'external',
            env: 'native',
            custom: false,
            exists: true
          })
        }
      }
    }
  }

  // Standalone Cline CLI (~/.cline/data/tasks or $CLINE_DIR/data/tasks)
  const clineCliRoot = env.CLINE_DIR?.trim()
    ? joinForPlatform(platform, expandLeadingTilde(env.CLINE_DIR, homeDir, platform), 'data')
    : joinForPlatform(platform, homeDir, '.cline', 'data')
  const clineCliTasks = joinForPlatform(platform, clineCliRoot, 'tasks')
  if (env.CLINE_DIR?.trim() || existsSync(clineCliTasks)) {
    pushPath({
      provider: 'cline',
      path: clineCliRoot,
      label: env.CLINE_DIR?.trim() ? 'Cline CLI ($CLINE_DIR)' : 'Cline CLI',
      origin: 'external',
      env: 'native',
      custom: false,
      exists: existsSync(clineCliTasks)
    })
  }

  // 14. Pi / Oh-My-Pi: $PI_CODING_AGENT_SESSION_DIR -> $PI_CODING_AGENT_DIR/sessions -> ~/.pi/agent/sessions (+ ~/.omp/agent/sessions)
  let piSessions: string
  let piLabel: string
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) {
    piSessions = expandLeadingTilde(env.PI_CODING_AGENT_SESSION_DIR, homeDir, platform)
    piLabel = 'Pi ($PI_CODING_AGENT_SESSION_DIR)'
  } else if (env.PI_CODING_AGENT_DIR?.trim()) {
    piSessions = joinForPlatform(
      platform,
      expandLeadingTilde(env.PI_CODING_AGENT_DIR, homeDir, platform),
      'sessions'
    )
    piLabel = 'Pi ($PI_CODING_AGENT_DIR)'
  } else {
    piSessions = joinForPlatform(platform, homeDir, '.pi', 'agent', 'sessions')
    piLabel = 'Pi Sessions'
  }
  pushPath({
    provider: 'pi',
    path: piSessions,
    label: piLabel,
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(piSessions)
  })

  const ompSessions = joinForPlatform(platform, homeDir, '.omp', 'agent', 'sessions')
  if (existsSync(ompSessions)) {
    pushPath({
      provider: 'pi',
      path: ompSessions,
      label: 'Oh-My-Pi Sessions',
      origin: 'external',
      env: 'native',
      custom: false,
      exists: true
    })
  }

  // 12. Optional Windows WSL discovery (\\wsl.localhost\<distro>\home\<user>\... or \\wsl$\<distro>\...)
  if (platform === 'win32' && enableWsl) {
    const distros = listWslDistros()
    for (const distro of distros) {
      const uncBaseCandidates = [
        `\\\\wsl.localhost\\${distro}`,
        `\\\\wsl$\\${distro}`
      ]
      let distroRoot: string | null = null
      for (const candidate of uncBaseCandidates) {
        if (existsSync(candidate)) {
          distroRoot = candidate
          break
        }
      }
      if (!distroRoot) continue

      const homeBase = path.win32.join(distroRoot, 'home')
      const linuxHomes: string[] = []
      if (existsSync(homeBase)) {
        for (const user of readdirSync(homeBase)) {
          const userHome = path.win32.join(homeBase, user)
          if (isDirectory(userHome)) linuxHomes.push(userHome)
        }
      }
      const rootHome = path.win32.join(distroRoot, 'root')
      if (existsSync(rootHome) && isDirectory(rootHome)) {
        linuxHomes.push(rootHome)
      }

      const wslEnv = `wsl:${distro}`
      for (const lh of linuxHomes) {
        const probes: { provider: LocalProviderId; rel: string[]; label: string }[] = [
          { provider: 'codex', rel: ['.codex', 'sessions'], label: `Codex (${distro})` },
          { provider: 'kimi', rel: ['.kimi', 'sessions'], label: `Kimi CLI (${distro})` },
          { provider: 'kimi', rel: ['.kimi-code', 'sessions'], label: `Kimi Code (${distro})` },
          { provider: 'claude', rel: ['.claude', 'projects'], label: `Claude Code (${distro})` },
          { provider: 'antigravity', rel: ['.gemini', 'antigravity'], label: `Antigravity IDE (${distro})` },
          { provider: 'antigravity', rel: ['.gemini', 'antigravity-cli'], label: `Antigravity CLI (${distro})` },
          { provider: 'grok', rel: ['.grok', 'sessions'], label: `Grok Build (${distro})` },
          { provider: 'opencode', rel: ['.local', 'share', 'opencode'], label: `OpenCode (${distro})` },
          { provider: 'zcode', rel: ['.zcode', 'cli', 'db'], label: `GLM / ZCode (${distro})` },
          { provider: 'hermes', rel: ['.hermes'], label: `Hermes Agent (${distro})` },
          { provider: 'minimax', rel: ['.minimax'], label: `MiniMax Code (${distro})` },
          { provider: 'mimocode', rel: ['.local', 'share', 'mimocode'], label: `MiMo Code (${distro})` },
          { provider: 'gemini', rel: ['.gemini', 'tmp'], label: `Gemini CLI (${distro})` },
          { provider: 'dsh', rel: ['.dsh'], label: `DeepSeek Harness (${distro})` },
          {
            provider: 'cline',
            rel: ['.vscode-server', 'data', 'User', 'globalStorage', 'saoudrizwan.claude-dev'],
            label: `Cline VS Code Server (${distro})`
          },
          {
            provider: 'cline',
            rel: ['.vscode-server', 'data', 'User', 'globalStorage', 'cline.cline'],
            label: `Cline VS Code Server (${distro})`
          },
          {
            provider: 'cline',
            rel: ['.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev'],
            label: `Cline (${distro})`
          },
          {
            provider: 'cline',
            rel: ['.config', 'Code', 'User', 'globalStorage', 'cline.cline'],
            label: `Cline (${distro})`
          },
          {
            provider: 'roocode',
            rel: ['.vscode-server', 'data', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline'],
            label: `Roo Code VS Code Server (${distro})`
          },
          {
            provider: 'roocode',
            rel: ['.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline'],
            label: `Roo Code (${distro})`
          },
          {
            provider: 'kilocode',
            rel: ['.vscode-server', 'data', 'User', 'globalStorage', 'kilocode.kilo-code'],
            label: `Kilo Code VS Code Server (${distro})`
          },
          {
            provider: 'kilocode',
            rel: ['.config', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code'],
            label: `Kilo Code (${distro})`
          },
          { provider: 'pi', rel: ['.pi', 'agent', 'sessions'], label: `Pi (${distro})` },
          { provider: 'pi', rel: ['.omp', 'agent', 'sessions'], label: `Oh-My-Pi (${distro})` }
        ]
        for (const probe of probes) {
          const target = path.win32.join(lh, ...probe.rel)
          if (existsSync(target)) {
            pushPath({
              provider: probe.provider,
              path: target,
              label: probe.label,
              origin: 'external',
              env: wslEnv,
              custom: false,
              exists: true
            })
          }
        }
      }
    }
  }

  // 6. User-added custom paths (supports leading ~/ and ~\)
  for (const custom of customPaths) {
    if (!custom.enabled || !custom.path.trim()) continue
    const expanded = expandLeadingTilde(custom.path, homeDir, platform)
    const isWslUnc = /^\\\\(wsl\.localhost|wsl\$)\\([^\\]+)/i.exec(expanded)
    const envName = isWslUnc ? `wsl:${isWslUnc[2]}` : 'native'
    const baseName = (platform === 'win32' ? path.win32 : path.posix).basename(expanded)
    pushPath({
      provider: custom.provider,
      path: expanded,
      label: custom.label?.trim() || `Custom (${baseName || expanded})`,
      origin: 'external',
      env: envName,
      custom: true,
      exists: existsSync(expanded)
    })
  }

  return results
}

export async function discoverSystemLocalPathsAsync(
  enableWsl: boolean,
  customPaths: CustomSourcePath[] = []
): Promise<DiscoveredSourcePath[]> {
  const distros =
    process.platform === 'win32' && enableWsl
      ? await listRunningWslDistrosAsync()
      : []
  return discoverLocalPaths({
    platform: process.platform,
    homeDir: os.homedir(),
    env: process.env,
    enableWsl,
    customPaths,
    listWslDistros: () => distros
  })
}
