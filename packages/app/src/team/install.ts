import type { App } from 'vue'
import { createCacheRepositories } from '@pulls.review/core/cache'
import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { installAppContext } from '../app-context'
import { createTeamLlmRunner } from './ai-runner'
import { teamLoginUrl } from './session'

export function installTeam(app: App) {
  installAppContext(app, {
    // A sign-out or a fresh page clears all private diff and file data.
    cache: createCacheRepositories(createStorage({ driver: memoryDriver() })),
    llm: createTeamLlmRunner(),
    credentials: {
      githubToken: async () => undefined,
      async githubRequest(path, options) {
        if (options.method !== 'GET')
          return Response.json({ message: 'Team access to GitHub is read-only.' }, { status: 403 })
        const response = await fetch(`/api/github${path}`, {
          ...options,
          credentials: 'same-origin',
          redirect: 'error',
        })
        if (response.status === 401)
          window.location.assign(teamLoginUrl())
        return response
      },
    },
  })
}
