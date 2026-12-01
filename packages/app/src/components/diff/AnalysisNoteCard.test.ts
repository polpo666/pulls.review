import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => vi.unstubAllEnvs())

it('preserves team analysis markup without loading images or raw HTML', async () => {
  vi.stubEnv('PR_TEAM', 'true')
  const { default: AnalysisNoteCard } = await import('./AnalysisNoteCard.vue')
  const wrapper = mount(AnalysisNoteCard, {
    props: {
      note: {
        text: '**Risk**\n\n![reference](https://example.com/tracker.png)\n\n<iframe src="https://example.com/embed"></iframe>',
        critical: false,
      },
    },
  })
  try {
    await vi.waitFor(() => expect(wrapper.get('strong').text()).toBe('Risk'))
    expect(wrapper.text()).toContain('reference')
    expect(wrapper.find('img, iframe').exists()).toBe(false)
  }
  finally {
    wrapper.unmount()
  }
})
