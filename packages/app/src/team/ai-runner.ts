import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { DiffsPayload } from '@pulls.review/core/types'
import type { LlmAnalyzeRun, LlmRestoreOptions, LlmRunner } from '../analyze/llm-runner'
import { GroupedResultSchema } from '@pulls.review/core/types'
import * as v from 'valibot'
import { settings } from '../state/settings'
import { isTeamRepository, TEAM_OWNER } from './repository'
import { useTeamReviewModels } from './review-models'

const POLL_INTERVAL_MS = 4000
const JobSchema = v.variant('state', [
  v.object({ state: v.literal('running') }),
  v.object({ state: v.literal('completed'), result: GroupedResultSchema, transcript: v.array(v.looseObject({ role: v.string() })) }),
  v.object({ state: v.literal('failed'), error: v.optional(v.string()) }),
])
const ErrorSchema = v.object({ error: v.optional(v.string()), message: v.optional(v.string()) })

function teamMessage(zh: string, en: string) {
  return settings.value.locale.startsWith('zh') ? zh : en
}

function analysisUnavailable() {
  return teamMessage('暂时无法读取 AI 分析。', 'AI analysis is temporarily unavailable.')
}

interface JobRequest {
  url: string
  method: 'GET' | 'POST'
  signal: AbortSignal
  allowIdle?: boolean
  onUnauthorized?: () => void
}

async function requestJob({ url, method, signal, onUnauthorized, allowIdle = false }: JobRequest) {
  signal.throwIfAborted()
  const response = await fetch(url, {
    method,
    signal,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
  })
  signal.throwIfAborted()
  if (response.status === 404 && allowIdle)
    return
  if (response.status === 401) {
    onUnauthorized?.()
    throw new Error(analysisUnavailable())
  }
  if (response.status === 409)
    throw new Error(teamMessage('PR 已更新，请刷新后重新分析。', 'This pull request has changed. Refresh before analyzing again.'))

  const payload: unknown = await response.json().catch(() => undefined)
  signal.throwIfAborted()
  const job = v.safeParse(JobSchema, payload)
  if (response.ok && job.success && job.output.state !== 'failed')
    return job.output
  const failure = v.safeParse(ErrorSchema, payload)
  const detail = failure.success ? failure.output.error ?? failure.output.message : undefined
  throw new Error(detail || analysisUnavailable())
}

function waitForPoll(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, POLL_INTERVAL_MS)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

export function createTeamLlmRunner(onUnauthorized?: () => void): LlmRunner {
  const { selectedModel } = useTeamReviewModels()

  async function follow(diff: DiffsPayload, options: LlmRestoreOptions, method: 'GET' | 'POST'): Promise<LlmAnalyzeRun | undefined> {
    const { ref, head } = diff
    const model = selectedModel.value
    const { locale } = settings.value
    if (!model || !head || ref.kind !== 'github-pr' || ref.owner !== TEAM_OWNER || !isTeamRepository(ref.repo))
      throw new Error(teamMessage('无法为此 PR 启动团队 AI 分析。', 'Team AI analysis is unavailable for this pull request.'))

    const path = [ref.owner, ref.repo, ref.number].map(encodeURIComponent).join('/')
    const query = new URLSearchParams({ head: head.sha, model, locale })
    const url = `/api/ai/analysis/${path}?${query}`
    const signal = options.signal ?? new AbortController().signal
    let job = await requestJob({ url, method, signal, onUnauthorized, allowIdle: method === 'GET' })
    while (job?.state === 'running') {
      options.onPending?.()
      await waitForPoll(signal)
      job = await requestJob({ url, method: 'GET', signal, onUnauthorized })
    }
    if (!job)
      return
    const { result, transcript } = job
    if (result.source !== 'llm' || result.locale !== locale)
      throw new Error(analysisUnavailable())
    // The team server runs the native analysis and returns its pi messages over the wire.
    return { result, transcript: transcript as AgentMessage[] }
  }

  return {
    isSetup: () => !!selectedModel.value,
    canAbort: false,
    async analyze(diff, options) {
      const result = await follow(diff, options, 'POST')
      if (!result)
        throw new Error(teamMessage('AI 分析没有返回结果。', 'AI analysis did not return a result.'))
      return result
    },
    restore: {
      selection: () => selectedModel.value ? JSON.stringify([selectedModel.value, settings.value.locale]) : undefined,
      analyze: (diff, options) => follow(diff, options, 'GET'),
    },
  }
}
