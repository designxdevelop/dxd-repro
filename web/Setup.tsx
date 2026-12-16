import { useState } from 'react'
import {
  ArrowRight, Check, CircleHelp, CornerDownLeft, FileVideo, FolderOpen, GitBranch, GitFork,
  KeyRound, Laptop, LockKeyhole, LogOut, Plus, ShieldCheck, SquareTerminal, Trash2, Unplug,
} from 'lucide-react'
import { DEFAULT_PROJECT, type Connection, type Repository, type Workspace } from '../shared/types.ts'
import { api, message } from './api.ts'
import { Brand, Confirmation, CopyButton, IconButton, McpIcon, Modal, Spinner, Toggle } from './ui.tsx'

export type Changed = (project?: string, mode?: 'draft' | 'codex' | 'mcp') => Promise<void>
type Props = { workspace: Workspace; project: string; close: () => void; changed: Changed }

export function ConnectRepo({ workspace, project, close, changed, fixedProject }: Props & { fixedProject?: boolean }) {
  const bound = workspace.repositories.find(repo => repo.project === project)
  const [repo, setRepo] = useState('')
  const [label, setLabel] = useState(fixedProject || (!bound && project !== DEFAULT_PROJECT) ? project : '')
  const [apply, setApply] = useState(false)
  const [astra, setAstra] = useState(false)
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')
  const [disconnect, setDisconnect] = useState<Repository>()
  const basename = repo.trim().split(/[/\\]/).filter(Boolean).at(-1) ?? ''

  async function pick() {
    setPicking(true)
    setError('')
    try {
      const { path } = await api<{ path: string | null }>('repositories/pick', 'POST', {})
      if (path) setRepo(path)
    } catch (error) { setError(message(error)) }
    finally { setPicking(false) }
  }

  async function save() {
    setBusy(true)
    setError('')
    try {
      const binding = await api<Repository>('repositories', 'POST', {
        project: label.trim() || basename, repo: repo.trim(), apply, astra, model: model.trim() || undefined,
      })
      await changed(binding.project, 'codex')
      close()
    } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }

  return <Modal close={close} title="Connect repository" icon={<GitBranch size={21} />}>
    {workspace.localAgent !== 'ready' ?
      <p className="intro">{workspace.localAgent === 'remote'
        ? 'Run Repro locally to connect a Git folder. For a hosted workspace, use Send to MCP and connect the Codex plugin on your computer.'
        : 'Install the Codex CLI, sign in with codex login, then restart Repro. You can still save drafts and use MCP.'}</p>
      : <>
        <p className="intro">When you stop recording, Repro can start Codex in this folder. Use a local Git repository you trust.</p>
        {bound?.astra && !workspace.astra && <p className="hint">This project uses Astra. Restore the API key and restart Repro, or disconnect and reconnect without Astra.</p>}
        <form className="stack" onSubmit={event => { event.preventDefault(); void save() }}>
          <label>Repository path<span className="path-field">
            <input required data-autofocus placeholder="~/code/storefront" spellCheck={false}
              value={repo} maxLength={2048} onChange={event => setRepo(event.target.value)} />
            {workspace.folderPicker && <button type="button" className="secondary" disabled={picking} onClick={() => void pick()}>
              {picking ? <Spinner /> : <FolderOpen size={15} />}Choose…</button>}
          </span></label>
          <label>Project name<input placeholder={basename || 'Storefront'} value={label} maxLength={100} readOnly={fixedProject}
            onChange={event => setLabel(event.target.value)} /></label>
          <div className="setting-block">
            <div><strong>Allow local edits</strong>
              <p>{apply ? 'Codex can modify a clean working tree. Review the changes in Git before committing.' : 'Codex will investigate and reply without editing your code.'}</p></div>
            <Toggle label="Allow local edits" checked={apply} onChange={setApply} />
          </div>
          <details><summary>Model settings</summary>
            <label>Codex model ID<input placeholder="CLI default" autoComplete="off" spellCheck={false}
              value={model} maxLength={128} onChange={event => setModel(event.target.value)} /></label>
            <div className="setting-block video-review">
              <div><strong>Astra video review</strong>
                <p>Send requested frames and audio to OpenAI before Codex starts. This uses separately billed API access.</p>
                {!workspace.astra && <p>Set <code>REPRO_OPENAI_API_KEY</code> and restart Repro to enable this.</p>}
              </div>
              <Toggle label="Astra video review" checked={astra} disabled={!workspace.astra} onChange={setAstra} />
            </div>
          </details>
          <p className="hint"><ShieldCheck size={15} />Codex uses your CLI sign-in. Recording content and code may be sent to your model provider. Repro won’t commit or push changes.</p>
          {error && <p role="alert" className="error-text">{error}</p>}
          <div className="actions"><button type="button" className="quiet" onClick={close}>Cancel</button>
            <button className="primary" disabled={!repo.trim() || !(label.trim() || basename) || busy}>
              {busy ? <Spinner /> : <GitBranch size={15} />}{apply ? 'Connect & allow edits' : 'Connect repository'}</button></div>
        </form>
      </>}
    {!!workspace.repositories.length && <div className="connection-list">
      <h3>Connected repositories</h3>
      {workspace.repositories.map(item => <div key={item.id} className="linked">
        <GitFork size={16} /><div><strong>{item.project}</strong> <small>{item.apply ? 'Can edit' : 'Review only'}{item.astra && ' · Astra video'}</small>
          <p title={item.repo}>{item.repo}</p></div>
        <IconButton label={'Disconnect ' + item.project} onClick={() => setDisconnect(item)}><Unplug size={16} /></IconButton>
      </div>)}
      {disconnect && <Confirmation title="Disconnect repository?" action="Disconnect" close={() => setDisconnect(undefined)}
        confirm={async () => {
          try {
            await api('repositories/' + disconnect.id, 'DELETE')
            await changed(disconnect.project, 'draft')
          } catch (error) { setError(message(error)) }
          finally { setDisconnect(undefined) }
        }}>New recordings won’t start Codex in {disconnect.project}. Your recordings and local files will stay where they are.</Confirmation>}
    </div>}
  </Modal>
}

