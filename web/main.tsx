import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, CircleAlert, Folder, GitBranch, Plug, RefreshCw, Upload, X } from 'lucide-react'
import { MAX_BYTES, type Recording, type Workspace } from '../shared/types.ts'
import { titleFor, useWorkspace } from './api.ts'
import { desktop, useDesktopWindow } from './desktop.ts'
import { useSelection } from './selection.ts'
import { ChooseDestination, DesktopRecorder, WorkspaceNavigation, type SetupPage } from './Workspaces.tsx'
import { example, Library, recordings, UploadProgress } from './Library.tsx'
import { Devices } from './Devices.tsx'
import { Recorder } from './Recorder.tsx'
import { SendToRepository } from './SendToRepository.tsx'
import { Review } from './Review.tsx'
import { Settings } from './Settings.tsx'
import { AddProject, Connections, ConnectRepo, Help, SignIn, type Changed } from './Setup.tsx'
import { Confirmation, IconButton, McpIcon, Modal, Spinner } from './ui.tsx'
import { Upload as UploadJob, type Delivery, type Transfer } from './uploads.ts'
import { recoverUploads, type Restored } from './recordingCache.ts'
import './styles.css'
import './workspaces.css'

type Mode = 'draft' | 'mcp' | 'codex'
type Dialog = SetupPage | 'queue' | 'destination'

function route(pathname = location.pathname) {
  return pathname.match(/^\/recordings\/([^/]+)\/?$/)?.[1] ?? ''
}
function initialDialog(pathname = location.pathname): Dialog | undefined {
  switch (pathname) {
    case '/setup/devices': return 'devices'
    case '/setup/repository': return 'repo'
    case '/setup/codex': return 'connections'
    case '/setup/settings': return 'settings'
  }
}
const path = (id: string) => id ? '/recordings/' + id : '/'

function deliveryNotice(workspace: Workspace, target: Delivery) {
  if (workspace.localAgent === 'remote') return 'Saving uploads the original to this hosted workspace. Edits happen on the server.'
  const astra = target.repositoryId && workspace.repositories.some(repo => repo.id === target.repositoryId && repo.astra)
  const speech = (target.share || target.repositoryId) && workspace.transcriptionInfo.engine === 'openai'
  if (!astra && !speech) return ''
  return 'Direct delivery sends ' + (astra ? 'requested frames and audio to OpenAI for Astra' : '') +
    (astra && speech ? ' and ' : '') + (speech ? 'audio to OpenAI for transcription' : '') +
    '. API charges may apply. Choose Save draft to review first.'
}

function ImportClip({ file, delivery, notice, close, submit }: {
  notice: string
  file: File; delivery: Delivery; close: () => void; submit: (name: string, notes: string, target: Delivery) => void
}) {
  const [name, setName] = useState(file.name.replace(/\.[a-z0-9]{1,8}$/i, '').trim().slice(0, 160) || titleFor())
  const [notes, setNotes] = useState('')
  const [url, setUrl] = useState<string>()
  const [badPreview, setBadPreview] = useState(false)
  useEffect(() => {
    const object = URL.createObjectURL(file)
    setUrl(object)
    return () => URL.revokeObjectURL(object)
  }, [file])
  const draft = { project: delivery.project, share: false }
  const direct = !!delivery.repositoryId
  return <Modal title="Upload video" icon={<Upload size={18} />} close={close}>
    <form className="stack" onSubmit={event => { event.preventDefault(); submit(name, notes, draft) }}>
      {url && (badPreview ? <p className="subtle">No browser preview for this video. Repro will try converting it after upload.</p> :
        <video className="import-preview" src={url} controls playsInline preload="metadata" onError={() => setBadPreview(true)} />)}
      <label>Recording title<input required maxLength={160} autoComplete="off" value={name} onChange={event => setName(event.target.value)} /></label>
      <label>Notes<textarea rows={2} maxLength={8000} value={notes} placeholder="What should the agent look for?" onChange={event => setNotes(event.target.value)} /></label>
      <p className="hint"><Folder size={15} />{delivery.project} · {(file.size / 1024 ** 2).toFixed(1)} MiB</p>
      {notice && <p className="subtle">{notice}</p>}
      <div className="actions">
        <button className={direct || delivery.share ? 'secondary' : 'primary'} disabled={!name.trim()}>Save draft</button>
        {(direct || delivery.share) && <button type="button" className="primary" disabled={!name.trim()} onClick={() => submit(name, notes, delivery)}>
          {direct ? <GitBranch size={15} /> : <McpIcon size={15} />}{direct ? 'Upload & run Codex' : 'Upload & send to MCP'}</button>}
      </div>
    </form>
  </Modal>
}

