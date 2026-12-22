import { useState } from 'react'
import {
  CircleHelp, Folder, FolderPlus, GitBranch, GitFork, Plug, Plus, Search,
  SlidersHorizontal, Upload,
} from 'lucide-react'
import type { Repository, Workspace } from '../shared/types.ts'
import { Brand, IconButton, Menu, Modal, Option } from './ui.tsx'
import { DeliveryMenu } from './Recorder.tsx'
import type { Delivery } from './uploads.ts'

export type SetupPage = 'repo' | 'add-repo' | 'project' | 'settings' | 'connections' | 'help' | 'devices'

type NavigationProps = {
  workspace: Workspace
  current: string
  desktop: boolean
  disabled: boolean
  choose: (name: string) => void
  setup: (page: SetupPage) => void
}

export function RepoPath({ repo }: { repo: string }) {
  const split = Math.max(repo.lastIndexOf('/'), repo.lastIndexOf('\\'), 0)
  return <span className="repo-path" dir="ltr" title={repo}>
    <span>{repo.slice(0, split)}</span><span>{repo.slice(split)}</span>
  </span>
}

function Workspaces({ workspace, current, choose, setup, disabled }: NavigationProps) {
  const [query, setQuery] = useState('')
  const local = workspace.localAgent !== 'remote'
  const repos = new Map(workspace.repositories.map(repo => [repo.project, repo]))
  const counts = new Map<string, number>()
  for (const { project } of workspace.recordings) counts.set(project, (counts.get(project) ?? 0) + 1)
  const needle = query.trim().toLowerCase()
  const visible = workspace.projects.filter(name =>
    name.toLowerCase().includes(needle) || repos.get(name)?.repo.toLowerCase().includes(needle))
  return <>
    <div className="menu-title">Workspaces</div>
    {workspace.projects.length > 6 && <div className="search workspace-search">
      <Search size={14} />
      <input aria-label="Find workspace" placeholder="Find workspace" value={query}
        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && visible.length === 1) { event.preventDefault(); choose(visible[0]); setQuery('') }
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            event.currentTarget.parentElement?.nextElementSibling?.querySelector('button')?.focus()
          }
        }} />
    </div>}
    <div className="workspace-list">
      {visible.map(name => {
        const repo = repos.get(name)
        const count = counts.get(name)
        return <button type="button" className="workspace-choice" key={name} aria-pressed={current === name}
          disabled={disabled} title={repo ? name + ' · ' + repo.repo : name} data-project={name}
          onClick={() => { choose(name); setQuery('') }}>
          {repo ? <GitBranch size={16} /> : <Folder size={16} />}
          <span><strong>{name}</strong>
            {repo && <small>{repo.apply ? 'Local edits' : 'Review only'}{repo.astra && ' · Astra'}</small>}
          </span>
          {!!count && <span className="workspace-count" title={count + (count === 1 ? ' recording' : ' recordings')}>{count}</span>}
        </button>
      })}
      {!visible.length && <p className="menu-help">No matching workspaces</p>}
    </div>
    <div className="workspace-actions">
      {local && <Option icon={<Plus />} disabled={disabled} onClick={() => setup('add-repo')}>Add repository</Option>}
      <Option icon={<FolderPlus />} disabled={disabled} onClick={() => setup('project')}>New project</Option>
    </div>
  </>
}

export function WorkspaceNavigation(props: NavigationProps) {
  const { workspace, current, desktop, disabled, choose, setup } = props
  const repo = workspace.repositories.find(row => row.project === current)
  const local = workspace.localAgent !== 'remote'
  const brand = <button type="button" className="home" aria-label="Repro home" disabled={disabled}
    onClick={() => choose(current)}><Brand /></button>
  return <>
    {desktop && <aside className="workspace-sidebar">
      {brand}
      <nav aria-label="Workspaces"><Workspaces {...props} /></nav>
      <div className="sidebar-tools">
        <button type="button" onClick={() => setup('connections')}><Plug size={16} />Codex &amp; MCP</button>
        <button type="button" onClick={() => setup('settings')}><SlidersHorizontal size={16} />Settings</button>
        <button type="button" onClick={() => setup('help')}><CircleHelp size={16} />Help &amp; shortcuts</button>
      </div>
    </aside>}
    <header className="topbar">
      <nav className="nav" aria-label="Workspace">
        {brand}
        <span className="slash" />
        <Menu title="Select project" value={current} disabled={disabled} className="projects" label={<>
          {repo ? <GitBranch size={16} /> : <Folder size={16} />}<span>{current}</span>
        </>}>
          {done => <>
            <Workspaces {...props} choose={name => { done(); choose(name) }} setup={page => { done(); setup(page) }} />
            {local && !!workspace.repositories.length && <Option icon={<GitFork />}
              onClick={() => { done(); setup('repo') }}>Manage repositories</Option>}
          </>}
        </Menu>
        <div className="nav-tools">
          {local && <button type="button" className="nav-link repo-link" aria-label={repo ? 'Manage repository · ' + (repo.apply ? 'Edits allowed' : 'Review only') : 'Connect repo'}
            title={repo?.repo ?? 'Connect repo'} disabled={disabled} onClick={() => setup('repo')}>
            <GitBranch size={16} /><span>{repo ? (repo.apply ? 'Edits allowed' : 'Review only') : 'Connect repo'}</span>
          </button>}
          <button type="button" className="nav-link settings-link" aria-label="Settings" title="Settings" disabled={disabled}
            onClick={() => setup('settings')}><SlidersHorizontal size={16} /><span>Settings</span></button>
          <button type="button" className="nav-link integrations" aria-label="Agent connections · Codex & MCP" title="Agent connections" disabled={disabled}
            onClick={() => setup('connections')}><Plug size={17} /><span>Codex &amp; MCP</span></button>
          <IconButton label="Help and shortcuts" onClick={() => setup('help')}><CircleHelp size={18} /></IconButton>
        </div>
      </nav>
    </header>
  </>
}

