import type { DiffsPayload } from '@pulls.review/core/types'
import { createCacheRepositories } from '@pulls.review/core/cache'
import { serializeRef } from '@pulls.review/core/types'
import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { afterEach, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'
import { settings } from '../state/settings'
import { createDiffsStore } from '../stores/diffs-store'
import { createTeamLlmRunner } from './ai-runner'
import { useTeamReviewModels } from './review-models'

const head = 'a'.repeat(40)
const localModel = 'inkling-2-mini'
const proxyModel = 'cliproxy:gpt-6.2-sol'
const diff: DiffsPayload = {
  ref: { kind: 'github-pr', owner: 'example-team', repo: 'product-platform', number: '1234' },
  title: 'Private PR',
  head: { sha: head, ref: 'feature' },
  files: [],
}

function completed(model: string) {
  return Response.json({
    state: 'completed',
    result: {
      source: 'llm',
      generatedAt: '2026-12-01T00:00:00.000Z',
      groups: [],
      schemaVersion: 1,
      model,
      locale: settings.value.locale,
      overallSummary: `Summary from ${model}`,
    },
    transcript: [],
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('loads only same-origin jobs, starts analysis by click, and restores the selected model', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ defaultModel: localModel, models: [{ id: localModel }, { id: proxyModel, source: 'cliproxy' }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ state: 'running' }, { status: 202 }))
    .mockResolvedValueOnce(completed(localModel))
    .mockResolvedValueOnce(completed(proxyModel))
  vi.stubGlobal('fetch', fetch)
  const { load, selectedModel } = useTeamReviewModels()
  await load(true)
  selectedModel.value = localModel
  const locale = settings.value.locale
  const path = `/api/ai/analysis/example-team/product-platform/1234?head=${head}`
  const url = `${path}&model=${localModel}&locale=${locale}`
  const cache = createCacheRepositories(createStorage({ driver: memoryDriver() }))
  const scope = effectScope()
  const store = scope.run(() => createDiffsStore({
    key: async () => serializeRef(diff.ref),
    fetch: async () => diff,
  }, { cache, llm: createTeamLlmRunner() }))!

  try {
    await store.load()
    await vi.waitFor(() => expect(fetch).toHaveBeenNthCalledWith(2, url, expect.objectContaining({ method: 'GET' })))
    expect(store.llm?.error).toBeUndefined()
    expect(store.llm?.chat).toBeUndefined()
    expect(store.shared).toBeUndefined()

    vi.useFakeTimers()
    const run = store.llm!.reanalyze()
    await vi.waitFor(() => expect(fetch).toHaveBeenNthCalledWith(3, url, expect.objectContaining({ method: 'POST' })))
    expect(store.llm?.isAnalyzing).toBe(true)
    expect(fetch.mock.calls[2]?.[1]?.body).toBeUndefined()
    await vi.advanceTimersByTimeAsync(4000)
    await run
    expect(store.grouped?.overallSummary).toBe(`Summary from ${localModel}`)
    expect((await cache.diffs.get(serializeRef(diff.ref)))?.analyzedBy.llm).toBeUndefined()

    selectedModel.value = proxyModel
    await nextTick()
    await vi.waitFor(() => expect(store.grouped?.overallSummary).toBe(`Summary from ${proxyModel}`))
    expect(fetch).toHaveBeenNthCalledWith(5, `${path}&model=${encodeURIComponent(proxyModel)}&locale=${locale}`, expect.objectContaining({ method: 'GET' }))
    expect(fetch.mock.calls.every(([request, init]) => typeof request === 'string' && request.startsWith('/api/ai/') && init?.credentials === 'same-origin')).toBe(true)
  }
  finally {
    scope.stop()
    selectedModel.value = localModel
  }
})
