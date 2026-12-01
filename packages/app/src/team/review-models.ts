import { useLocalStorage } from '@vueuse/core'
import * as v from 'valibot'
import { computed, shallowRef } from 'vue'

const ModelId = v.pipe(v.string(), v.nonEmpty())
const ModelSourceSchema = v.picklist(['lm', 'cliproxy'])
type ModelSource = v.InferOutput<typeof ModelSourceSchema>
const CatalogSchema = v.object({
  models: v.array(v.object({ id: ModelId, source: v.optional(ModelSourceSchema) })),
  defaultModel: ModelId,
})
type Catalog = v.InferOutput<typeof CatalogSchema>
type CatalogState
  = | { kind: 'loading' | 'unavailable' | 'signed-out' }
    | { kind: 'ready', catalog: Catalog }

const state = shallowRef<CatalogState>({ kind: 'loading' })
const preferredModel = useLocalStorage<string | null>('diffs:team-review-model', null, {
  writeDefaults: false,
  serializer: { read: value => value, write: value => value ?? '' },
})

const PROXY_PREFIX = 'cliproxy:'

function isProxyModel(id: string, source?: ModelSource) {
  return source === 'cliproxy' || id.startsWith(PROXY_PREFIX)
}

export function reviewModelLabel(id: string, source?: ModelSource) {
  return isProxyModel(id, source) ? `${id.replace(/^cliproxy:/, '')} · CLIProxy` : id
}

function hasModel(catalog: Catalog, id: string) {
  return catalog.models.some(model => model.id === id)
}

function availableDefault(catalog: Catalog) {
  return catalog.models.find(({ id, source }) => id === catalog.defaultModel && !isProxyModel(id, source))?.id ?? ''
}

const requestedModel = computed(() => {
  const current = state.value
  const preferred = preferredModel.value
  return current.kind === 'ready' && preferred && hasModel(current.catalog, preferred) ? preferred : undefined
})

const selectedModel = computed({
  get: () => {
    const current = state.value
    return current.kind === 'ready' ? requestedModel.value ?? availableDefault(current.catalog) : ''
  },
  set: (id: string) => {
    const current = state.value
    if (current.kind === 'ready' && hasModel(current.catalog, id))
      preferredModel.value = id === availableDefault(current.catalog) ? null : id
  },
})

const validatingPreference = computed(() => state.value.kind === 'loading' && !!preferredModel.value)
const options = computed(() => state.value.kind === 'ready'
  ? [...new Map(state.value.catalog.models.map(({ id, source }) => [id, { id, name: reviewModelLabel(id, source) }])).values()]
  : [])

function prunePreference(catalog: Catalog) {
  const preferred = preferredModel.value
  if (!preferred || hasModel(catalog, preferred))
    return
  // A partial catalogue can mean the preferred provider is temporarily down.
  if (catalog.models.some(({ id, source }) => isProxyModel(id, source) === isProxyModel(preferred)))
    preferredModel.value = null
}

let pending: Promise<void> | undefined
async function fetchCatalog() {
  state.value = { kind: 'loading' }
  try {
    const response = await fetch('/api/local-review/models', { cache: 'no-store', redirect: 'error' })
    if (response.status === 401) {
      state.value = { kind: 'signed-out' }
      return
    }
    if (!response.ok) {
      state.value = { kind: 'unavailable' }
      return
    }

    const catalog = v.parse(CatalogSchema, await response.json())
    if (!catalog.models.length) {
      state.value = { kind: 'unavailable' }
      return
    }
    prunePreference(catalog)
    state.value = { kind: 'ready', catalog }
  }
  catch {
    state.value = { kind: 'unavailable' }
  }
}

function load(force = false) {
  if (!force && state.value.kind === 'ready')
    return
  pending ??= fetchCatalog().finally(() => {
    pending = undefined
  })
  return pending
}

export function useTeamReviewModels() {
  return { state, selectedModel, requestedModel, validatingPreference, options, load }
}
