import { useEffect, useRef, useState } from 'react'
import { Check, CircleAlert, CircleDashed, ListChecks } from 'lucide-react'
import type { SetupChecks } from '../shared/diagnostics.ts'
import type { Workspace } from '../shared/types.ts'
import { api, message, readSetting } from './api.ts'
import { captureSupported, microphone } from './capture.ts'
import { desktop } from './desktop.ts'
import { Spinner } from './ui.tsx'
import './diagnostics.css'

type Result = 'success' | 'bad' | 'private'
type Description = [Result, string]
const media: Record<SetupChecks['media'], Description> = {
  ready: ['success', 'Decoded a frame and narration, then exported a masked and muted sample.'],
  'edit-failed': ['bad', 'Playback works, but an edited copy failed. Check free space and update FFmpeg or reinstall Repro.'],
  missing: ['bad', 'Install FFmpeg and FFprobe, then restart Repro. Until then, download your recordings from the browser.'],
  failed: ['bad', 'The built-in clip could not play. Check FFmpeg and FFprobe or reinstall Repro.'],
}
const repository: Record<SetupChecks['repository'], Description> = {
  none: ['private', 'Use Add repository to run Codex in a project.'],
  'git-missing': ['bad', 'Install Git and restart Repro.'],
  inaccessible: ['bad', 'Check folder access and reconnect the Git root in Repository settings.'],
  'check-changes': ['bad', 'Check for uncommitted changes or switch to review-only access.'],
  review: ['success', 'Ready for read-only review.'],
  edit: ['success', 'Ready for local edits.'],
}
const codex: Record<SetupChecks['codex'], Description> = {
  missing: ['bad', 'Install the Codex CLI or save its path below.'],
  'signed-in': ['success', 'Signed in. No agent ran.'],
  'sign-in-needed': ['bad', 'Run codex login in a terminal, then check again.'],
  unknown: ['bad', 'Could not confirm sign-in. Run codex login status in a terminal.'],
}

function Row({ title, result, action }: { title: string; result: Description; action?: React.ReactNode }) {
  const [tone, detail] = result
  const Icon = tone === 'success' ? Check : tone === 'bad' ? CircleAlert : CircleDashed
  return <li>
    <span className={'status ' + tone}><Icon aria-hidden size={15} /></span>
    <div><strong>{title}</strong><p className="subtle">{detail}</p></div>
    {action}
  </li>
}

// Some desktop pickers return a provisional stream while the user is still
// choosing a source. Confirm the first frame, then release every track.
async function checkScreen(stream: MediaStream, cancel: AbortSignal) {
  const track = stream.getVideoTracks()[0]
  if (!track || track.readyState !== 'live') throw new Error()
  const video = document.createElement('video')
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(10_000)])
  video.muted = true
  video.playsInline = true
  try {
    await new Promise<void>((resolve, reject) => {
      track.addEventListener('ended', reject, { once: true, signal })
      video.addEventListener('error', reject, { once: true, signal })
      video.addEventListener('loadeddata', () => resolve(), { once: true, signal })
      signal.addEventListener('abort', reject, { once: true })
      video.srcObject = stream
      void video.play().catch(reject)
    })
  } finally { video.srcObject = null }
}

type Device = 'mic' | 'screen'

