import type { LocalReviewTarget } from './local-review'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import { useLocalReview } from './local-review'

const head = '1'.repeat(40)
const nextHead = '2'.repeat(40)
const target = { owner: 'example-team', repository: 'product-platform', number: '1234', head }
const url = `/api/local-review/example-team/product-platform/1234?head=${head}`
const finding = { file: 'src/service.ts', line: 25, severity: 'high', title: 'Incorrect default', evidence: 'The fallback returns 0.' }
const scopes: ReturnType<typeof effectScope>[] = []

function openReview(initial: LocalReviewTarget = target) {
  const source = shallowRef(initial)
  const scope = effectScope()
  scopes.push(scope)
  const review = scope.run(() => useLocalReview(source))
  if (!review)
    throw new Error('Review must be created within an active scope')
  return { source, ...review }
}

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('local review', () => {
  it('loads saved findings without starting another job', async () => {
    const result = { status: 'completed', head, findings: [finding], reviewedFiles: 1, skippedFiles: 2, discardedFindings: 3 }
    const fetch = vi.fn(async () => Response.json(result))
    vi.stubGlobal('fetch', fetch)
    const review = openReview()

    await vi.waitFor(() => expect(review.state.value).toMatchObject({
      kind: 'completed',
      result,
    }))
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method: 'GET' }))
  })

  it('submits once and polls a running review through completion', async () => {
    vi.useFakeTimers()
    const progress = { completedChunks: 1, totalChunks: 2 }
    const result = { status: 'completed', head, findings: [], reviewedChunks: 2, reviewedChangedLines: 160, omittedFindings: 3 }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'idle', head }))
      .mockResolvedValueOnce(Response.json({ status: 'running', head }))
      .mockResolvedValueOnce(Response.json({ status: 'running', head, progress }))
      .mockResolvedValueOnce(Response.json(result))
    vi.stubGlobal('fetch', fetch)
    const review = openReview()

    await vi.waitFor(() => expect(review.state.value.kind).toBe('idle'))
    review.start()
    review.start()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenNthCalledWith(2, url, expect.objectContaining({ method: 'POST' }))
    expect(review.state.value.kind).toBe('running')
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch).toHaveBeenNthCalledWith(3, url, expect.objectContaining({ method: 'GET' }))
    expect(review.state.value).toMatchObject({ kind: 'running', progress })
    await vi.advanceTimersByTimeAsync(4000)
    expect(review.state.value).toMatchObject({ kind: 'completed', result })
  })

  it('ignores a late result for the old head and refuses stale submissions', async () => {
    const old = Promise.withResolvers<Response>()
    const fetch = vi.fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(Response.json({ status: 'failed', head: nextHead, error: 'Head updated' }, { status: 409 }))
    vi.stubGlobal('fetch', fetch)
    const review = openReview()

    review.source.value = { ...target, head: nextHead }
    await vi.waitFor(() => expect(review.state.value.kind).toBe('stale'))
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    old.resolve(Response.json({ status: 'completed', head, findings: [finding] }))
    await old.promise
    review.start()
    expect(review.state.value.kind).toBe('stale')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('uses the selected model for GET and POST and cancels the old view on a model switch', async () => {
    const old = Promise.withResolvers<Response>()
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'idle', head, model: 'local/first' }))
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(Response.json({ status: 'completed', head, model: 'cliproxy:local/second', findings: [] }))
    vi.stubGlobal('fetch', fetch)
    const review = openReview({ ...target, model: 'local/first' })

    await vi.waitFor(() => expect(review.state.value.kind).toBe('idle'))
    review.start()
    expect(fetch).toHaveBeenNthCalledWith(1, `${url}&model=local%2Ffirst`, expect.objectContaining({ method: 'GET' }))
    expect(fetch).toHaveBeenNthCalledWith(2, `${url}&model=local%2Ffirst`, expect.objectContaining({ method: 'POST' }))
    review.source.value = { ...target, model: 'cliproxy:local/second' }
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true)
    expect(fetch).toHaveBeenNthCalledWith(3, `${url}&model=cliproxy%3Alocal%2Fsecond`, expect.objectContaining({ method: 'GET' }))
    await vi.waitFor(() => expect(review.state.value).toMatchObject({ kind: 'completed', result: { model: 'cliproxy:local/second' } }))

    old.resolve(Response.json({ status: 'completed', head, model: 'local/first', findings: [finding] }))
    await old.promise
    expect(review.state.value).toMatchObject({ kind: 'completed', result: { model: 'cliproxy:local/second' } })
  })
})
