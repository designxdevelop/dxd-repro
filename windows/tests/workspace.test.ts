import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { WorkspaceAuthError, WorkspaceRuntime } from '../src/runtime.ts'
import type { WorkspaceState } from '../src/types.ts'
import { isVideoDownload, isWorkspacePage, navigateWorkspace, savedDelivery, suggestWorkspaces } from '../src/workspace.ts'

const origin = 'http://127.0.0.1:4319'
const id = '584f6861-2945-49a2-ad6e-06f99f113a07'

test('workspace only opens local app routes and keeps downloads separate', () => {
  for (const page of ['/?view=library', '/setup/settings', '/setup/repository', '/setup/devices',
    '/setup/codex', '/recordings/example', '/recordings/' + id]) {
    assert.equal(isWorkspacePage(origin, origin + page), true, page)
  }
  for (const target of [
    'http://127.0.0.1:4320/', 'http://127.0.0.1:4319@other.test/', 'http://user@127.0.0.1:4319/',
    'file:///popover.html', 'javascript:void(0)', 'repro://record/screen', 'blob:' + origin + '/',
    origin + '/api/workspace', origin + '/setup/unknown', origin + '/recordings/not-an-id', 'invalid',
  ]) assert.equal(isWorkspacePage(origin, target), false, target)

  const video = origin + '/api/recordings/' + id + '/video'
  const original = origin + '/api/recordings/' + id + '/original'
  assert.equal(isVideoDownload(origin, original, 'original.webm'), true)
  assert.equal(isVideoDownload(origin, original, 'original.bin'), true)
  assert.equal(isVideoDownload(origin, original, 'original.exe'), false)
  assert.equal(isVideoDownload(origin, original + '?path=1', 'original.mp4'), false)
  assert.equal(isWorkspacePage(origin, original), false)
  assert.equal(isVideoDownload(origin, video + '?download=1', 'cart.mp4'), true)
  assert.equal(isVideoDownload(origin, origin + '/example.mp4?download=1', 'example.mp4'), true)
  assert.equal(isVideoDownload(origin, 'blob:' + origin + '/' + id, 'pending.webm'), true)
  assert.equal(isVideoDownload(origin, 'blob:https://other.test/' + id, 'pending.mov'), false)
  assert.equal(isVideoDownload(origin, video, 'cart.mp4'), false)
  assert.equal(isVideoDownload(origin, video + '?download=1', 'cart.exe'), false)
  assert.equal(isVideoDownload(origin, origin + '/api/workspace?download=1', 'workspace.mp4'), false)
})

test('tray navigation uses a single page and respects cancelled or failed editor navigation', async () => {
  const runtime = new WorkspaceRuntime({ origin, resourcesDir: '.' })
  const target = runtime.browserURL('setup/settings', 'Dashboard & API "v2"')
  const loaded: string[] = []
  const navigated: string[] = []
  const window: { reproNavigate?: (url: string) => boolean } = {}
  const page = {
    getURL: () => loaded.at(-1) ?? '',
    loadURL: async (url: string) => { loaded.push(url) },
    executeJavaScript: async (source: string) => runInNewContext(source, { window }),
  }
  await navigateWorkspace(page, origin, origin + '/')
  await navigateWorkspace(page, origin, target)
  assert.deepEqual(loaded, [origin + '/', target])
  window.reproNavigate = url => { navigated.push(url); return true }
  await navigateWorkspace(page, origin, target)
  assert.deepEqual(navigated, [target])
  assert.equal(new URL(target).searchParams.get('project'), 'Dashboard & API "v2"')
  window.reproNavigate = () => { throw new Error('Navigation failed') }
  await assert.rejects(navigateWorkspace(page, origin, target), /Navigation failed/)
  await assert.rejects(navigateWorkspace(page, origin, 'https://other.test'), /Invalid workspace/)
  assert.deepEqual(loaded, [origin + '/', target])
})

test('workspaces get distinct suggestions and restore only their own approved destination', () => {
  const paths = ['C:\\teams\\App', 'D:\\repos\\app', 'D:\\repos\\Server']
  const names = suggestWorkspaces(paths, ['App'])
  assert.deepEqual(names.map(item => item.project), ['App 2', 'app 3', 'Server'])
  assert.deepEqual(names.map(item => item.repo), paths)
  const ws: WorkspaceState = {
    authenticated: true, media: true, localAgent: 'ready',
    repositories: names.map((item, index) => ({ ...item, id: 'repo-' + index, apply: false, astra: index === 1 })),
  }
  assert.equal(savedDelivery(ws, 'App 2'), 'draft')
  assert.equal(savedDelivery(ws, 'App 2', 'repo-0'), 'codex')
  assert.equal(savedDelivery(ws, 'Server', 'repo-0'), 'draft')
  assert.equal(savedDelivery(ws, 'Server', 'replaced'), 'draft')
  assert.equal(savedDelivery(ws, 'Server', 'mcp'), 'mcp')
  assert.equal(savedDelivery(ws, 'app 3', 'repo-1'), 'draft')
  assert.equal(savedDelivery({ ...ws, astra: true }, 'app 3', 'repo-1'), 'codex')
  assert.equal(savedDelivery({ ...ws, media: false }, 'App 2', 'repo-0'), 'draft')
})

test('the tray and workspace share sign-in, scoped batch setup and ordered switches', async t => {
  const workspaces = suggestWorkspaces(['C:\\web', 'C:\\api'], [])
  const switches: string[] = []
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part)
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null
    if (request.url === '/api/login') {
      response.setHeader('Set-Cookie', 'repro=test-session; HttpOnly; Path=/; SameSite=Strict')
      return response.end('{}')
    }
    const authenticated = request.headers.cookie === 'repro=test-session'
    if (request.url === '/api/workspace') return response.end(JSON.stringify({ authenticated, projects: switches }))
    assert.ok(authenticated)
    assert.equal(request.headers['x-repro-workspace'], 'workspace-id')
    assert.equal(request.headers['x-repro'], '1')
    if (request.url === '/api/repositories/batch') {
      assert.deepEqual(body, workspaces)
      return response.end(JSON.stringify(workspaces.map((item, index) => ({ ...item, id: String(index), apply: false }))))
    }
    assert.equal(request.url, '/api/preferences')
    switches.push(body.project)
    response.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const local = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const cookies: Electron.Cookie[] = []
  const runtime = new WorkspaceRuntime({
    resourcesDir: '.', origin: local, cookies: () => ({
      get: async filter => {
        assert.deepEqual(filter, { url: local, name: 'repro' })
        return cookies
      },
      set: async options => {
        assert.deepEqual(options, { url: local, name: 'repro', value: 'test-session', httpOnly: true, path: '/', sameSite: 'strict' })
        cookies.push({ name: 'repro', value: 'test-session', sameSite: 'strict', httpOnly: true })
      },
    }),
  })
  await runtime.login('test')
  const repos = await runtime.connectRepositories({ workspaces }, 'workspace-id')
  assert.deepEqual(repos.map(item => item.id), ['0', '1'])
  const writes = repos.map(({ project }) => runtime.savePreferences({ project }, 'workspace-id'))
  assert.deepEqual((await runtime.fetchWorkspace()).projects, ['web', 'api'])
  await Promise.all(writes)
  cookies.length = 0
  await assert.rejects(runtime.fetchWorkspace(), WorkspaceAuthError)
})
