import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowLeft, CircleAlert, CircleHelp, Folder, FolderPlus, GitBranch,
  GitFork, Plug, RefreshCw, SlidersHorizontal, Upload, X,
} from 'lucide-react'
import { DEFAULT_PROJECT, MAX_BYTES, type Workspace } from '../shared/types.ts'
import { api, readSetting, saveSetting, titleFor, useWorkspace } from './api.ts'
import { example, Library, UploadProgress } from './Library.tsx'
import { Devices } from './Devices.tsx'
import { Recorder } from './Recorder.tsx'
import { Review } from './Review.tsx'
import { Settings } from './Settings.tsx'
import { AddProject, Connections, ConnectRepo, Help, SignIn, type Changed } from './Setup.tsx'
import { Brand, Confirmation, IconButton, McpIcon, Menu, Modal, Option, Spinner } from './ui.tsx'
import { recoverUploads, Upload as UploadJob, type Delivery, type Transfer } from './uploads.ts'
import './styles.css'

type Mode = 'draft' | 'mcp' | 'codex'
type Dialog = 'repo' | 'connections' | 'help' | 'project' | 'queue' | 'leave' | 'devices' | 'settings'
type Restored = Awaited<ReturnType<typeof recoverUploads>>[number]

function route() {
  return location.pathname.match(/^\/recordings\/([^/]+)\/?$/)?.[1] ?? ''
}
function initialDialog(): Dialog | undefined {
  switch (location.pathname) {
    case '/setup/devices': return 'devices'
    case '/setup/repository': return 'repo'
    case '/setup/codex': return 'connections'
    case '/setup/settings': return 'settings'
  }
}
const path = (id: string) => id ? '/recordings/' + id : '/'

