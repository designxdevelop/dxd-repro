import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { privatePaths, workspaceDir } from './server/paths.ts'

export default defineConfig({
  plugins: [react()],
  server: { fs: { deny: [...privatePaths, workspaceDir() + '/**'] } },
})
