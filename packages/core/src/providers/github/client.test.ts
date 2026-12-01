import { afterEach, describe, expect, it, vi } from 'vitest'
import { staticCredentials } from '../../types/source'
import { createGithubClient, GithubApiError } from './client'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createGithubClient', () => {
  it('sends the token only when there is one', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => json({}))
    vi.stubGlobal('fetch', fetchMock)

    await createGithubClient(staticCredentials('tok')).request('/user')
    await createGithubClient().request('/user')

    const [withToken, anonymous] = fetchMock.mock.calls.map(([, init]) => new Headers(init.headers))
    expect(withToken!.get('Authorization')).toBe('Bearer tok')
    expect(anonymous!.has('Authorization')).toBe(false)
  })

  it('follows pages until a short one, appending to an existing query', async () => {
    const fetchMock = vi.fn(async (url: string) => json(url.endsWith('&page=1') ? Array.from({ length: 100 }, (_, i) => i) : [100]))
    vi.stubGlobal('fetch', fetchMock)

    const items = await createGithubClient().paginate<number>('/repos/o/r/pulls/1/files?x=1')

    expect(items).toHaveLength(101)
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'https://api.github.com/repos/o/r/pulls/1/files?x=1&per_page=100&page=1',
      'https://api.github.com/repos/o/r/pulls/1/files?x=1&per_page=100&page=2',
    ])
  })

  it('uses the configured transport without reading or forwarding a browser token', async () => {
    const fetchMock = vi.fn(async () => json({}))
    vi.stubGlobal('fetch', fetchMock)
    const githubToken = vi.fn(async () => 'browser-token')
    const githubRequest = vi.fn(async (_path: string, _init: RequestInit) => json({}))
    const client = createGithubClient({ githubToken, githubRequest })

    await client.request('/repos/o/r/pulls/1', { accept: 'application/vnd.github.diff' })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(githubToken).not.toHaveBeenCalled()
    const [[path, init]] = githubRequest.mock.calls
    expect(path).toBe('/repos/o/r/pulls/1')
    expect(init.method).toBe('GET')
    const headers = new Headers(init.headers)
    expect(headers.get('Accept')).toBe('application/vnd.github.diff')
    expect(headers.has('Authorization')).toBe(false)
  })

  it('surfaces GitHub\'s own error message with the status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ message: 'Resource not accessible' }, 403)))

    const failure = await createGithubClient(staticCredentials('tok')).request('/repos/o/r').catch((err: unknown) => err)

    expect(failure).toBeInstanceOf(GithubApiError)
    expect(failure).toMatchObject({ status: 403, message: 'Resource not accessible' })
  })
})
