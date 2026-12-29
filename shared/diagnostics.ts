// Diagnostics report only the result of each check. Paths, CLI output,
// environment variables and media never leave the workspace process.
export type SetupChecks = {
  media: 'ready' | 'missing' | 'failed' | 'edit-failed'
  repository: 'none' | 'git-missing' | 'inaccessible' | 'check-changes' | 'review' | 'edit'
  codex: 'missing' | 'signed-in' | 'sign-in-needed' | 'unknown'
}