function WorkspaceView({ workspace, refresh, error, onActive }: {
  workspace: Workspace; refresh: () => Promise<Workspace | undefined>; error: string; onActive: (active: boolean) => void
}) {
  const [browse, setBrowse] = useState(recordings)
  const [recorderOpen, setRecorderOpen] = useState(() => !desktop && new URLSearchParams(location.search).get('view') !== 'library')
  const [id, setId] = useState(route)
  const [dialog, setDialog] = useState<Dialog | undefined>(initialDialog)
  const [connectProject, setConnectProject] = useState<string>()
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState<Recording>()
  const [file, setFile] = useState<{ video: File; delivery: Delivery; workspaceId: string }>()
  const [toast, setToast] = useState('')
  const [active, setActive] = useState(false)
  const [transfers, setTransfers] = useState<Transfer[]>([])
  const [leave, setLeave] = useState<() => void>()
  const { project, destination, save, syncing, retry } = useSelection(workspace, active, refresh)
  const visibleProject = useRef(project)
  useLayoutEffect(() => { visibleProject.current = project }, [project])
  const jobs = useRef(new Map<string, UploadJob>())
  const lastJob = useRef<string>('')
  const fileRef = useRef<HTMLInputElement>(null)
  const unsaved = useRef(false)
  const busy = useRef(false)
  const notification = useRef<number | undefined>(undefined)
  const item = id === 'example' ? example : workspace.recordings.find(recording => recording.id === id)
  const currentProject = item && id !== 'example' ? item.project : project
  const repository = workspace.repositories.find(repo => repo.project === currentProject)
  const canRun = workspace.localAgent === 'ready' && !!repository && (!repository.astra || workspace.astra)
  const workspaceId = workspace.workspaceId
  const delivery: Delivery = {
    project, share: destination === 'mcp',
    repositoryId: canRun && repository.id === destination ? repository.id : undefined,
  }
  const markActive = useCallback((value: boolean) => {
    setActive(value)
    onActive(value)
    busy.current = value
  }, [onActive])
  const notify = useCallback((text: string) => {
    clearTimeout(notification.current)
    setToast(text)
    notification.current = window.setTimeout(() => setToast(''), 4600)
  }, [])
  const editing = useCallback((value: boolean) => { unsaved.current = value }, [])

  const navigate = useCallback((target: string, replace = false, after?: () => void) => {
    if (busy.current) return
    const proceed = () => {
      if (location.pathname !== path(target)) {
        if (replace) history.replaceState({}, '', path(target))
        else history.pushState({}, '', path(target))
      }
      setId(target)
      setDialog(undefined)
      setConnectProject(undefined)
      setFile(undefined)
      setSending(undefined)
      window.scrollTo({ top: 0 })
      after?.()
    }
    if (unsaved.current || (replace && document.querySelector('dialog[open]'))) setLeave(() => proceed)
    else proceed()
  }, [])

  const switchProject = (name: string) => navigate('', false, () => {
    setBrowse(recordings)
    void save({ project: name })
  })
  useDesktopWindow(workspace,
    () => !!(busy.current || unsaved.current || jobs.current.size || file || syncing || retry || dialog === 'settings'),
    url => {
      const name = url.searchParams.get('project')
      const page = initialDialog(url.pathname)
      if (page && page === dialog && (!name || name === currentProject)) return
      navigate(route(url.pathname), true, () => {
        void refresh()
        if (url.searchParams.get('view') === 'library') setBrowse(recordings)
        if (name && workspace.projects.includes(name) && name !== project) void save({ project: name })
        setDialog(page)
      })
    })

  useEffect(() => {
    const prevent = (event: BeforeUnloadEvent) => {
      if (busy.current || unsaved.current || jobs.current.size) event.preventDefault()
    }
    const back = () => {
      const target = route()
      if (unsaved.current || busy.current) {
        history.pushState({}, '', path(id))
        if (busy.current) { notify('Stop recording before leaving.'); return }
      }
      navigate(target)
    }
    const help = (event: KeyboardEvent) => {
      if (event.key === '?' && !(event.target as Element)?.closest?.('input,textarea,select,[contenteditable]')
        && !document.querySelector('dialog[open],.menu-panel')) setDialog('help')
    }
    window.addEventListener('beforeunload', prevent)
    window.addEventListener('popstate', back)
    window.addEventListener('keydown', help)
    return () => {
      window.removeEventListener('beforeunload', prevent)
      window.removeEventListener('popstate', back)
      window.removeEventListener('keydown', help)
    }
  }, [id, navigate, notify])

  useLayoutEffect(() => {
    for (const job of jobs.current.values()) job.workspaceChanged(workspaceId)
  }, [workspaceId])

  const createUpload = useCallback((restored?: Restored, startedIn = workspaceId) => {
    const job = new UploadJob(
      startedIn,
      transfer => setTransfers(previous => [transfer, ...previous.filter(row => row.id !== transfer.id)]),
      async (finished, result, cached) => {
        jobs.current.delete(finished)
        setTransfers(previous => previous.filter(row => row.id !== finished))
        if (cached) notify(result === 'discarded'
          ? 'Could not remove the browser copy. Reload to try discarding it again.'
          : 'Recording saved. Repro could not remove the browser copy. Reload to retry cleanup.')
        if (result !== 'discarded') {
          const latest = await refresh()
          if (!latest || latest.workspaceId !== job.workspaceId) return
          if (latest.recordings.find(row => row.id === finished)?.project === visibleProject.current &&
            !busy.current && !unsaved.current && (!route() || route() === 'example') && lastJob.current === finished &&
            !document.querySelector('dialog[open]')) navigate(finished, route() === 'example')
          else if (!cached && result === 'saved') notify('Recording saved in ' + (latest.recordings.find(row => row.id === finished)?.project ?? 'your library'))
          if (!cached && result === 'alreadySaved') notify('Already saved. Check the recording for its current handoff status.')
        }
      }, restored,
    )
    jobs.current.set(job.id, job)
    job.workspaceChanged(workspaceId)
    if (!restored) lastJob.current = job.id
    else void job.reconcile()
    return job
  }, [refresh, navigate, notify, workspaceId])
  useEffect(() => {
    let active = true
    void recoverUploads(restored => {
      if (!active || jobs.current.has(restored.item.id)) return false
      createUpload(restored)
      return true
    }).catch(() => { if (active) notify('Could not open browser storage. Unsaved recordings may be unavailable.') })
    return () => { active = false; clearTimeout(notification.current) }
  }, [createUpload])
  useEffect(() => () => {
    for (const job of jobs.current.values()) job.release()
  }, [])

  const setDestination = (name: string, value: string) => save({ project: name, delivery: { [name]: value } })
  const change: Changed = async (name, mode, drafts) => {
    const updated = await refresh()
    if (!name || !updated || updated.workspaceId !== workspaceId) return
    if (!id && (mode || drafts)) setBrowse(recordings)
    if (drafts) return save({ project: name, delivery: Object.fromEntries(drafts.map(project => [project, 'draft'])) })
    if (!mode) return save({ project: name })
    const current = updated.repositories.find(repo => repo.project === name)
    return setDestination(name, mode === 'codex' ? current?.id ?? 'draft' : mode)
  }

  const chooseDelivery = (value: Mode) => {
    if (value === 'codex' && !canRun) {
      const otherRepos = !repository && workspace.localAgent === 'ready' && workspace.repositories.length
      return setDialog(otherRepos ? 'destination' : 'repo')
    }
    if (value === 'mcp' && !workspace.connections.some(key => !key.project || key.project === project)) return setDialog('queue')
    setDestination(project, value === 'codex' ? repository!.id : value)
  }
  const chooseFile = (video?: File) => {
    if (!video || busy.current || id || dialog || !workspace.media) return
    if (!video.size || video.size > MAX_BYTES) return notify('Choose a nonempty video up to 1 GiB.')
    if (!/\.(webm|mp4|mov|m4v)$/i.test(video.name) && !['video/mp4','video/webm','video/quicktime'].includes(video.type)) {
      return notify('Choose an MP4, WebM or MOV video.')
    }
    setFile({ video, delivery, workspaceId })
  }
  const close = () => {
    if (initialDialog()) history.replaceState({}, '', path(id))
    setDialog(undefined)
    setConnectProject(undefined)
  }
  const setupProps = { workspace, project: currentProject, close, changed: change }
  return <div className={desktop ? 'app desktop' : 'app'} onDragOver={event => {
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault()
      if (!active && !id && !dialog && !file) setDragging(true)
    }
  }} onDragLeave={event => { if (!event.relatedTarget) setDragging(false) }}
    onDrop={event => {
      event.preventDefault()
      setDragging(false)
      if (event.dataTransfer.files.length !== 1) return notify('Choose one video at a time.')
      chooseFile(event.dataTransfer.files[0])
    }}>
    <WorkspaceNavigation workspace={workspace} current={currentProject} desktop={desktop} disabled={active}
      choose={switchProject} setup={setDialog} />
    {retry && <div role="alert" className="network-error"><CircleAlert size={15} />Couldn’t sync your recording destination.
      <button type="button" onClick={() => void retry()}>Retry</button></div>}
    {error && <div role="alert" className="network-error"><CircleAlert size={15} />{error}
      <button type="button" onClick={() => void refresh()}>Retry</button></div>}
    {!!transfers.length && <div className="transfers">{transfers.map(transfer => {
      const job = jobs.current.get(transfer.id)
      return job && <UploadProgress key={transfer.id} transfer={transfer} job={job} media={workspace.media} />
    })}</div>}
    {id ? item ?
      <Review item={item} key={item.id} workspace={workspace} back={() => {
        if (browse.all || currentProject === project) navigate('')
        else switchProject(currentProject)
      }} sessions={browse.sessions} notify={notify} refresh={refresh} editing={editing}
        openRecording={navigate} transfers={transfers} uploadFollowUp={video => {
          const job = createUpload()
          job.append(video)
          job.finish({ project: item.project, title: 'Follow-up · ' + new Date().toLocaleString(),
            notes: '', markers: [], share: false, source: 'upload' })
          return job.id
        }}
        selectProject={change} connect={target => { setConnectProject(target); setDialog('repo') }} connections={() => setDialog('connections')}
        openSettings={() => setDialog('settings')}
        makeCopy={async () => {
          const response = await fetch('/example.mp4')
          if (!response.ok) throw new Error()
          const blob = await response.blob()
          const job = createUpload()
          job.append(blob)
          job.finish({ project, title: example.title, notes: example.notes, markers: example.markers, share: false, source: 'upload' })
        }} />
      : <main className="page missing"><h1>Recording unavailable</h1>
          <p>It may have been deleted or belong to another workspace.</p>
          <button className="secondary" type="button" onClick={() => navigate('')}><ArrowLeft size={16} />Back to recordings</button></main>
      : <main className="page home-page">
          {desktop && <DesktopRecorder delivery={delivery} repository={repository} setDelivery={chooseDelivery}
            connect={() => setDialog('repo')} upload={() => fileRef.current?.click()} media={workspace.media}
            syncing={syncing || !!retry || !!error} />}
          {desktop && workspace.media && deliveryNotice(workspace, delivery) &&
            <p className="subtle">{deliveryNotice(workspace, delivery)}</p>}
          {recorderOpen && <Recorder delivery={delivery} repository={repository} setDelivery={chooseDelivery}
            notice={deliveryNotice(workspace, delivery)}
            createUpload={createUpload} media={workspace.media} notify={notify} onActive={markActive}
            onHide={() => setRecorderOpen(false)} filePicker={() => fileRef.current?.click()} />}
          <input type="file" ref={fileRef} hidden accept=".webm,.mov,.mp4,.m4v,video/webm,video/mp4,video/quicktime"
            aria-label="Choose video file" onChange={event => {
              chooseFile(event.target.files?.[0])
              event.target.value = ''
            }} />
          <Library key={project} items={browse.all ? workspace.recordings : workspace.recordings.filter(row => row.project === project)}
            browse={browse} update={setBrowse} multiple={workspace.projects.length > 1}
            send={workspace.repositories.length ? setSending : undefined}
            open={navigate} notify={notify} refresh={refresh} disabled={active}
            compact={!recorderOpen} media={workspace.media} desktop={desktop}
            onRecord={desktop ? undefined : () => setRecorderOpen(true)}
            onUpload={desktop ? undefined : () => fileRef.current?.click()} />
        </main>}
    {sending && <SendToRepository workspace={workspace} item={sending} fields={sending} close={() => setSending(undefined)}
      sent={async name => {
        setSending(undefined)
        navigate(sending.id)
        await change(name)
      }} />}
    {file && <ImportClip file={file.video} delivery={file.delivery} notice={deliveryNotice(workspace, file.delivery)}
      close={() => setFile(undefined)} submit={(title, notes, target) => {
      const job = createUpload(undefined, file.workspaceId)
      job.append(file.video)
      job.finish({ ...target, title, notes, markers: [], source: 'upload' })
      setFile(undefined)
    }} />}
    {dragging && <div className="drop-zone"><Upload size={32} />Drop video to upload<small>MP4, WebM or MOV · 1 GiB max</small></div>}
    {(dialog === 'repo' || dialog === 'add-repo') && <ConnectRepo {...setupProps}
      project={connectProject ?? currentProject} createNew={dialog === 'add-repo'}
      openSettings={() => setDialog('settings')}
      fixedProject={dialog !== 'add-repo' && (!!connectProject || (!!item && item.id !== 'example' && !repository))} />}
    {dialog === 'project' && <AddProject {...setupProps}
      changed={async name => {
        await refresh()
        close()
        if (name) switchProject(name)
      }} />}
    {dialog === 'connections' && <Connections {...setupProps} />}
    {dialog === 'settings' && <Settings workspace={workspace} project={currentProject} close={close} changed={change}
      openDevices={() => setDialog('devices')} notify={notify} />}
    {dialog === 'devices' && <Devices {...setupProps} />}
    {dialog === 'help' && <Help {...setupProps} openSettings={() => setDialog('settings')} />}
    {dialog === 'destination' && <ChooseDestination workspace={workspace} close={close} add={() => setDialog('add-repo')}
      choose={repo => { close(); setBrowse(recordings); void setDestination(repo.project, repo.id) }} />}
    {dialog === 'queue' && <Modal title="Send to MCP" icon={<McpIcon />} close={close} className="compact">
      <p className="intro">No agent is connected to {project} yet. You can queue recordings now and connect a client later.</p>
      <div className="actions">
        <button className="secondary" type="button" onClick={() => { setDestination(project,'mcp'); close() }}>Queue anyway</button>
        <button className="primary" type="button" onClick={() => setDialog('connections')}><Plug size={15} />Connect agent</button>
      </div>
    </Modal>}
    {leave && <Confirmation title="Discard unsaved changes?" close={() => setLeave(undefined)} action="Discard changes"
      confirm={() => { unsaved.current = false; setLeave(undefined); leave() }}>Unsaved changes on this screen will be lost.</Confirmation>}
    {toast && <div className="toast" role="status">{toast}<IconButton label="Dismiss" onClick={() => setToast('')}><X size={15} /></IconButton></div>}
  </div>
}

function App() {
  const { workspace, refresh, error } = useWorkspace()
  const [recording, setRecording] = useState(false)
  const previous = useRef<Workspace | undefined>(undefined)
  if (workspace?.authenticated) previous.current = workspace
  const data = recording && previous.current ? previous.current : workspace
  if (!data) return <main className="loading">{error ? <><p>{error}</p>
    <button className="secondary" type="button" onClick={() => void refresh()}><RefreshCw size={15} />Retry</button></> : <><Spinner />Opening Repro…</>}</main>
  if (!data.authenticated) return <SignIn refresh={refresh} />
  return <WorkspaceView workspace={data} refresh={refresh} onActive={setRecording} error={error} />
}

createRoot(document.getElementById('root')!).render(<App />)