export function RepositorySelect({ repositories, selected, disabled, choose }: {
  repositories: Repository[]
  selected?: Repository
  disabled?: boolean
  choose: (repo?: Repository) => void
}) {
  return <label>Repository
    <select data-autofocus required value={selected?.id ?? ''} disabled={disabled}
      onChange={event => choose(repositories.find(repo => repo.id === event.target.value))}>
      <option value="" disabled>Choose a saved repository</option>
      {repositories.map(repo => <option key={repo.id} value={repo.id}>
        {repo.project} · {repo.apply ? 'Local edits' : 'Review only'}{repo.astra && ' · Astra'}</option>)}
    </select>
  </label>
}

export function ChooseDestination({ workspace, close, add, choose }: {
  workspace: Workspace; close: () => void; add: () => void; choose: (repo: Repository) => void
}) {
  const [id, setId] = useState('')
  const repo = workspace.repositories.find(item => item.id === id)
  const missingKey = repo?.astra && !workspace.astra
  return <Modal title="Choose a repository" icon={<GitBranch size={19} />} close={close}>
    <p className="intro">Switch to a saved workspace and run Codex there when you stop recording.</p>
    <form className="stack" onSubmit={event => { event.preventDefault(); if (repo && !missingKey) choose(repo) }}>
      <RepositorySelect repositories={workspace.repositories} selected={repo} choose={item => setId(item?.id ?? '')} />
      {repo && <div className="repo-summary">
        <bdi dir="ltr">{repo.repo}</bdi>
        <p>{repo.apply ? 'Codex can edit files here.' : 'Codex will investigate with read-only access.'}
          {repo.astra && ' Astra will review frames and audio using separately billed API access.'}</p>
        {missingKey && <p role="alert" className="error-text">Add an OpenAI API key in Settings to use Astra.</p>}
      </div>}
      <div className="actions">
        <button type="button" className="quiet" onClick={add}><Plus size={14} />Add repository</button>
        <button type="button" className="secondary" onClick={close}>Cancel</button>
        <button className="primary" disabled={!repo || !!missingKey}>Use workspace</button>
      </div>
    </form>
  </Modal>
}

export function DesktopRecorder({ delivery, repository, setDelivery, connect, upload, media, syncing }: {
  delivery: Delivery
  repository?: Repository
  setDelivery: (mode: 'draft' | 'mcp' | 'codex') => void
  connect: () => void
  upload: () => void
  media: boolean
  syncing: boolean
}) {
  return <section className="desktop-recorder" aria-label="Recording destination">
    <div className="desktop-project">
      <h1 title={delivery.project}>{delivery.project}</h1>
      <button className="workspace-repo" type="button" onClick={connect}
        aria-label={repository ? 'Manage repository · ' + repository.repo : 'Connect repo'}>
        <GitBranch size={14} />{repository ? <RepoPath repo={repository.repo} /> : 'Connect repo'}
      </button>
    </div>
    <div className="desktop-controls">
      <DeliveryMenu delivery={delivery} repository={repository} setDelivery={setDelivery} disabled={!media} />
      <button className="secondary" type="button" disabled={!media} onClick={upload} title="Upload video" aria-label="Upload video">
        <Upload size={16} /><span>Upload</span>
      </button>
      <a className="record-button" aria-disabled={syncing || !media} href={syncing || !media ? undefined : 'repro://record/screen'}
        title="Open the desktop recorder"><span className="record-icon" />Record</a>
    </div>
  </section>
}
