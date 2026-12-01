<script setup lang="ts">
import type { LocalReviewTarget } from './local-review'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import OverlayModal from '@antfu/design/components/Overlay/OverlayModal.vue'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { openSettings } from '../state/settingsModal'
import { useLocalReview } from './local-review'
import { reviewModelLabel, useTeamReviewModels } from './review-models'
import { teamLoginUrl } from './session'

const props = defineProps<LocalReviewTarget>()
defineEmits<{ refresh: [] }>()

const { locale } = useI18n()
const isChinese = computed(() => locale.value.startsWith('zh'))
const label = computed(() => isChinese.value ? '本地审查' : 'Local review')
const open = ref(false)
const {
  state: modelCatalog,
  selectedModel,
  requestedModel,
  validatingPreference,
  load: loadModels,
} = useTeamReviewModels()

onMounted(() => loadModels())

const canRead = computed(() => modelCatalog.value.kind !== 'signed-out' && !validatingPreference.value)
const canRun = computed(() => modelCatalog.value.kind === 'ready' && !!selectedModel.value)
const { state, start, retry, reload } = useLocalReview(() => canRead.value
  ? {
      owner: props.owner,
      repository: props.repository,
      number: props.number,
      head: props.head,
      model: requestedModel.value,
    }
  : undefined)

const model = computed(() => {
  const id = state.value.kind === 'completed' ? state.value.result.model ?? selectedModel.value : selectedModel.value
  return id ? reviewModelLabel(id) : ''
})
const signedOut = computed(() => state.value.kind === 'signed-out' || modelCatalog.value.kind === 'signed-out')
const needsModel = computed(() => state.value.kind === 'model-unavailable'
  || ((state.value.kind === 'idle' || state.value.kind === 'failed') && !canRun.value))
const needsSelection = computed(() => modelCatalog.value.kind === 'ready' && !selectedModel.value)

function chooseModel() {
  open.value = false
  openSettings('ai')
}

function startReview() {
  if (canRun.value)
    start()
}

function retryReview() {
  if (canRun.value)
    retry()
}

async function refreshModels() {
  await loadModels(true)
  if (canRun.value && state.value.kind === 'model-unavailable')
    reload()
}

