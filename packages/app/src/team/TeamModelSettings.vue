<script setup lang="ts">
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import FormField from '@antfu/design/components/Form/FormField.vue'
import { computed, inject, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import ModelPicker from '../components/settings/ModelPicker.vue'
import { useTeamReviewModels } from './review-models'
import { teamAccessModeKey, teamLoginUrl } from './session'

const { locale } = useI18n()
const accessMode = inject(teamAccessModeKey, undefined)
const isChinese = computed(() => locale.value.startsWith('zh'))
const { state, selectedModel, options, load } = useTeamReviewModels()

onMounted(() => load())
</script>

<template>
  <div>
    <h3 class="m-0 flex items-center gap-1 text-sm color-base font-medium">
      <span class="i-ph:sparkle-duotone text-lg" aria-hidden="true" />
      {{ isChinese ? '团队 AI 分析模型' : 'Team AI analysis models' }}
    </h3>
    <p class="mb-0 mt-1 text-sm color-faint">
      {{ isChinese ? '默认使用本地模型。选择 CLIProxy 后，分析输入会经 CLIProxy 发往它配置的上游。' : 'Analysis uses a local model by default. Selecting CLIProxy sends analysis input through CLIProxy to its configured upstream.' }}
    </p>
  </div>
  <FormField :label="$t('settings.llm.model')">
    <template v-if="state.kind === 'ready' || state.kind === 'loading'">
      <ModelPicker
        v-model="selectedModel"
        :models="options"
        :loading="state.kind === 'loading'"
        :placeholder="isChinese ? '选择模型' : 'Select a model'"
        catalog-only
      />
      <p v-if="state.kind === 'ready' && !selectedModel" class="mb-0 mt-2 text-sm color-faint" role="status">
        {{ isChinese ? '默认本地模型暂不可用。请选择可用的模型。' : 'The default local model is currently unavailable. Select an available model.' }}
      </p>
    </template>
    <div v-else class="flex items-center gap-2 text-sm" role="status">
      <template v-if="state.kind === 'signed-out' && accessMode !== 'lan'">
        <span>{{ isChinese ? '登录已过期。' : 'Your session has expired.' }}</span>
        <ActionButton size="sm" :href="teamLoginUrl()">
          {{ isChinese ? '使用 GitHub 登录' : 'Sign in with GitHub' }}
        </ActionButton>
      </template>
      <template v-else>
        <span>{{ isChinese ? '暂时无法加载模型列表。' : 'The model list is temporarily unavailable.' }}</span>
        <ActionButton size="sm" @click="load(true)">
          {{ $t('common.retry') }}
        </ActionButton>
      </template>
    </div>
  </FormField>
</template>
