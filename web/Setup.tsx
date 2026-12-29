import { useState } from 'react'
import {
  ArrowRight, Check, CircleHelp, CornerDownLeft, FileVideo, FolderOpen, GitBranch, GitFork,
  KeyRound, Laptop, ListChecks, LockKeyhole, LogOut, Pencil, Plus, ShieldCheck, SquareTerminal, Trash2, Unplug, X,
} from 'lucide-react'
import { DEFAULT_PROJECT, MAX_REPO_BATCH, type Connection, type Repository, type Workspace } from '../shared/types.ts'
import { desktop, desktopFolderPicker, desktopSessionChanged } from './desktop.ts'
import { api, message } from './api.ts'
import { Brand, Confirmation, CopyButton, IconButton, McpIcon, Modal, Spinner, Toggle } from './ui.tsx'

export type Changed = (project?: string, mode?: 'draft' | 'codex' | 'mcp', drafts?: string[]) => Promise<void>
type Props = { workspace: Workspace; project: string; close: () => void; changed: Changed; openSettings?: () => void }

type RepoField = { repo: string; project: string }

function folderName(path: string) {
  return path.trim().split(/[/\\]/).filter(Boolean).at(-1) ?? ''
}

export function ConnectRepo({ workspace, project, close, changed, fixedProject, openSettings, createNew }: Props & {
  fixedProject?: boolean; createNew?: boolean
}) {
  const bound = createNew ? undefined : workspace.repositories.find(repo => repo.project === project)
  const [editing, setEditing] = useState<Repository | undefined>(() => bound)
  const [folders, setFolders] = useState<RepoField[]>(() => [{
    repo: bound?.repo ?? '',
    project: !createNew && (bound || fixedProject || project !== DEFAULT_PROJECT) ? project : '',
  }])
  const [apply, setApply] = useState(() => bound?.apply ?? false)
  const [allowDirty, setAllowDirty] = useState(() => bound ? Boolean(bound.allowDirty) : true)
  const [astra, setAstra] = useState(() => Boolean(bound?.astra))
  const [model, setModel] = useState(() => bound?.model ?? '')
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState<number>()
  const [error, setError] = useState('')
  const [disconnect, setDisconnect] = useState<Repository>()
  const bulk = folders.length > 1
  const inputs = folders.map(row => ({ project: row.project.trim() || folderName(row.repo), repo: row.repo.trim() }))
  const [first] = inputs
  const pending = busy || picking !== undefined
  const picker = desktopFolderPicker()
  const multiple = !editing && !fixedProject && folders.length < MAX_REPO_BATCH

  function edit(item?: Repository) {
    setEditing(item)
    setFolders([{ repo: item?.repo ?? '', project: item?.project ?? (fixedProject ? project : '') }])
    setApply(item?.apply ?? false)
    setAllowDirty(item ? Boolean(item.allowDirty) : true)
    setAstra(Boolean(item?.astra))
    setModel(item?.model ?? '')
    setError('')
  }

  function update(index: number, changes: Partial<RepoField>) {
    setFolders(rows => rows.map((row, i) => i === index ? { ...row, ...changes } : row))
    setError('')
  }

  async function pick(index: number) {
    if (pending) return
    setPicking(index)
    setError('')
    try {
      if (picker) {
        const paths = await picker(multiple)
        if (!paths.length) return
        if (paths.length > 1 && (!multiple || folders.length - 1 + paths.length > MAX_REPO_BATCH)) {
          setError('Choose up to ' + (multiple ? MAX_REPO_BATCH - folders.length + 1 : 1) + ' folders for this selection.')
          return
        }
        const rows = paths.map((repo, i) => ({ repo, project: i ? '' : folders[index].project }))
        setFolders([...folders.slice(0, index), ...rows, ...folders.slice(index + 1)])
        return
      }
      const { path } = await api<{ path: string | null }>('repositories/pick', 'POST', {},
        AbortSignal.timeout(10 * 60_000), workspace.workspaceId)
      if (path) update(index, { repo: path })
    } catch (error) { setError(picker ? 'Couldn’t open the folder picker. Enter the repository path instead.' : message(error)) }
    finally { setPicking(undefined) }
  }

  async function save() {
    if (pending) return
    setBusy(true)
    setError('')
    try {
      if (bulk) {
        const repositories = await api<Repository[]>('repositories/batch', 'POST', inputs, undefined, workspace.workspaceId)
        await changed(repositories[0].project, 'draft', repositories.map(repo => repo.project))
      } else if (editing) {
        const updated = await api<Repository>('repositories/' + editing.id, 'PATCH', {
          repo: first.repo, apply, allowDirty: apply ? allowDirty : false, astra, model: model.trim() || null,
        }, undefined, workspace.workspaceId)
        if (updated.id !== editing.id) await changed(updated.project, 'draft')
        else await changed()
      } else {
        const binding = await api<Repository>('repositories', 'POST', {
          ...first, apply, ...(apply ? { allowDirty } : {}), astra, model: model.trim() || undefined,
        }, undefined, workspace.workspaceId)
        await changed(binding.project, 'codex')
      }
      close()
    } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }

  return <Modal close={() => { if (!pending) close() }}
    title={editing ? 'Repository settings' : bulk ? 'Connect repositories' : 'Connect repository'} icon={<GitBranch size={21} />}>
    {workspace.localAgent !== 'ready' ?
      <p className="intro">{workspace.localAgent === 'remote'
        ? 'Run Repro locally to connect a Git folder. For a hosted workspace, use Send to MCP and connect an MCP client on your computer.'
        : <>Install the Codex CLI (or configure its path in {openSettings ? <button type="button" className="text-button" onClick={openSettings}>Settings</button> : 'Settings'}), sign in with <code>codex login</code>, then retry. You can still save drafts and use MCP.</>}</p>
      : <>
        <p className="intro">{editing ? 'These settings apply only to ' + editing.project + '. To switch repositories, choose another workspace.'
          : fixedProject ? 'Choose a trusted Git folder for ' + project + '.'
          : picker ? 'Choose up to ' + MAX_REPO_BATCH + ' Git folders at once. Each gets its own workspace.'
          : 'Each Git folder gets its own workspace. Switch between them before recording or send a draft to a saved repository.'}</p>
        {editing?.astra && !workspace.astra && <p className="hint">This project uses Astra. Add an OpenAI API key in {openSettings ? <button type="button" className="text-button" onClick={openSettings}>Settings</button> : 'Settings'}, or turn off Astra below.</p>}
        <form className="stack" onSubmit={event => { event.preventDefault(); void save() }}>
          {folders.map((row, index) => <div className="repo-fields" key={index}>
            <div className="repo-label">
              <label htmlFor={'repo-path-' + index}>Repository path{bulk && ' ' + (index + 1)}</label>
              {bulk && <IconButton label={'Remove repository ' + (index + 1)} disabled={pending}
                onClick={() => setFolders(folders.filter((_, i) => i !== index))}><X size={15} /></IconButton>}
            </div>
            <div className="path-field">
              <input id={'repo-path-' + index} required data-autofocus={index === 0 || undefined}
                placeholder={index ? '~/code/api' : '~/code/storefront'} spellCheck={false}
                disabled={pending} value={row.repo} maxLength={2048} onChange={event => update(index, { repo: event.target.value })} />
              {(picker || workspace.folderPicker) && <button type="button" className="secondary" disabled={pending} onClick={() => void pick(index)}>
                {picking === index ? <Spinner /> : <FolderOpen size={15} />}Choose…</button>}
            </div>
            <label>Project name{bulk && ' ' + (index + 1)}
              <input placeholder={folderName(row.repo) || (index ? 'API' : 'Storefront')} value={row.project}
                maxLength={100} readOnly={!!editing || fixedProject} disabled={pending}
                onChange={event => update(index, { project: event.target.value })} /></label>
          </div>)}
          {multiple && <button type="button" className="add-folder text-button"
            disabled={pending} onClick={() => {
              setFolders([...folders, { repo: '', project: '' }])
              setError('')
              requestAnimationFrame(() => document.getElementById('repo-path-' + folders.length)?.focus())
            }}><Plus size={15} />Add another folder</button>}
          {editing && first.repo !== editing.repo && <p className="hint">
            Changing folders resets this workspace to Save draft. Pair phones again to run Codex in the new folder.
          </p>}
          {bulk ? <p className="subtle">These workspaces start with Save draft and read-only access. Choose Run Codex or allow edits for each workspace separately.</p> : <>
            <div className="setting-block">
              <div><strong>Allow local edits</strong>
                <p>{apply ? 'Codex can modify this checkout. Review changes in Git before committing.' : 'Codex will investigate and reply without editing your code.'}</p></div>
              <Toggle label="Allow local edits" checked={apply} onChange={setApply} />
            </div>
            {apply && <div className="setting-block">
              <div><strong>Allow uncommitted changes</strong>
                <p>{allowDirty ? 'Run edits even when you have local work in progress.' : 'Require a clean Git working tree before editing.'}</p></div>
              <Toggle label="Allow uncommitted changes" checked={allowDirty} onChange={setAllowDirty} />
            </div>}
            <details><summary>Model settings</summary>
              <label>Codex model ID<input placeholder="CLI default" autoComplete="off" spellCheck={false}
                value={model} maxLength={128} onChange={event => setModel(event.target.value)} /></label>
              <div className="setting-block video-review">
                <div><strong>Astra video review</strong>
                  <p>Send requested frames and audio to OpenAI before Codex starts. This uses separately billed API access.</p>
                  {!workspace.astra && <p>Add an OpenAI API key in {openSettings ? <button type="button" className="text-button" onClick={openSettings}>Settings</button> : 'Settings'} to enable this.</p>}
                </div>
                <Toggle label="Astra video review" checked={astra} disabled={!workspace.astra} onChange={setAstra} />
              </div>
            </details>
          </>}
          <p className="hint"><ShieldCheck size={15} /><span>{!bulk && !editing && 'New recordings will run Codex on stop. '}Recording content and code may be sent to your model provider. Repro won’t commit or push changes.</span></p>
          {error && <p role="alert" className="error-text">{error}</p>}
          <div className="actions">
            {editing && !fixedProject && <button type="button" className="quiet" disabled={pending} onClick={() => edit()}>Add repository</button>}
            <button type="button" className="quiet" disabled={pending} onClick={close}>Cancel</button>
            <button className="primary" disabled={inputs.some(row => !row.repo || !row.project) || pending}>
              {busy ? <Spinner /> : <GitBranch size={15} />}{editing ? 'Save settings' : bulk ? 'Connect ' + folders.length + ' repositories' : apply ? 'Connect & allow edits' : 'Connect repository'}</button>
          </div>
        </form>
      </>}
    {!!workspace.repositories.length && !fixedProject && !createNew && <div className="connection-list">
      <h3>Connected repositories</h3>
      {workspace.repositories.map(item => <div key={item.id} className="linked">
        <GitFork size={16} /><div><strong>{item.project}</strong> <small>{item.apply ? (item.allowDirty ? 'Can edit' : 'Can edit (clean tree)') : 'Review only'}{item.astra && ' · Astra video'}</small>
          <p title={item.repo}>{item.repo}</p></div>
        {workspace.localAgent === 'ready' && <IconButton label={'Edit ' + item.project} disabled={pending}
          onClick={() => { edit(item); document.getElementById('repo-path-0')?.focus() }}><Pencil size={15} /></IconButton>}
        <IconButton label={'Disconnect ' + item.project} disabled={pending} onClick={() => setDisconnect(item)}><Unplug size={16} /></IconButton>
      </div>)}
      {disconnect && <Confirmation title="Disconnect repository?" action="Disconnect" close={() => setDisconnect(undefined)}
        confirm={async () => {
          try {
            await api('repositories/' + disconnect.id, 'DELETE', undefined, undefined, workspace.workspaceId)
            if (editing?.id === disconnect.id) edit()
            await changed()
          } catch (error) { setError(message(error)) }
          finally { setDisconnect(undefined) }
        }}>New recordings won’t start Codex in {disconnect.project}. Your recordings and local files will stay where they are.</Confirmation>}
    </div>}
  </Modal>
}

