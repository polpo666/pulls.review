import type { ComputedRef, InjectionKey, Ref } from 'vue'
import type { TeamRepository } from './repository'
import * as v from 'valibot'
import { repoRoute } from '../source-routes'
import { isTeamRepository, TEAM_OWNER, TEAM_REPOSITORIES } from './repository'

export const teamRepositoriesKey: InjectionKey<ComputedRef<readonly TeamRepository[]>> = Symbol('team-repositories')

const AccessModeSchema = v.picklist(['oauth', 'lan'])
export type TeamAccessMode = v.InferOutput<typeof AccessModeSchema>
export const teamAccessModeKey: InjectionKey<Ref<TeamAccessMode>> = Symbol('team-access-mode')

const SessionSchema = v.object({
  accessMode: v.optional(AccessModeSchema, 'oauth'),
  repositories: v.array(v.string()),
})

export function parseTeamSession(session: unknown) {
  const { accessMode, repositories } = v.parse(SessionSchema, session)
  return { accessMode, repositories: TEAM_REPOSITORIES.filter(repository => repositories.includes(`${TEAM_OWNER}/${repository}`)) }
}

export function readTeamAccessMode(payload: unknown): TeamAccessMode | undefined {
  const result = v.safeParse(v.object({ accessMode: AccessModeSchema }), payload)
  return result.success ? result.output.accessMode : undefined
}

export function teamLoginUrl({ pathname, search }: Pick<Location, 'pathname' | 'search'> = window.location) {
  const repository = pathname.split('/')[3]
  const path = isTeamRepository(repository) ? repoRoute(TEAM_OWNER, repository) : undefined
  const insideRepository = path && (pathname === path || pathname.startsWith(`${path}/`))
  const returnTo = insideRepository ? `${pathname}${search}` : '/'
  return `/auth/login?${new URLSearchParams({ returnTo })}`
}
