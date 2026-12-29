import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { linuxDataRoot } from '../shared/linux.ts'

// Vite can serve the repository root in dev. Never expose local state, temporary
// pairing files or private platform builds, even when a client knows their path.
export const privatePaths = [
  '.env', '.env.*', '**/.git/**', '**/.repro/**', '**/artifacts/**', '**/MEMORY.md',
  '**/{ios,macos,android,windows,linux}/**', '**/*.sqlite*', '**/*.{crt,pem,key,p8,p12,pair,keystore,jks,mobileprovision}',
]

// Preserve the existing .repro directory for standalone Linux source servers.
export function workspaceDir() {
  if (process.env.REPRO_DATA_DIR) return resolve(process.env.REPRO_DATA_DIR)
  if (process.platform === 'darwin' && !process.env.REPRO_ORIGIN) {
    return resolve(homedir(), 'Library', 'Application Support', 'Repro', 'Workspace')
  }
  if (process.platform === 'win32' && !process.env.REPRO_ORIGIN) {
    return resolve(process.env.LOCALAPPDATA || resolve(homedir(), 'AppData', 'Local'), 'Repro', 'Workspace')
  }
  if (process.platform === 'linux' && process.argv.includes('--managed')) {
    return resolve(linuxDataRoot(), 'Workspace')
  }
  return resolve('.repro')
}