export function AddProject({ close, changed, workspace }: Props) {
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  return <Modal title="New project" close={close} icon={<Plus size={19} />} className="compact">
    <p className="intro">Group recordings and give an MCP connection access to just this project.</p>
    <form className="stack" onSubmit={async event => {
      event.preventDefault()
      try {
        const result = await api<{ project: string }>('projects', 'POST', { name }, undefined, workspace.workspaceId)
        await changed(result.project)
      } catch (error) { setError(message(error)) }
    }}>
      <label>Project name<input required maxLength={100} data-autofocus value={name} onChange={event => setName(event.target.value)} placeholder="Storefront" /></label>
      {error && <p role="alert" className="error-text">{error}</p>}
      <div className="actions"><button className="primary" disabled={!name.trim()}>Create project</button></div>
    </form>
  </Modal>
}

function Snippet({ text, secret = false }: { text: string; secret?: boolean }) {
  const [reveal, setReveal] = useState(false)
  return <div className="snippet"><code>{secret && !reveal ? text.slice(0, 9) + '••••••••••••••••' : text}</code>
    {secret && <button type="button" className="text-button" onClick={() => setReveal(!reveal)}>{reveal ? 'Hide' : 'Show'}</button>}
    <CopyButton value={text} label={secret ? 'Copy key' : 'Copy'} /></div>
}

