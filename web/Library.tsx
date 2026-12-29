import { useEffect, useRef, useState } from 'react'
import {
  ArrowDownToLine, Check, ChevronRight, CircleAlert, Ellipsis, FileVideo, Flag, GitBranch, ListFilter, Link2, Monitor, Layers, Folder, SquareTerminal,
  Play, Search, Trash2, Upload, X,
} from 'lucide-react'
import { agentActive, type Recording } from '../shared/types.ts'
import { api, message, time } from './api.ts'
import { Confirmation, IconButton, McpIcon, Menu, Modal, Option, Spinner } from './ui.tsx'
import { ReviewEditor } from './AfterRecording.tsx'
import type { Transfer, Upload as UploadJob } from './uploads.ts'

export const example: Recording = {
  id: 'example', title: 'Cart total doesn’t update', project: 'Example',
  notes: 'The quantity changes from one to two, but the order total stays at $32. It should update to $64.',
  markers: [{ atMs: 4600, text: 'Increase the quantity to two.' }, { atMs: 8100, text: 'Total is still $32.' }],
  source: 'screen', durationMs: 12000, width: 1280, height: 720,
  transcript: [
    {atMs:180,text:'One record costs thirty-two dollars.'},
    {atMs:2550,text:'Watch what happens when I click plus.'},
    {atMs:5070,text:'The quantity goes up to two, but the total stays at thirty-two dollars.'},
    {atMs:9700,text:'It should update to sixty-four.'},
  ], hasAudio: true, transcriptState: 'ready',
  createdAt: '', updatedAt: '', sharedAt: null, status: 'draft', reply: null, error: null,
}

export function videoUrl(item: Recording, what = 'video') {
  if (item.id === 'example') return what === 'poster' ? '/example.jpg' : '/example.mp4'
  return '/api/recordings/' + item.id + '/' + what
}

export function Status({ item }: { item: Recording }) {
  const { status, run } = item
  const [name, tone] = item.id === 'example' ? ['Example', 'sample'] :
    status === 'failed' ? ['Processing failed', 'bad'] :
    status === 'processing' ? ['Processing', 'active'] :
    status === 'resolved' ? ['Resolved', 'success'] :
    run?.state === 'waiting' && item.transcriptState === 'pending' ? ['Transcribing', 'active'] :
    run?.state === 'waiting' ? ['Waiting for Codex', 'active'] :
    run?.analysis?.state === 'running' ? ['Astra video review', 'active'] :
    run?.state === 'running' ? ['Running Codex', 'active'] :
    run?.state === 'failed' ? ['Run failed', 'bad'] :
    run?.state === 'cancelled' ? ['Stopped', 'private'] :
    item.receipt?.state === 'reopened' ? ['Reopened', 'review'] :
    run?.state === 'review' ? ['Ready for review', 'review'] :
    item.sendWhenReady ? ['Preparing for MCP', 'active'] :
    item.receipt?.state === 'claimed' ? ['Claimed', 'progress'] :
    item.receipt?.state === 'replied' ? ['Replied', 'review'] :
    status === 'in_progress' ? ['In progress', 'progress'] :
    status === 'queued' ? ['Queued', 'pending'] : ['Draft', 'private']
  return <span className={'status ' + tone}>
    {tone === 'active' ? <Spinner /> : tone === 'success' ? <Check size={13} /> :
      tone === 'bad' ? <CircleAlert size={13} /> : tone !== 'sample' && <i className="dot" />}{name}
  </span>
}

function shortDate(value: string) {
  const date = new Date(value)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    const minutes = Math.floor((Date.now() - date.getTime()) / 60000)
    return minutes < 1 ? 'Just now' : minutes < 60 ? minutes + ' min ago' : 'Today at ' + date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  }
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }) })
}

export function DeleteRecording({ item, close, done, notify }: {
  item: Recording; close: () => void; done: () => void; notify: (text: string) => void
}) {
  return <Confirmation title="Delete recording?" action="Delete" close={close} icon={<Trash2 size={18} />}
    confirm={async () => {
      try {
        await api('recordings/' + item.id, 'DELETE')
        done()
        notify('Recording deleted')
      } catch (error) { notify(message(error)) }
      finally { close() }
    }}>
    This permanently deletes “{item.title}”, the video, notes and replies from Repro.
  </Confirmation>
}

export type Browse = { sessions: boolean; all: boolean; filter: string; query: string }
export const recordings: Browse = { sessions: false, all: false, filter: 'All statuses', query: '' }

