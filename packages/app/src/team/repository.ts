export const TEAM_OWNER = 'example-team'
export const TEAM_REPOSITORIES = ['product-platform', 'product-international', 'product-miniapp', 'product-webapp-intl'] as const
export type TeamRepository = typeof TEAM_REPOSITORIES[number]

const repositoryNames: ReadonlySet<unknown> = new Set(TEAM_REPOSITORIES)

export function isTeamRepository(repository: unknown): repository is TeamRepository {
  return repositoryNames.has(repository)
}

export function renamedTeamRepositoryPath(path: string): string | undefined {
  const previous = `/gh/${TEAM_OWNER}/product-webapp-handoff`
  if (path === previous || path.startsWith(`${previous}/`))
    return `/gh/${TEAM_OWNER}/product-webapp-intl${path.slice(previous.length)}`
}
