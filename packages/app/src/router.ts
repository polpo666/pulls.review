import { createRouter, createWebHistory } from 'vue-router'
import { routes } from './source-routes'
import { isTeamRepository, renamedTeamRepositoryPath, TEAM_OWNER } from './team/repository'

const diffRoutes = routes(() => import('./pages-web/gh/[owner]/[repo]/diff.vue'))

export const router = createRouter({
  // The `PR_LOCAL` build names its mount path in a `<base>` (see `vite.config.local.ts`).
  history: createWebHistory(import.meta.env.PR_LOCAL ? new URL(document.baseURI).pathname : undefined),
  routes: [
    ...(import.meta.env.PR_TEAM
      ? [
          { name: 'team-home', path: '/', component: () => import('./team/TeamHome.vue') },
          { path: '/:pathMatch(.*)*', redirect: '/' },
        ]
      : [
          { name: 'home', path: '/', component: () => import('./pages-web/index.vue') },
          { path: '/upload', component: () => import('./pages-web/upload.vue') },
        ]),
    { path: '/gh/:owner/:repo', component: () => import('./pages-web/gh/[owner]/[repo]/index.vue') },
    ...(import.meta.env.PR_TEAM
      ? diffRoutes.filter(route => route.name === 'github-pr')
      : diffRoutes),
  ],
})

if (import.meta.env.PR_TEAM) {
  router.beforeEach((to) => {
    const renamed = renamedTeamRepositoryPath(to.path)
    if (renamed)
      return { path: renamed, query: to.query, hash: to.hash, replace: true }
    if (to.name !== 'team-home' && (to.params.owner !== TEAM_OWNER || !isTeamRepository(to.params.repo)))
      return '/'
  })
}
