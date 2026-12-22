import { contextBridge, ipcRenderer } from 'electron'

// Only return paths the user picked. Binding and permissions still go
// through the normal workspace form and its explicit confirmation.
contextBridge.exposeInMainWorld('reproChooseFolders', (multiple: boolean) =>
  navigator.userActivation.isActive ? ipcRenderer.invoke('workspace:choose-folders', multiple) : Promise.resolve([]))

// The workspace has no access to the recorder bridge. A real click on this one
// link can show the controls, but cannot choose a source or begin capture.
window.addEventListener('click', event => {
  if (event.defaultPrevented || !(event.target instanceof Element)) return
  const link = event.target.closest('a')
  if (link?.getAttribute('href') !== 'repro://record/screen') return
  event.preventDefault()
  if (event.isTrusted && event.button === 0) ipcRenderer.send('workspace:record')
})