export function AddProject({ close, changed }: Pick<Props, 'close' | 'changed'>) {
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  return <Modal title="New project" close={close} icon={<Plus size={19} />} className="compact">
    <p className="intro">Group recordings and give an MCP connection access to just this project.</p>
    <form className="stack" onSubmit={async event => {
      event.preventDefault()
      try {
        const result = await api<{ project: string }>('projects', 'POST', { name })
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
  const [scope, setScope] = useState(project)
  const [name, setName] = useState('')
  const [created, setCreated] = useState<{ connection: Connection; key: string }>()
  const [installed, setInstalled] = useState<Connection>()
  const [manual, setManual] = useState(false)
  const [replacing, setReplacing] = useState<string>()
  const [revoking, setRevoking] = useState<Connection>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const url = location.origin + '/mcp'
  const plugin = tab === 'plugin'
  const configured = workspace.plugin === 'configured'
  const command = "REPRO_URL='" + url.replaceAll("'", "'\\''") + "' npm run plugin:install" + (configured ? ' -- --replace' : '')
  const localSetup = plugin && !manual && workspace.plugin !== 'manual'
  const install = async (project: string, replace = false) => {
    setBusy(true)
    setError('')
    try {
      const result = await api<Connection>('plugin', 'POST', {
        project, confirmInstall: true, ...(replace && { confirmReplace: true }),
      }, AbortSignal.timeout(210_000))
      setInstalled(result)
      await changed()
    } catch (error) { setError(message(error)); await changed() }
    finally { setBusy(false) }
  }
  const useMcp = async () => {
    await changed(scope || project, 'mcp')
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
        <button type="button" aria-pressed={plugin} disabled={busy} onClick={() => { setTab('plugin'); setError(''); setManual(false); setScope(project) }}><SquareTerminal size={16} />Codex plugin</button>
        <button type="button" aria-pressed={!plugin} disabled={busy} onClick={() => { setTab('mcp'); setError('') }}><McpIcon size={16} />Other MCP clients</button>
      </div>
      <p className="intro">{plugin ? 'Open shared recordings in a Codex conversation and work in the repository you already have open.'
        : 'Connect an agent using Streamable HTTP. Only recordings you send to MCP are visible.'}</p>
    </>}
    {installed ? <div className="stack setup-steps">
      <div><h3><Check size={16} />Installed for {installed.project}</h3>
        <p className="subtle">Start a new Codex conversation in your repository and ask</p>
        <Snippet text="Open my Repro inbox." />
      </div>
      <p className="subtle">Use Send to MCP for this project to put new recordings in your inbox. You can also send individual drafts.</p>
      <div className="actions">
        <button type="button" className="secondary" onClick={close}>Done</button>
        <button type="button" className="primary" onClick={useMcp}>Use MCP on stop<ArrowRight size={15} /></button>
      </div>
    </div> : localSetup && !created ? <div className="stack">
      {configured && <div>
        <h3>Saved Codex connection</h3>
        <p className="subtle">Ask Codex to “Open my Repro inbox.” If access was revoked or you want to switch projects, replace the connection below.</p>
      </div>}
      <label>Project access<select value={scope} disabled={busy} onChange={event => setScope(event.target.value)}>
        {workspace.projects.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <p className="hint"><LockKeyhole size={15} />Repro saves a key on this computer. Codex can read, reply to and update shared recordings in this project. Drafts stay private.</p>
      {!configured && <p className="subtle">The Mac app includes Node.js. A checkout needs Node.js 24.2+ on the Codex host’s PATH.</p>}
      <div className="actions">
        <button type="button" className="quiet" disabled={busy} onClick={() => { setManual(true); setError('') }}>Set up manually</button>
        <button type="button" className="primary" disabled={busy} onClick={() => configured ? setReplacing(scope) : void install(scope)}>
          {busy ? <><Spinner />Installing…</> : <><SquareTerminal size={16} />{configured ? 'Replace connection' : 'Install in Codex'}</>}
        </button>
      </div>
    </div> : !created ? <form className="stack" onSubmit={event => { event.preventDefault(); void create() }}>
      <div className="field-pair">
        <label>Connection name<input value={name} onChange={event => setName(event.target.value)}
          maxLength={100} placeholder={plugin ? 'Codex plugin' : 'MCP client'} /></label>
        <label>Project access<select value={scope} onChange={event => setScope(event.target.value)}>
          {workspace.projects.map(name => <option key={name} value={name}>{name}</option>)}
          <option value="">All projects</option>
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
          <p className="subtle">Paste the key at the hidden terminal prompt. {!configured && <>To replace a saved connection, append <code> -- --replace</code>. </>}For a Mac app install, use the installer in that same app bundle.</p>
        </div>
        <div><h3>2. Start a new Codex conversation</h3><Snippet text="Open my Repro inbox." /></div>
      </> : <>
        <div><h3>MCP endpoint</h3><Snippet text={url} /></div>
        <p className="subtle">Use Bearer authentication with the key above. Keep it in the client’s secret store.</p>
        <details><summary>Codex CLI alternative</summary>
          <p className="subtle">Set REPRO_TOKEN in your shell, then run</p>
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
        await install(replacing, true)
        setReplacing(undefined)
      }}>
      Codex on this computer will use a new key for “{replacing}” at {location.origin}. Any previous key remains valid until you revoke it.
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

export function Help({ workspace, close, changed }: Pick<Props, 'workspace' | 'close' | 'changed'>) {
  return <Modal title="Using Repro" close={close} icon={<CircleHelp size={19} />}>
    <div className="guide">
      <div><Laptop /><div><strong>Run Codex on stop</strong><p>Connect a local Git repo and choose review or edit access. Stop recording to launch Codex there. Check the reply and any local changes before marking it resolved.</p></div></div>
      <div><McpIcon /><div><strong>Send to MCP</strong><p>Choose Agent connections to set up the Codex plugin or another client. Queued videos wait for a connected agent to pick them up.</p></div></div>
      <div><FileVideo /><div><strong>Save a draft</strong><p>Record up to 30 minutes or upload a WebM, MP4 or MOV up to 1 GiB. Add a note or mark the exact moment before sending.</p></div></div>
    </div>
    <h3>Recorder shortcuts</h3>
    <div className="shortcut-list">{[['Start or stop recording', 'R'], ['Pause or resume', 'Space'], ['Mark a moment', 'M'], ['Open help', '?']].map(([label, key]) =>
      <div key={key}><span>{label}</span><kbd>{key}</kbd></div>)}</div>
    <p className="subtle">Shortcuts work in Repro. Use your browser’s Stop sharing button to finish from another tab.</p>
    <p className="subtle">Local transcription is {workspace.transcription ? 'on.' : 'off. Install Whisper and run npm run setup:whisper to enable it.'}</p>
    {workspace.requiresPassword && <button className="secondary logout" type="button" onClick={async () => { await api('logout','POST'); close(); await changed() }}><LogOut size={16} />Sign out</button>}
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
      try { await api('login','POST',{ password }); await refresh() }
      catch (error) { setError(message(error)) }
      finally { setBusy(false) }
    }}>
      <label>Workspace password<input type="password" required value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" /></label>
      {error && <p className="error-text" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>Sign in{busy ? <Spinner /> : <CornerDownLeft size={16} />}</button>
    </form>
  </main>
}
