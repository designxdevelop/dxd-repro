import { PinPlayer } from './PinPlayer.tsx'
import { pinLabel } from '../shared/types.ts'
import { useEffect, useRef, useState } from 'react'
import {
  ArrowDownToLine, ArrowLeft, Check, CheckCircle2, CircleAlert, ClipboardCopy, Columns2, CopyPlus, Eye, Flag, GitBranch, Lock,
  MessageSquareText, Pencil, RotateCcw, Scissors, Square, SquareTerminal, Trash2, X,
} from 'lucide-react'
import { agentActive, MAX_MARKERS, type Metadata, type Recording, type Workspace } from '../shared/types.ts'
import { api, handoff, message, reviewVersion, time } from './api.ts'
import { AttemptHistory, DiffView, EvidencePreview, ReceiptLine } from './Deliveries.tsx'
import { PrivacyEditor } from './PrivacyEditor.tsx'
import { CompareFix } from './Verification.tsx'
import { SendToRepository, startRun } from './SendToRepository.tsx'
import { DeleteRecording, Status, videoUrl } from './Library.tsx'
import { Confirmation, IconButton, McpIcon, Spinner } from './ui.tsx'
import type { Transfer } from './uploads.ts'

interface ReviewProps {
  item: Recording
  workspace: Workspace
  back: () => void
  sessions: boolean
  selectProject: (project: string) => Promise<void>
  connect: (project: string) => void
  connections: () => void
  openSettings: () => void
  notify: (message: string) => void
  refresh: () => Promise<unknown>
  makeCopy: () => Promise<void>
  openRecording: (id: string) => void
  uploadFollowUp: (file: File) => string
  transfers: Transfer[]
  editing: (dirty: boolean) => void
}

function metadata({ title, notes, markers, project }: Recording): Metadata {
  return { title, notes, markers, project }
}

