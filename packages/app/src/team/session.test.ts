import { describe, expect, it } from 'vitest'
import { authorizedTeamRepositories, teamLoginUrl } from './session'

describe('team repository access', () => {
  it('uses only the authorized repositories configured for the team', () => {
    expect(authorizedTeamRepositories({ repositories: [
      'example-team/product-international',
      'another-org/product-platform',
      'example-team/unconfigured',
      'example-team/product-miniapp',
      'example-team/product-miniapp',
    ] })).toEqual(['product-international', 'product-miniapp'])
    expect(() => authorizedTeamRepositories({ login: 'team-user' })).toThrow()
  })

  it('keeps a direct review link for every configured repository', () => {
    for (const repository of ['product-platform', 'product-international', 'product-miniapp']) {
      const pathname = `/gh/example-team/${repository}/1234`
      const search = '?commit=abc'
      const [, query] = teamLoginUrl({ pathname, search }).split('?')
      expect(new URLSearchParams(query).get('returnTo')).toBe(pathname + search)
    }
  })

  it('uses the team homepage for routes outside the configured repositories', () => {
    const [, query] = teamLoginUrl({ pathname: '/gh/another-org/product-platform/1234', search: '' }).split('?')
    expect(new URLSearchParams(query).get('returnTo')).toBe('/')
  })
})
