<script setup lang="ts">
import type { TeamRepository } from './repository'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import FeedbackLoading from '@antfu/design/components/Feedback/FeedbackLoading.vue'
import { useEventListener } from '@vueuse/core'
import { computed, onMounted, provide, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import App from '../App.vue'
import { isTeamRepository } from './repository'
import { useTeamReviewModels } from './review-models'
import { authorizedTeamRepositories, teamLoginUrl, teamRepositoriesKey } from './session'

type TeamStatus
  = | { kind: 'loading' | 'signed-out' | 'error' }
    | { kind: 'signed-in', repositories: TeamRepository[] }

const { locale } = useI18n()
const { load: loadModels } = useTeamReviewModels()
const route = useRoute()
const isChinese = computed(() => locale.value.startsWith('zh'))
const status = shallowRef<TeamStatus>({ kind: 'loading' })
const repositories = computed(() => status.value.kind === 'signed-in' ? status.value.repositories : [])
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
      status.value = { kind: 'signed-in', repositories: authorizedTeamRepositories(await response.json()) }
      void loadModels()
    }
    else if (response.status === 401 || response.status === 403) {
      status.value = { kind: 'signed-out' }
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
  if (status.value.kind === 'signed-in')
    void checkSession()
})
</script>

<template>
  <App v-if="status.kind === 'signed-in' && canOpenRoute" />
  <main v-else class="min-h-screen flex items-center justify-center bg-base px-6 color-base">
    <FeedbackLoading v-if="status.kind === 'loading'" :text="$t('common.loading')" />
    <section v-else class="max-w-sm w-full flex flex-col items-start gap-4 border border-base rounded-lg p-6">
      <h1 class="m-0 break-words text-xl font-semibold">
        {{ isChinese ? '团队代码审查' : 'Team code review' }}
      </h1>
      <template v-if="status.kind === 'signed-out'">
        <p class="m-0 text-sm op-fade">
          {{ isChinese ? '使用有仓库访问权限的 GitHub 账号登录。' : 'Sign in with a GitHub account that can access a team repository.' }}
        </p>
        <ActionButton :href="teamLoginUrl()" variant="primary" icon="i-carbon-logo-github">
          {{ isChinese ? '使用 GitHub 登录' : 'Sign in with GitHub' }}
        </ActionButton>
      </template>
      <template v-else-if="status.kind === 'signed-in'">
        <p class="m-0 text-sm op-fade">
          {{ isChinese ? '你的 GitHub 账号没有此仓库的访问权限。' : 'Your GitHub account does not have access to this repository.' }}
        </p>
        <RouterLink to="/" class="text-sm color-accent-teal hover:underline">
          {{ isChinese ? '查看可访问的仓库' : 'View your repositories' }}
        </RouterLink>
      </template>
      <template v-else>
        <p class="m-0 text-sm op-fade">
          {{ isChinese ? '暂时无法验证登录状态。' : 'Could not check your sign-in status.' }}
        </p>
        <ActionButton @click="checkSession">
          {{ $t('common.retry') }}
        </ActionButton>
      </template>
    </section>
  </main>
</template>