type LibraryProps = {
  items: Recording[]
  open: (id: string) => void
  send?: (item: Recording) => void
  notify: (text: string) => void
  refresh: () => Promise<unknown>
  disabled: boolean
  compact?: boolean
  desktop?: boolean
  browse: Browse
  update: (view: Browse) => void
  multiple: boolean
  media?: boolean
  onRecord?: () => void
  onUpload?: () => void
}
const filters = [recordings.filter, 'Drafts', 'Queued', 'In progress', 'For review', 'Resolved', 'Failed']
const sessionFilters = [recordings.filter, 'Queued', 'In progress', 'For review', 'Resolved', 'Failed', 'Stopped']

function matches(item: Recording, filter: string) {
  switch (filter) {
    case 'Drafts': return item.status === 'draft' && !agentActive(item) && !item.sendWhenReady
    case 'Queued': return item.status === 'queued' || !!item.sendWhenReady
    case 'Stopped': return item.run?.state === 'cancelled'
    case 'In progress': return agentActive(item) || (item.status === 'in_progress' && item.run?.state !== 'review')
    case 'For review': return item.status !== 'resolved' && (item.run?.state === 'review' || !!item.reply)
    case 'Resolved': return item.status === 'resolved'
    case 'Failed': return item.status === 'failed' || item.run?.state === 'failed'
    default: return true
  }
}

function SessionSummary({ item }: { item: Recording }) {
  const files = item.run?.changedFiles?.length
  const summary = item.reply || item.run?.message || item.notes
  const codex = item.receipt ? item.receipt.destination === 'codex' : !!item.run
  return <>
    <span className="session-source">{codex ? <SquareTerminal size={19} /> : <McpIcon size={19} />}</span>
    <span className="row-text">
      <span className="row-name"><strong>{item.title}</strong></span>
      {summary && <span className="session-summary">{summary}</span>}
      <span className="row-meta">
        {codex ? 'Codex' : 'MCP'}<span className="meta-dot" /><span className="row-project">{item.project}</span>
        {item.receipt && item.receipt.attempt > 1 && <><span className="meta-dot" />{item.receipt.attempt} attempts</>}
        <span className="meta-dot" /><span title={new Date(item.updatedAt).toLocaleString()}>{shortDate(item.updatedAt)}</span>
        {!!files && <><span className="meta-dot" />{files} {files === 1 ? 'file' : 'files'}</>}
      </span>
    </span>
    <Status item={item} />
  </>
}

