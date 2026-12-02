export const TEAM_OWNER = 'example-team'
export const TEAM_REPOSITORIES = ['product-platform', 'product-international', 'product-miniapp', 'product-webapp-handoff'] as const
export type TeamRepository = typeof TEAM_REPOSITORIES[number]

const repositoryNames: ReadonlySet<unknown> = new Set(TEAM_REPOSITORIES)

export function isTeamRepository(repository: unknown): repository is TeamRepository {
  return repositoryNames.has(repository)
}
