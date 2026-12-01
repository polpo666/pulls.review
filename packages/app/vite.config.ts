import Vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { defineConfig } from 'vite'
import { alias, features } from './vite.config.shared'

export default defineConfig(({ mode }) => {
  const team = mode === 'team'
  return {
    plugins: [
      Vue(),
      UnoCSS(),
    ],
    resolve: {
      alias,
    },
    define: features({ llm: !team, embed: false, team }),
    build: team ? { outDir: 'dist-team' } : undefined,
  }
})
