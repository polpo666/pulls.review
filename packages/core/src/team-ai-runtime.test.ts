import { afterEach, expect, it, vi } from 'vitest'
import { runNativeAnalysis } from './team-ai-runtime'

const modelId = 'Qwen3.8-27B'
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const apiPath = '/repos/team/project'
const filename = 'src/mock-feature.ts'
const nativeOptions = {
  owner: 'team',
  repo: 'project',
  number: 1,
  head,
  locale: 'en',
  modelId,
  baseURL: 'http://lm.test:8080/v1/',
} satisfies Omit<Parameters<typeof runNativeAnalysis>[0], 'githubRequest'>

function githubFixture(fingerprint = head) {
  let metadataReads = 0
  return vi.fn(async (path: string, _init: RequestInit) => {
    const pathname = new URL(path, 'https://github.test').pathname
    switch (pathname) {
      case `${apiPath}/pulls/1`:
        return Response.json({
          title: 'Synthetic feature',
          body: '',
          user: null,
          base: { ref: 'main', sha: base },
          head: { ref: 'topic', sha: metadataReads++ ? fingerprint : head },
          created_at: '',
          updated_at: '',
          html_url: 'https://github.test/team/project/pull/1',
          state: 'open',
          draft: false,
          merged: false,
        })
      case `${apiPath}/pulls/1/files`:
        return Response.json([{
          filename,
          status: 'modified',
          additions: 1,
          deletions: 1,
          sha: 'c'.repeat(40),
          patch: '@@ -1 +1 @@\n-export const feature = false\n+export const feature = true',
        }])
      case `${apiPath}/pulls/1/commits`:
        return Response.json([])
      case `${apiPath}/compare/${base}...${head}`:
        return Response.json({ merge_base_commit: { sha: base } })
      default:
        throw new Error('Unexpected GitHub fixture route')
    }
  })
}

function streamToolCall(name: string, args: unknown) {
  const chunk = { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: modelId }
  const serialized = JSON.stringify(args)
  const first = {
    role: 'assistant',
    tool_calls: [{
      index: 0,
      id: `fixture-${name}`,
      type: 'function',
      function: { name, arguments: serialized.slice(0, 6) },
    }],
  }
  const second = { tool_calls: [{ index: 0, function: { arguments: serialized.slice(6) } }] }
  const events = [first, second, {}].map((delta, index) =>
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: index === 2 ? 'tool_calls' : null }] })}`,
  )
  return new Response([...events, 'data: [DONE]', ''].join('\n\n'), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('runs the original analysis loop over streaming OpenAI-compatible tools and returns its native transcript', async () => {
  const signal = new AbortController().signal
  const githubRequest = githubFixture()
  let turns = 0
  const modelRequest = vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe('http://lm.test:8080/v1/chat/completions')
    expect(init?.redirect).toBe('error')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer local')
    expect(typeof init?.body).toBe('string')
    const body: unknown = JSON.parse(String(init?.body))
    expect(body).toMatchObject({
      model: modelId,
      stream: true,
      max_tokens: expect.any(Number),
      tools: expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: 'read_diffs' }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: 'submit_grouping' }) }),
      ]),
    })
    expect(body).not.toHaveProperty('store')
    expect(body).not.toHaveProperty('max_completion_tokens')
    if (turns++ === 0)
      return streamToolCall('read_diffs', { paths: [filename] })
    expect(body).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'fixture-read_diffs' })]) })
    return streamToolCall('submit_grouping', {
      overallSummary: 'Enables the synthetic feature.',
      groups: [{ category: 'core', key: 'feature', label: 'Feature', filePaths: [filename] }],
    })
  })
  vi.stubGlobal('fetch', modelRequest)
  const { result, transcript } = await runNativeAnalysis({ ...nativeOptions, githubRequest, signal })
  expect(modelRequest).toHaveBeenCalledTimes(2)
  expect(githubRequest.mock.calls.every(([, init]) => init.signal === signal && init.method === 'GET')).toBe(true)
  expect(result).toMatchObject({
    source: 'llm',
    model: `openai-compatible/${modelId}`,
    locale: 'en',
    overallSummary: 'Enables the synthetic feature.',
    groups: [{ key: 'feature', filePaths: [filename] }],
  })
  expect(transcript.filter(message => message.role === 'toolResult')).toHaveLength(2)
})

it('never sends GitHub contents to the model when the PR changes while loading', async () => {
  const modelRequest = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', modelRequest)
  await expect(runNativeAnalysis({ ...nativeOptions, githubRequest: githubFixture(base) })).rejects.toMatchObject({ status: 409 })
  expect(modelRequest).not.toHaveBeenCalled()
})
