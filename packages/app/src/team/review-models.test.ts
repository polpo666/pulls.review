import { afterEach, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { useTeamReviewModels } from './review-models'

afterEach(() => vi.unstubAllGlobals())

it('persists only advertised preferences and keeps them through catalogue outages', async () => {
  const catalog = { defaultModel: 'inkling-2-mini', models: [{ id: 'inkling-2-mini' }, { id: 'other-local-model' }] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(catalog))
    .mockResolvedValueOnce(Response.json({}, { status: 502 }))
    .mockResolvedValueOnce(Response.json({}, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ ...catalog, models: [{ id: catalog.defaultModel }] }))
  vi.stubGlobal('fetch', fetch)
  const { load, state, selectedModel, options } = useTeamReviewModels()
  const storageKey = 'diffs:team-review-model'

  await load(true)
  expect(options.value.map(({ id }) => id)).toEqual([catalog.defaultModel, 'other-local-model'])
  expect(selectedModel.value).toBe(catalog.defaultModel)

  selectedModel.value = 'unadvertised'
  await nextTick()
  expect(selectedModel.value).toBe(catalog.defaultModel)
  expect(localStorage.getItem(storageKey)).toBeNull()

  selectedModel.value = 'other-local-model'
  await nextTick()
  expect(selectedModel.value).toBe('other-local-model')
  expect(localStorage.getItem(storageKey)).toBe('other-local-model')

  await load(true)
  expect(state.value.kind).toBe('unavailable')
  expect(localStorage.getItem(storageKey)).toBe('other-local-model')
  await load(true)
  expect(state.value.kind).toBe('signed-out')
  expect(localStorage.getItem(storageKey)).toBe('other-local-model')

  await load(true)
  await nextTick()
  expect(selectedModel.value).toBe(catalog.defaultModel)
  expect(localStorage.getItem(storageKey)).toBeNull()
})

it('offers CLIProxy during a local outage without selecting it automatically', async () => {
  const defaultModel = 'inkling-2-mini'
  const proxy = { id: 'cliproxy:shared-model', source: 'cliproxy' }
  const local = { id: 'shared-model', source: 'lm' }
  const full = { defaultModel, models: [{ id: defaultModel, source: 'lm' }, local, proxy] }
  const partial = { defaultModel, models: [proxy] }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(full))
    .mockResolvedValueOnce(Response.json(partial))
    .mockResolvedValueOnce(Response.json(full))
  vi.stubGlobal('fetch', fetch)
  const { load, state, selectedModel, options } = useTeamReviewModels()

  await load(true)
  expect(selectedModel.value).toBe(defaultModel)
  expect(options.value).toContainEqual({ id: proxy.id, name: 'shared-model · CLIProxy' })
  selectedModel.value = local.id
  await nextTick()

  await load(true)
  expect(state.value.kind).toBe('ready')
  expect(selectedModel.value).toBe('')
  expect(localStorage.getItem('diffs:team-review-model')).toBe(local.id)
  expect(options.value).toEqual([{ id: proxy.id, name: 'shared-model · CLIProxy' }])

  selectedModel.value = proxy.id
  await nextTick()
  expect(selectedModel.value).toBe(proxy.id)
  expect(localStorage.getItem('diffs:team-review-model')).toBe(proxy.id)

  await load(true)
  expect(selectedModel.value).toBe(proxy.id)
  selectedModel.value = defaultModel
  await nextTick()
  expect(localStorage.getItem('diffs:team-review-model')).toBeNull()
})

it('uses an available local model until the configured default returns', async () => {
  const defaultModel = 'inkling-2-mini'
  const models = [{ id: 'cliproxy:remote-model', source: 'cliproxy' }, { id: 'replacement-local-model', source: 'lm' }]
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ defaultModel, models }))
    .mockResolvedValueOnce(Response.json({ defaultModel, models: [...models, { id: defaultModel, source: 'lm' }] })))

  const { load, selectedModel } = useTeamReviewModels()
  await load(true)
  expect(selectedModel.value).toBe('replacement-local-model')
  expect(localStorage.getItem('diffs:team-review-model')).toBeNull()

  await load(true)
  expect(selectedModel.value).toBe(defaultModel)
})