const busy = computed(() => state.value.kind === 'loading' || state.value.kind === 'running')
const icon = computed(() => {
  if (busy.value)
    return 'i-ph:spinner-duotone animate-spin'
  if (state.value.kind === 'completed')
    return 'i-ph:check-circle-duotone'
  if (state.value.kind === 'failed' || state.value.kind === 'stale')
    return 'i-ph:warning-circle-duotone'
  return 'i-ph:magnifying-glass-duotone'
})
const severityLabels = computed(() => isChinese.value
  ? { critical: '严重', high: '高', medium: '中', low: '低' }
  : { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' })
</script>

<template>
  <OverlayModal v-model:open="open" :title="label" :description="[head.slice(0, 7), model].filter(Boolean).join(' · ')">
    <template #trigger>
      <ActionButton
        size="sm"
        class="shrink-0 text-xs"
        :variant="state.kind === 'idle' ? 'primary' : 'action'"
        :icon="icon"
        :disabled="state.kind === 'loading' && !signedOut"
        :aria-busy="busy"
        @click="state.kind === 'idle' && startReview()"
      >
        {{ label }}
      </ActionButton>
    </template>

    <div class="flex flex-col gap-3 text-sm">
      <p v-if="signedOut" class="m-0" role="status">
        {{ isChinese ? '登录已过期，请重新登录。' : 'Your session has expired. Sign in again.' }}
      </p>
      <p v-else-if="busy" class="m-0 flex items-center gap-2" role="status">
        <span class="i-ph:spinner-duotone animate-spin" aria-hidden="true" />
        <template v-if="state.kind === 'loading'">
          {{ $t('common.loading') }}
        </template>
        <template v-else-if="state.kind === 'running' && state.progress">
          {{ isChinese
            ? `已完成 ${state.progress.completedChunks} / ${state.progress.totalChunks} 批审查`
            : `Reviewed ${state.progress.completedChunks} of ${state.progress.totalChunks} chunks` }}
        </template>
        <template v-else>
          {{ isChinese ? '正在审查，结果会自动显示。' : 'Review in progress. Results will appear here.' }}
        </template>
      </p>
      <p v-else-if="state.kind === 'idle'" class="m-0">
        {{ isChinese ? '这个提交尚未进行本地审查。' : 'This commit has not been reviewed locally.' }}
      </p>
      <template v-else-if="state.kind === 'completed'">
        <p class="m-0" role="status">
          {{ isChinese ? `发现 ${state.result.findings.length} 项问题` : `Findings: ${state.result.findings.length}` }}
          <span v-if="state.result.reviewedFiles !== undefined" class="op-fade">
            · {{ isChinese ? `已审查 ${state.result.reviewedFiles} 个文件` : `Files reviewed: ${state.result.reviewedFiles}` }}
          </span>
          <span v-if="state.result.reviewedChunks !== undefined" class="op-fade">
            · {{ isChinese ? `共 ${state.result.reviewedChunks} 批` : `${state.result.reviewedChunks} chunks` }}
          </span>
          <span v-if="state.result.reviewedChangedLines !== undefined" class="op-fade">
            · {{ isChinese ? `已审查 ${state.result.reviewedChangedLines} 行变更` : `${state.result.reviewedChangedLines} changed lines reviewed` }}
          </span>
        </p>
        <p v-if="state.result.skippedFiles || state.result.discardedFindings || state.result.omittedFindings" class="m-0 flex flex-wrap gap-x-3 text-xs op-fade">
          <span v-if="state.result.skippedFiles">
            {{ isChinese ? `跳过 ${state.result.skippedFiles} 个无文本差异文件` : `Files without textual changes skipped: ${state.result.skippedFiles}` }}
          </span>
          <span v-if="state.result.discardedFindings">
            {{ isChinese ? `过滤 ${state.result.discardedFindings} 项无法定位的问题` : `Unverified findings filtered: ${state.result.discardedFindings}` }}
          </span>
          <span v-if="state.result.omittedFindings">
            {{ isChinese ? `因展示上限省略 ${state.result.omittedFindings} 项问题` : `${state.result.omittedFindings} findings omitted due to the display limit` }}
          </span>
        </p>
        <ol v-if="state.result.findings.length" class="m-0 flex flex-col gap-3 p-0">
          <li v-for="(finding, index) in state.result.findings" :key="index" class="list-none border border-base rounded p-3">
            <div class="mb-1 flex flex-wrap items-baseline gap-2 break-all">
              <span class="font-medium" :class="{ 'color-red-500': finding.severity === 'critical' || finding.severity === 'high' }">
                {{ severityLabels[finding.severity] }}
              </span>
              <code class="text-xs op-fade">{{ finding.file }}:{{ finding.line }}</code>
              <span v-if="finding.side === 'old'" class="text-xs op-fade">
                {{ isChinese ? '删除行' : 'Deleted line' }}
              </span>
            </div>
            <h3 class="m-0 break-words font-semibold">
              {{ finding.title }}
            </h3>
            <p class="mb-0 mt-1 whitespace-pre-wrap break-words op-fade">
              {{ finding.evidence }}
            </p>
          </li>
        </ol>
      </template>
      <p v-else-if="state.kind === 'stale'" class="m-0" role="status">
        {{ isChinese ? 'PR 已更新。刷新后可审查最新提交。' : 'This PR has changed. Refresh to review the latest commit.' }}
      </p>
      <p v-else-if="state.kind === 'unavailable'" class="m-0" role="status">
        {{ isChinese ? '此 PR 的本地审查不可用。' : 'Local review is unavailable for this PR.' }}
      </p>
      <p v-else-if="state.kind === 'model-unavailable'" class="m-0" role="status">
        {{ isChinese ? '所选模型当前不可用。' : 'The selected model is currently unavailable.' }}
      </p>
      <div v-else-if="state.kind === 'failed'" role="alert">
        <p class="m-0">
          {{ state.busy
            ? (isChinese ? '本地模型正忙，请稍后重试。' : 'The local model is busy. Try again shortly.')
            : (isChinese ? '本地审查失败。' : 'Local review failed.') }}
        </p>
        <p v-if="state.detail" class="mb-0 mt-1 whitespace-pre-wrap break-words op-fade">
          {{ state.detail }}
        </p>
      </div>
      <div v-if="signedOut || needsModel || state.kind === 'idle' || state.kind === 'failed' || state.kind === 'stale'" class="flex items-center justify-end gap-2">
        <ActionButton v-if="signedOut" size="sm" :href="teamLoginUrl()">
          {{ isChinese ? '使用 GitHub 登录' : 'Sign in with GitHub' }}
        </ActionButton>
        <template v-else-if="needsModel">
          <span class="op-fade" role="status">
            <template v-if="needsSelection">
              {{ isChinese ? '默认本地模型不可用。请先选择模型。' : 'The default local model is unavailable. Select a model first.' }}
            </template>
            <template v-else>
              {{ modelCatalog.kind === 'loading'
                ? $t('settings.models.loading')
                : (isChinese ? '启动审查前需要确认可用模型。' : 'Check which models are available before starting a review.') }}
            </template>
          </span>
          <ActionButton v-if="needsSelection" size="sm" @click="chooseModel">
            {{ isChinese ? '选择模型' : 'Select a model' }}
          </ActionButton>
          <ActionButton v-else size="sm" :disabled="modelCatalog.kind === 'loading'" @click="refreshModels">
            {{ $t('common.retry') }}
          </ActionButton>
        </template>
        <ActionButton v-else-if="state.kind === 'idle'" size="sm" variant="primary" @click="startReview">
          {{ label }}
        </ActionButton>
        <ActionButton v-else-if="state.kind === 'failed'" size="sm" @click="retryReview">
          {{ $t('common.retry') }}
        </ActionButton>
        <ActionButton v-else-if="state.kind === 'stale'" size="sm" @click="$emit('refresh')">
          {{ $t('common.refresh') }}
        </ActionButton>
      </div>
    </div>
  </OverlayModal>
</template>
