import { useEffect, useState } from 'react'
import { ChevronRight, Clock3, FileVideo, History, Lock, MessageSquareText, Volume2, VolumeX } from 'lucide-react'
import { previewTimes } from '../shared/evidence.ts'
import type { HandoffAttempt, HandoffReceipt } from '../shared/handoffs.ts'
import { pinLabel, type Recording, type Workspace } from '../shared/types.ts'
import { api, message, time } from './api.ts'
import { videoUrl } from './Library.tsx'
import { Modal, Spinner } from './ui.tsx'
import './deliveries.css'

const labels: Record<HandoffReceipt['state'], string> = {
  preparing: 'Preparing', queued: 'Queued', claimed: 'Claimed', running: 'Running',
  replied: 'Replied', failed: 'Failed', cancelled: 'Stopped', withdrawn: 'Withdrawn',
  resolved: 'Resolved', reopened: 'Reopened',
}

function stamp(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
  })
}

function target(r: HandoffReceipt) {
  return r.destination === 'codex'
    ? 'Codex · ' + (r.access === 'edit' ? 'Local edits' : 'Review only') + (r.astra ? ' · Astra' : '')
    : 'MCP · ' + r.project
}

export function DiffView({ diff }: { diff: string }) {
  return <pre className="diff-code">{diff.split('\n').map((line, index) => {
    const cls = line.startsWith('+') && !line.startsWith('+++') ? 'diff-add'
      : line.startsWith('-') && !line.startsWith('---') ? 'diff-del'
      : line.startsWith('@@') ? 'diff-hunk'
      : line.startsWith('diff ') || line.startsWith('---') || line.startsWith('+++') ? 'diff-meta' : ''
    return <span key={index} className={cls}>{line + '\n'}</span>
  })}</pre>
}

function Attempt({ row, current }: { row: HandoffAttempt; current: boolean }) {
  const { receipt: r, reply, run } = row
  return <details open={current} className="attempt">
    <summary>
      <span>Attempt {r.attempt} · {target(r)}</span>
      <span>{labels[r.state]}</span>
    </summary>
    <div className="receipt-fields">
      <span>Created</span><time>{stamp(r.createdAt)}</time>
      <span>Destination</span><span>{r.repo || r.project}</span>
      {r.claimedAt && <><span>Claimed</span><span>{r.claimedBy && <>{r.claimedBy} · </>}{stamp(r.claimedAt)}</span></>}
      {run?.startedAt && <><span>Started</span><time>{stamp(run.startedAt)}</time></>}
      {r.repliedAt && <><span>Replied</span><time>{stamp(r.repliedAt)}</time></>}
      {run?.endedAt && <><span>Ended</span><time>{stamp(run.endedAt)}</time></>}
      <span>Receipt ID</span><code>{r.id}</code>
    </div>
    {r.destination === 'mcp' && r.state === 'queued' && <p>No client has claimed this report. Opening the inbox does not count as a claim.</p>}
    {run?.message && <p>{run.message}</p>}
    {run?.analysis?.state === 'ready' && <details className="agent-reply"><summary>Astra video review</summary><p>{run.analysis.text}</p></details>}
    {reply && <div className="agent-reply"><div><MessageSquareText size={15} />Agent reply</div><p>{reply}</p></div>}
    {!!run?.changedFiles?.length && <details className="agent-log-details"><summary>Changed files · {run.changedFiles.length}</summary>
      <pre className="agent-log">{run.changedFiles.join('\n')}</pre></details>}
    {run?.diff && <details className="agent-diff"><summary>Changes from this attempt</summary><DiffView diff={run.diff} /></details>}
    {run?.log && <details className="agent-log-details"><summary>Run output</summary><pre className="agent-log">{run.log}</pre></details>}
  </details>
}

