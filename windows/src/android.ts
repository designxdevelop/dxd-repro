import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { appDataRoot } from './prefs.ts'

const exec = promisify(execFile)

export function findAndroidTools(supportDir = appDataRoot(), pathValue = process.env.PATH ?? ''): {
  adb?: string
  scrcpy?: string
  dir?: string
} {
  const adbName = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const scrcpyName = process.platform === 'win32' ? 'scrcpy.exe' : 'scrcpy'
  const pinnedDir = join(supportDir, 'Tools', 'scrcpy-win64-v5.1')
  const pinnedAdb = join(pinnedDir, adbName)
  const pinnedScrcpy = join(pinnedDir, scrcpyName)
  if (existsSync(pinnedAdb) && existsSync(pinnedScrcpy)) {
    return { adb: pinnedAdb, scrcpy: pinnedScrcpy, dir: pinnedDir }
  }
  let adb: string | undefined
  let scrcpy: string | undefined
  for (const dir of pathValue.split(delimiter).filter(isAbsolute)) {
    if (!adb && existsSync(join(dir, adbName))) adb = join(dir, adbName)
    if (!scrcpy && existsSync(join(dir, scrcpyName))) scrcpy = join(dir, scrcpyName)
  }
  return { adb, scrcpy }
}

export function parseAdbDevices(stdout: string): string[] {
  const serials: string[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('List of devices')) continue
    const parts = line.split(/\s+/)
    if (parts.length >= 2 && parts[1] === 'device') serials.push(parts[0])
  }
  return serials
}

export async function detectSingleAndroidDevice(adb: string): Promise<string> {
  const { stdout } = await exec(adb, ['devices'], { timeout: 5000, windowsHide: true, encoding: 'utf8' })
  const devices = parseAdbDevices(stdout)
  if (!devices.length) {
    throw new Error('Connect an Android phone with USB debugging enabled and accept the prompt on its screen.')
  }
  if (devices.length > 1) {
    throw new Error('Keep only one Android phone connected for USB recording.')
  }
  return devices[0]
}

export class AndroidSession {
  private child: ChildProcess | null = null
  private exited: Promise<number | null> = Promise.resolve(null)
  private readonly finalPath: string
  private readonly ffmpegExe: string | undefined

  constructor(finalPath: string, resourcesDir: string) {
    this.finalPath = finalPath
    const bundledFfmpeg = join(resourcesDir, 'helpers', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    this.ffmpegExe = existsSync(bundledFfmpeg) ? bundledFfmpeg : process.platform === 'linux' ? 'ffmpeg' : undefined
  }

  async start(supportDir = appDataRoot()): Promise<void> {
    const tools = findAndroidTools(supportDir)
    if (!tools.adb || !tools.scrcpy) {
      throw new Error('Install Android USB tools first.')
    }
    const serial = await detectSingleAndroidDevice(tools.adb)
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (tools.adb) env.ADB = tools.adb
    const child = spawn(tools.scrcpy, [
      '--serial', serial,
      '--no-audio',
      '--no-control',
      '--no-clipboard-autosync',
      '--window-title', 'Repro · Android USB',
      // Stream into the recovery manifest's video path before any muxing.
      '--record=' + this.finalPath,
    ], {
      cwd: tools.dir,
      env,
      windowsHide: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      if (stderr.length < 4000) stderr += chunk
    })
    this.child = child
    this.exited = new Promise(resolveExit => {
      child.once('exit', code => resolveExit(code))
      child.once('error', () => resolveExit(1))
    })

    // Give scrcpy a brief startup window to detect immediate USB/device errors before declaring active.
    const early = await Promise.race([
      this.exited.then(code => ({ done: true as const, code })),
      new Promise<{ done: false }>(done => setTimeout(() => done({ done: false }), 1100)),
    ])
    if (early.done) {
      const hint = stderr.split(/\r?\n/).find(line => /error|denied|unauthorized|offline/i.test(line))
      throw new Error(hint ? `Android USB error: ${hint.slice(0, 180)}` : 'Could not start Android USB capture.')
    }
  }

  onDisconnect(stop: () => void) {
    // stop() clears child before closing scrcpy. Only an unsolicited exit
    // should also stop recording the desktop microphone.
    void this.exited.then(() => { if (this.child) stop() })
  }

  async stop(micAudioPath?: string, discard = false): Promise<void> {
    const child = this.child
    this.child = null
    let interrupted = !child?.pid || child.exitCode !== null || child.signalCode !== null
    if (child?.pid && !interrupted) {
      if (process.platform === 'win32') {
        // Sending WM_CLOSE (taskkill without /F) closes scrcpy's SDL window gracefully so MP4 moov headers flush.
        exec(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid)], { windowsHide: true, timeout: 4000 }).catch(() => {})
      } else {
        try { child.kill('SIGINT') } catch { /* ignore */ }
      }
      const finished = await Promise.race([
        this.exited.then(() => true),
        new Promise<false>(done => setTimeout(() => done(false), 8000)),
      ])
      if (!finished && child.pid) {
        interrupted = true
        if (process.platform === 'win32') {
          await exec(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {})
        } else {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }
        await this.exited
      }
    }

    if (discard) return
    // A disconnected phone can still leave a usable MP4. Keep its narration
    // when possible, but never turn the interrupted take into a normal send.
    if (micAudioPath) await this.addMicrophone(micAudioPath)
    if (interrupted || await this.exited !== 0) throw new Error('Android USB recording was interrupted.')
  }

  private async addMicrophone(micAudioPath: string) {
    if (!this.ffmpegExe || !statSync(micAudioPath, { throwIfNoEntry: false })?.size) {
      throw new Error('Microphone audio was unavailable.')
    }
    // Never overwrite the original until FFmpeg has finished the entire movie.
    const mixed = this.finalPath.replace(/\.mp4$/i, '.mixed.mp4')
    try {
      await exec(this.ffmpegExe, [
        '-nostdin', '-y', '-i', this.finalPath, '-i', micAudioPath,
        '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', mixed,
      ], { windowsHide: true, timeout: 120_000 })
      renameSync(mixed, this.finalPath)
      rmSync(micAudioPath, { force: true })
    } finally {
      rmSync(mixed, { force: true })
    }
  }
}
