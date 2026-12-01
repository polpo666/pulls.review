import type { Locale } from './locales'
import type { Credentials } from './types/source'
import { runLlmAnalysis } from './analyze/adapters/llm'
import { resolveModel } from './analyze/adapters/llm/model'
import { defaultLlmSettings } from './analyze/adapters/llm/settings'
import { isLocale } from './locales'
import { createGithubPullRequestSource } from './providers/github'

export { isLocale } from './locales'

interface NativeAnalysisOptions {
  owner: string
  repo: string
  number: string | number
  head: string
  locale: Locale
  modelId: string
  baseURL: string
  apiKey?: string
  githubRequest: NonNullable<Credentials['githubRequest']>
  signal?: AbortSignal
}

export async function runNativeAnalysis(options: NativeAnalysisOptions) {
  const { owner, repo, number, head, locale, modelId, baseURL, apiKey, githubRequest, signal } = options
  const endpoint = URL.parse(baseURL)
  if (!endpoint || (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:')
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !isLocale(locale)) {
    throw new Error('Invalid native analysis settings')
  }

  signal?.throwIfAborted()
  const source = createGithubPullRequestSource({ owner, repo, number: String(number) }, {
    githubToken: async () => undefined,
    githubRequest: (path, init) => githubRequest(path, { ...init, signal }),
  })
  const diff = await source.fetch()
  const expectedHead = head.toLowerCase()
  if (diff.head?.sha.toLowerCase() !== expectedHead || (await source.fingerprint()).toLowerCase() !== expectedHead) {
    throw Object.assign(new Error('PR head changed while loading native analysis'), { status: 409 })
  }

  signal?.throwIfAborted()
  const modelBase = endpoint.href.replace(/\/+$/, '')
  const resolved = resolveModel({
    ...defaultLlmSettings,
    provider: 'openai-compatible',
    openaiModel: modelId,
    openaiBaseUrl: modelBase,
    openaiApiKey: apiKey || 'local',
  })
  if (!resolved)
    throw new Error('Native analysis model is not configured')

  // llama.cpp accepts OpenAI-style streaming tools and uses the legacy output limit field.
  resolved.model.compat = { supportsStore: false, supportsUsageInStreaming: false, maxTokensField: 'max_tokens' }
  const modelEndpoint = `${modelBase}/chat/completions`
  return runLlmAnalysis(diff, resolved, locale, {
    signal,
    fetch: (input, init) => {
      if (String(input instanceof Request ? input.url : input) !== modelEndpoint)
        throw new Error('Unexpected native analysis model endpoint')
      return fetch(input, { ...init, redirect: 'error' })
    },
  })
}