export function Connections({ workspace, project, close, changed, defaultTab = 'plugin' }: Props & { defaultTab?: 'plugin' | 'mcp' }) {
  const [tab, setTab] = useState(defaultTab)
  const [scope, setScope] = useState(defaultTab === 'plugin' ? '' : project)
  const [name, setName] = useState('')
  const [created, setCreated] = useState<{ connection: Connection; key: string }>()
  const [installed, setInstalled] = useState<Connection>()
  const [manual, setManual] = useState(false)
  const [replacing, setReplacing] = useState<{ project: string | null }>()
  const [revoking, setRevoking] = useState<Connection>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const url = location.origin + '/mcp'
  const plugin = tab === 'plugin'
  const configured = workspace.plugin === 'configured'
  const command = "REPRO_URL='" + url.replaceAll("'", "'\\''") + "' npm run plugin:install" + (configured ? ' -- --replace' : '')
  const localSetup = plugin && !manual && workspace.plugin !== 'manual'
  const mcpJson = JSON.stringify({
    mcpServers: {
      repro: {
        url,
        headers: { Authorization: 'Bearer ${REPRO_TOKEN}' },
      },
    },
  }, null, 2)
  const install = async (targetProject: string | null, replace = false) => {
    setBusy(true)
    setError('')
    try {
      const result = await api<Connection>('plugin', 'POST', {
        project: targetProject, confirmInstall: true, ...(replace && { confirmReplace: true }),
      }, AbortSignal.timeout(210_000))
      setInstalled(result)
      await changed()
    } catch (error) { setError(message(error)); await changed() }
    finally { setBusy(false) }
  }
  const useMcp = async () => {
    await changed(installed?.project || scope || project, 'mcp')
    close()
  }
  const create = async () => {
    setBusy(true)
    setError('')
    try {
      const data = await api<{ connection: Connection; key: string }>('connections', 'POST', {
        name: name.trim() || (plugin ? 'Codex plugin' : 'MCP client'), project: scope || null,
      })
      setCreated(data)
      await changed()
    } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }

  return <Modal title="Agent connections" close={() => { if (!busy) close() }} icon={<McpIcon size={21} />}>
    {!created && !installed && <>
      <div className="tab-strip">
        <button type="button" aria-pressed={plugin} disabled={busy} onClick={() => { setTab('plugin'); setError(''); setManual(false); setScope('') }}><SquareTerminal size={16} />Codex plugin</button>
        <button type="button" aria-pressed={!plugin} disabled={busy} onClick={() => { setTab('mcp'); setError(''); setScope(project) }}><McpIcon size={16} />Other MCP clients</button>
      </div>
      <p className="intro">{plugin ? 'Open shared recordings in a Codex conversation and work in the repository you already have open.'
        : 'Connect Claude Code, Cursor, or another Streamable HTTP client. Only recordings you send to MCP are visible.'}</p>
    </>}
    {installed ? <div className="stack setup-steps">
      <div><h3><Check size={16} />Installed for {installed.project || 'all projects'}</h3>
        <p className="subtle">Start a new Codex conversation in your repository and ask</p>
        <Snippet text="Open my Repro inbox." />
      </div>
      <p className="subtle">Use Send to MCP to put new recordings in your inbox. You can also send individual drafts.</p>
      <div className="actions">
        <button type="button" className="secondary" onClick={close}>Done</button>
        <button type="button" className="primary" onClick={useMcp}>Use MCP on stop<ArrowRight size={15} /></button>
      </div>
    </div> : localSetup && !created ? <div className="stack">
      {configured && <div>
        <h3>Saved Codex connection</h3>
        <p className="subtle">Ask Codex to “Open my Repro inbox.” If access was revoked or you want to change its scope, replace the connection below.</p>
      </div>}
      <label>Project access<select value={scope} disabled={busy} onChange={event => setScope(event.target.value)}>
        <option value="">All projects</option>
        {workspace.projects.map(name => <option key={name} value={name}>{name}</option>)}
      </select></label>
      <p className="hint"><LockKeyhole size={15} />Repro saves a key on this computer. Codex can read, reply to and update shared recordings {scope ? `in ${scope}` : 'across all projects'}. Drafts stay private.</p>
      {!configured && <p className="subtle">The desktop apps include Node.js. A checkout needs Node.js 24.2+ on the Codex host’s PATH.</p>}
      <div className="actions">
        <button type="button" className="quiet" disabled={busy} onClick={() => { setManual(true); setError('') }}>Set up manually</button>
        <button type="button" className="primary" disabled={busy} onClick={() => configured ? setReplacing({ project: scope || null }) : void install(scope || null)}>
          {busy ? <><Spinner />Installing…</> : <><SquareTerminal size={16} />{configured ? 'Replace connection' : 'Install in Codex'}</>}
        </button>
      </div>
    </div> : !created ? <form className="stack" onSubmit={event => { event.preventDefault(); void create() }}>
      <div className="field-pair">
        <label>Connection name<input value={name} onChange={event => setName(event.target.value)}
          maxLength={100} placeholder={plugin ? 'Codex plugin' : 'Claude Code / Cursor'} /></label>
        <label>Project access<select value={scope} onChange={event => setScope(event.target.value)}>
          <option value="">All projects</option>
          {workspace.projects.map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
      </div>
      {!plugin && <div><h3>MCP endpoint</h3><Snippet text={url} /></div>}
      <p className="hint"><LockKeyhole size={15} />This key can read shared recordings, post replies and change their status. Drafts and local Codex runs stay private.</p>
      <button className="primary" disabled={busy}>{busy ? <Spinner /> : <KeyRound size={15} />}Create connection key</button>
    </form> : <div className="stack setup-steps">
      <div><h3><Check size={16} />Key created for {created.connection.project || 'all projects'}</h3>
        <Snippet secret text={created.key} />
        <p className="subtle">Copy it now. This is the only time Repro will show it.</p>
      </div>
      {plugin ? <>
        <div><h3>1. {configured ? 'Replace the saved connection from the original checkout' : 'Run this in the original Repro checkout'}</h3>
          <Snippet text={command} />
          <p className="subtle">Paste the key at the hidden terminal prompt. {!configured && <>To replace a saved connection, append <code> -- --replace</code>. </>}For a desktop install, use the installer in that same app bundle.</p>
        </div>
        <div><h3>2. Start a new Codex conversation</h3><Snippet text="Open my Repro inbox." /></div>
      </> : <>
        <div><h3>Claude Code</h3>
          <Snippet text={`claude mcp add --transport http repro ${url} --header "Authorization: Bearer \${REPRO_TOKEN}"`} />
          <p className="subtle">Export <code>REPRO_TOKEN</code> with the key above in your shell first, or paste the Bearer token directly in your client config.</p>
        </div>
        <details><summary>Cursor / JSON config &amp; Codex CLI</summary>
          <p className="subtle">Cursor / Streamable HTTP JSON:</p>
          <Snippet text={mcpJson} />
          <p className="subtle">Codex CLI (with <code>REPRO_TOKEN</code> set):</p>
          <Snippet text={'codex mcp add repro --url ' + url + ' --bearer-token-env-var REPRO_TOKEN'} />
        </details>
      </>}
      <div className="actions"><button type="button" className="secondary" onClick={close}>Done</button>
        {(!scope || scope === project) && <button className="primary" type="button" onClick={useMcp}>Use MCP on stop<ArrowRight size={15} /></button>}
      </div>
    </div>}
    {error && <p role="alert" className="error-text">{error}</p>}
    {replacing && <Confirmation title="Replace Codex connection?" action="Replace" danger={false} icon={<SquareTerminal size={18} />}
      close={() => { if (!busy) setReplacing(undefined) }} confirm={async () => {
        await install(replacing.project, true)
        setReplacing(undefined)
      }}>
      Codex on this computer will use a new key for “{replacing.project || 'all projects'}” at {location.origin}. Any previous key remains valid until you revoke it.
    </Confirmation>}
    {!created && !installed && !busy && !!workspace.connections.length && <div className="connection-list">
      <h3>Connection keys</h3>
      {workspace.connections.map(item => <div key={item.id} className="linked">
        <KeyRound size={16} /><div><strong>{item.name}</strong><p>{item.project || 'All projects'} · {item.prefix}…</p>
          <small>{item.lastUsedAt ? 'Last used ' + new Date(item.lastUsedAt).toLocaleString() : 'Waiting for first connection'}</small></div>
        <IconButton label={'Revoke ' + item.name} onClick={() => setRevoking(item)}><Trash2 size={16} /></IconButton>
      </div>)}
    </div>}
    {revoking && <Confirmation title="Revoke key?" action="Revoke" close={() => setRevoking(undefined)} confirm={async () => {
      try {
        await api('connections/' + revoking.id, 'DELETE')
        await changed()
      } catch (error) { setError(message(error)) }
      finally { setRevoking(undefined) }
    }}>Clients using {revoking.name} will lose access to shared feedback. This can’t be undone.</Confirmation>}
  </Modal>
}

export function Help({ workspace, close, changed, openSettings }: Pick<Props, 'workspace' | 'close' | 'changed' | 'openSettings'>) {
  return <Modal title="Using Repro" close={close} icon={<CircleHelp size={19} />}>
    <div className="guide">
      {openSettings && <div><ListChecks /><div><strong>Before you record</strong><p>
        <button type="button" className="text-button" onClick={openSettings}>Open Settings</button>
        {workspace.localAgent === 'remote' ? ' to test browser permissions.' : ' and choose Run checks to test the sample, repository and Codex sign-in.'}
      </p></div></div>}
      <div><GitBranch /><div><strong>Workspaces</strong><p>Use Add repository to save one or more Git folders. Each workspace keeps its own recordings and On stop setting. To pick a repo later, save a draft and open Send to repository.</p></div></div>
      <div><Laptop /><div><strong>Run Codex on stop</strong><p>Connect a local Git repo and choose review or edit access. Stop recording to launch Codex there. Check the reply and any local changes before marking it resolved.</p></div></div>
      <div><McpIcon /><div><strong>Send to MCP</strong><p>Choose Codex &amp; MCP to set up the Codex plugin, Claude Code, Cursor, or another client. Queued videos wait for a connected agent to pick them up.</p></div></div>
      <div><FileVideo /><div><strong>Save a draft</strong><p>Record up to 30 minutes or upload a WebM, MP4 or MOV up to 1 GiB. Add a note or mark moments, then copy the report for any agent.</p></div></div>
    </div>
    {desktop ? <p className="subtle">Choose Record to open the desktop recorder. Use the Repro menu to control a recording from another app. Press ? here to open help.</p> : <>
    <h3>Recorder shortcuts</h3>
    <div className="shortcut-list">{[['Start or stop recording', 'R'], ['Pause or resume', 'Space'], ['Mark a moment', 'M'], ['Open help', '?']].map(([label, key]) =>
      <div key={key}><span>{label}</span><kbd>{key}</kbd></div>)}</div>
    <p className="subtle">Shortcuts work in Repro. Use your browser’s Stop sharing button to finish from another tab.</p></>}
    <p className="subtle">Speech transcription is {workspace.transcription
      ? (workspace.transcriptionInfo.engine === 'openai' ? 'on (OpenAI API).' : 'on (local Whisper).')
      : <>off. {openSettings ? <button type="button" className="text-button" onClick={openSettings}>Configure in Settings</button> : 'Open Settings to enable it.'}</>}</p>
    {workspace.requiresPassword && <button className="secondary logout" type="button" onClick={async () => {
      await api('logout', 'POST')
      await desktopSessionChanged()
      close()
      await changed()
    }}><LogOut size={16} />Sign out</button>}
  </Modal>
}

export function SignIn({ refresh }: { refresh: () => Promise<unknown> }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return <main className="sign-in">
    <Brand /><h1>Open your workspace</h1>
    <form className="stack" onSubmit={async event => {
      event.preventDefault()
      setBusy(true)
      try {
        await api('login', 'POST', { password })
        await desktopSessionChanged()
        await refresh()
      }
      catch (error) { setError(message(error)) }
      finally { setBusy(false) }
    }}>
      <label>Workspace password<input type="password" required value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" /></label>
      {error && <p className="error-text" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>Sign in{busy ? <Spinner /> : <CornerDownLeft size={16} />}</button>
    </form>
  </main>
}