export function Library({ items, open, send, notify, refresh, disabled, compact, desktop, media,
  onRecord, onUpload, browse, update, multiple }: LibraryProps) {
  const { sessions, all, filter, query } = browse
  const title = sessions ? 'Sessions' : 'Recordings'
  const setFilter = (filter: string) => update({ ...browse, filter })
  const setQuery = (query: string) => update({ ...browse, query })
  const [remove, setRemove] = useState<Recording>()
  const search = useRef<HTMLInputElement>(null)
  const [searching, setSearching] = useState(Boolean(query))
  const [dismissed, setDismissed] = useState(false)
  const entries = sessions ? items.filter(item => item.receipt || item.run || item.sharedAt || item.sendWhenReady)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : items
  const needle = query.trim().toLowerCase()
  const visible = entries.filter(item => matches(item, filter) && (!needle ||
    [item.title, item.project, item.notes, item.reply, item.verification?.note, item.run?.message, ...(item.run?.changedFiles ?? []),
      ...item.transcript.map(line => line.text), ...item.markers.map(mark => mark.text)]
      .some(text => text?.toLowerCase().includes(needle))))
  if (!sessions && !items.length && !dismissed && !query && filter === filters[0]) visible.push(example)

  useEffect(() => {
    if (searching) search.current?.focus()
  }, [searching])
  function hideSearch() { setQuery(''); setSearching(false) }

  return <section className={'library' + (compact ? ' compact' : '')} aria-labelledby="recent-title">
    <div className="section-title library-title">
      {desktop ? <div className="library-sections" role="group" aria-label="Browse">
        {['Recordings', 'Sessions'].map(label => <button type="button" key={label} aria-pressed={title === label}
          id={title === label ? 'recent-title' : undefined} onClick={() => {
            if (label === title) return
            setSearching(false)
            update({ ...recordings, all, sessions: label === 'Sessions' })
          }}>{label}</button>)}
      </div> : compact ? <h1 id="recent-title">Recordings</h1> : <h2 id="recent-title">Recordings</h2>}
      <div className="library-tools">
        {desktop && multiple && <Menu className="library-scope" title="Library scope" align="right"
          value={all ? 'All workspaces' : 'This workspace'} label={<>
            {all ? <Layers size={15} /> : <Folder size={15} />}<span>{all ? 'All workspaces' : 'This workspace'}</span></>}>
          {close => <>
            <Option icon={<Folder />} selected={!all} onClick={() => { close(); update({ ...browse, all: false }) }}>This workspace</Option>
            <Option icon={<Layers />} selected={all} onClick={() => { close(); update({ ...browse, all: true }) }}>All workspaces</Option>
          </>}
        </Menu>}
        {compact && onUpload && <button type="button" className="secondary compact-action" onClick={onUpload} disabled={disabled || !media}>
          <Upload size={15} /><span>Upload video</span>
        </button>}
        {compact && onRecord && <button type="button" className="secondary compact-action" onClick={onRecord} disabled={disabled}>
          <Monitor size={15} /><span>Record in browser</span>
        </button>}
        {searching ? <div className="search">
          <Search size={15} /><input type="text" value={query} ref={search} aria-label={'Search ' + title.toLowerCase()} placeholder={'Search ' + title.toLowerCase()}
            onKeyDown={event => { if (event.key === 'Escape') hideSearch() }}
            onChange={event => setQuery(event.target.value)} />
          <IconButton label="Close search" onClick={hideSearch}><X size={14} /></IconButton>
        </div> : <IconButton label={'Search ' + title.toLowerCase()} onClick={() => setSearching(true)} disabled={disabled}><Search size={17} /></IconButton>}
        <Menu title={'Filter ' + title.toLowerCase()} value={filter} className="filter" align="right" disabled={disabled} arrow={false}
          label={<><ListFilter size={18} />{filter !== filters[0] && <span>{filter}</span>}</>}>
          {close => <>{(sessions ? sessionFilters : filters).map(value => <Option key={value} selected={value === filter} onClick={() => { setFilter(value); close() }}>{value}</Option>)}</>}
        </Menu>
      </div>
    </div>
    {!visible.length ? <div className="empty">
      {sessions ? <SquareTerminal size={24} /> : <FileVideo size={24} />}
      {filter !== filters[0] || query ? <>
        <span>No matching {title.toLowerCase()}</span>
        <button type="button" className="text-button" onClick={() => {
          setSearching(false)
          update({ ...browse, query: '', filter: filters[0] })
        }}>Clear filters</button>
      </> : sessions ? <>
        <span>Run Codex or send a recording to MCP to see its session here.</span>
        <button type="button" className="text-button" onClick={() => update({ ...recordings, all })}>Browse recordings</button>
      </> : <>
        <span>Your recordings will appear here.</span>
        <button type="button" className="text-button" onClick={() => setDismissed(false)}>Show example</button>
      </>}
    </div> : <div className="rows">
      {sessions && <p className="sessions-caption">Latest agent activity for each recording</p>}
      {visible.map(item => {
        const sample = item.id === 'example'
        return <div className={'recording-row' + (sample ? ' sample-row' : '')} key={item.id}>
          <button type="button" className="row-open" disabled={disabled} onClick={() => open(item.id)}>
            {sessions ? <SessionSummary item={item} /> : <>
              <span className="thumbnail">
                {item.durationMs ? <>
                  <img loading="lazy" src={videoUrl(item, 'poster')} alt="" />
                  <span className="play"><Play size={15} fill="currentColor" /></span>
                  <span className="length">{time(item.durationMs)}</span>
                </> : item.status === 'failed' ? <CircleAlert size={20} /> : <Spinner />}
              </span>
              <span className="row-text">
                <span className="row-name"><strong>{item.title}</strong>{sample && <Status item={item} />}</span>
                <span className="row-meta">{sample
                  ? <><Monitor size={13} />Screen recording<span className="meta-dot" /><Flag size={12} />2 markers</>
                  : <>{item.source === 'upload' ? <Upload size={13} /> : <Monitor size={13} />}
                      {all && <><span className="row-project">{item.project}</span><span className="meta-dot" /></>}
                      <span title={new Date(item.createdAt).toLocaleString()}>{shortDate(item.createdAt)}</span>
                      {!!item.markers.length && <><span className="meta-dot" /><Flag size={12} />{item.markers.length} {item.markers.length === 1 ? 'marker' : 'markers'}</>}
                    </>}</span>
              </span>
              {sample ? <span className="sample-action">Watch example<ChevronRight size={15} /></span> : <Status item={item} />}
            </>}
          </button>
          <Menu title={'Actions for ' + item.title} disabled={disabled} label={<Ellipsis size={19} />} align="right" arrow={false} className="row-actions">
            {close => <>
              <Option icon={<Play />} onClick={() => { close(); open(item.id) }}>Open recording</Option>
              {send && !sample && !!item.durationMs && !item.sharedAt && !item.sendWhenReady && !agentActive(item) &&
                <Option icon={<GitBranch />} onClick={() => { close(); send(item) }}>Send to repository</Option>}
              {!!item.durationMs && <Option icon={<ArrowDownToLine />} onClick={() => {
                const a = document.createElement('a')
                a.download = item.title + '.mp4'
                a.href = videoUrl(item) + '?download=1'
                a.click(); close()
              }}>Download MP4</Option>}
              {!sample && <Option icon={<Link2 />} onClick={async () => {
                close()
                try { await navigator.clipboard.writeText(location.origin + '/recordings/' + item.id); notify('Private workspace link copied') }
                catch { notify('Couldn’t copy. Open the recording and copy its URL.') }
              }}>Copy workspace link</Option>}
              <hr />
              {sample ? <Option icon={<X />} onClick={() => { close(); setDismissed(true) }}>Hide example</Option> :
                <Option danger disabled={agentActive(item)} icon={<Trash2 />} onClick={() => { close(); setRemove(item) }}>Delete</Option>}
            </>}
          </Menu>
        </div>
      })}
    </div>}
    {remove && <DeleteRecording item={remove} close={() => setRemove(undefined)} done={refresh} notify={notify} />}
  </section>
}