export function Review({ item, workspace, back, sessions, selectProject, connect, connections, openSettings,
  notify, refresh, makeCopy, editing, openRecording, uploadFollowUp, transfers }: ReviewProps) {
  const video = useRef<HTMLVideoElement>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const markersArea = useRef<HTMLDivElement>(null)
  const logRef = useRef<HTMLPreElement>(null)
  const [draft, setDraft] = useState<Metadata>()
  const [rename, setRename] = useState(false)
  const [transcript, setTranscript] = useState(false)
  const [confirm, setConfirm] = useState<'delete' | 'cancel' | 'share' | 'cloud'>()
  const [tool, setTool] = useState<'privacy' | 'preview' | 'history' | 'verify'>()
  const [sending, setSending] = useState<{ item: Recording; fields: Metadata }>()
  const draftBase = useRef(item)
  const [busy, setBusy] = useState(false)
  const [copyingPrompt, setCopyingPrompt] = useState(false)
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [fallbackPrompt, setFallbackPrompt] = useState('')
  const [error, setError] = useState('')
  const [position, setPosition] = useState(0)
  const fields = draft ?? metadata(item)
  const path = 'recordings/' + item.id
  const repository = workspace.repositories.find(repo => repo.project === fields.project)
  const canChoose = workspace.repositories.length > 1 || (!repository && !!workspace.repositories.length)
  const linked = workspace.connections.some(connection => !connection.project || connection.project === item.project)
  const example = item.id === 'example'
  const live = agentActive(item)
  const ready = item.status !== 'processing' && item.status !== 'failed'
  const editable = ready && !live && !example && !busy
  const shared = !!item.sharedAt || item.sendWhenReady
  const resolved = item.status === 'resolved'
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(metadata(item))
  const disabled = !!draft && !fields.title.trim()
  const seek = (atMs: number) => {
    if (!video.current) return
    video.current.currentTime = atMs / 1000
    setPosition(atMs)
  }
  useEffect(() => {
    editing(dirty || tool === 'privacy' || tool === 'verify')
    return () => editing(false)
  }, [dirty, editing, tool])
  useEffect(() => {
    if (tool) video.current?.pause()
  }, [tool])
  useEffect(() => {
    if (!rename) return
    titleInput.current?.select()
  }, [rename])
  useEffect(() => {
    const before = document.title
    document.title = item.title + ' · Repro'
    return () => { document.title = before }
  }, [item.title])
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [item.run?.log])

  function change(changes: Partial<Metadata>) {
    if (!draft) draftBase.current = item
    setDraft({ ...fields, ...changes })
  }
  const versionedItem = dirty ? { ...item, updatedAt: reviewVersion(draftBase.current, item) } : item
  function resetEditor() {
    setDraft(undefined)
    setRename(false)
    editing(false)
  }
  const action = async (task: string) => {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      if (task === 'copy') return await makeCopy()
      if (task === 'agent' && repository) {
        await startRun(workspace.workspaceId, versionedItem, repository, fields)
      } else if (task === 'cancel' || task === 'retry' || task === 'cloud') {
        await api(path + '/' + (task === 'cloud' ? 'retry' : task), 'POST',
          task === 'cloud' ? { allowCloud: true } : undefined, undefined, workspace.workspaceId)
      } else if (task === 'share' || task === 'reopen') {
        await handoff(path, 'PATCH', { metadata: dirty ? fields : undefined, action: task,
          expectedUpdatedAt: versionedItem.updatedAt }, workspace.workspaceId)
      } else {
        await api(path, 'PATCH', { metadata: dirty ? fields : undefined, action: task === 'save' ? undefined : task,
          expectedUpdatedAt: versionedItem.updatedAt }, undefined, workspace.workspaceId)
      }
      await refresh()
      resetEditor()
      if (task === 'save') notify('Changes saved')
      if (task === 'share') notify('Recording queued for MCP')
      if (task === 'withdraw') notify('Returned to drafts')
      if (task === 'unresolve') notify('Issue reopened. No new handoff started.')
    } catch (error) { setError(message(error)) }
    finally { setBusy(false); setConfirm(undefined) }
  }

  async function agentPrompt() {
    if (example) {
      return [
        `# Bug report: ${item.title}`,
        `- Project: ${item.project} · Duration: ${time(item.durationMs)}`,
        '', '## Notes', item.notes,
        '', '## Markers', ...item.markers.map(m => `- [${time(m.atMs)}] ${m.text}${pinLabel(m)}`),
        '', '## Narration transcript', ...item.transcript.map(t => `- [${time(t.atMs)}] ${t.text}`),
      ].join('\n')
    }
    if (dirty && !disabled && editable) {
      await api(path, 'PATCH', { metadata: fields, expectedUpdatedAt: versionedItem.updatedAt }, undefined, workspace.workspaceId)
      await refresh()
      resetEditor()
    }
    const data = await api<{ prompt: string }>(path + '/handoff', 'GET', undefined, undefined, workspace.workspaceId)
    return data.prompt
  }

  const copyForAgent = async () => {
    if (copyingPrompt) return
    setCopyingPrompt(true)
    setError('')
    try {
      const content = agentPrompt()
      try {
        // WebKit requires the clipboard write to start within the click handler.
        if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
          const text = content.then(prompt => new Blob([prompt], { type: 'text/plain' }))
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })])
        } else await navigator.clipboard.writeText(await content)
        setFallbackPrompt('')
        setCopiedPrompt(true)
        notify('Copied bug report for agent')
        setTimeout(() => setCopiedPrompt(false), 2000)
      } catch {
        setFallbackPrompt(await content)
      }
    } catch (err) {
      setError(message(err))
    } finally {
      setCopyingPrompt(false)
    }
  }

  const addMarker = () => {
    const atMs = Math.round((video.current?.currentTime ?? 0) * 1000)
    change({ markers: [...fields.markers, { atMs, text: '' }] })
    requestAnimationFrame(() => {
      const input = markersArea.current?.querySelector<HTMLInputElement>('.moment:last-child input')
      input?.focus()
    })
  }

  const state = item.transcriptState
  const cloud = workspace.transcriptionInfo.engine === 'openai'
  const staleVerification = item.verification?.receiptId !== item.receipt?.id
  const compared = item.verification && !staleVerification
    ? ({ pending: 'Follow-up attached', verified: 'Fix verified', reopened: 'Issue reopened' })[item.verification.decision]
    : undefined
  const selectedLine = item.transcript.findLastIndex(line => line.atMs <= position)
  return <main className="page detail">
    <div className="detail-top">
      <button type="button" className="back" onClick={back}><ArrowLeft size={16} />{sessions ? 'Sessions' : 'Recordings'}</button>
      <div className="inline">
        {!example && <Status item={item} />}
        {ready && <a className="icon-button" aria-label="Download MP4" title="Download MP4" download={item.title + '.mp4'}
          href={videoUrl(item) + '?download=1'}><ArrowDownToLine size={17} /></a>}
        {!example && <IconButton label="Delete recording" disabled={live || busy} onClick={() => setConfirm('delete')}><Trash2 size={16} /></IconButton>}
      </div>
    </div>
    <div className="detail-heading">
      {rename ? <input ref={titleInput} value={fields.title} aria-label="Recording title" maxLength={160}
        onChange={event => change({ title: event.target.value })} onKeyDown={event => {
          if (event.key === 'Enter' && fields.title.trim()) setRename(false)
          if (event.key === 'Escape') { change({ title: item.title }); setRename(false) }
        }} onBlur={() => { if (fields.title.trim()) setRename(false) }} /> : <>
        <h1>{fields.title}</h1>{editable && <IconButton label="Rename recording" onClick={() => setRename(true)}><Pencil size={16} /></IconButton>}
        {example && <Status item={item} />}</>}
    </div>
    {disabled && <p className="error-text" role="alert">Enter a recording title.</p>}
    {error && <p className="error-text action-error" role="alert">{error}</p>}
    <div className="review-grid">
      <div className="player-column">
        {ready ? <div className="player-box">
          <PinPlayer video={video} title={fields.title} poster={videoUrl(item, 'poster')} src={videoUrl(item)}
            markers={fields.markers} position={position} setPosition={setPosition} />
          {!!fields.markers.length && <div className="cue-strip">
            {fields.markers.map((marker, index) => <button key={index} type="button"
              style={{ left: Math.min(100, marker.atMs * 100 / item.durationMs) + '%' }}
              aria-label={'Jump to marker ' + (index + 1)} title={time(marker.atMs) + ' ' + marker.text}
              onClick={() => seek(marker.atMs)} />)}
          </div>}
        </div> : <div className="player-placeholder">
          {item.status === 'failed' ? <><CircleAlert /><p>{item.error || 'Could not prepare this video.'}</p>
            {item.pendingEdit ? <button type="button" className="secondary" disabled={busy} onClick={() => void action('retry')}>
              <RotateCcw size={15} />Retry edit</button> :
            item.originalAvailable === false ? <p>The original file is no longer available.</p> :
              <div className="actions" style={{ justifyContent: 'center' }}>
                <button type="button" className="secondary" disabled={busy} onClick={() => void action('retry')}><RotateCcw size={15} />Try again</button>
                {item.originalAvailable && <a className="inline secondary" href={videoUrl(item, 'original')} download>
                  <ArrowDownToLine size={15} />Download original</a>}
              </div>}
          </> : <><Spinner /><p>{item.pendingEdit ? 'Creating a private edited copy…' : 'Preparing video…'}</p></>}
        </div>}
        {ready && !example && <div className="recording-tools">
          {workspace.media && <button className="text-button" disabled={dirty || !editable || !!item.sendWhenReady}
            onClick={() => setTool('privacy')}><Scissors size={15} />Trim and redact</button>}
          <button className="text-button" disabled={dirty || busy} onClick={() => setTool('preview')}><Eye size={15} />Preview handoff</button>
          <button className="text-button" disabled={dirty || !editable || !!item.sendWhenReady}
            onClick={() => setTool('verify')}><Columns2 size={15} />{item.verification ? 'Compare follow-up' : 'Verify a fix'}</button>
        </div>}
        {item.verification && <div className="comparison-summary"><strong>{compared || 'Comparison from an earlier handoff'}</strong>
          {item.verification.note && <p>{item.verification.note}</p>}</div>}
        {item.reviewCopy && ready && !item.receipt && <p className="subtle copy-notice">Edited draft · Check the video, audio and report before sending. The original is unchanged.</p>}

        {example ? <div className="agent-box">
          <div className="agent-title"><CopyPlus size={17} /><h2>Try this workflow</h2></div>
          <p>{workspace.media ? 'Save a private copy in this project to edit the notes, run Codex or send it to your MCP inbox.'
            : 'To save the example, restore FFmpeg and ffprobe in Settings.'}</p>
          <div className="agent-buttons">
            <button type="button" disabled={busy || !workspace.media} className="primary" onClick={() => void action('copy')}>
              {busy ? <Spinner /> : <CopyPlus size={15} />}Save example as draft</button>
            <button type="button" disabled={copyingPrompt} className="secondary" onClick={() => void copyForAgent()}>
              {copiedPrompt ? <Check size={15} /> : <ClipboardCopy size={15} />}{copiedPrompt ? 'Copied' : 'Copy for agent'}</button>
          </div>
          {fallbackPrompt && <textarea className="handoff-fallback" readOnly aria-label="Agent bug report" value={fallbackPrompt} onFocus={e => e.target.select()} />}
        </div> : <section className="agent-box" aria-label="Agent handoff">
          <div className="agent-title">
            {shared ? <McpIcon /> : item.run ? <SquareTerminal size={18} /> : <Lock size={16} />}
            <h2>{shared ? 'MCP inbox' : item.run ? 'Codex' : 'Private recording'}</h2>
            {item.run && <span className="agent-mode">{item.run.apply ? 'Local edits' : 'Review only'}</span>}
          </div>
          {item.receipt && <ReceiptLine receipt={item.receipt} show={() => setTool('history')} />}
          {item.run?.message && <p className={item.run.state === 'failed' ? 'error-text' : ''}>{item.run.message}</p>}
          {item.run && !item.run.analysis && item.hasAudio && (state === 'failed' || state === 'unavailable') &&
            <p>No transcript is available. Codex may miss spoken feedback if it can’t read the audio directly. {!workspace.transcription &&
              <button type="button" className="text-button" onClick={openSettings}>Configure transcription in Settings</button>}</p>}
          {live && <p role="status">{item.run?.analysis?.state === 'running' ? 'Astra is reviewing the recording before Codex starts. You can leave this page.'
            : item.run?.state === 'waiting' && state === 'pending' ? (item.cloudSpeech ? 'Transcribing audio with OpenAI. Codex will start automatically.' : 'Transcribing your feedback locally. Codex will start automatically.')
            : item.run?.state === 'running' ? 'Codex is working in ' + item.project + '. You can leave this page.' : 'Codex will start when the video and worker are ready.'}</p>}
          {live && item.run?.log && <pre ref={logRef} className="agent-log">{item.run.log}</pre>}
          {item.run?.analysis?.state === 'ready' && <details className="agent-reply"><summary>Astra video review</summary><p>{item.run.analysis.text}</p></details>}
          {item.reply && <div className="agent-reply"><div><MessageSquareText size={15} />Agent reply</div><p>{item.reply}</p></div>}
          {!live && item.run?.diff && <details open={item.run.state === 'review'} className="agent-diff">
            <summary>Local changes ({item.run.changedFiles?.length ?? 1} {(item.run.changedFiles?.length ?? 1) === 1 ? 'file' : 'files'})</summary>
            <DiffView diff={item.run.diff} />
          </details>}
          {!live && item.run?.log && <details className="agent-log-details">
            <summary>Run output</summary>
            <pre className="agent-log">{item.run.log}</pre>
          </details>}
          {item.run?.state === 'review' && !resolved && <p>{item.run.apply ? 'Review any local changes in Git, then verify the result.' : 'Review the findings before resolving this recording.'}</p>}
          {!live && ready && !shared && !item.run && <p>Start Codex in a connected repository, copy the report for Claude Code / Cursor, or share it via MCP.</p>}
          {shared && item.status === 'queued' && <p>Waiting for an agent. Ask your connected agent to open the Repro inbox.</p>}
          {item.sendWhenReady && <p>The recording will enter the queue when processing finishes.</p>}
          {shared && !linked && <p>No connection has access to this project yet. <button type="button" className="text-button" onClick={connections}>Connect an agent</button></p>}
          <div className="agent-buttons">
            {live && <button type="button" className="secondary" disabled={busy} onClick={() => setConfirm('cancel')}><Square size={13} />Stop run</button>}
            {ready && !live && <>
              {!resolved && (item.sharedAt || item.run?.state === 'review') && <button type="button" className="primary" disabled={busy || disabled}
                onClick={() => void action('resolve')}><CheckCircle2 size={15} />Mark resolved</button>}
              {resolved && <button type="button" className="secondary" disabled={busy || disabled}
                onClick={() => void action('unresolve')}><RotateCcw size={15} />Reopen issue</button>}
              {!shared && <>
                {workspace.localAgent !== 'remote' && <button type="button" className={item.run?.state === 'review' && !resolved ? 'secondary' : 'primary'}
                  disabled={busy || disabled} onClick={() => {
                    if (canChoose) return setSending({ item: versionedItem, fields })
                    if (!(repository && workspace.localAgent === 'ready' && (!repository.astra || workspace.astra))) return connect(fields.project)
                    if (repository.apply || repository.astra || repository.project !== item.project) setSending({ item: versionedItem, fields })
                    else void action('agent')
                  }}>
                  <GitBranch size={15} />{canChoose ? 'Send to repository' : !repository ? 'Connect repository' : item.run ? 'Run again' : 'Run Codex'}</button>}
                <button type="button" className="secondary" disabled={busy || disabled}
                  onClick={() => item.run?.state === 'review' || item.run?.analysis ? setConfirm('share') : void action('share')}><McpIcon size={16} />Send to MCP</button>
              </>}
              <button type="button" className="secondary" disabled={copyingPrompt} onClick={() => void copyForAgent()}>
                {copiedPrompt ? <Check size={15} /> : <ClipboardCopy size={15} />}{copiedPrompt ? 'Copied' : 'Copy for agent'}</button>
              {item.sharedAt && item.status !== 'queued' && <button type="button" className="secondary"
                disabled={busy || disabled} onClick={() => void action('reopen')}><RotateCcw size={15} />Requeue</button>}
              {shared && <button type="button" className="secondary" disabled={busy || disabled}
                onClick={() => void action('withdraw')}>Return to drafts</button>}
            </>}
          </div>
          {fallbackPrompt && <textarea className="handoff-fallback" readOnly aria-label="Agent bug report" value={fallbackPrompt} onFocus={e => e.target.select()} />}
        </section>}
      </div>
      <aside className="annotations" aria-label="Recording details">
        <div className="notes">
          {editable && !shared ? <label>Project<select value={fields.project} onChange={event => change({ project: event.target.value })}>
            {workspace.projects.map(name => <option value={name} key={name}>{name}</option>)}</select></label> :
            !example && <div className="subtle">{item.project}</div>}
          <label>Notes{editable ? <textarea rows={3} value={fields.notes} placeholder="What went wrong? What should happen instead?" maxLength={8000}
            onChange={event => change({ notes: event.target.value })} /> : <span>{fields.notes || 'No notes.'}</span>}</label>
        </div>
        <div className="tabs">
          <button type="button" aria-pressed={!transcript} onClick={() => setTranscript(false)}>Markers <span>{fields.markers.length}</span></button>
          <button type="button" aria-pressed={transcript} onClick={() => setTranscript(true)}>Transcript</button>
        </div>
        {transcript ? <div className="transcript">
          {item.transcript.map((line, index) => <button type="button" className={selectedLine === index ? 'playing' : ''}
            key={index} onClick={() => seek(line.atMs)}>
            <time>{time(line.atMs)}</time>{line.text}</button>)}
          {!item.transcript.length && <p className="subtle">{state === 'pending' || !ready ? 'Preparing transcript…' :
            state === 'failed' ? 'Transcription failed.' :
            state === 'silent' ? 'No speech detected.' :
            cloud ? 'Transcribing will send this recording’s audio to OpenAI after you confirm.' :
            <>Speech transcription is off. <button type="button" className="text-button" onClick={openSettings}>Configure in Settings</button></>}</p>}
          {['failed', 'unavailable'].includes(state) && item.hasAudio && workspace.transcription && !example && ready &&
            <button type="button" className="secondary" disabled={busy} onClick={() => cloud ? setConfirm('cloud') : void action('retry')}>Transcribe recording</button>}
        </div> : <>
          <div className="moments" ref={markersArea}>
            {fields.markers.map((mark, index) => <div className="moment" key={index}>
              <button type="button" className="timestamp" title={'Go to ' + time(mark.atMs)} onClick={() => seek(mark.atMs)}><Flag size={12} />{time(mark.atMs)}</button>
              {editable ? <>
                <input aria-label={'Marker ' + (index + 1)} maxLength={500} placeholder="Describe this moment" value={mark.text}
                  onChange={event => change({ markers: fields.markers.map((entry, i) => i === index ? { ...mark, text: event.target.value } : entry) })} />
                <IconButton label={'Remove marker ' + (index + 1)} onClick={() => change({ markers: fields.markers.filter((_, i) => i !== index) })}><X size={14} /></IconButton>
              </> : <span>{mark.text || 'Marked moment'}</span>}
            </div>)}
            {!fields.markers.length && <p className="subtle">{editable ? 'Pause the video at a moment you want the agent to see.' : 'No markers.'}</p>}
          </div>
          {editable && <button type="button" className="secondary add-marker" disabled={fields.markers.length >= MAX_MARKERS} onClick={addMarker}>
            <Flag size={14} />Add marker at {time(position)}</button>}
        </>}
        {dirty && <div className="actions save-row">
          <button type="button" className="quiet" disabled={busy} onClick={() => { setDraft(undefined); setRename(false) }}>Undo edits</button>
          <button type="button" disabled={busy || disabled || !editable} className="primary" onClick={() => void action('save')}>
            {busy ? <Spinner /> : <Check size={15} />}Save changes</button>
        </div>}
      </aside>
    </div>
    {tool === 'history' && <AttemptHistory item={item} workspaceId={workspace.workspaceId} close={() => setTool(undefined)} />}
    {tool === 'preview' && <EvidencePreview item={item} workspace={workspace} close={() => setTool(undefined)} />}
    {tool === 'privacy' && <PrivacyEditor item={item} workspaceId={workspace.workspaceId} close={() => setTool(undefined)}
      created={async id => {
        await refresh()
        setTool(undefined)
        editing(false)
        openRecording(id)
      }} />}
    {tool === 'verify' && <CompareFix item={item} workspace={workspace} upload={uploadFollowUp} transfers={transfers} close={() => setTool(undefined)}
      saved={async text => { await refresh(); setTool(undefined); notify(text) }} />}
    {confirm === 'cloud' && <Confirmation title="Transcribe with OpenAI?" action="Send audio" danger={false}
      close={() => setConfirm(undefined)} confirm={() => action('cloud')}>
      This sends the audio from this recording to OpenAI for transcription. API charges may apply. To remove private speech first, cancel and choose Trim and redact.
    </Confirmation>}
    {confirm === 'delete' && <DeleteRecording item={item} close={() => setConfirm(undefined)} done={() => { editing(false); back(); void refresh() }} notify={notify} />}
    {confirm === 'cancel' && <Confirmation title="Stop Codex?" action="Stop run" close={() => setConfirm(undefined)} confirm={() => action('cancel')}>
      {item.run?.apply ? 'The run will stop. Any edits already made will stay in the working tree.' : 'The investigation will end and the recording will be kept.'}
    </Confirmation>}
    {sending && <SendToRepository {...sending} workspace={workspace} close={() => setSending(undefined)}
      sent={async project => {
        resetEditor()
        setSending(undefined)
        await selectProject(project)
      }} />}
    {confirm === 'share' && <Confirmation title="Send recording to MCP?" action="Send to MCP" danger={false} icon={<McpIcon />}
      close={() => setConfirm(undefined)} confirm={() => action('share')}>
      Share the recording, transcript, notes and markers with MCP clients for {fields.project}. This removes the private Codex result from the shared report. You keep it in handoff history. Local edits stay in Git.
    </Confirmation>}
  </main>
}
