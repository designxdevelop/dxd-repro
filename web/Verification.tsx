import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, Columns2, Flag, Lock, RotateCcw, Upload } from 'lucide-react'
import { agentActive, MAX_BYTES, type Recording, type Verification, type Workspace } from '../shared/types.ts'
import { api, message, reviewVersion, time } from './api.ts'
import { videoUrl } from './Library.tsx'
import { PinPlayer } from './PinPlayer.tsx'
import { Modal, Spinner } from './ui.tsx'
import type { Transfer } from './uploads.ts'

function align(ms: number, item: Recording) {
  return Math.max(0, Math.min(item.durationMs - 1, Math.round(ms)))
}

function ComparisonClip({ heading, item, at, move }: {
  heading: string; item: Recording; at: number; move: (ms: number) => void
}) {
  const player = useRef<HTMLVideoElement>(null)
  const [position, setPosition] = useState(at)
  useEffect(() => {
    const video = player.current!
    const restore = () => { video.currentTime = at / 1000 }
    if (video.readyState >= 1) restore()
    else video.addEventListener('loadedmetadata', restore, { once: true })
    return () => video.removeEventListener('loadedmetadata', restore)
  }, [at])
  const choose = (ms: number) => {
    const video = player.current!
    video.pause()
    const target = align(ms, item)
    video.currentTime = target / 1000
    move(target)
    setPosition(target)
  }
  return <section className="comparison-clip" aria-label={heading}>
    <h3>{heading} <span>{item.title}</span></h3>
    <PinPlayer video={player} title={heading + ' video'} src={videoUrl(item)} poster={videoUrl(item, 'poster')}
      markers={item.markers} position={position} setPosition={setPosition} />
    <div className="comparison-position">
      <button type="button" className="text-button" onClick={() => choose(at)}>
        <Flag size={14} />{time(at)}.{String(at % 1000).padStart(3, '0')}</button>
      <button type="button" className="text-button" onClick={() => choose((player.current?.currentTime ?? 0) * 1000)}>Use current frame</button>
    </div>
    {item.markers.length > 0 && <select aria-label={heading + ' marker'} value={item.markers.findIndex(m => m.atMs === at)}
      onChange={e => choose(item.markers[Number(e.target.value)].atMs)}>
      <option value="-1" disabled>Jump to a marker</option>
      {item.markers.map((m, i) => <option value={i} key={i}>{time(m.atMs)} · {m.text || 'Marker ' + (i + 1)}</option>)}
    </select>}
  </section>
}

type Decision = Verification['decision'] | 'detach'