export function UploadProgress({ transfer, job, media }: { transfer: Transfer; job: UploadJob; media: boolean }) {
  const [discard, setDiscard] = useState(false)
  const [review, setReview] = useState(false)
  const recovered = !transfer.uncertain && transfer.error ? job.recovered : undefined
  const size = transfer.total < 1024 ** 2 ? Math.ceil(transfer.total / 1024) + ' KiB' : (transfer.total / 1024 ** 2).toFixed(1) + ' MiB'
  const pct = Math.floor(transfer.sent * 100 / Math.max(transfer.total, 1))
  return <div className="transfer">
    {recovered?.recovery === 'review' ? <FileVideo size={20} /> : transfer.error ? <CircleAlert size={20} /> : <Spinner />}
    <div className="transfer-info"><strong>{transfer.title}</strong>
      <span role="status">{recovered && <>{recovered.fields.project} · {size} · </>}
        {transfer.error || (pct >= 100 ? 'Saving…' : 'Uploading · ' + pct + '%')}</span>
      {!transfer.error && <progress max={100} value={pct} aria-label="Upload progress" />}</div>
    {transfer.error && <div className="inline">
      <IconButton label="Download original" onClick={() => job.download()}><ArrowDownToLine size={17} /></IconButton>
      {transfer.uncertain ? <button type="button" className="primary" onClick={() => void job.reconcile()}>Check status</button> : recovered ? <>
        <IconButton label="Discard recording" onClick={() => setDiscard(true)}><Trash2 size={16} /></IconButton>
        <button type="button" className="primary" onClick={() => setReview(true)}>Review recording</button>
      </> : <>
        <IconButton label="Discard upload" onClick={() => setDiscard(true)}><Trash2 size={16} /></IconButton>
        {media && transfer.canDraft && <button type="button" className="secondary" onClick={() => void job.save(true)}>Save draft</button>}
        {media && <button type="button" className="primary" onClick={() => void job.save()}>Resume</button>}
      </>}
    </div>}
    {review && recovered && <Modal title={recovered.recovery === 'incomplete' ? 'Incomplete recording' : 'Review recording'}
      className="recovery-review" close={() => setReview(false)}>
      <p className="subtle">{recovered.fields.project} · {recovered.recovery === 'incomplete' && 'The end may be missing. '}
        {media ? 'Saving creates a private draft. No agent will receive it.'
          : 'This video stays in your browser. Install FFmpeg and FFprobe, then restart Repro to save a private draft.'}</p>
      <ReviewEditor source={recovered.video} initial={recovered.fields} annotate={markers => job.annotate(markers)} />
      <div className="actions">
        <button className="secondary" onClick={() => setReview(false)}>Keep in browser</button>
        {media ? <button className="primary" onClick={() => { setReview(false); void job.save(true) }}>Save draft</button>
          : <button className="primary" onClick={() => job.download()}>Download original</button>}
      </div>
    </Modal>}
    {discard && <Confirmation title={recovered ? 'Discard recording?' : 'Discard upload?'} action="Discard" close={() => setDiscard(false)} confirm={async () => { await job.discard(); setDiscard(false) }}>
      The unsaved recording will be removed from this browser and the server.
    </Confirmation>}
  </div>
}
