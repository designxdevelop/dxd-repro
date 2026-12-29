import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import express from 'express'
import { verifyConfig } from './access.ts'
import { createApp } from './app.ts'
import { privatePaths, workspaceDir } from './paths.ts'

if (process.platform !== 'win32') process.umask(0o077)
if (process.argv.includes('--managed') && process.env.REPRO_ORIGIN) {
  throw new Error('The menu bar workspace must be local. Start hosted Repro separately.')
}
const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || '4319')
const config = {
  dev: process.argv.includes('--dev'),
  password: process.env.REPRO_PASSWORD,
  publicOrigin: process.env.REPRO_ORIGIN,
  dataDir: workspaceDir(),
}
verifyConfig(config, host)

const dist = resolve('dist')
if (!config.dev && !existsSync(resolve(dist, 'index.html'))) throw new Error('Build the web app with npm run build first.')
const { app, close } = createApp(config)
// Phone uploads have a 30-minute wall limit and a separate idle timeout.
// Hosted uploads share this server, so the HTTP timer must also allow them.
const server = createServer(config.publicOrigin
  ? { requestTimeout: 30 * 60_000, headersTimeout: 10_000 }
  : {}, app)
let closeVite: (() => Promise<void>) | undefined

if (config.dev) {
  const { createServer: createViteServer } = await import('vite')
  const vite = await createViteServer({
    server: {
      middlewareMode: true, ws: { server },
      fs: { deny: [...privatePaths, config.dataDir + '/**'] },
      watch: { ignored: [config.dataDir + '/**', '**/artifacts/**', '**/android/**', '**/ios/**', '**/macos/**', '**/windows/**', '**/linux/**'] },
    },
  })
  app.use(vite.middlewares)
  closeVite = () => vite.close()
} else {
  app.use(express.static(dist))
  app.get(['/recordings/:id', '/setup/:page'], (_req, res) => { res.sendFile('index.html', { root: dist }) })
}
server.listen(port, host, () => {
  const address = server.address()
  const listeningPort = address && typeof address !== 'string' ? address.port : port
  const origin = config.publicOrigin ?? 'http://' + host + ':' + listeningPort
  console.log('Repro is ready at ' + origin)
  console.log('MCP endpoint ' + origin + '/mcp')
})

function stop() {
  void closeVite?.()
  server.close(() => {
    close()
    process.exit(0)
  })
  server.closeAllConnections()
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
if (process.argv.includes('--managed')) {
  // A dedicated pipe closes if the menu bar app disappears, even after a crash.
  process.stdin.once('end', stop)
  process.stdin.resume()
}
