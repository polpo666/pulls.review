import type { TeamAccessMode } from './session'
import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { i18n } from '../i18n'
import { teamAccessModeKey } from './session'
import TeamApp from './TeamApp.vue'
import TeamHome from './TeamHome.vue'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function mountTeam(session: () => Response) {
  vi.stubEnv('PR_TEAM', 'true')
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/session')
      return session()
    if (url === '/api/ai/models')
      return Response.json({ defaultModel: 'local', models: [{ id: 'local' }] })
    throw new Error(`Unexpected team request ${url}`)
  }))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: TeamHome }] })
  await router.push('/')
  return mount(TeamApp, {
    global: {
      plugins: [router, i18n],
      provide: { [teamAccessModeKey]: ref<TeamAccessMode>('oauth') },
    },
  })
}

it('opens allowlisted repositories on an identity-free LAN session', async () => {
  const repositories = ['product-platform', 'product-international', 'product-miniapp', 'product-webapp-handoff']
  const wrapper = await mountTeam(() => Response.json({
    accessMode: 'lan',
    repositories: repositories.map(repository => `example-team/${repository}`),
  }))
  try {
    await vi.waitFor(() => {
      for (const repository of repositories)
        expect(wrapper.find(`a[href="/gh/example-team/${repository}"]`).exists()).toBe(true)
    })
    expect(wrapper.find('a[href^="/auth/login"]').exists()).toBe(false)
    expect(wrapper.find('form[action="/auth/logout"]').exists()).toBe(false)
  }
  finally {
    wrapper.unmount()
  }
})

it('prompts to reconnect for denied LAN access and preserves legacy OAuth login', async () => {
  const lan = await mountTeam(() => Response.json({ accessMode: 'lan' }, { status: 403 }))
  try {
    await vi.waitFor(() => expect(lan.text()).toContain('Connect to the team network'))
    expect(lan.find('a[href^="/auth/login"]').exists()).toBe(false)
  }
  finally {
    lan.unmount()
  }

  const oauth = await mountTeam(() => Response.json({ message: 'Unauthorized' }, { status: 401 }))
  try {
    await vi.waitFor(() => expect(oauth.get('a[href^="/auth/login"]').text()).toContain('Sign in with GitHub'))
  }
  finally {
    oauth.unmount()
  }
})
