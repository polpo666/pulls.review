<script setup lang="ts">
import ActionIconButton from '@antfu/design/components/Action/ActionIconButton.vue'
import { inject } from 'vue'
import { useI18n } from 'vue-i18n'
import { openSettings, settingsModalOpen } from '../state/settingsModal'
import { teamAccessModeKey } from '../team/session'
import DarkToggle from './DarkToggle.vue'
import LanguageMenu from './LanguageMenu.vue'
import SettingsModal from './settings/SettingsModal.vue'

defineProps<{
  document?: Document | ShadowRoot
}>()

/**
 * The GitHub-embedded build hides the dark-mode toggle (embed styling already follows
 * GitHub's own theme, via `embed/dark.ts`'s scoped `isDark` - `DarkToggle` only ever
 * touches the global, page-wide one) and skips mounting its own `SettingsModal`, since
 * `EmbedApp.ce.vue` already mounts one at the embed's root.
 */
const isEmbedded = import.meta.env.PR_EMBED
const isTeam = import.meta.env.PR_TEAM
const accessMode = isTeam ? inject(teamAccessModeKey, undefined) : undefined
const { locale } = useI18n()
</script>

<template>
  <div class="flex shrink-0 items-center gap-1">
    <slot />
    <LanguageMenu v-if="!isTeam" />
    <ActionIconButton icon="i-ph:gear-duotone" :label="$t('common.settings')" :tooltip="$t('common.settings')" @click="openSettings()" />
    <DarkToggle v-if="!isEmbedded" />
    <form v-if="isTeam && accessMode !== 'lan'" method="post" action="/auth/logout">
      <ActionIconButton type="submit" icon="i-ph:sign-out-duotone" :label="locale.startsWith('zh') ? '退出登录' : 'Sign out'" />
    </form>
  </div>
  <SettingsModal v-if="!isEmbedded" v-model:open="settingsModalOpen" :document="document" />
</template>
