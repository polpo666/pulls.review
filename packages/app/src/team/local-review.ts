import type { MaybeRefOrGetter } from 'vue'
import * as v from 'valibot'
import { shallowRef, toValue, watch } from 'vue'
import { teamLoginUrl } from './session'

const FindingSchema = v.object({
  file: v.pipe(v.string(), v.nonEmpty()),
  line: v.pipe(v.number(), v.integer(), v.minValue(1)),
  side: v.optional(v.picklist(['old', 'new'])),
  severity: v.picklist(['critical', 'high', 'medium', 'low']),
  title: v.pipe(v.string(), v.nonEmpty()),
  evidence: v.string(),
})

const CountSchema = v.pipe(v.number(), v.integer(), v.minValue(0))
const ProgressSchema = v.object({
  completedChunks: CountSchema,
  totalChunks: v.pipe(CountSchema, v.minValue(1)),
})
const ResultTarget = { head: v.string(), model: v.optional(v.string()) }
const ResponseSchema = v.variant('status', [
  v.object({ status: v.literal('idle'), ...ResultTarget }),
  v.object({ status: v.literal('running'), ...ResultTarget, progress: v.optional(ProgressSchema) }),
  v.object({ status: v.literal('failed'), ...ResultTarget, error: v.optional(v.string()) }),
  v.object({
    status: v.literal('completed'),
    ...ResultTarget,
    findings: v.array(FindingSchema),
    reviewedFiles: v.optional(CountSchema),
    skippedFiles: v.optional(CountSchema),
    discardedFindings: v.optional(CountSchema),
    reviewedChunks: v.optional(CountSchema),
    reviewedChangedLines: v.optional(CountSchema),
    omittedFindings: v.optional(CountSchema),
  }),
])

export interface LocalReviewTarget {
  owner: string
  repository: string
  number: string
  head: string
  model?: string
}

type Status = v.InferOutput<typeof ResponseSchema>
type LocalReviewState
  = | { kind: 'loading' | 'idle' | 'stale' | 'signed-out' | 'unavailable' | 'model-unavailable' }
    | { kind: 'running', progress?: v.InferOutput<typeof ProgressSchema> }
    | { kind: 'completed', result: Extract<Status, { status: 'completed' }> }
    | { kind: 'failed', retry: 'read' | 'start', detail?: string, busy?: boolean }

interface ReviewRequest {
  head: string
  model?: string
  url: string
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
}

const POLL_MS = 4000

function reviewUrl({ owner, repository, number, head, model }: LocalReviewTarget) {
  const path = [owner, repository, number].map(encodeURIComponent).join('/')
  const params = new URLSearchParams({ head })
  if (model)
    params.set('model', model)
  return `/api/local-review/${path}?${params}`
}

export function useLocalReview(target: MaybeRefOrGetter<LocalReviewTarget | undefined>) {
  const state = shallowRef<LocalReviewState>({ kind: 'loading' })
  let active: ReviewRequest | undefined

  function applyStatus(current: ReviewRequest, result: Status) {
    if (current.model && result.model && current.model !== result.model) {
      state.value = { kind: 'failed', retry: 'read' }
      return
    }
    switch (result.status) {
      case 'idle':
        state.value = { kind: 'idle' }
        break
      case 'running':
        state.value = { kind: 'running', progress: result.progress }
        current.timer = setTimeout(() => void request(current, 'GET'), POLL_MS)
        break
      case 'completed':
        state.value = { kind: 'completed', result }
        break
      case 'failed':
        state.value = { kind: 'failed', retry: 'start', detail: result.error }
        break
    }
  }

  async function request(current: ReviewRequest, method: 'GET' | 'POST') {
    const { signal } = current.controller
    try {
      const response = await fetch(current.url, { method, signal, cache: 'no-store', redirect: 'error' })
      if (signal.aborted)
        return
      switch (response.status) {
        case 401:
          state.value = { kind: 'signed-out' }
          window.location.assign(teamLoginUrl())
          return
        case 409:
          state.value = { kind: 'stale' }
          return
        case 403:
        case 404:
          state.value = { kind: 'unavailable' }
          return
        case 422:
          state.value = { kind: 'model-unavailable' }
          return
      }

      const parsed = v.safeParse(ResponseSchema, await response.json().catch(() => undefined))
      if (signal.aborted)
        return
      if (parsed.success && parsed.output.head !== current.head) {
        state.value = { kind: 'stale' }
        return
      }
      if (!response.ok || !parsed.success) {
        state.value = {
          kind: 'failed',
          retry: method === 'POST' ? 'start' : 'read',
          detail: parsed.success && parsed.output.status === 'failed' ? parsed.output.error : undefined,
          busy: response.status === 429,
        }
        return
      }

      applyStatus(current, parsed.output)
    }
    catch {
      if (!signal.aborted)
        state.value = { kind: 'failed', retry: 'read' }
    }
  }

  watch(() => {
    const value = toValue(target)
    return value ? reviewUrl(value) : undefined
  }, (url, _, onCleanup) => {
    const value = toValue(target)
    state.value = { kind: 'loading' }
    if (!url || !value)
      return
    const current: ReviewRequest = { head: value.head, model: value.model, url, controller: new AbortController() }
    active = current
    onCleanup(() => {
      current.controller.abort()
      clearTimeout(current.timer)
      active = undefined
    })
    void request(current, 'GET')
  }, { immediate: true, flush: 'sync' })

  function start() {
    const current = state.value
    if (!active || (current.kind !== 'idle' && !(current.kind === 'failed' && current.retry === 'start')))
      return
    state.value = { kind: 'running' }
    void request(active, 'POST')
  }

  function retry() {
    if (!active || state.value.kind !== 'failed')
      return
    if (state.value.retry === 'start') {
      start()
      return
    }
    reload()
  }

  function reload() {
    if (active && state.value.kind !== 'loading' && state.value.kind !== 'running') {
      state.value = { kind: 'loading' }
      void request(active, 'GET')
    }
  }

  return { state, start, retry, reload }
}