function ImportClip({ file, delivery, close, submit }: {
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
  const serverPrefs = workspace.preferences?.workspaceId === workspace.workspaceId ? workspace.preferences : undefined
  const [selected, select] = useState(() =>
    new URLSearchParams(location.search).get('project') || serverPrefs?.project || readSetting('project', DEFAULT_PROJECT))
  const [recorderOpen, setRecorderOpen] = useState(() => new URLSearchParams(location.search).get('view') !== 'library')
  const [id, setId] = useState(route)
  const [dialog, setDialog] = useState<Dialog | undefined>(initialDialog)
  const [connectProject, setConnectProject] = useState<string>()
  const [dragging, setDragging] = useState(false)
  const [file, setFile] = useState<{ video: File; delivery: Delivery; workspaceId: string }>()
  const [toast, setToast] = useState('')
  const [active, setActive] = useState(false)
  const [transfers, setTransfers] = useState<Transfer[]>([])
  const [destinations, setDestinations] = useState(new Map<string, string>())
  const jobs = useRef(new Map<string, UploadJob>())
  const lastJob = useRef<string>('')
  const fileRef = useRef<HTMLInputElement>(null)
  const unsaved = useRef(false)
  const next = useRef('')
  const busy = useRef(false)
  const notification = useRef<number | undefined>(undefined)
  const pendingPrefs = useRef(0)
  const lastServerPrefs = useRef(JSON.stringify(serverPrefs ?? null))
  const project = workspace.projects.includes(selected) ? selected : DEFAULT_PROJECT
  const repoFor = (name: string) => workspace.repositories.find(repo => repo.project === name)
  const item = id === 'example' ? example : workspace.recordings.find(recording => recording.id === id)
  const currentProject = item && id !== 'example' ? item.project : project
  const repository = repoFor(currentProject)
  const canRun = workspace.localAgent === 'ready' && !!repository && (!repository.astra || workspace.astra)
  const workspaceId = workspace.workspaceId
  const deliveryKey = (name: string) => 'workspace:' + workspaceId + ':delivery:' + name
  const destination = destinations.get(deliveryKey(project)) ?? serverPrefs?.delivery?.[project] ?? readSetting<string>(deliveryKey(project), 'draft')
  const delivery: Delivery = {
    project, share: destination === 'mcp',
    repositoryId: canRun && repository.id === destination ? repository.id : undefined,
  }
  function chooseProject(name: string) {
    select(name)
    saveSetting('project', name)
    pendingPrefs.current++
    void api('preferences', 'PATCH', { project: name })
      .catch(() => {})
      .finally(() => { pendingPrefs.current-- })
  }
  useEffect(() => {
    const serialized = JSON.stringify(serverPrefs ?? null)
    if (serialized === lastServerPrefs.current) return
    lastServerPrefs.current = serialized
    if (!serverPrefs || busy.current || pendingPrefs.current > 0) return
    if (serverPrefs.project && workspace.projects.includes(serverPrefs.project)) {
      select(serverPrefs.project)
      saveSetting('project', serverPrefs.project)
    }
    if (serverPrefs.delivery) {
      setDestinations(previous => {
        const updated = new Map(previous)
        for (const [proj, val] of Object.entries(serverPrefs.delivery!)) {
          const key = 'workspace:' + workspaceId + ':delivery:' + proj
          updated.set(key, val)
          saveSetting(key, val)
        }
        return updated
      })
    }
  }, [serverPrefs, workspace.projects, workspaceId])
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

  const navigate = useCallback((target: string, replace = false) => {
    if (busy.current) return
    if (unsaved.current) {
      next.current = target
      return setDialog('leave')
    }
    if (location.pathname !== path(target)) {
      if (replace) history.replaceState({}, '', path(target))
      else history.pushState({}, '', path(target))
    }
    setId(target)
    setDialog(undefined)
    window.scrollTo({ top: 0 })
  }, [])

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
      async (finished, saved, alreadySaved) => {
        jobs.current.delete(finished)
        setTransfers(previous => previous.filter(row => row.id !== finished))
        if (saved) {
          const latest = await refresh()
          if (latest?.workspaceId !== job.workspaceId) return
          if (!busy.current && !unsaved.current && (!route() || route() === 'example') && lastJob.current === finished &&
            !document.querySelector('dialog[open]')) navigate(finished, route() === 'example')
          else if (!alreadySaved) notify('Recording saved')
          if (alreadySaved) notify('Already saved. Check the recording for its current handoff status.')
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
    void recoverUploads().then(items => {
      for (const item of items) if (active && !jobs.current.has(item.id)) createUpload(item)
    })
    return () => { active = false; clearTimeout(notification.current) }
  }, [createUpload])

  const setDestination = (name: string, value: string) => {
    const key = deliveryKey(name)
    saveSetting(key, value)
    setDestinations(previous => new Map(previous).set(key, value))
    pendingPrefs.current++
    void api('preferences', 'PATCH', { delivery: { [name]: value } })
      .catch(() => {})
      .finally(() => { pendingPrefs.current-- })
  }
  const change: Changed = async (name, mode) => {
    const updated = await refresh()
    if (updated && updated.workspaceId !== workspaceId) return
    if (name) chooseProject(name)
    if (mode && name) {
      const current = (updated ?? workspace).repositories.find(repo => repo.project === name)
      setDestination(name, mode === 'codex' ? current?.id ?? 'draft' : mode)
    }
  }

  const chooseDelivery = (value: Mode) => {
    if (value === 'codex' && !canRun) return setDialog('repo')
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
  return <div className="app" onDragOver={event => {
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
    <header className="topbar">
      <nav className="nav" aria-label="Workspace">
        <button type="button" className="home" aria-label="Repro home" disabled={active} onClick={() => navigate('')}><Brand /></button>
        <span className="slash" />
        <Menu title="Select project" value={currentProject} disabled={active} className="projects" label={<>
          {repository ? <GitBranch size={16} /> : <Folder size={16} />}<span>{currentProject}</span>
        </>}>
          {done => <>
            <div className="menu-title">Projects</div>
            {workspace.projects.map(name => {
              const repo = repoFor(name)
              return <Option key={name} icon={repo ? <GitBranch /> : <Folder />} selected={name === currentProject}
                detail={repo ? (repo.apply ? 'Local edits' : 'Review only') : undefined}
                onClick={() => { chooseProject(name); done(); if (id) navigate('') }}>{name}</Option>
            })}
            <hr />
            <Option icon={<FolderPlus />} onClick={() => { done(); setDialog('project') }}>New project</Option>
            {workspace.localAgent !== 'remote' && <Option icon={<GitFork />} onClick={() => { done(); setDialog('repo') }}>
              {workspace.repositories.length ? 'Manage repositories' : 'Connect repository'}
            </Option>}
          </>}
        </Menu>
        <div className="nav-tools">
          {workspace.localAgent !== 'remote' && <button type="button" className="nav-link repo-link" aria-label={repository ? 'Manage repository · ' + (repository.apply ? 'Edits allowed' : 'Review only') : 'Connect repo'}
            title={repository ? repository.repo : 'Connect repo'} disabled={active} onClick={() => setDialog('repo')}>
            <GitBranch size={16} /><span>{repository ? (repository.apply ? 'Edits allowed' : 'Review only') : 'Connect repo'}</span>
          </button>}
          <button type="button" className="nav-link settings-link" aria-label="Settings" title="Settings" disabled={active}
            onClick={() => setDialog('settings')}><SlidersHorizontal size={16} /><span>Settings</span></button>
          <button type="button" className="nav-link integrations" aria-label="Agent connections · Codex & MCP" title="Agent connections" disabled={active}
            onClick={() => setDialog('connections')}><Plug size={17} /><span>Codex &amp; MCP</span></button>
          <IconButton label="Help and shortcuts" onClick={() => setDialog('help')}><CircleHelp size={18} /></IconButton>
        </div>
      </nav>
    </header>
    {error && <div role="alert" className="network-error"><CircleAlert size={15} />{error}
      <button type="button" onClick={() => void refresh()}>Retry</button></div>}
    {!!transfers.length && <div className="transfers">{transfers.map(transfer => {
      const job = jobs.current.get(transfer.id)
      return job && <UploadProgress key={transfer.id} transfer={transfer} job={job} />
    })}</div>}
    {id ? item ?
      <Review item={item} key={item.id} workspace={workspace} back={() => {
        if (item.id !== 'example') chooseProject(item.project)
        navigate('')
      }} notify={notify} refresh={refresh} editing={editing}
        connect={target => { setConnectProject(target); setDialog('repo') }} connections={() => setDialog('connections')}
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
          {recorderOpen && <Recorder delivery={delivery} repository={repository} setDelivery={chooseDelivery}
            createUpload={createUpload} media={workspace.media} notify={notify} onActive={markActive}
            onHide={() => setRecorderOpen(false)} filePicker={() => fileRef.current?.click()} />}
          <input type="file" ref={fileRef} hidden accept=".webm,.mov,.mp4,.m4v,video/webm,video/mp4,video/quicktime"
            aria-label="Choose video file" onChange={event => {
              chooseFile(event.target.files?.[0])
              event.target.value = ''
            }} />
          <Library key={project} items={workspace.recordings.filter(row => row.project === project)}
            open={navigate} notify={notify} refresh={refresh} disabled={active}
            compact={!recorderOpen} media={workspace.media}
            onRecord={() => setRecorderOpen(true)} onUpload={() => fileRef.current?.click()} />
        </main>}
    {file && <ImportClip file={file.video} delivery={file.delivery} close={() => setFile(undefined)} submit={(title, notes, target) => {
      const job = createUpload(undefined, file.workspaceId)
      job.append(file.video)
      job.finish({ ...target, title, notes, markers: [], source: 'upload' })
      setFile(undefined)
    }} />}
    {dragging && <div className="drop-zone"><Upload size={32} />Drop video to upload<small>MP4, WebM or MOV · 1 GiB max</small></div>}
    {dialog === 'repo' && <ConnectRepo {...setupProps} project={connectProject ?? currentProject}
      openSettings={() => setDialog('settings')}
      fixedProject={!!connectProject || (!!item && item.id !== 'example' && !repository)} />}
    {dialog === 'project' && <AddProject {...setupProps}
      changed={async name => { await change(name); navigate('') }} />}
    {dialog === 'connections' && <Connections {...setupProps} />}
    {dialog === 'settings' && <Settings workspace={workspace} close={close} changed={change}
      openDevices={() => setDialog('devices')} notify={notify} />}
    {dialog === 'devices' && <Devices {...setupProps} />}
    {dialog === 'help' && <Help {...setupProps} openSettings={() => setDialog('settings')} />}
    {dialog === 'queue' && <Modal title="Send to MCP" icon={<McpIcon />} close={close} className="compact">
      <p className="intro">No agent is connected to {project} yet. You can queue recordings now and connect a client later.</p>
      <div className="actions">
        <button className="secondary" type="button" onClick={() => { setDestination(project,'mcp'); close() }}>Queue anyway</button>
        <button className="primary" type="button" onClick={() => setDialog('connections')}><Plug size={15} />Connect agent</button>
      </div>
    </Modal>}
    {dialog === 'leave' && <Confirmation title="Discard unsaved changes?" close={close} action="Discard changes"
      confirm={() => { unsaved.current = false; navigate(next.current) }}>Your changes to the title, notes or markers will be lost.</Confirmation>}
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
