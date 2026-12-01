import type { ComputedRef, InjectionKey } from 'vue'
import type { TeamRepository } from './repository'
import * as v from 'valibot'
import { repoRoute } from '../source-routes'
import { isTeamRepository, TEAM_OWNER, TEAM_REPOSITORIES } from './repository'

export const teamRepositoriesKey: InjectionKey<ComputedRef<readonly TeamRepository[]>> = Symbol('team-repositories')

const SessionSchema = v.object({ repositories: v.array(v.string()) })

export function authorizedTeamRepositories(session: unknown): TeamRepository[] {
  const { repositories } = v.parse(SessionSchema, session)
  return TEAM_REPOSITORIES.filter(repository => repositories.includes(`${TEAM_OWNER}/${repository}`))
}

export function teamLoginUrl({ pathname, search }: Pick<Location, 'pathname' | 'search'> = window.location) {
  const repository = pathname.split('/')[3]
  const path = isTeamRepository(repository) ? repoRoute(TEAM_OWNER, repository) : undefined
  const insideRepository = path && (pathname === path || pathname.startsWith(`${path}/`))
  const returnTo = insideRepository ? `${pathname}${search}` : '/'
  return `/auth/login?${new URLSearchParams({ returnTo })}`
}
