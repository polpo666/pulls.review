<script setup lang="ts">
import type { TeamRepository } from './repository'
import type { TeamAccessMode } from './session'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import FeedbackLoading from '@antfu/design/components/Feedback/FeedbackLoading.vue'
import { useEventListener } from '@vueuse/core'
import { computed, inject, onMounted, provide, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import App from '../App.vue'
import { isTeamRepository } from './repository'
import { useTeamReviewModels } from './review-models'
import { parseTeamSession, readTeamAccessMode, teamAccessModeKey, teamLoginUrl, teamRepositoriesKey } from './session'

type TeamStatus
  = | { kind: 'loading' | 'denied' | 'error' }
    | { kind: 'authorized', repositories: TeamRepository[] }

const { locale } = useI18n()
const { load: loadModels } = useTeamReviewModels()
const route = useRoute()
const isChinese = computed(() => locale.value.startsWith('zh'))
const accessMode = inject(teamAccessModeKey, () => ref<TeamAccessMode>('oauth'), true)
const status = shallowRef<TeamStatus>({ kind: 'loading' })
const repositories = computed(() => status.value.kind === 'authorized' ? status.value.repositories : [])
const canOpenRoute = computed(() => {
  const { repo } = route.params
  return !isTeamRepository(repo) || repositories.value.includes(repo)
})
provide(teamRepositoriesKey, repositories)
let checking = false

async function checkSession() {
  if (checking)
    return
  checking = true
  try {
    const response = await fetch('/api/session', { cache: 'no-store', redirect: 'error' })
    if (response.ok) {
      const session = parseTeamSession(await response.json())
      accessMode.value = session.accessMode
      status.value = { kind: 'authorized', repositories: session.repositories }
      void loadModels()
    }
    else if (response.status === 401 || response.status === 403) {
      const mode = readTeamAccessMode(await response.json().catch(() => undefined))
      accessMode.value = mode ?? accessMode.value
      status.value = { kind: 'denied' }
    }
    else {
      status.value = { kind: 'error' }
    }
  }
  catch {
    status.value = { kind: 'error' }
  }
  finally {
    checking = false
  }
}

onMounted(checkSession)
useEventListener(window, 'pageshow', checkSession)
useEventListener(window, 'focus', () => {
  if (status.value.kind === 'authorized')
    void checkSession()
})
</script>

<template>
  <App v-if="status.kind === 'authorized' && canOpenRoute" />
  <main v-else class="min-h-screen flex items-center justify-center bg-base px-6 color-base">
    <FeedbackLoading v-if="status.kind === 'loading'" :text="$t('common.loading')" />
    <section v-else class="max-w-sm w-full flex flex-col items-start gap-4 border border-base rounded-lg p-6">
      <h1 class="m-0 break-words text-xl font-semibold">
        {{ isChinese ? '团队代码审查' : 'Team code review' }}
      </h1>
      <template v-if="status.kind === 'denied' && accessMode === 'lan'">
        <p class="m-0 text-sm op-fade">
          {{ isChinese ? '请连接团队内网后重试。' : 'Connect to the team network and try again.' }}
        </p>
        <ActionButton @click="checkSession">
          {{ $t('common.retry') }}
        </ActionButton>
      </template>
      <template v-else-if="status.kind === 'denied'">
        <p class="m-0 text-sm op-fade">
          {{ isChinese ? '使用有仓库访问权限的 GitHub 账号登录。' : 'Sign in with a GitHub account that can access a team repository.' }}
        </p>
        <ActionButton :href="teamLoginUrl()" variant="primary" icon="i-carbon-logo-github">
          {{ isChinese ? '使用 GitHub 登录' : 'Sign in with GitHub' }}
        </ActionButton>
      </template>
      <template v-else-if="status.kind === 'authorized'">
        <p class="m-0 text-sm op-fade">
          <template v-if="accessMode === 'lan'">
            {{ isChinese ? '此仓库未开放内网访问。' : 'This repository is unavailable on the team network.' }}
          </template>
          <template v-else>
            {{ isChinese ? '你的 GitHub 账号没有此仓库的访问权限。' : 'Your GitHub account does not have access to this repository.' }}
          </template>
        </p>
        <RouterLink to="/" class="text-sm color-accent-teal hover:underline">
          {{ isChinese ? '查看可访问的仓库' : 'View your repositories' }}
        </RouterLink>
      </template>
      <template v-else>
        <p class="m-0 text-sm op-fade">
          {{ isChinese ? '暂时无法验证访问权限。' : 'Could not verify access.' }}
        </p>
        <ActionButton @click="checkSession">
          {{ $t('common.retry') }}
        </ActionButton>
      </template>
    </section>
  </main>
</template>
