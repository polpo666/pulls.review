<script setup lang="ts">
import type { LlmSettings } from '@pulls.review/core/analyze'
import { useGithubTokenMeta } from '../../composables/useGithubTokenMeta'
import { useLlmModels } from '../../composables/useLlmModels'
import { settings } from '../../state/settings'
import { settingsModalTab } from '../../state/settingsModal'
import AppModal from '../AppModal.vue'
import SettingsPanel from './SettingsPanel.vue'

defineProps<{
  open: boolean
  document?: Document | ShadowRoot
}>()

const emit = defineEmits<{
  'update:open': [open: boolean]
}>()

const isTeam = import.meta.env.PR_TEAM
const githubToken = isTeam ? undefined : useGithubTokenMeta()
const llmModels = isTeam ? undefined : useLlmModels()

function updateLlmSettings(value: LlmSettings) {
  if (!isTeam)
    settings.value = { ...settings.value, llm: value }
}
</script>

<template>
  <AppModal
    :title="$t('common.settings')"
    :open="open"
    padding="none"
    body-class="min-h-180"
    :document="document"
    @update:open="emit('update:open', $event ?? false)"
  >
    <SettingsPanel
      v-model:tab="settingsModalTab"
      :github-token-set="!isTeam && !!settings.githubToken"
      :github-token-meta="githubToken?.meta.value ?? null"
      :github-token-busy="githubToken?.busy.value"
      :github-token-error="githubToken?.error.value"
      :llm-settings="settings.llm"
      :models="llmModels?.models.value ?? null"
      :models-loading="llmModels?.loading.value"
      :models-error="llmModels?.error.value"
      @save-github-token="githubToken?.saveToken($event)"
      @update:llm-settings="updateLlmSettings"
    />
  </AppModal>
</template>
