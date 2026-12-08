import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { CacheRepositories, LlmSession } from '@pulls.review/core/cache'
import type { DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { Ref } from 'vue'
import type { LlmRestoreOptions, LlmRunner } from '../analyze/llm-runner'
import type { DiffsStoreLlm, LlmProgress } from './types'
import { computed, reactive, ref, shallowRef } from 'vue'
import { useLlmChat } from '../composables/useLlmChat'
import { describeProgress, localizeError } from '../i18n/core-messages'

export interface LlmStoreOptions {
  cache: CacheRepositories
  /** Where the model runs (the browser, or the `pulls.review` server's local agent). */
  runner: LlmRunner
  diff: Ref<DiffsPayload | undefined>
  /** The analysis transcript the chat continues from; `createDiffsStore` owns it because it is loaded from and reset with the PR cache entry. */
  session: Ref<LlmSession | undefined>
  /** PR cache key of the loaded diff; unset until the diff loads. */
  getCacheKey: () => string | undefined
  /** Publishes a fresh AI result as `analyzedBy.llm`. */
  setResult: (result: GroupedResult) => void
  /** Switches the view onto the `llm` grouping once a run has finished. */
  showLlmResult: () => Promise<void>
}

/**
 * The LLM sub-store behind `DiffsStore.llm` - analysis runs, their progress/error, and
 * follow-up chat. Only ever loaded by `createDiffsStore` via `import()` behind
 * `import.meta.env.PR_LLM`, so a build with the flag off ships none of it.
 */
export function createLlmStore(opts: LlmStoreOptions): DiffsStoreLlm & { restore: (enabled: boolean) => Promise<void> } {
  const isAnalyzing = ref(false)
  const progress = ref<LlmProgress>()
  const transcript = shallowRef<AgentMessage[]>([])
  const error = ref<Error>()
  const isSetup = computed(() => opts.runner.isSetup())
  let abortController: AbortController | undefined

  async function setSession(session: LlmSession) {
    opts.session.value = session
    const key = opts.getCacheKey()
    if (key)
      await opts.cache.diffs.setLlmSession(key, session)
  }

  async function setResult(result: GroupedResult) {
    opts.setResult(result)
    const key = opts.getCacheKey()
    if (key && !opts.runner.restore)
      await opts.cache.diffs.setAnalyzedResult(key, 'llm', result, opts.diff.value?.head?.sha)
  }

  const { runner } = opts
  const chat = runner.chat
    ? useLlmChat({
        runner: { chat: runner.chat },
        diff: opts.diff,
        session: opts.session,
        onSessionChange: setSession,
        onGroupingUpdate: setResult,
      })
    : undefined

  async function run(kind: 'restore' | 'start') {
    const currentDiff = opts.diff.value
    const analyze = kind === 'start' ? runner.analyze : runner.restore?.analyze
    if (!currentDiff || !analyze)
      return
    abort()
    error.value = undefined
    transcript.value = []
    isAnalyzing.value = kind === 'start'
    const controller = new AbortController()
    abortController = controller
    try {
      const options: LlmRestoreOptions = {
        onPending: () => {
          if (!controller.signal.aborted)
            isAnalyzing.value = true
        },
        onProgress: (next) => {
          if (controller.signal.aborted)
            return
          isAnalyzing.value = true
          progress.value = { step: next.step, message: describeProgress(next) }
        },
        onTranscript: (next) => {
          if (!controller.signal.aborted)
            transcript.value = next
        },
        signal: controller.signal,
      }
      const completed = await analyze(currentDiff, options)
      if (!completed || controller.signal.aborted)
        return
      const { result, transcript: messages, agent } = completed
      await setResult(result)
      if (controller.signal.aborted)
        return
      if (chat)
        await setSession({ messages, chatStartIndex: messages.length, agent })
    }
    catch (err) {
      if (!controller.signal.aborted)
        error.value = localizeError(err)
    }
    finally {
      if (abortController === controller) {
        abortController = undefined
        progress.value = undefined
        isAnalyzing.value = false
      }
      if (kind === 'start' && !controller.signal.aborted)
        await opts.showLlmResult()
    }
  }

  async function reanalyze() {
    if (!isAnalyzing.value)
      await run('start')
  }

  function restore(enabled: boolean) {
    if (enabled)
      return run('restore')
    abort()
    error.value = undefined
    return Promise.resolve()
  }

  function abort() {
    chat?.stop()
    abortController?.abort()
    abortController = undefined
    isAnalyzing.value = false
    progress.value = undefined
  }

  return reactive({
    isSetup,
    isAnalyzing,
    progress,
    transcript,
    error,
    reanalyze,
    restore,
    canAbort: runner.canAbort,
    chat: chat && reactive(chat),
    abort,
  }) as DiffsStoreLlm & { restore: typeof restore }
}
