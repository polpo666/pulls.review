<script setup lang="ts">
import { computed, inject } from 'vue'
import { useI18n } from 'vue-i18n'
import AppHeader from '../components/AppHeader.vue'
import RepositoryPill from '../components/RepositoryPill.vue'
import { useDocumentTitle } from '../composables/useDocumentTitle'
import { TEAM_OWNER } from './repository'
import { teamAccessModeKey, teamRepositoriesKey } from './session'

const { locale } = useI18n()
const isChinese = computed(() => locale.value.startsWith('zh'))
const repositories = inject(teamRepositoriesKey)
const accessMode = inject(teamAccessModeKey, undefined)
const title = computed(() => isChinese.value ? '可访问的仓库' : accessMode?.value === 'lan' ? 'Team repositories' : 'Your repositories')

useDocumentTitle(() => title.value)
</script>

<template>
  <div class="min-h-screen bg-base color-base">
    <AppHeader />
    <main class="mxa max-w-6xl flex flex-col gap-4 px-6 py-12">
      <h1 class="m-0 text-xl font-semibold">
        {{ title }}
      </h1>
      <div v-if="repositories?.length" class="flex flex-wrap gap-2">
        <RepositoryPill v-for="repository in repositories" :key="repository" :owner="TEAM_OWNER" :repo="repository" />
      </div>
      <p v-else-if="accessMode === 'lan'" class="m-0 text-sm op-fade">
        {{ isChinese ? '目前没有开放内网访问的仓库。' : 'No repositories are available on the team network.' }}
      </p>
      <p v-else class="m-0 text-sm op-fade">
        {{ isChinese ? '你的 GitHub 账号目前无法访问已接入的仓库。' : 'Your GitHub account cannot access any of the configured repositories.' }}
      </p>
    </main>
  </div>
</template>
