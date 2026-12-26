import crypto from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import type {
  PeerMetaResponse,
  PeerServerStatus,
  PeerUsageResponse
} from './types.ts'

export interface PeerServerConfig {
  enabled: boolean
  host: string
  port: number
  token: string | null
}

export interface PeerServerDataProvider {
  getMeta(): PeerMetaResponse
  getUsage(fromMs?: number, toMs?: number): PeerUsageResponse
}

export function normalizeBindHost(host: string): string {
  const trimmed = host.trim()
  if (!trimmed) return '127.0.0.1'
  // Strip IPv6 literal brackets such as [::1] -> ::1 for Node net.Server.listen
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeBindHost(host).toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

const VIRTUAL_IFACE_RE =
  /vmware|vmnet|vethernet|virtualbox|vbox|hyper-v|docker|wsl|br-|bridge|virbr|utun|tun\d|tap\d|meta|clash|mihomo/i

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    octets.push(n)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

export function isTailscaleIpv4(address: string): boolean {
  const o = parseIpv4Octets(address)
  if (!o) return false
  // Tailscale uses CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  return o[0] === 100 && o[1] >= 64 && o[1] <= 127
}

export function isPrivateLanIpv4(address: string): boolean {
  const o = parseIpv4Octets(address)
  if (!o) return false
  if (o[0] === 192 && o[1] === 168) return true
  if (o[0] === 10) return true
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true
  return false
}

function classifyBindIpv4(address: string, ifaceName: string): number | null {
  const o = parseIpv4Octets(address)
  if (!o) return null
  // Skip unspecified, loopback, link-local, RFC 2544 benchmark/fake-IP (198.18.0.0/15), multicast/reserved
  if (o[0] === 0 || o[0] === 127) return null
  if (o[0] === 169 && o[1] === 254) return null
  if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return null
  if (o[0] >= 224) return null

  if (isTailscaleIpv4(address)) {
    return /tailscale/i.test(ifaceName) ? 0 : 1
  }
  if (isPrivateLanIpv4(address)) {
    return VIRTUAL_IFACE_RE.test(ifaceName) ? 3 : 2
  }
  return VIRTUAL_IFACE_RE.test(ifaceName) ? 5 : 4
}

/**
 * Detects local non-loopback IPv4 bind addresses prioritized for multi-machine peer sync:
 * Tailscale CGNAT (100.64.0.0/10) first, then physical LAN (RFC 1918), then virtual LAN/other,
 * followed by `0.0.0.0` and `127.0.0.1`. Always returns a strict JSON string array.
 */
export function detectSuggestedBindHosts(
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>
): string[] {
  let map: NodeJS.Dict<os.NetworkInterfaceInfo[]>
  try {
    map = interfaces ?? os.networkInterfaces()
  } catch {
    return ['0.0.0.0', '127.0.0.1']
  }

  const bestRankByIp = new Map<string, { ip: string; rank: number; order: number }>()
  let order = 0

  for (const [ifaceName, entries] of Object.entries(map)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!entry || entry.internal) continue
      const fam = String(entry.family)
      if (fam !== 'IPv4' && fam !== '4') continue
      const ip = typeof entry.address === 'string' ? entry.address.trim() : ''
      if (!ip) continue
      const rank = classifyBindIpv4(ip, ifaceName)
      if (rank === null) continue
      const existing = bestRankByIp.get(ip)
      if (!existing || rank < existing.rank) {
        bestRankByIp.set(ip, { ip, rank, order: existing ? existing.order : order++ })
      }
    }
  }

  const sorted = [...bestRankByIp.values()].sort(
    (a, b) => a.rank - b.rank || a.order - b.order
  )

  const out: string[] = []
  let nonTailscaleCount = 0
  for (const item of sorted) {
    if (item.rank <= 1) {
      out.push(item.ip)
    } else if (nonTailscaleCount < 3) {
      out.push(item.ip)
      nonTailscaleCount++
    }
  }

  if (!out.includes('0.0.0.0')) out.push('0.0.0.0')
  if (!out.includes('127.0.0.1')) out.push('127.0.0.1')
  return out
}

function timingSafeTokenEquals(expected: string, provided: string): boolean {
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest()
  const b = crypto.createHash('sha256').update(provided, 'utf8').digest()
  return crypto.timingSafeEqual(a, b)
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent) return
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

