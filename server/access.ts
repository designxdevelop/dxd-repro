import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Express, Request, Response } from 'express'
import { z } from 'zod'
import { RequestError } from './store.ts'

export interface Config {
  dataDir: string
  publicOrigin?: string
  password?: string
  dev?: boolean
}

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])
const sessionMs = 7 * 24 * 3600_000

export function isLoopback(host: string) {
  return loopback.has(host)
}

export function verifyConfig(config: Config, host: string) {
  if (!config.publicOrigin && !isLoopback(host)) {
    throw new Error('Set REPRO_ORIGIN and REPRO_PASSWORD before listening outside localhost.')
  }
  if (config.publicOrigin) {
    const url = new URL(config.publicOrigin)
    if (url.protocol !== 'https:' || url.origin !== config.publicOrigin) {
      throw new Error('REPRO_ORIGIN must be an HTTPS origin without a path or trailing slash.')
    }
    if (!config.password || config.password.length < 16) {
      throw new Error('Hosting requires a REPRO_PASSWORD of at least 16 characters.')
    }
    if (config.dev) throw new Error('Use npm run build and npm start for hosting.')
  }
}

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

export function protectOrigin(app: Express, config: Config) {
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    const host = req.get('host')
    const origin = config.publicOrigin ?? 'http://' + host
    const allowed = config.publicOrigin
      ? host === new URL(config.publicOrigin).host
      : [...loopback].some(name => host === name + ':' + req.socket.localPort)
    if (!allowed || (req.get('origin') && req.get('origin') !== origin)) {
      res.status(403).json({ error: 'Unrecognized host or origin.' })
      return
    }
    if (req.get('Sec-Fetch-Site') === 'cross-site' && req.get('Sec-Fetch-Mode') !== 'navigate') {
      res.status(403).json({ error: 'Use the same site.' })
      return
    }
    res.locals.origin = origin
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), geolocation=(), microphone=(self), display-capture=(self)',
      'Content-Security-Policy': [
        "default-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
        "object-src 'none'", "img-src 'self' blob: data:", "media-src 'self' blob:",
        "style-src 'self' 'unsafe-inline'",
        config.dev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
        config.dev ? "connect-src 'self' ws://localhost:* ws://127.0.0.1:*" : "connect-src 'self'",
      ].join('; '),
    })
    if (req.path.startsWith('/api/') || req.path === '/mcp' || req.path.startsWith('/media/') || req.path.startsWith('/capture')) {
      res.set('Cache-Control', 'no-store')
    }
    next()
  })
}

export function protectOwner(app: Express, config: Config) {
  const sessions = new Map<string, number>()
  const failures: number[] = []
  const password = config.password && digest(config.password)
  const cookie = config.publicOrigin ? '__Host-repro' : 'repro'
  const attributes = { httpOnly: true, secure: !!config.publicOrigin, path: '/', sameSite: 'strict' as const }
  const session = (req: Request) => (req.get('Cookie') || '').split('; ')
    .find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1) ?? ''

  app.use('/api', (req, _res, next) => {
    // A bearer key is never an owner credential. Non-simple writes also prevent
    // a third-party form from mutating a local, passwordless workspace.
    if (req.get('Authorization') || (!['GET', 'HEAD'].includes(req.method) && req.get('X-Repro') !== '1')) {
      throw new RequestError(403, 'Use the Repro workspace to make this request.')
    }
    next()
  })
  app.post('/api/login', (req, res) => {
    if (!password) return res.json({ ok: true })
    const value = z.object({ password: z.string().max(1024) }).parse(req.body).password
    const time = Date.now()
    while (failures.length && failures[0] < time - 60_000) failures.shift()
    if (failures.length >= 10) throw new RequestError(429, 'Too many attempts. Try again in a minute.')
    if (!timingSafeEqual(password, digest(value))) {
      failures.push(time)
      throw new RequestError(401, 'Incorrect workspace password.')
    }
    failures.length = 0
    for (const [key, expires] of sessions) if (expires < time) sessions.delete(key)
    sessions.delete(session(req))
    const key = randomBytes(32).toString('base64url')
    sessions.set(key, time + sessionMs)
    res.cookie(cookie, key, { ...attributes, maxAge: sessionMs }).json({ ok: true })
  })
  app.post('/api/logout', (req, res) => {
    sessions.delete(session(req))
    res.clearCookie(cookie, attributes).json({ ok: true })
  })
  app.use('/api', (req, res, next) => {
    if (password && (sessions.get(session(req)) ?? 0) <= Date.now()) {
      if (req.method === 'GET' && req.path === '/workspace') {
        return res.json({ authenticated: false, requiresPassword: true })
      }
      throw new RequestError(401, 'Sign in to your workspace again.')
    }
    next()
  })
}

export function unauthorized(res: Response) {
  res.set('WWW-Authenticate', 'Bearer realm="Repro"').status(401).json({ error: 'A valid Repro connection key is required.' })
}
