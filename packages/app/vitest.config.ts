import Vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'
import { coreAlias, features } from './vite.config.shared'

// Vitest surfaces defines through `process.env` as strings, so flags defined as
// `false` would arrive as the truthy string "false". Drop them so they read
// undefined (falsy) here; the embed test opts in with `vi.stubEnv('PR_EMBED', 'true')`.
const {
  'import.meta.env.PR_EMBED': _embedOff,
  'import.meta.env.PR_LOCAL': _localOff,
  'import.meta.env.PR_TEAM': _teamOff,
  ...define
} = features({ llm: true, embed: false })

export default defineConfig({
  plugins: [Vue()],
  resolve: { alias: coreAlias },
  define,
  test: {
    name: 'app',
    environment: 'happy-dom',
  },
})