export function AttemptHistory({ workspaceId, item, close }: { workspaceId: string; item: Recording; close: () => void }) {
  const [rows, setRows] = useState<HandoffAttempt[]>([])
  const [error, setError] = useState('')
  const [before, setBefore] = useState<number>()
  const [nonce, retry] = useState(0)
  const [loading, setLoading] = useState(true)
  const last = rows.at(-1)?.receipt.attempt
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    const path = 'recordings/' + item.id + '/attempts' + (before ? '?before=' + before : '')
    void api<HandoffAttempt[]>(path, 'GET', undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]), workspaceId)
      .then(data => {
        if (controller.signal.aborted) return
        setRows(existing => before ? [...existing.filter(r => r.receipt.attempt >= before), ...data] : data)
      }).catch(err => { if (!controller.signal.aborted) setError(message(err)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [workspaceId, item.id, before, nonce, before ? undefined : item.receipt?.updatedAt])
  return <Modal title="Handoff history" icon={<History size={18} />} className="attempt-history" close={close}>
    <p className="subtle"><Lock size={13} /> Only the workspace owner can view this history.</p>
    {rows.map((row, index) => <Attempt key={row.receipt.id} current={index === 0} row={row} />)}
    {loading && <p className="hint" role="status"><Spinner />Loading receipts…</p>}
    {error && <p className="error-text" role="alert">{error} <button className="text-button" onClick={() => retry(n => n + 1)}>Try again</button></p>}
    {!loading && !error && last && last > 1 && <button className="secondary" onClick={() => setBefore(last)}>Show older attempts</button>}
    {!loading && !error && !rows.length && <p>No saved receipts.</p>}
  </Modal>
}

export function ReceiptLine({ receipt: r, show }: { receipt: HandoffReceipt; show: () => void }) {
  return <button className="receipt-line" onClick={show} aria-label={'Handoff history, ' + r.attempt + (r.attempt === 1 ? ' attempt' : ' attempts')}>
    <Clock3 size={15} /><span>Attempt {r.attempt} · {target(r)} · {labels[r.state]}</span><ChevronRight size={15} />
  </button>
}

function Frame({ item, at, index }: { item: Recording; at: number; index: number }) {
  const [failed, setFailed] = useState(false)
  return <figure>
    {failed ? <span>Frame unavailable</span> : <img alt={'Sample at ' + time(at)}
      src={videoUrl(item, 'frames/' + index) + '?at=' + at} onError={() => setFailed(true)} />}
    <figcaption><time>{time(at)}</time></figcaption>
  </figure>
}

function CopyPreview({ item, workspaceId }: { item: Recording; workspaceId: string }) {
  const [expanded, setExpanded] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    setPrompt('')
    setError('')
    void api<{ prompt: string }>('recordings/' + item.id + '/handoff', 'GET', undefined,
      AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), workspaceId)
      .then(data => { if (!controller.signal.aborted) setPrompt(data.prompt) })
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [item.id, item.updatedAt, workspaceId, expanded])
  return <details className="copy-preview" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Preview “Copy for agent” text</summary>
    {error ? <p className="error-text" role="alert">{error}</p> : prompt ?
      <textarea rows={8} readOnly value={prompt} aria-label="Copied report preview" /> :
      <p className="hint" role="status"><Spinner /> Preparing report…</p>}
  </details>
}

export function EvidencePreview({ item, workspace, close }: { item: Recording; workspace: Workspace; close: () => void }) {
  const repo = workspace.repositories.find(r => r.project === item.project)
  const clients = workspace.connections.filter(c => !c.project || c.project === item.project)
  const times = previewTimes(item)
  return <Modal title="Preview handoff" className="evidence-preview" icon={<FileVideo size={18} />} close={close}>
    <div className="evidence-grid">
      <div>
        <video src={videoUrl(item)} controls playsInline preload="metadata" poster={videoUrl(item, 'poster')} aria-label="Handoff video" />
        <div className="evidence-meta">
          <span>{time(item.durationMs)} · {item.width} × {item.height}</span>
          <span>{item.hasAudio ? <><Volume2 size={15} /> Audio included</> : <><VolumeX size={15} /> No audio</>}</span>
        </div>
        <h3>Sampled frames</h3>
        <div className="evidence-frames">
          {times.map((at, i) => <Frame key={at} item={item} at={at} index={i} />)}
        </div>
        <p className="subtle">Agents can inspect the full clip, including moments between these frames.</p>
      </div>
      <div className="evidence-text">
        <h3>{item.title}</h3>
        <p className="subtle">{item.project}</p>
        {item.notes && <section><h4>Notes</h4><p>{item.notes}</p></section>}
        <section>
          <h4>Markers</h4>
          {item.markers.length === 0 && <p>None</p>}
          {item.markers.map((mark, index) => <p key={index}><time>{time(mark.atMs)}</time>{mark.text || 'Marked moment'}{pinLabel(mark)}</p>)}
        </section>
        <section>
          <h4>Narration transcript</h4>
          {item.transcript.length === 0 && <p>{item.transcriptState === 'pending' ? 'Still transcribing. Recheck before sending.' : 'No transcript included.'}</p>}
          {item.transcript.map((line, index) => <p key={index}><time>{time(line.atMs)}</time>{line.text}</p>)}
        </section>
      </div>
    </div>
    <div className="evidence-targets">
      {repo && <section>
        <h3>Codex · {repo.apply ? 'Local edits' : 'Review only'}</h3>
        <bdi dir="ltr">{repo.repo}</bdi>
        <p>Codex runs in this checkout with the recording, sampled frames and report.{repo.model && ' Model · ' + repo.model}
          {repo.astra && ' Astra sends requested frames and audio to OpenAI before the run. Separate API charges apply.'}</p>
      </section>}
      <section>
        <h3>MCP · {item.project}</h3>
        <p>{clients.length ? 'Connected clients with access when shared include ' + clients.map(c => c.name).join(', ') + '.'
          : 'No clients currently have access. A future connection with access to this project can retrieve shared reports.'}
          {' '}Private run output, comparisons and previous attempts stay out of the report.</p>
      </section>
    </div>
    <CopyPreview item={item} workspaceId={workspace.workspaceId} />
    <div className="actions"><button type="button" className="secondary" onClick={close}>Back to recording</button></div>
  </Modal>
}