export class PeerHttpServer {
  private server: http.Server | null = null
  private config: PeerServerConfig = {
    enabled: false,
    host: '127.0.0.1',
    port: 17831,
    token: null
  }
  private state: PeerServerStatus['state'] = 'stopped'
  private lastError: string | undefined
  private boundPort: number = 17831
  private lifecycleChain: Promise<void> = Promise.resolve()
  private lifecycleGen = 0
  private cancelPendingRetry: (() => void) | null = null
  private readonly provider: PeerServerDataProvider
  private readonly log: (msg: string) => void

  constructor(provider: PeerServerDataProvider, log: (msg: string) => void = () => {}) {
    this.provider = provider
    this.log = log
  }

  private enqueueLifecycle<T>(op: (gen: number) => Promise<T>): Promise<T> {
    const gen = ++this.lifecycleGen
    if (this.cancelPendingRetry) {
      const cancel = this.cancelPendingRetry
      this.cancelPendingRetry = null
      cancel()
    }
    const run = this.lifecycleChain.then(() => op(gen))
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private waitForRetry(delayMs: number, gen: number): Promise<boolean> {
    if (gen !== this.lifecycleGen) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (proceed: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.cancelPendingRetry === cancel) {
          this.cancelPendingRetry = null
        }
        resolve(proceed && gen === this.lifecycleGen)
      }
      const cancel = () => finish(false)
      this.cancelPendingRetry = cancel
      const timer = setTimeout(() => finish(true), delayMs)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }
    })
  }

  getStatus(): PeerServerStatus {
    const hasToken = Boolean(this.config.token && this.config.token.trim().length > 0)
    return {
      enabled: this.config.enabled,
      running: this.server !== null && this.state === 'listening',
      host: this.config.host,
      port: this.server ? this.boundPort : this.config.port,
      hasToken,
      state: this.state,
      suggestedHosts: detectSuggestedBindHosts(),
      ...(this.lastError ? { error: this.lastError } : {})
    }
  }

  reconfigure(next: PeerServerConfig): Promise<PeerServerStatus> {
    const normalized: PeerServerConfig = {
      enabled: Boolean(next.enabled),
      host: normalizeBindHost(next.host),
      port: Math.max(0, Math.min(65535, Math.floor(next.port))),
      token: next.token && next.token.trim().length > 0 ? next.token.trim() : null
    }

    return this.enqueueLifecycle(async (gen) => {
      if (gen !== this.lifecycleGen) {
        return this.getStatus()
      }

      const sameBind =
        this.server !== null &&
        this.state === 'listening' &&
        this.config.enabled === normalized.enabled &&
        this.config.host === normalized.host &&
        this.config.port === normalized.port

      this.config = normalized

      if (!normalized.enabled) {
        await this.stopInternal()
        return this.getStatus()
      }

      if (!normalized.token && !isLoopbackHost(normalized.host)) {
        await this.stopInternal()
        this.state = 'blocked_no_token'
        this.lastError =
          'Refusing to bind Peer HTTP server on a non-loopback address without a Bearer token.'
        this.log(`[peer-server] ${this.lastError}`)
        return this.getStatus()
      }

      if (sameBind) {
        return this.getStatus()
      }

      await this.stopInternal()
      if (gen !== this.lifecycleGen) {
        return this.getStatus()
      }
      await this.start(normalized.host, normalized.port, gen)
      return this.getStatus()
    })
  }

  private async start(host: string, port: number, gen: number): Promise<void> {
    const retryDelaysMs = port > 0 ? [150, 300, 500] : []
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (gen !== this.lifecycleGen) return
      const result = await this.tryListenOnce(host, port, gen)
      if (result === 'listening' || result === 'superseded') return
      if (result === 'addrinuse' && attempt < retryDelaysMs.length) {
        const proceed = await this.waitForRetry(retryDelaysMs[attempt]!, gen)
        if (!proceed) return
        continue
      }
      if (result === 'addrinuse' && this.lastError) {
        this.log(`[peer-server] Server error on ${host}:${port}: ${this.lastError}`)
      }
      return
    }
  }

  private async tryListenOnce(
    host: string,
    port: number,
    gen: number
  ): Promise<'listening' | 'addrinuse' | 'error' | 'superseded'> {
    this.lastError = undefined
    const srv = http.createServer((req, res) => {
      this.handleRequest(req, res)
    })

    // Defensive HTTP server timeouts & connection limit
    srv.requestTimeout = 10_000
    srv.headersTimeout = 5_000
    srv.keepAliveTimeout = 5_000
    srv.maxConnections = 64

    return new Promise<'listening' | 'addrinuse' | 'error' | 'superseded'>((resolve) => {
      let settled = false
      const onError = (err: NodeJS.ErrnoException) => {
        if (gen !== this.lifecycleGen) {
          if (!settled) {
            settled = true
            resolve('superseded')
          }
          return
        }
        const isAddrInUse = !settled && err.code === 'EADDRINUSE'
        this.lastError = err.message
        if (!settled) {
          settled = true
          this.server = null
          this.state = 'error'
          if (!isAddrInUse) {
            this.log(`[peer-server] Server error on ${host}:${port}: ${err.message}`)
          }
          resolve(isAddrInUse ? 'addrinuse' : 'error')
        } else if (this.server === srv) {
          this.log(`[peer-server] Server error on ${host}:${port}: ${err.message}`)
          this.state = 'error'
        }
      }

      // Keep persistent error listener attached for the server's lifetime so runtime errors never crash the worker
      srv.on('error', onError)

      srv.listen(port, host, () => {
        if (settled) return
        settled = true
        if (gen !== this.lifecycleGen) {
          let closeDone = false
          const finishClose = () => {
            if (closeDone) return
            closeDone = true
            clearTimeout(closeTimer)
            resolve('superseded')
          }
          const closeTimer = setTimeout(finishClose, 1500)
          if (typeof closeTimer.unref === 'function') {
            closeTimer.unref()
          }
          try {
            srv.close(finishClose)
            if (typeof srv.closeAllConnections === 'function') {
              srv.closeAllConnections()
            }
          } catch {
            finishClose()
          }
          return
        }
        this.server = srv
        const addr = srv.address()
        this.boundPort =
          addr && typeof addr === 'object' && typeof addr.port === 'number'
            ? addr.port
            : port
        this.state = 'listening'
        this.log(`[peer-server] Listening on http://${host}:${this.boundPort}`)
        resolve('listening')
      })
    })
  }

  stop(timeoutMs = 1500): Promise<void> {
    return this.enqueueLifecycle(() => this.stopInternal(timeoutMs))
  }

  private async stopInternal(timeoutMs = 1500): Promise<void> {
    const srv = this.server
    this.server = null
    this.state = 'stopped'
    this.lastError = undefined
    if (!srv) return
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }
      try {
        srv.close(finish)
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections()
        }
      } catch {
        finish()
      }
    })
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method Not Allowed' })
      return
    }

    const expectedToken = this.config.token
    if (!expectedToken) {
      sendJson(res, 503, { error: 'Peer server Bearer token is not configured' })
      return
    }

    const authHeader = req.headers.authorization || ''
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
    const providedToken = match?.[1]?.trim() ?? ''
    if (!providedToken || !timingSafeTokenEquals(expectedToken, providedToken)) {
      sendJson(res, 401, { error: 'Unauthorized' })
      return
    }

    let url: URL
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      sendJson(res, 400, { error: 'Malformed URL' })
      return
    }

    if (url.pathname === '/v1/meta') {
      try {
        sendJson(res, 200, this.provider.getMeta())
      } catch (err) {
        this.log(
          `[peer-server] /v1/meta handler error: ${err instanceof Error ? err.message : String(err)}`
        )
        sendJson(res, 500, { error: 'Internal Server Error' })
      }
      return
    }

    if (url.pathname === '/v1/usage') {
      const fromRaw = url.searchParams.get('from')
      const toRaw = url.searchParams.get('to')
      const fromMs = fromRaw !== null && fromRaw !== '' ? Number(fromRaw) : undefined
      const toMs = toRaw !== null && toRaw !== '' ? Number(toRaw) : undefined

      if (
        (fromMs !== undefined && (!Number.isFinite(fromMs) || fromMs < 0)) ||
        (toMs !== undefined && (!Number.isFinite(toMs) || toMs < 0))
      ) {
        sendJson(res, 400, { error: 'Invalid from/to query parameters' })
        return
      }

      try {
        sendJson(res, 200, this.provider.getUsage(fromMs, toMs))
      } catch (err) {
        this.log(
          `[peer-server] /v1/usage handler error: ${err instanceof Error ? err.message : String(err)}`
        )
        sendJson(res, 500, { error: 'Internal Server Error' })
      }
      return
    }

    sendJson(res, 404, { error: 'Not Found' })
  }
}
