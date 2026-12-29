import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

// Keep both the Electron outbox and the managed server outside the app
// installation. An XDG base directory is usable only when it is absolute.
export function linuxDataRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()) {
  const base = env.XDG_DATA_HOME
  return join(base && isAbsolute(base) ? base : join(home, '.local', 'share'), 'repro')
}
