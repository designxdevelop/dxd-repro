// The only native action is to present the Mac app's confirmation and picker.
// No project, source, microphone setting or destination comes from MCP.
import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const bundle = 'dev.repro.menubar'
const link = 'repro://record/screen'
let opening = false

export const recorderTool = {
  name: 'start_screen_recording',
  title: 'Record screen',
  description: 'Open the Repro Mac recorder for the user to confirm settings and choose what to share. Requires a click in the Repro inbox.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
  _meta: { ui: { visibility: ['app'] } },
}

async function target(options) {
  // A cached plugin can run from the exact Repro app that installed it.
  // Never take an executable, application or URL from tool input or the network.
  const runtime = process.execPath
  const app = dirname(dirname(dirname(runtime)))
  if (basename(app) === 'Repro.app' && runtime === join(app, 'Contents/Helpers/node')) {
    const plist = join(app, 'Contents/Info.plist')
    const binary = join(app, 'Contents/MacOS/Repro')
    const executable = await lstat(binary)
    if (await realpath(app) !== app || await realpath(binary) !== binary || await realpath(plist) !== plist ||
        !executable.isFile() || !(executable.mode & 0o111) || !(await lstat(plist)).isFile()) {
      throw new Error('Invalid application')
    }
    const { stdout } = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', plist], options)
    const info = JSON.parse(stdout)
    if (info.CFBundleIdentifier !== bundle || info.CFBundleExecutable !== 'Repro' ||
        !Array.isArray(info.CFBundleURLTypes) || !info.CFBundleURLTypes.some(entry =>
          Array.isArray(entry?.CFBundleURLSchemes) && entry.CFBundleURLSchemes.includes('repro'))) {
      throw new Error('Incompatible application')
    }
    return ['-a', app]
  }
  return ['-b', bundle]
}

export async function openRecorder(args = {}, signal) {
  const fail = text => ({ isError: true, content: [{ type: 'text', text }] })
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
    return fail('Record screen takes no arguments.')
  }
  if (opening || process.platform !== 'darwin') return fail('Repro for Mac is unavailable or already opening.')
  opening = true
  try {
    const options = {
      shell: false, cwd: '/', env: { HOME: homedir(), PATH: '/usr/bin:/bin' },
      signal, timeout: 4000, maxBuffer: 64 * 1024,
    }
    const destination = await target(options)
    signal.throwIfAborted()
    await run('/usr/bin/open', [...destination, link], options)
    return {
      content: [{ type: 'text', text: 'Confirm the recording in Repro for Mac.' }],
      structuredContent: { opened: true },
    }
  } catch {
    return fail('Could not open Repro for Mac. Check that the latest app is installed.')
  } finally {
    opening = false
  }
}
