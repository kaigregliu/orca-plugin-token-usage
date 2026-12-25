import crypto from 'node:crypto'
import http from 'node:http'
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
  private readonly provider: PeerServerDataProvider
  private readonly log: (msg: string) => void

  constructor(provider: PeerServerDataProvider, log: (msg: string) => void = () => {}) {
    this.provider = provider
    this.log = log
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
      ...(this.lastError ? { error: this.lastError } : {})
    }
  }

  async reconfigure(next: PeerServerConfig): Promise<PeerServerStatus> {
    const normalized: PeerServerConfig = {
      enabled: Boolean(next.enabled),
      host: normalizeBindHost(next.host),
      port: Math.max(0, Math.min(65535, Math.floor(next.port))),
      token: next.token && next.token.trim().length > 0 ? next.token.trim() : null
    }

    const sameBind =
      this.server !== null &&
      this.state === 'listening' &&
      this.config.enabled === normalized.enabled &&
      this.config.host === normalized.host &&
      this.config.port === normalized.port

    this.config = normalized

    if (!normalized.enabled) {
      await this.stop()
      return this.getStatus()
    }

    if (!normalized.token && !isLoopbackHost(normalized.host)) {
      await this.stop()
      this.state = 'blocked_no_token'
      this.lastError =
        'Refusing to bind Peer HTTP server on a non-loopback address without a Bearer token.'
      this.log(`[peer-server] ${this.lastError}`)
      return this.getStatus()
    }

    if (sameBind) {
      return this.getStatus()
    }

    await this.stop()
    await this.start(normalized.host, normalized.port)
    return this.getStatus()
  }

  private async start(host: string, port: number): Promise<void> {
    this.lastError = undefined
    const srv = http.createServer((req, res) => {
      this.handleRequest(req, res)
    })

    // Defensive HTTP server timeouts & connection limit
    srv.requestTimeout = 10_000
    srv.headersTimeout = 5_000
    srv.keepAliveTimeout = 5_000
    srv.maxConnections = 64

    await new Promise<void>((resolve) => {
      let settled = false
      const onError = (err: Error) => {
        this.lastError = err.message
        this.log(`[peer-server] Server error on ${host}:${port}: ${err.message}`)
        if (!settled) {
          settled = true
          this.server = null
          this.state = 'error'
          resolve()
        } else if (this.server === srv) {
          this.state = 'error'
        }
      }

      // Keep persistent error listener attached for the server's lifetime so runtime errors never crash the worker
      srv.on('error', onError)

      srv.listen(port, host, () => {
        if (settled) return
        settled = true
        this.server = srv
        const addr = srv.address()
        this.boundPort =
          addr && typeof addr === 'object' && typeof addr.port === 'number'
            ? addr.port
            : port
        this.state = 'listening'
        this.log(`[peer-server] Listening on http://${host}:${this.boundPort}`)
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    const srv = this.server
    this.server = null
    this.state = 'stopped'
    this.lastError = undefined
    if (!srv) return
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections()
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
