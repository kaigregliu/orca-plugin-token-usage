import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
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

function defaultListWslDistros(): string[] {
  if (process.platform !== 'win32') return []
  try {
    // wsl.exe prints UTF-16LE on Windows
    const raw = execFileSync('wsl.exe', ['-l', '-q', '--running'], {
      timeout: 2500,
      windowsHide: true
    })
    const decoded =
      raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8')
    return decoded
      .split(/\r?\n/)
      .map((line) => line.replace(/\0/g, '').trim())
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

export function normalizePathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const cleaned = p.replace(/[\\/]+$/, '')
  return platform === 'win32' ? cleaned.toLowerCase().replace(/\//g, '\\') : cleaned
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts)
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
    listWslDistros = defaultListWslDistros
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

  // 1. Antigravity: Orca internal agy-sessions/<hash>
  let orcaAgyRoot: string | null = null
  if (platform === 'win32') {
    const appData = env.APPDATA || joinForPlatform(platform, homeDir, 'AppData', 'Roaming')
    orcaAgyRoot = joinForPlatform(platform, appData, 'orca', 'agy-sessions')
  } else if (platform === 'darwin') {
    orcaAgyRoot = joinForPlatform(
      platform,
      homeDir,
      'Library',
      'Application Support',
      'orca',
      'agy-sessions'
    )
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || joinForPlatform(platform, homeDir, '.config')
    orcaAgyRoot = joinForPlatform(platform, xdgConfig, 'orca', 'agy-sessions')
  }

  if (orcaAgyRoot && existsSync(orcaAgyRoot)) {
    const hashes = readdirSync(orcaAgyRoot)
    let addedAny = false
    for (const h of hashes) {
      const hashDir = joinForPlatform(platform, orcaAgyRoot, h)
      if (!isDirectory(hashDir)) continue
      const convDir = joinForPlatform(platform, hashDir, 'conversations')
      if (existsSync(convDir) || existsSync(joinForPlatform(platform, hashDir, 'conversation_summaries.db'))) {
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
  } else if (orcaAgyRoot) {
    pushPath({
      provider: 'antigravity',
      path: orcaAgyRoot,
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

  // 2. Codex: $CODEX_HOME/sessions or ~/.codex/sessions
  const codexHome = env.CODEX_HOME?.trim()
    ? env.CODEX_HOME.trim()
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

  // 3. Kimi CLI: ~/.kimi/sessions
  const kimiSessions = joinForPlatform(platform, homeDir, '.kimi', 'sessions')
  pushPath({
    provider: 'kimi',
    path: kimiSessions,
    label: 'Kimi CLI Sessions',
    origin: 'external',
    env: 'native',
    custom: false,
    exists: existsSync(kimiSessions)
  })

  // 4. Claude Code: $CLAUDE_CONFIG_DIR/projects or ~/.claude/projects
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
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

  // 5. Optional Windows WSL discovery (\\wsl.localhost\<distro>\home\<user>\... or \\wsl$\<distro>\...)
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
          { provider: 'claude', rel: ['.claude', 'projects'], label: `Claude Code (${distro})` },
          { provider: 'antigravity', rel: ['.gemini', 'antigravity'], label: `Antigravity IDE (${distro})` },
          { provider: 'antigravity', rel: ['.gemini', 'antigravity-cli'], label: `Antigravity CLI (${distro})` }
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

  // 6. User-added custom paths
  for (const custom of customPaths) {
    if (!custom.enabled || !custom.path.trim()) continue
    const trimmed = custom.path.trim()
    const isWslUnc = /^\\\\(wsl\.localhost|wsl\$)\\([^\\]+)/i.exec(trimmed)
    const envName = isWslUnc ? `wsl:${isWslUnc[2]}` : 'native'
    pushPath({
      provider: custom.provider,
      path: trimmed,
      label: custom.label?.trim() || `Custom (${path.basename(trimmed) || trimmed})`,
      origin: 'external',
      env: envName,
      custom: true,
      exists: existsSync(trimmed)
    })
  }

  return results
}

export function discoverSystemLocalPaths(
  enableWsl: boolean,
  customPaths: CustomSourcePath[] = []
): DiscoveredSourcePath[] {
  return discoverLocalPaths({
    platform: process.platform,
    homeDir: os.homedir(),
    env: process.env,
    enableWsl,
    customPaths
  })
}
