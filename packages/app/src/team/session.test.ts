import { describe, expect, it } from 'vitest'
import { parseTeamSession, readTeamAccessMode, teamLoginUrl } from './session'

describe('team repository access', () => {
  it('uses only the authorized repositories configured for the team', () => {
    expect(parseTeamSession({ repositories: [
      'example-team/product-international',
      'another-org/product-platform',
      'example-team/unconfigured',
      'example-team/product-miniapp',
      'example-team/product-miniapp',
    ] })).toEqual({ accessMode: 'oauth', repositories: ['product-international', 'product-miniapp'] })
    expect(() => parseTeamSession({ login: 'team-user' })).toThrow()
  })

  it('accepts allowlisted LAN access without a viewer identity', () => {
    expect(parseTeamSession({ accessMode: 'lan', repositories: ['example-team/product-platform'] })).toEqual({
      accessMode: 'lan',
      repositories: ['product-platform'],
    })
    expect(readTeamAccessMode({ accessMode: 'lan' })).toBe('lan')
    expect(readTeamAccessMode({})).toBeUndefined()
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
