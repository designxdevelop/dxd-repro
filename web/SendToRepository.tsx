import { useState } from 'react'
import { GitBranch, SquareTerminal } from 'lucide-react'
import { agentActive, type Metadata, type Recording, type Repository, type Workspace } from '../shared/types.ts'
import { api, message } from './api.ts'
import { RepositorySelect } from './Workspaces.tsx'
import { Modal, Spinner } from './ui.tsx'

export function startRun(workspaceId: string, item: Recording, target: Repository, fields: Metadata) {
  const { title, markers, notes } = fields
  return api<Recording>('recordings/' + item.id + '/agent', 'POST', {
    repositoryId: target.id,
    edits: { metadata: { title, markers, notes, project: target.project }, expectedUpdatedAt: item.updatedAt },
  }, undefined, workspaceId)
}

// Hold the recording and the explicit choice still while the library refreshes.
// An edit to a checkout or a stale recording must never silently choose a different target.
export function SendToRepository({ workspace, item, fields, close, sent }: {
  workspace: Workspace
  item: Recording
  fields: Metadata
  close: () => void
  sent: (project: string) => Promise<void>
}) {
  const [source] = useState(workspace.workspaceId)
  const [selected, select] = useState(() => workspace.repositories.find(repo => repo.project === fields.project))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const target = workspace.repositories.find(repo => repo.id === selected?.id)
  const changed = selected && (!target || JSON.stringify(target) !== JSON.stringify(selected))
  const same = selected?.project === item.project
  const current = workspace.recordings.find(row => row.id === item.id)
  const outdated = workspace.workspaceId !== source || !current || agentActive(current) || current.sharedAt ||
    current.sendWhenReady || current.updatedAt !== item.updatedAt
  const warning = outdated ? 'This recording changed. Close this window and check it before sending.'
    : changed ? 'The repository settings changed. Choose the destination again.'
    : workspace.localAgent !== 'ready' ? 'Set up the Codex CLI in Settings to start a run.'
    : selected?.astra && !workspace.astra ? 'Add an OpenAI API key in Settings to use Astra.' : ''
  const choose = workspace.repositories.length > 1 || !same || changed
  async function send() {
    if (!selected || busy || warning) return
    setBusy(true)
    setError('')
    try {
      await startRun(source, item, selected, fields)
      await sent(selected.project)
    } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }
  return <Modal title={choose ? 'Send to repository' : 'Start Codex?'} icon={<GitBranch size={19} />}
    close={() => { if (!busy) close() }}>
    <form className="stack" onSubmit={event => { event.preventDefault(); void send() }}>
      {choose && <RepositorySelect repositories={workspace.repositories} selected={changed ? undefined : selected}
        disabled={busy || !!outdated} choose={repo => { select(repo); setError('') }} />}
      {selected && !changed && <div className="repo-summary">
        <strong><GitBranch size={15} />{selected.project}</strong>
        <bdi dir="ltr">{selected.repo}</bdi>
        <p>{same ? 'Repro will save your notes and markers.' : <>This moves the private recording to <strong>{selected.project}</strong> with its notes and markers.</>}
          {' '}Codex {selected.apply ? 'can edit files in this checkout.' : 'will investigate with read-only access.'}
          {selected.astra && ' Astra will review requested frames and audio first using separately billed API access.'}
          {selected.model && ' Model · ' + selected.model}
        </p>
        {item.run && <p>This replaces the previous run in Repro. Any local changes remain in Git.</p>}
      </div>}
      {(warning || error) && <p role="alert" className="error-text">{warning || error}</p>}
      <div className="actions">
        <button type="button" className="secondary" disabled={busy} onClick={close}>Cancel</button>
        <button className="primary" disabled={!!warning || busy || !selected}>
          {busy ? <Spinner /> : <SquareTerminal size={15} />}Run Codex</button>
      </div>
    </form>
  </Modal>
}
