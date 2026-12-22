import { useLayoutEffect, useMemo, useState } from 'react'
import { DEFAULT_PROJECT, type Workspace, type WorkspacePreferences } from '../shared/types.ts'
import { api, readSetting, saveSetting } from './api.ts'

type Patch = Omit<WorkspacePreferences, 'workspaceId'>
type Queue = { pending?: Patch; writing?: Promise<void>; lastServer: string | undefined }

function merge(previous: Patch | undefined, patch: Patch): Patch {
  const next = { ...previous, ...patch }
  if (patch.delivery) next.delivery = { ...previous?.delivery, ...patch.delivery }
  return next
}

// Each workspace remembers a destination per project. Codex choices pin a checkout ID.
export function useSelection(workspace: Workspace, active: boolean, refresh: () => Promise<unknown>) {
  const { workspaceId, projects } = workspace
  const server = workspace.preferences?.workspaceId === workspaceId ? workspace.preferences : undefined
  const key = 'workspace:' + workspaceId
  const signature = JSON.stringify(server)
  const queue = useMemo<Queue>(() => ({ lastServer: signature }), [workspaceId])
  const [local, setLocal] = useState<WorkspacePreferences>(() => ({
    ...server, workspaceId, project: new URLSearchParams(location.search).get('project') || server?.project,
  }))
  const [writing, setWriting] = useState<Queue>()
  const [failed, setFailed] = useState<Queue>()
  const choices = local.workspaceId === workspaceId ? local : server
  const selected = choices?.project || readSetting(key + ':project', readSetting('project', DEFAULT_PROJECT))
  const project = projects.includes(selected) ? selected : DEFAULT_PROJECT
  const destination = choices?.delivery && Object.hasOwn(choices.delivery, project) ? choices.delivery[project]
    : readSetting<string>(key + ':delivery:' + project, 'draft')

  useLayoutEffect(() => {
    if (active || queue.pending || queue.writing) return
    if (local.workspaceId !== workspaceId || signature !== queue.lastServer) {
      queue.lastServer = signature
      setLocal(server ?? { workspaceId })
    }
  }, [workspaceId, local.workspaceId, server, signature, active, queue])

  async function flush() {
    // A failed request stays in the queue. A later choice replaces only the
    // fields it changed, so an earlier project's delivery never gets dropped.
    setWriting(queue)
    setFailed(undefined)
    try {
      while (queue.pending) {
        const patch = queue.pending
        const response = await api<WorkspacePreferences>('preferences', 'PATCH', patch, undefined, workspaceId)
        if (patch !== queue.pending) continue
        queue.pending = undefined
        queue.lastServer = JSON.stringify(response)
        setLocal(current => current.workspaceId === workspaceId ? response : current)
        // Supersede any workspace poll that started before this write.
        void refresh()
      }
    } catch {
      setFailed(queue)
    } finally {
      queue.writing = undefined
      setWriting(current => current === queue ? undefined : current)
    }
  }

  function save(patch: Patch) {
    if (patch.project) {
      saveSetting(key + ':project', patch.project)
      const url = new URL(location.href)
      if (url.searchParams.has('project')) {
        url.searchParams.delete('project')
        history.replaceState({}, '', url)
      }
    }
    for (const [name, value] of Object.entries(patch.delivery ?? {})) saveSetting(key + ':delivery:' + name, value)
    setLocal(previous => ({ ...merge(previous.workspaceId === workspaceId ? previous : server, patch), workspaceId }))
    queue.pending = merge(queue.pending, patch)
    return queue.writing ??= flush()
  }

  return { project, destination, syncing: writing === queue, save, retry: failed === queue ? () => save({}) : undefined }
}
