import { defaultLlmSettings } from '@pulls.review/core/analyze'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { i18n } from '../../i18n'
import { settingsModalOpen, settingsModalTab } from '../../state/settingsModal'
import NavControls from '../NavControls.vue'
import SettingsPanel from './SettingsPanel.vue'

const browserCredentials = vi.hoisted(() => ({ github: vi.fn(), models: vi.fn() }))
vi.mock('../../composables/useGithubTokenMeta', () => ({ useGithubTokenMeta: browserCredentials.github }))
vi.mock('../../composables/useLlmModels', () => ({ useLlmModels: browserCredentials.models }))

afterEach(() => {
  settingsModalOpen.value = false
  settingsModalTab.value = 'appearance'
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('workspace settings', () => {
  it('retains the four tabs without initializing browser credentials in a team build', async () => {
    vi.stubEnv('PR_TEAM', 'true')
    const fetch = vi.fn(async () => Response.json({ models: [{ id: 'inkling-2-mini' }], defaultModel: 'inkling-2-mini' }))
    vi.stubGlobal('fetch', fetch)
    settingsModalTab.value = 'github'
    const wrapper = mount(NavControls, {
      global: { plugins: [i18n], stubs: { Teleport: true } },
    })
    try {
      expect(wrapper.find('button[aria-label="Language"]').exists()).toBe(false)
      await wrapper.get('button[aria-label="Settings"]').trigger('click')
      expect(wrapper.get('[role="tablist"]').findAll('[role="tab"]')).toHaveLength(4)
      expect(wrapper.text()).toContain('Team GitHub sign-in')
      expect(wrapper.find('input[type="password"]').exists()).toBe(false)

      settingsModalTab.value = 'ai'
      await vi.waitFor(() => expect(wrapper.text()).toContain('inkling-2-mini'))
      expect(wrapper.text()).toContain('Team AI analysis models')
      expect(wrapper.text()).toContain('Selecting CLIProxy sends analysis input')
      expect(wrapper.text()).not.toContain('The model list is temporarily unavailable.')
      expect(wrapper.find('input').exists()).toBe(false)
      expect(wrapper.find('[role="combobox"]').exists()).toBe(false)

      settingsModalTab.value = 'appearance'
      await nextTick()
      expect(wrapper.text()).toContain('Diff layout')
      settingsModalTab.value = 'behavior'
      await nextTick()
      expect(wrapper.text()).toContain('Auto refresh')
      expect(browserCredentials.github).not.toHaveBeenCalled()
      expect(browserCredentials.models).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/ai/models', expect.anything())
    }
    finally {
      wrapper.unmount()
    }
  })

  it('retains the credential editors in the regular build', () => {
    const props = { githubTokenSet: false, githubTokenMeta: null, llmSettings: defaultLlmSettings, models: null }
    const global = { plugins: [i18n] }
    const github = mount(SettingsPanel, { props: { ...props, tab: 'github' }, global })
    const ai = mount(SettingsPanel, { props: { ...props, tab: 'ai' }, global })
    try {
      expect(github.get('input[type="password"]').attributes('placeholder')).toBe('ghp_…')
      expect(ai.text()).toContain('AI Gateway')
      expect(ai.find('input[type="password"]').exists()).toBe(true)
    }
    finally {
      github.unmount()
      ai.unmount()
    }
  })
})