function Inputs() {
  const [mic, setMic] = useState<Description>(['private', 'Test the selected input without saving audio.'])
  const [screen, setScreen] = useState<Description>(['private', 'Check one frame, then stop sharing.'])
  const [testing, setTesting] = useState<Device>()
  const active = useRef<AbortController | null>(null)
  const hasMic = typeof navigator.mediaDevices?.getUserMedia === 'function'
  const hasScreen = captureSupported()
  useEffect(() => {
    const access = navigator.permissions?.query({ name: 'microphone' as PermissionName })
    void access?.then(permission => {
      if (permission.state === 'denied' && !active.current) setMic(['bad', 'Allow microphone access in site settings or record with Mic off.'])
    }).catch(() => {})
    return () => active.current?.abort()
  }, [])

  async function test(device: Device) {
    const controller = new AbortController()
    active.current = controller
    setTesting(device)
    let stream: MediaStream | undefined
    try {
      stream = await (device === 'mic'
        ? microphone(readSetting('capture', { device: '' }).device)
        : navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }))
      if (controller.signal.aborted) return
      if (device === 'mic') {
        if (stream.getAudioTracks()[0]?.readyState !== 'live') throw new Error()
        setMic(['success', 'Input opened and released.'])
      } else {
        await checkScreen(stream, controller.signal)
        setScreen(['success', 'A frame arrived. Sharing stopped.'])
      }
    } catch {
      if (controller.signal.aborted) return
      if (device === 'screen') setScreen(['bad', 'No screen shared. Choose a source, allow screen capture or upload a video.'])
      else setMic(['bad', 'Check site permissions or select another microphone. You can record with Mic off.'])
    } finally {
      stream?.getTracks().forEach(track => track.stop())
      controller.abort()
      active.current = null
      setTesting(undefined)
    }
  }
  const action = (device: Device, label: string) =>
    <button type="button" className="text-button" disabled={!!testing} onClick={() => void test(device)}>
      {testing === device ? <><Spinner />Testing…</> : label}
    </button>
  return <>
    <Row title="Screen sharing" result={hasScreen ? screen : ['bad', 'Use a desktop browser with screen sharing or upload a video.']}
      action={hasScreen && action('screen', 'Test screen')} />
    <Row title="Microphone" result={hasMic ? mic : ['bad', 'Use a supported browser or record with Mic off.']}
      action={hasMic && action('mic', 'Test mic')} />
  </>
}

export function Diagnostics({ workspace, project, disabled }: { workspace: Workspace; project: string; disabled: boolean }) {
  const [checks, setChecks] = useState<SetupChecks>()
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const request = useRef<AbortController | null>(null)
  const local = workspace.localAgent !== 'remote'
  useEffect(() => () => request.current?.abort(), [])

  async function run() {
    setChecking(true)
    setError('')
    const controller = new AbortController()
    request.current = controller
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)])
      setChecks(await api<SetupChecks>('diagnostics', 'POST', { project }, signal, workspace.workspaceId))
    } catch (err) {
      if (!controller.signal.aborted) {
        setChecks(undefined)
        setError(message(err))
      }
    } finally { setChecking(false) }
  }

  return <section className="settings-section setup-checks" aria-label="Setup check">
    <div className="settings-head">
      <h3><ListChecks size={16} />Setup check</h3>
      {local && <button type="button" className="secondary" disabled={checking || disabled} onClick={() => void run()}>
        {checking ? <><Spinner />Checking…</> : checks || error ? 'Check again' : 'Run checks'}
      </button>}
    </div>
    {!checks && <p className="subtle">{local
      ? 'Test the built-in sample, repository access and Codex sign-in. No recording is uploaded or sent to an agent.'
      : 'Test browser permissions here. Check Codex and repository access on the computer running your agent.'}</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {(checks || error || !local) && <ul className="setup-results" aria-live="polite" aria-busy={checking}>
      {checks && <>
        <Row title="Video and audio" result={checks.media === 'ready' && !workspace.media
          ? ['bad', 'The sample works. Restart Repro to enable uploads.'] : media[checks.media]} />
        <Row title={'Repository · ' + project} result={repository[checks.repository]} />
        <Row title="Codex" result={codex[checks.codex]} />
      </>}
      {desktop ? <Row title="Screen and microphone" result={['private', 'Choose Save draft in the desktop recorder to test permissions.']} /> : <Inputs />}
    </ul>}
    {checks?.media === 'ready' && workspace.media && <p className="subtle">You can save private drafts without connecting an agent.</p>}
  </section>
}