export function CompareFix({ item, workspace, close, saved, upload, transfers }: {
  item: Recording; workspace: Workspace; close: () => void
  transfers: Transfer[]
  saved: (message: string) => Promise<void>; upload: (file: File) => string
}) {
  const [initial] = useState(item)
  const [workspaceId] = useState(workspace.workspaceId)
  const previous = initial.verification
  const [id, setId] = useState(previous?.recordingId ?? '')
  const [originalMs, setOriginal] = useState(previous?.originalMs ?? initial.markers[0]?.atMs ?? 0)
  const [followUpMs, setFollowUp] = useState(previous?.followUpMs ?? 0)
  const [note, setNote] = useState(previous?.note ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const candidates = workspace.recordings.filter(other => other.id !== initial.id && other.project === initial.project &&
    other.status === 'draft' && other.durationMs && !other.sharedAt && !other.sendWhenReady && !agentActive(other))
  const followUp = candidates.find(other => other.id === id)
  const pending = workspace.recordings.find(other => other.id === uploading)
  const transfer = transfers.find(other => other.id === uploading)
  const uploadingNow = !!uploading && !followUp && !transfer?.error && (!pending || pending.status === 'processing')
  const outdated = workspace.workspaceId !== workspaceId || reviewVersion(initial, item) !== item.updatedAt
  const valid = !!followUp && !busy && !outdated
  const [leaving, setLeaving] = useState(false)
  function closeEditor() {
    if (busy) return
    if (note !== (previous?.note ?? '')) return setLeaving(true)
    close()
  }
  function choose(value: string) {
    setError('')
    setId(value)
    setUploading('')
    setFollowUp(previous?.recordingId === value ? previous.followUpMs :
      candidates.find(c => c.id === value)?.markers[0]?.atMs ?? 0)
  }
  function importFile(video: File) {
    if (!video.size || video.size > MAX_BYTES || !/\.(webm|mp4|m4v|mov)$/i.test(video.name)) {
      setError('Choose an MP4, MOV or WebM up to 1 GiB.')
      return
    }
    const next = upload(video)
    choose(next)
    setUploading(next)
  }

  async function save(decision: Decision) {
    if (busy || outdated || (!valid && decision !== 'detach')) return
    setBusy(true)
    setError('')
    try {
      await api<Recording>('recordings/' + initial.id + '/verification', 'POST', {
        expectedUpdatedAt: item.updatedAt, decision,
        ...(decision === 'detach' ? {} : { recordingId: id, originalMs, followUpMs, note }),
      }, undefined, workspaceId)
      await saved(({ pending: 'Follow-up attached', verified: 'Fix verified and report resolved',
        reopened: 'Issue reopened. No new handoff started.', detach: 'Comparison removed. Both recordings are still in the library.' })[decision])
    } catch (err) { setError(message(err)); setBusy(false) }
  }
  return <Modal title="Verify a fix" icon={<Columns2 size={18} />} className="compare-fix" close={closeEditor}>
    <div className="compare-picker">
      <label>Follow-up in {initial.project}
        <select value={followUp ? id : ''} onChange={e => choose(e.target.value)} disabled={busy || outdated}>
          <option value="" disabled>Choose a private draft</option>
          {candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title} · {time(candidate.durationMs)} · {new Date(candidate.createdAt).toLocaleString()}</option>)}
        </select>
      </label>
      {workspace.media && <>
        <input type="file" hidden ref={file} aria-label="Upload follow-up video" accept=".webm,.mp4,.mov,.m4v"
          onChange={e => { const video = e.target.files?.[0]; if (video) importFile(video); e.target.value = '' }} />
        <button className="secondary" disabled={busy || outdated || uploadingNow} onClick={() => file.current?.click()}><Upload size={15} />Upload follow-up</button>
      </>}
    </div>
    <p className="subtle"><Lock size={13} /> Only you can see this comparison. Uploading saves a private draft{workspace.localAgent === 'remote' ? ' on this server' : ''}.
      {' '}Reopening never starts a new handoff.</p>
    <div className="comparison">
      <ComparisonClip heading="Original" item={initial} at={originalMs} move={setOriginal} />
      {followUp ? <ComparisonClip key={id} heading="Follow-up" item={followUp} at={followUpMs} move={setFollowUp} /> :
        <div className="comparison-empty">
          {transfer?.error ? <span role="alert">{transfer.error} Close this comparison to manage the upload.</span>
            : pending?.status === 'failed' ? <span role="alert">{pending.error || 'Could not process this recording.'}</span>
            : uploadingNow ? <span role="status"><Spinner /> {transfer ? 'Uploading follow-up…' : 'Preparing follow-up…'}</span>
            : id ? 'The linked draft is no longer available in this project. Choose another draft to replace it.'
            : 'Choose or upload a private recording of the same steps after the change.'}
        </div>}
    </div>
    <label>Verification notes<textarea rows={2} value={note} maxLength={2000} onChange={e => { setNote(e.target.value); setLeaving(false) }}
      placeholder="What changed when you repeated the steps?" /></label>
    {outdated && <p className="error-text" role="alert">The report has changed. Close and reopen the comparison.</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {leaving ? <div className="actions compare-actions">
      <span>Discard unsaved notes?</span>
      <button autoFocus className="secondary" onClick={() => setLeaving(false)}>Keep editing</button>
      <button className="destructive" onClick={close}>Discard notes</button>
    </div> : <div className="actions compare-actions">
      {previous && <button className="quiet" disabled={busy || outdated} onClick={() => void save('detach')}>Detach follow-up</button>}
      <button className="secondary" disabled={!valid} onClick={() => void save('pending')}>{previous ? 'Save comparison' : 'Attach follow-up'}</button>
      <button className="secondary" disabled={!valid} onClick={() => void save('reopened')}><RotateCcw size={15} />Reopen issue</button>
      <button className="primary" disabled={!valid} onClick={() => void save('verified')}><CheckCircle2 size={15} />Verify and resolve</button>
    </div>}
  </Modal>
}
