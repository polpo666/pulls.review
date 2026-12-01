const MODEL_SERVICE = 'https://models.example.com/v1'
const CLIPROXY_SERVICE = 'https://model-proxy.example.com/v1'
const CLIPROXY_PREFIX = 'cliproxy:'
const CATALOG_UNAVAILABLE_MESSAGE = '暂时无法获取模型列表，请重试。'
export const DEFAULT_REVIEW_MODEL = 'inkling-2-mini'
const MODEL_CATALOG_TTL_MS = 15_000
const MAX_CATALOG_BYTES = 64 * 1024
const MAX_MODELS = 200

class ModelCatalogError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function isRawModelId(value) {
  return typeof value === 'string' && value.length <= 128
    && /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*(?::[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/.test(value)
}

export function isReviewModelId(value) {
  return typeof value === 'string'
    && isRawModelId(value.startsWith(CLIPROXY_PREFIX) ? value.slice(CLIPROXY_PREFIX.length) : value)
}

export async function readJSONBody(response, maximumBytes, overflowError) {
  const reader = response.body.getReader()
  const pieces = []
  let bytes = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done)
      return JSON.parse(Buffer.concat(pieces).toString('utf8'))
    bytes += value.byteLength
    if (bytes > maximumBytes) {
      await reader.cancel()
      throw overflowError
    }
    pieces.push(value)
  }
}

export function authorization(config) {
  return config.apiKey ? { Authorization: 'Bearer ' + config.apiKey } : {}
}

async function loadModels(httpFetch, source, config) {
  try {
    const response = await httpFetch(config.url + '/models', {
      headers: { Accept: 'application/json', ...authorization(config) },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new Error(CATALOG_UNAVAILABLE_MESSAGE)
    }
    const { data } = await readJSONBody(response, MAX_CATALOG_BYTES, new Error(CATALOG_UNAVAILABLE_MESSAGE))
    if (!Array.isArray(data) || data.length > MAX_MODELS)
      throw new Error(CATALOG_UNAVAILABLE_MESSAGE)

    const ids = new Set(data.map(item => item?.id).filter(isRawModelId))
    if (source === 'cliproxy') {
      return [...ids]
        .filter(id => !/^gpt-image(?:-|$)/i.test(id.split('/').at(-1)))
        .map(id => ({ id: CLIPROXY_PREFIX + id, source }))
    }
    return [...ids].filter(id => !id.startsWith(CLIPROXY_PREFIX)).map(id => ({ id, source }))
  }
  catch {
    throw new ModelCatalogError(502, CATALOG_UNAVAILABLE_MESSAGE)
  }
}

export function createModelCatalog({ httpFetch = fetch, now = Date.now, cliproxyApiKey }) {
  const sources = new Map([['lm', { url: MODEL_SERVICE }]])
  if (typeof cliproxyApiKey === 'string' && cliproxyApiKey.trim())
    sources.set('cliproxy', { url: CLIPROXY_SERVICE, apiKey: cliproxyApiKey.trim() })
  const catalogs = new Map()

  async function getSourceModels(source) {
    const config = sources.get(source)
    if (!config)
      return []
    if (!catalogs.has(source))
      catalogs.set(source, { expires: 0 })
    const catalog = catalogs.get(source)
    if (catalog.models && now() < catalog.expires)
      return catalog.models
    if (!catalog.request) {
      catalog.request = loadModels(httpFetch, source, config).then((models) => {
        catalog.models = models
        catalog.expires = now() + MODEL_CATALOG_TTL_MS
        return models
      }).finally(() => { catalog.request = undefined })
    }
    return catalog.request
  }

  async function getModels() {
    const discovered = await Promise.allSettled([...sources.keys()].map(getSourceModels))
    const available = discovered.filter(result => result.status === 'fulfilled')
    if (!available.length)
      throw new ModelCatalogError(502, CATALOG_UNAVAILABLE_MESSAGE)
    return { models: available.flatMap(result => result.value), defaultModel: DEFAULT_REVIEW_MODEL }
  }

  async function select(id) {
    const isProxy = id.startsWith(CLIPROXY_PREFIX)
    const source = isProxy ? 'cliproxy' : 'lm'
    const models = await getSourceModels(source)
    if (!models.some(model => model.id === id))
      throw new ModelCatalogError(422, '所选模型目前无法用于本地审查。')
    return {
      source,
      rawModel: isProxy ? id.slice(CLIPROXY_PREFIX.length) : id,
      config: sources.get(source),
    }
  }

  return { getModels, select }
}
