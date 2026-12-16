import { useEffect, useRef, useState } from 'react'
import { Check, Copy, QrCode, ShieldCheck, Smartphone, Unplug, Wifi } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import type { Device, Workspace } from '../shared/types.ts'
import { api, message } from './api.ts'
import { Confirmation, IconButton, Modal, Spinner } from './ui.tsx'
import type { Changed } from './Setup.tsx'

type Props = { workspace: Workspace; project: string; changed: Changed; close: () => void }
type Pair = { device: Device; link: string }
const destinations = { draft: 'Save draft', mcp: 'Send to MCP', codex: 'Run Codex' }

function description(device: Device) {
  if (device.destination !== 'codex') return destinations[device.destination]
  return 'Codex · ' + (device.apply ? 'Local edits' : 'Review only') + (device.astra ? ' · Astra' : '')
}

function PairCode({ pair, changed, close, cancel }: {
  pair: Pair; changed: Changed; close: () => void; cancel: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [fallback, showLink] = useState(false)
  const [seconds, tick] = useState(0)
  const lastChange = useRef(changed)
  lastChange.current = changed
  useEffect(() => {
    const timer = window.setInterval(() => {
      tick(value => value + 1)
      void lastChange.current()
    }, 2100)
    return () => clearInterval(timer)
  }, [])
  const expires = new Date(pair.device.expiresAt!).getTime()
  const remaining = Math.ceil((expires - Date.now()) / 60_000)
  if (remaining < 1 || seconds > 310) return <>
    <p className="intro">The pairing code expired. Create another code to connect this phone.</p>
    <div className="actions"><button className="primary" onClick={cancel}>Back to devices</button></div>
  </>
  return <>
    <p className="intro">Scan this code with your phone’s camera or paste the link in the Repro app. Keep it private until the phone connects.</p>
    <div className="pair-qr">
      <QRCodeSVG value={pair.link} marginSize={4} size={228} level="M" title="One-time Repro pairing code" />
      <h3>{pair.device.project} · {description(pair.device)}</h3>
      <p>Expires in {remaining} {remaining === 1 ? 'minute' : 'minutes'} · Single use</p>
      <button type="button" className="secondary" onClick={async () => {
        try { await navigator.clipboard.writeText(pair.link); setCopied(true) }
        catch { showLink(true) }
      }}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? 'Copied' : 'Copy pairing link'}</button>
      {fallback && <input aria-label="Pairing link" readOnly value={pair.link} onFocus={e => e.target.select()} />}
    </div>
    <div className="actions"><button type="button" className="quiet" onClick={cancel}>Cancel code</button>
      <button type="button" className="secondary" onClick={close}>Close</button></div>
  </>
}

export function Devices({ workspace, project, changed, close }: Props) {
  const [name, setName] = useState('')
  const [target, setTarget] = useState(project)
  const [destination, setDestination] = useState<Device['destination']>('draft')
  const [pair, setPair] = useState<Pair>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [remove, setRemove] = useState<Device>()
  const repo = workspace.repositories.find(repo => repo.project === target)
  const local = workspace.localAgent !== 'remote'
  const paired = pair && workspace.devices.find(device => device.id === pair.device.id && device.pairedAt)
  const direct = destination === 'codex'
  const needsAstraKey = repo?.astra && !workspace.astra
  const available = workspace.localAgent === 'ready' && !!repo && !needsAstraKey
  async function issue() {
    setBusy(true)
    setError('')
    try {
      const result = await api<Pair>('devices', 'POST', {
        name: name.trim() || 'My phone', project: target, destination, repositoryId: direct ? repo?.id : undefined,
      })
      setPair(result)
      await changed()
    } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }
  async function revoke(device: Device) {
    setError('')
    try {
      await api('devices/' + device.id, 'DELETE')
      setPair(undefined)
      await changed()
    } catch (error) { setError(message(error)) }
    finally { setRemove(undefined) }
  }
  return <Modal title={paired ? 'Phone paired' : pair ? 'Pair your phone' : 'Phones & tablets'} close={close}
    icon={paired ? <Check size={19} /> : <Smartphone size={19} />}>
    {paired ? <>
      <p className="intro">{paired.name} can now send recordings to {paired.project}. Its destination is <strong>{description(paired)}</strong>. Record in the Repro app and choose when to send.</p>
      <div className="actions"><button className="primary" onClick={close}>Done</button></div>
    </> : pair ?
      <PairCode pair={pair} changed={changed} close={close} cancel={() => void revoke(pair.device)} /> :
      <>
        <p className="intro">Connect the Repro app on iPhone or Android. A paired phone can send recordings to one project. It can’t browse your library.</p>
        <form className="stack" onSubmit={event => { event.preventDefault(); void issue() }}>
          <label>Device name<input data-autofocus value={name} maxLength={100} autoComplete="off" placeholder="My phone"
            onChange={event => setName(event.target.value)} /></label>
          <div className="pair-fields">
            <label>Project<select value={target} onChange={event => { setTarget(event.target.value); setDestination('draft') }}>
              {workspace.projects.map(name => <option key={name}>{name}</option>)}
            </select></label>
            <label>On upload<select value={destination} onChange={event => setDestination(event.target.value as Device['destination'])}>
              <option value="draft">Save draft</option>
              <option value="mcp">Send to MCP</option>
              {local && <option value="codex" disabled={!available}>Run Codex</option>}
            </select></label>
          </div>
          {local && !available && <p className="hint">{needsAstraKey
            ? 'Restore your Astra API key or reconnect the repository without Astra to run Codex.'
            : 'Connect a repository to run Codex on recordings from this device.'}</p>}
          {direct && repo && <div className="device-warning">
            <strong>{repo.apply ? 'Each upload can change local files' : 'Each upload starts a read-only Codex run'}</strong>
            <p>Only pair a phone you trust. Codex will use {repo.repo} and may send recording content and code to your model provider.
              {repo.astra && ' Astra also uses separately billed API calls for requested frames and audio.'}</p>
          </div>}
          {destination === 'mcp' && <p className="hint"><ShieldCheck size={16} />Agents connected to {target} will be able to read each upload and its notes.</p>}
          {local && <p className="hint"><Wifi size={16} />Keep both devices on the same Wi-Fi. Pairing opens a separate encrypted upload port on this computer.</p>}
          <div className="actions">
            <button type="button" className="quiet" onClick={close}>Cancel</button>
            <button className="primary" disabled={busy || (direct && !available)}>{busy ? <Spinner /> : <QrCode size={16} />}
              {direct ? 'Allow Codex & create code' : 'Create pairing code'}</button>
          </div>
        </form>
        {!!workspace.devices.length && <div className="connection-list">
          <h3>Devices</h3>
          {workspace.devices.map(device => <div className="linked" key={device.id}>
            <Smartphone size={16} /><div><strong>{device.name}</strong> <small>{device.pairedAt ? 'Paired' : 'Waiting to pair'}</small>
              <p>{device.project} · {description(device)}</p></div>
            <IconButton label={'Revoke ' + device.name} onClick={() => setRemove(device)}><Unplug size={16} /></IconButton>
          </div>)}
        </div>}
      </>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {remove && <Confirmation title="Revoke access?" close={() => setRemove(undefined)} action="Revoke access"
      confirm={() => revoke(remove)}>{remove.name} will need a new pairing code. Existing recordings and agent runs will stay in {remove.project}.</Confirmation>}
  </Modal>
}
