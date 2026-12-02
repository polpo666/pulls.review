import { createHash, createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createModelCatalog, isReviewModelId } from './ai-models.mjs'

const ORIGIN = 'https://review.example.com'
const GITHUB_API = 'https://api.github.com'
const GITHUB_OAUTH = 'https://github.com/login/oauth/'
const REDIRECT_URI = ORIGIN + '/auth/callback'
const OWNER = 'example-team'
const REPOSITORIES = new Map([
  [OWNER + '/product-platform', 1000000001],
  [OWNER + '/product-international', 1000000002],
  [OWNER + '/product-miniapp', 1000000003],
  [OWNER + '/product-webapp-handoff', 1000000004],
])
const APP_PERMISSIONS = { contents: 'read', pull_requests: 'read' }
const SESSION_COOKIE = '__Host-cr-session'
const LOGIN_COOKIE = '__Host-cr-login'
const LOGIN_TTL = 10 * 60_000
const SESSION_TTL = 60 * 60_000
const ACCESS_CHECK_TTL = 5 * 60_000
const STATE_LIMIT = 1024
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const AI_ANALYSIS_PREFIX = '/api/ai/analysis'
const AI_MODELS = '/api/ai/models'
const ANALYSIS_TTL = 8 * 60 * 60_000
const ANALYSIS_TIMEOUT = 10 * 60_000
const ANALYSIS_CACHE_ENTRIES = 96
const ANALYSIS_CACHE_BYTES = 32 * 1024 * 1024
const MAX_ANALYSIS_RESULT_BYTES = 2 * 1024 * 1024
const MAX_ANALYSIS_GITHUB_BYTES = 32 * 1024 * 1024
const MAX_ANALYSIS_GITHUB_REQUESTS = 128
const RANDOM_ID = /^[a-zA-Z0-9_-]{43}$/
const SHA = /^[0-9a-fA-F]{40}$/
const POSITIVE_INTEGER = /^[1-9][0-9]*$/
const JSON_MEDIA = 'application/vnd.github+json'
const DIFF_MEDIA = 'application/vnd.github.diff'
const RAW_MEDIA = 'application/vnd.github.raw'

class ServiceError extends Error {}

class AnalysisRequestError extends ServiceError {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function repoPath(name) {
  return '/repos/' + name
}

function repoFromPath(path, prefix) {
  const [, owner, repo] = path.slice(prefix.length).split('/')
  if (!path.startsWith(prefix + '/') || !owner || !repo) {
    return undefined
  }
  const name = owner + '/' + repo
  return REPOSITORIES.has(name) ? name : undefined
}

async function loadCredentials(directory) {
  if (!directory) {
    throw new ServiceError('Set CREDENTIALS_DIRECTORY to the systemd credentials directory')
  }
  let app
  let key
  let sessionSecret
  try {
    app = JSON.parse(await readFile(join(directory, 'github-app.json'), 'utf8'))
    key = createPrivateKey(app.private_key)
    sessionSecret = (await readFile(join(directory, 'session-secret'), 'utf8')).trim()
  }
  catch {
    throw new ServiceError('Cannot read valid GitHub App and session credentials')
  }
  const appId = Number(app.app_id)
  if (!Number.isSafeInteger(appId) || appId < 1
    || typeof app.client_id !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(app.client_id)
    || typeof app.client_secret !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(app.client_secret)
    || key.asymmetricKeyType !== 'rsa' || !/^[0-9a-fA-F]{64}$/.test(sessionSecret)) {
    throw new ServiceError('GitHub App credentials or session-secret format is invalid')
  }
  return { appId, clientId: app.client_id, clientSecret: app.client_secret, key, sessionSecret: Buffer.from(sessionSecret, 'hex') }
}

export async function loadCliProxyApiKey(directory) {
  let key
  try {
    key = (await readFile(join(directory, 'cliproxy-api-key'), 'utf8')).trim()
  }
  catch (error) {
    if (error?.code === 'ENOENT') {
      return undefined
    }
    throw new ServiceError('Cannot read the CLIProxy API credential')
  }
  if (key.length > 1024 || !/^[a-zA-Z0-9._~+/-]+=*$/.test(key)) {
    throw new ServiceError('CLIProxy API credential format is invalid')
  }
  return key
}

export async function loadLanGatewayKey(directory) {
  let key
  try {
    key = (await readFile(join(directory, 'lan-gateway-secret'), 'utf8')).trim()
  }
  catch {
    throw new ServiceError('Cannot read the LAN gateway credential')
  }
  if (!lanGatewayKeyBytes(key))
    throw new ServiceError('LAN gateway credential must be 64 lowercase hex characters')
  return key
}

function githubClient(credentials, httpFetch, now) {
  const installationTokens = new Map()
  const refreshTokens = new Map()

  function appJWT() {
    const timestamp = Math.floor(now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const claims = Buffer.from(JSON.stringify({
      iat: timestamp - 60, exp: timestamp + 540, iss: credentials.clientId,
    })).toString('base64url')
    const message = header + '.' + claims
    return message + '.' + sign('RSA-SHA256', Buffer.from(message), credentials.key).toString('base64url')
  }

  async function rest(token, path, { method = 'GET', body, accept = JSON_MEDIA, signal } = {}) {
    const timeout = AbortSignal.timeout(12_000)
    return httpFetch(GITHUB_API + path, {
      method,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        Accept: accept,
        'User-Agent': 'review.example.com pulls.review',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token === undefined ? {} : { Authorization: 'Bearer ' + token }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }

  async function requireJSON(response, operation) {
    if (!response.ok) {
      await response.body?.cancel()
      throw new ServiceError(operation + ' failed (HTTP ' + response.status + ')')
    }
    return response.json()
  }

  async function repositoryInstallation(repository) {
    const installation = await requireJSON(await rest(appJWT(), repoPath(repository) + '/installation'), 'GitHub App installation lookup')
    if (!Number.isSafeInteger(installation.id) || installation.id < 1
      || installation.app_id !== credentials.appId
      || installation.account?.login?.toLowerCase() !== OWNER
      || installation.suspended_at !== null
      || installation.repository_selection !== 'selected'
      || !hasOnlyReadPermissions(installation.permissions)) {
      throw new ServiceError('GitHub App installation must be active, organization-owned, selected-repository and read-only')
    }
    return installation.id
  }

  async function mint(installationId, repository) {
    const body = repository
      ? { repository_ids: [REPOSITORIES.get(repository)], permissions: APP_PERMISSIONS }
      : { permissions: APP_PERMISSIONS }
    const result = await requireJSON(await rest(appJWT(), '/app/installations/' + installationId + '/access_tokens', { method: 'POST', body }), 'GitHub installation token request')
    // GitHub also issues stateless installation tokens with an embedded JWT.
    if (typeof result.token !== 'string' || !/^ghs_[a-zA-Z0-9_.-]+$/.test(result.token)
      || !hasOnlyReadPermissions(result.permissions) || !(Date.parse(result.expires_at) > now())) {
      throw new ServiceError('GitHub returned an invalid or overprivileged installation token')
    }
    return { token: result.token, expires: Date.parse(result.expires_at) }
  }

  async function tokenForRepository(repository) {
    const installationToken = installationTokens.get(repository)
    if (installationToken?.expires > now() + 60_000) {
      return installationToken.token
    }
    if (!refreshTokens.has(repository)) {
      const refreshToken = (async () => {
        const token = await mint(await repositoryInstallation(repository), repository)
        installationTokens.set(repository, token)
        return token.token
      })().finally(() => { refreshTokens.delete(repository) })
      refreshTokens.set(repository, refreshToken)
    }
    return refreshTokens.get(repository)
  }

  async function checkInstallation() {
    const app = await requireJSON(await rest(appJWT(), '/app'), 'GitHub App lookup')
    const reportsPublic = Object.hasOwn(app, 'public')
    const reportsVisibility = Object.hasOwn(app, 'visibility')
    if (app.id !== credentials.appId
      || app.owner?.type !== 'Organization' || app.owner?.login?.toLowerCase() !== OWNER
      || !hasOnlyReadPermissions(app.permissions) || !Array.isArray(app.events) || app.events.length !== 0
      || (reportsPublic && app.public !== false)
      || (reportsVisibility && app.visibility !== 'private')) {
      throw new ServiceError('The GitHub App must be private, owned by example-team, have no subscribed events and grant only the required read permissions')
    }
    if (!reportsPublic && !reportsVisibility) {
      // GitHub's authenticated App endpoint may omit visibility. A public App
      // is visible through the documented anonymous lookup by slug.
      if (typeof app.slug !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(app.slug)) {
        throw new ServiceError('Cannot verify GitHub App visibility without its valid slug')
      }
      const anonymous = await rest(undefined, '/apps/' + app.slug)
      await anonymous.body?.cancel()
      if (anonymous.status !== 404) {
        throw new ServiceError('The GitHub App must be inaccessible to unauthenticated users')
      }
    }
    const names = [...REPOSITORIES.keys()]
    const [id, ...otherIds] = await Promise.all(names.map(repositoryInstallation))
    if (otherIds.some(otherId => otherId !== id)) {
      throw new ServiceError('Use one GitHub App installation for all approved repositories')
    }
    const { token } = await mint(id)
    const inventory = await requireJSON(await rest(token, '/installation/repositories?per_page=' + (names.length + 1)), 'GitHub App repository inventory')
    if (inventory.total_count !== names.length || inventory.repositories?.length !== names.length
      || !names.every(name => inventory.repositories.some(repository => matchesRepository(repository, name)))) {
      throw new ServiceError('Install the GitHub App only on the approved private example-team repositories')
    }
    // Also obtain the strictly scoped token the runtime uses and prove that it can read PRs.
    await Promise.all(names.map(async name => {
      if (!await canListPRs(await tokenForRepository(name), name)) {
        throw new ServiceError('The scoped GitHub App token cannot read pull requests for ' + name)
      }
    }))
    const platform = OWNER + '/product-platform'
    const pr = await requireJSON(await rest(await tokenForRepository(platform), repoPath(platform) + '/pulls/1234'), 'GitHub App PR #1234 check')
    if (pr.number !== 1234) {
      throw new ServiceError('The scoped GitHub App token did not return PR #1234')
    }
    return { app_id: app.id, installation_id: id, repositories: names, permissions: APP_PERMISSIONS }
  }

  async function exchangeCode(code, verifier) {
    const response = await httpFetch(GITHUB_OAUTH + 'access_token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      }),
    })
    const result = await requireJSON(response, 'GitHub authorization exchange')
    if (typeof result.access_token !== 'string' || !/^ghu_[a-zA-Z0-9_.-]+$/.test(result.access_token)) {
      throw new ServiceError('GitHub did not return an App user access token')
    }
    const ttl = typeof result.expires_in === 'number' && result.expires_in > 0
      ? Math.min(SESSION_TTL, result.expires_in * 1000)
      : SESSION_TTL
    return { token: result.access_token, expires: now() + ttl }
  }

  async function canListPRs(token, name) {
    const response = await rest(token, repoPath(name) + '/pulls?state=all&per_page=1')
    await response.body?.cancel()
    if (response.status === 200) {
      return true
    }
    if ([401, 403, 404].includes(response.status)) {
      return false
    }
    throw new ServiceError('GitHub PR permission check failed (HTTP ' + response.status + ')')
  }

  async function canAccessRepository(token, name) {
    const repository = await rest(token, repoPath(name))
    if ([401, 403, 404].includes(repository.status)) {
      await repository.body?.cancel()
      return false
    }
    return matchesRepository(await requireJSON(repository, 'GitHub repository permission check'), name) && await canListPRs(token, name)
  }

  async function checkUserAccess(token) {
    const names = [...REPOSITORIES.keys()]
    const access = await Promise.all(names.map(name => canAccessRepository(token, name)))
    return names.filter((_, index) => access[index])
  }

  async function identifyUser(token) {
    const user = await requireJSON(await rest(token, '/user'), 'GitHub user lookup')
    if (typeof user.login !== 'string' || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,98}[a-zA-Z0-9])?$/.test(user.login)) {
      throw new ServiceError('GitHub returned an invalid user identity')
    }
    return { login: user.login, avatar_url: avatarURL(user.avatar_url) }
  }

  return { rest, tokenForRepository, checkInstallation, exchangeCode, checkUserAccess, identifyUser }
}

function hasOnlyReadPermissions(permissions) {
  return permissions?.contents === 'read' && permissions.pull_requests === 'read'
    && Object.entries(permissions).every(([name, permission]) => permission === 'none'
      || (name === 'metadata' || Object.hasOwn(APP_PERMISSIONS, name)) && permission === 'read')
}

function matchesRepository(repository, name) {
  return repository?.id === REPOSITORIES.get(name) && repository.full_name?.toLowerCase() === name && repository.private === true
}

function avatarURL(value) {
  try {
    const url = new URL(value)
    if (url.origin === 'https://avatars.githubusercontent.com' && !url.username && !url.password) {
      return url.href
    }
  }
  catch {}
  return null
}

function clientRequest(url, acceptHeader) {
  const name = url.pathname.slice('/api/github'.length)
  const params = url.searchParams
  const paramsAllowed = (...names) => [...params.keys()].every(key => names.includes(key) && params.getAll(key).length === 1)
  const pageAllowed = (name, max) => !params.has(name) || POSITIVE_INTEGER.test(params.get(name)) && Number(params.get(name)) <= max
  const accepts = (...media) => media.includes(acceptHeader) ? acceptHeader : undefined
  if (name === '/search/issues') {
    const repository = [...REPOSITORIES.keys()].find(item => params.get('q') === 'repo:' + item + ' is:pr is:open')
    if (repository && paramsAllowed('q', 'sort', 'order', 'per_page', 'page')
      && params.get('sort') === 'updated' && params.get('order') === 'desc'
      && pageAllowed('per_page', 100) && pageAllowed('page', 100)) {
      return { repository, path: name + '?' + params.toString(), accept: JSON_MEDIA }
    }
    return undefined
  }
  const repository = repoFromPath(name, '/repos')
  if (!repository) {
    return undefined
  }
  const repositoryApi = repoPath(repository)
  const fixedPath = name.slice(repositoryApi.length)
  let path
  let accept

  if ((/^\/pulls\/[1-9][0-9]{0,9}\/(?:files|commits|comments|reviews(?:\/[1-9][0-9]{0,19}\/comments)?)$/).test(fixedPath)
    && paramsAllowed('page', 'per_page') && pageAllowed('page', 100) && pageAllowed('per_page', 100)) {
    path = name
    accept = JSON_MEDIA
  }
  else if (/^\/pulls\/[1-9][0-9]{0,9}$/.test(fixedPath) && paramsAllowed()) {
    path = name
    accept = accepts(DIFF_MEDIA) ?? JSON_MEDIA
  }
  else if (fixedPath.startsWith('/compare/') && fixedPath.slice('/compare/'.length).split('...').length === 2
    && fixedPath.slice('/compare/'.length).split('...').every(ref => SHA.test(ref))
    && paramsAllowed('page', 'per_page') && pageAllowed('page', 100) && pageAllowed('per_page', 100)) {
    path = name
    accept = accepts(DIFF_MEDIA) ?? JSON_MEDIA
  }
  else if (fixedPath.startsWith('/commits/') && SHA.test(fixedPath.slice('/commits/'.length)) && paramsAllowed()) {
    path = name
    accept = accepts(DIFF_MEDIA) ?? JSON_MEDIA
  }
  else if (fixedPath.startsWith('/contents/') && paramsAllowed('ref') && SHA.test(params.get('ref') ?? '')) {
    const parts = fixedPath.slice('/contents/'.length).split('/').map(part => decodeURIComponent(part))
    if (parts.some(part => !part || part === '.' || part === '..' || /[\/\\\u0000-\u001f\u007f]/u.test(part))) {
      return undefined
    }
    path = repositoryApi + '/contents/' + parts.map(part => encodeURIComponent(part)).join('/')
    accept = RAW_MEDIA
  }
  if (!path) {
    return undefined
  }
  return { repository, path: path + (params.size ? '?' + params.toString() : ''), accept }
}

function returnPath(input) {
  if (typeof input !== 'string' || input.length > 2048 || !input.startsWith('/') || /[\\\u0000-\u001f\u007f]/u.test(input)) {
    return '/'
  }
  try {
    const url = new URL(input, ORIGIN)
    if (url.origin === ORIGIN && (url.pathname === '/' || repoFromPath(url.pathname, '/gh'))) {
      return url.pathname + url.search + url.hash
    }
  }
  catch {}
  return '/'
}

function cookieValue(request, name) {
  const cookies = request.headers.cookie?.split(';') ?? []
  return cookies.map(cookie => cookie.trim()).find(cookie => cookie.startsWith(name + '='))?.slice(name.length + 1)
}

function cookie(name, value, lifetime) {
  return name + '=' + value + '; Path=/; Max-Age=' + Math.floor(lifetime / 1000) + '; HttpOnly; Secure; SameSite=Lax'
}

function signedId(secret, purpose, id) {
  return id + '.' + createHmac('sha256', secret).update(purpose + ':' + id).digest('base64url')
}

function authenticatedId(secret, purpose, raw) {
  const [id, mac, ...rest] = raw?.split('.') ?? []
  if (rest.length || !RANDOM_ID.test(id ?? '') || !RANDOM_ID.test(mac ?? '')) {
    return undefined
  }
  return timingSafeEqual(Buffer.from(raw), Buffer.from(signedId(secret, purpose, id))) ? id : undefined
}

function sendJSON(response, status, data) {
  sendJSONText(response, status, JSON.stringify(data))
}

function sendJSONText(response, status, json) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(json)
}

function sendPage(response, status, title, message) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>' + title
    + '</title><main><h1>' + title + '</h1><p>' + message + '</p><a href="/auth/login">使用 GitHub 登录</a></main></html>')
}

function redirect(response, location, setCookies = []) {
  response.writeHead(303, { Location: location, 'Set-Cookie': setCookies })
  response.end()
}

async function proxyBody(response, maxBytes = MAX_RESPONSE_BYTES) {
  const reader = response.body?.getReader()
  if (!reader) {
    return Buffer.alloc(0)
  }
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      return Buffer.concat(chunks, size)
    }
    size += value.length
    if (size > maxBytes) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
}

function analysisTarget(url, repository, isLocale) {
  const number = url.pathname.slice(AI_ANALYSIS_PREFIX.length + repository.length + 2)
  const parameters = url.searchParams
  const head = parameters.get('head')
  const model = parameters.get('model')
  const locale = parameters.get('locale')
  if (url.pathname !== AI_ANALYSIS_PREFIX + '/' + repository + '/' + number
    || !/^[1-9][0-9]{0,9}$/.test(number) || !SHA.test(head ?? '')
    || parameters.size !== 3 || [...parameters.keys()].some(key => parameters.getAll(key).length !== 1)) {
    throw new AnalysisRequestError(400, 'A pull request number, exact head SHA, model and language are required')
  }
  if (!isReviewModelId(model) || !isLocale(locale)) {
    throw new AnalysisRequestError(400, 'Invalid AI analysis model or language')
  }
  return { repository, number, head: head.toLowerCase(), model, locale }
}

async function loadAnalysisHead(github, token, target, signal) {
  const response = await github.rest(token, repoPath(target.repository) + '/pulls/' + target.number, { signal })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404)
      throw new AnalysisRequestError(404, 'Pull request unavailable')
    throw new AnalysisRequestError(502, 'Could not read pull request from GitHub')
  }
  let metadata
  try {
    const bytes = await proxyBody(response, 1024 * 1024)
    metadata = JSON.parse(bytes?.toString('utf8'))
  }
  catch {
    throw new AnalysisRequestError(502, 'Invalid pull request metadata from GitHub')
  }
  if (metadata?.number !== Number(target.number) || !SHA.test(metadata.head?.sha ?? '') || !SHA.test(metadata.base?.sha ?? '')) {
    throw new AnalysisRequestError(502, 'Invalid pull request metadata from GitHub')
  }
  const head = metadata.head.sha.toLowerCase()
  const base = metadata.base.sha.toLowerCase()
  if (head !== target.head || target.base && base !== target.base) {
    throw new AnalysisRequestError(409, 'Pull request changed. Reload the pull request.')
  }
  return { head, base }
}

function createAnalysisGithubRequest(github, token, target, signal) {
  const repositoryPath = repoPath(target.repository)
  const pullPath = repositoryPath + '/pulls/' + target.number
  const comparePath = repositoryPath + '/compare/' + target.base + '...' + target.head
  const filePrefix = repositoryPath + '/contents/'
  const contentsRefs = new Set([target.base, target.head])
  let requests = 0
  let remainingBytes = MAX_ANALYSIS_GITHUB_BYTES

  return async (path, init) => {
    if (!path.startsWith(repositoryPath + '/') || init?.method !== 'GET' || init.body !== undefined) {
      throw new AnalysisRequestError(403, 'Invalid GitHub analysis request')
    }
    const url = new URL('/api/github' + path, ORIGIN)
    const query = clientRequest(url, new Headers(init.headers).get('Accept'))
    const endpoint = url.pathname.slice('/api/github'.length)
    const compare = endpoint === comparePath && query?.accept === JSON_MEDIA
    const permitted = endpoint === pullPath || endpoint === pullPath + '/files' || endpoint === pullPath + '/commits'
      || compare || (endpoint.startsWith(filePrefix) && contentsRefs.has(url.searchParams.get('ref')))
    if (!query || query.repository !== target.repository || !permitted) {
      throw new AnalysisRequestError(403, 'Invalid GitHub analysis request')
    }
    if (++requests > MAX_ANALYSIS_GITHUB_REQUESTS || remainingBytes <= 0) {
      throw new AnalysisRequestError(413, 'Pull request data exceeds the AI analysis limit')
    }
    const upstream = await github.rest(token, query.path, {
      accept: query.accept,
      signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
    })
    if (!upstream.ok) {
      await upstream.body?.cancel()
      return new Response(null, { status: upstream.status })
    }
    const body = await proxyBody(upstream, Math.min(remainingBytes, MAX_RESPONSE_BYTES))
    if (!body || body.length > remainingBytes) {
      throw new AnalysisRequestError(413, 'Pull request data exceeds the AI analysis limit')
    }
    remainingBytes -= body.length
    if (compare) {
      const mergeBase = JSON.parse(body.toString('utf8')).merge_base_commit?.sha
      if (!SHA.test(mergeBase ?? '')) {
        throw new AnalysisRequestError(502, 'Invalid merge base from GitHub')
      }
      contentsRefs.add(mergeBase)
    }
    return new Response(body, { headers: { 'Content-Type': query.accept } })
  }
}

function lanGatewayKeyBytes(value) {
  if (typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value))
    return Buffer.from(value, 'hex')
}

function isTrustedLanProxy(request, gatewayKey) {
  const address = request.socket.remoteAddress
  const access = request.headersDistinct['x-pulls-review-access']
  if ((address !== '127.0.0.1' && address !== '::1') || access?.length !== 1)
    return false
  const supplied = lanGatewayKeyBytes(access[0])
  return supplied !== undefined && timingSafeEqual(supplied, gatewayKey)
}

export function createTeamServer(credentials, { httpFetch = fetch, now = Date.now, aiRuntime, modelCatalog, accessMode = 'oauth', lanGatewayKey } = {}) {
  if (accessMode !== 'oauth' && accessMode !== 'lan')
    throw new ServiceError('PULLS_REVIEW_ACCESS must be oauth or lan')
  const gatewayKey = accessMode === 'lan' ? lanGatewayKeyBytes(lanGatewayKey) : undefined
  if (accessMode === 'lan' && !gatewayKey)
    throw new ServiceError('LAN gateway credential must be 64 lowercase hex characters')
  const lanSession = gatewayKey ? { accessMode, repositories: [...REPOSITORIES.keys()] } : undefined
  const github = githubClient(credentials, httpFetch, now)
  const flows = new Map()
  const sessions = new Map()
  const savedAnalyses = new Map()
  let activeAnalysis
  let savedAnalysisBytes = 0
  const randomId = () => randomBytes(32).toString('base64url')
  const loginCookie = request => authenticatedId(credentials.sessionSecret, LOGIN_COOKIE, cookieValue(request, LOGIN_COOKIE))
  const sessionCookie = request => authenticatedId(credentials.sessionSecret, SESSION_COOKIE, cookieValue(request, SESSION_COOKIE))
  const expireCookie = name => cookie(name, '', 0)
  const purgeExpired = records => {
    for (const [id, record] of records) {
      if (record.expires <= now()) {
        records.delete(id)
      }
    }
  }
  const cleanup = setInterval(() => {
    purgeExpired(flows)
    purgeExpired(sessions)
    for (const [key, saved] of savedAnalyses) {
      if (saved.expires <= now())
        deleteAnalysis(key)
    }
  }, 60_000).unref()

  async function getSession(request) {
    const id = sessionCookie(request)
    const session = sessions.get(id)
    if (!session || session.expires <= now()) {
      sessions.delete(id)
      return undefined
    }
    if (session.recheck <= now()) {
      session.checking ??= github.checkUserAccess(session.token).finally(() => { session.checking = undefined })
      const repositories = await session.checking
      if (!repositories.length) {
        sessions.delete(id)
        return undefined
      }
      session.repositories = repositories
      session.recheck = now() + ACCESS_CHECK_TTL
    }
    // The session could have been logged out while the recheck was pending.
    return sessions.get(id) === session && session.expires > now() ? session : undefined
  }

  function startLogin(request, response, url) {
    const previous = loginCookie(request)
    if (previous) {
      flows.delete(previous)
    }
    purgeExpired(flows)
    if (flows.size >= STATE_LIMIT) {
      sendPage(response, 503, '登录暂不可用', '请稍后重试。')
      return
    }
    const state = randomId()
    const verifier = randomId()
    flows.set(state, {
      verifier,
      destination: returnPath(url.searchParams.get('returnTo') ?? request.headers['x-original-uri']),
      expires: now() + LOGIN_TTL,
    })
    const location = new URL(GITHUB_OAUTH + 'authorize')
    location.search = new URLSearchParams({
      client_id: credentials.clientId,
      redirect_uri: REDIRECT_URI,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      allow_signup: 'false',
    }).toString()
    redirect(response, location.href, [cookie(LOGIN_COOKIE, signedId(credentials.sessionSecret, LOGIN_COOKIE, state), LOGIN_TTL)])
  }

  async function finishLogin(request, response, url) {
    const state = loginCookie(request)
    const flow = flows.get(state)
    flows.delete(state)
    response.setHeader('Set-Cookie', expireCookie(LOGIN_COOKIE))
    if (!flow || flow.expires <= now() || url.searchParams.get('state') !== state) {
      sendPage(response, 400, '登录请求已失效', '请重新发起 GitHub 登录。')
      return
    }
    if (url.searchParams.has('error')) {
      sendPage(response, 403, 'GitHub 登录未完成', '请重新登录并授权应用。')
      return
    }
    const code = url.searchParams.get('code')
    if (!code || !/^[a-zA-Z0-9_-]{1,256}$/.test(code)) {
      sendPage(response, 400, '登录请求不完整', '请重新发起 GitHub 登录。')
      return
    }
    const { token, expires } = await github.exchangeCode(code, flow.verifier)
    const repositories = await github.checkUserAccess(token)
    if (!repositories.length) {
      sendPage(response, 403, '当前账户无法查看团队仓库', '请使用已有团队仓库访问权限的 GitHub 账号。')
      return
    }
    const user = await github.identifyUser(token)
    sessions.delete(sessionCookie(request))
    purgeExpired(sessions)
    if (sessions.size >= STATE_LIMIT || expires <= now()) {
      sendPage(response, 503, '登录暂不可用', '请稍后重试。')
      return
    }
    const id = randomId()
    sessions.set(id, { user, token, expires, repositories, recheck: now() + ACCESS_CHECK_TTL })
    const requestedRepository = repoFromPath(new URL(flow.destination, ORIGIN).pathname, '/gh')
    const destination = !requestedRepository || repositories.includes(requestedRepository) ? flow.destination : '/'
    redirect(response, destination, [
      expireCookie(LOGIN_COOKIE),
      cookie(SESSION_COOKIE, signedId(credentials.sessionSecret, SESSION_COOKIE, id), expires - now()),
    ])
  }

  function logOut(request, response) {
    if (request.headers.origin !== ORIGIN) {
      sendJSON(response, 403, { message: 'Invalid request origin' })
      return
    }
    sessions.delete(sessionCookie(request))
    flows.delete(loginCookie(request))
    redirect(response, '/auth/signed-out', [expireCookie(SESSION_COOKIE), expireCookie(LOGIN_COOKIE)])
  }

  async function serveGithub(response, query) {
    const token = await github.tokenForRepository(query.repository)
    const upstream = await github.rest(token, query.path, { accept: query.accept })
    if (!upstream.ok) {
      await upstream.body?.cancel()
      const status = [403, 404, 406, 409, 422, 429].includes(upstream.status) ? upstream.status : 502
      sendJSON(response, status, { message: 'GitHub API request failed (' + upstream.status + ')' })
      return
    }
    const body = await proxyBody(upstream)
    if (!body) {
      sendJSON(response, 413, { message: 'GitHub response is too large' })
      return
    }
    response.writeHead(upstream.status, {
      'Content-Type': query.accept === JSON_MEDIA ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    })
    response.end(body)
  }

  function deleteAnalysis(key) {
    const saved = savedAnalyses.get(key)
    if (saved) {
      savedAnalysisBytes -= saved.bytes
      savedAnalyses.delete(key)
    }
  }

  function saveAnalysis(key, base, result) {
    let body = JSON.stringify(result)
    let bytes = Buffer.byteLength(body)
    if (bytes > MAX_ANALYSIS_RESULT_BYTES) {
      body = JSON.stringify({ state: 'failed', error: 'The AI analysis result is too large' })
      bytes = Buffer.byteLength(body)
    }
    const saved = { body, bytes, base, expires: now() + ANALYSIS_TTL }
    savedAnalyses.set(key, saved)
    savedAnalysisBytes += bytes
    while (savedAnalyses.size > ANALYSIS_CACHE_ENTRIES || savedAnalysisBytes > ANALYSIS_CACHE_BYTES) {
      deleteAnalysis(savedAnalyses.keys().next().value)
    }
  }

  async function runAnalysis(key, target, token, selection, signal) {
    const [owner, repo] = target.repository.split('/')
    try {
      const { result, transcript } = await aiRuntime.runNativeAnalysis({
        owner,
        repo,
        number: target.number,
        head: target.head,
        locale: target.locale,
        modelId: selection.rawModel,
        baseURL: selection.config.url,
        apiKey: selection.config.apiKey,
        githubRequest: createAnalysisGithubRequest(github, token, target, signal),
        signal,
      })
      await loadAnalysisHead(github, token, target, signal)
      saveAnalysis(key, target.base, { state: 'completed', result, transcript })
    }
    catch (error) {
      // Provider or GitHub errors can include credentials, source code, or model output.
      const message = error instanceof AnalysisRequestError && error.status === 409
        ? error.message
        : 'AI analysis failed. Try again.'
      saveAnalysis(key, undefined, { state: 'failed', error: message })
    }
    finally {
      activeAnalysis = undefined
    }
  }

  async function serveAnalysis(request, response, url, session) {
    const repository = repoFromPath(url.pathname, AI_ANALYSIS_PREFIX)
    if (!repository || !session.repositories.includes(repository)) {
      sendJSON(response, 404, { message: 'Pull request unavailable' })
      return
    }
    try {
      if (!aiRuntime || !modelCatalog)
        throw new AnalysisRequestError(503, 'AI analysis is unavailable')
      const target = analysisTarget(url, repository, aiRuntime.isLocale)
      const isStart = request.method === 'POST'
      if (isStart && request.headers.origin !== ORIGIN)
        throw new AnalysisRequestError(403, 'Invalid request origin')
      if (isStart && (request.headers['transfer-encoding'] || (request.headers['content-length'] ?? '0') !== '0'))
        throw new AnalysisRequestError(400, 'AI analysis does not accept a request body')

      const key = JSON.stringify([repository, target.number, target.head, target.model, target.locale])
      const running = () => sendJSON(response, 202, { state: 'running' })
      if (activeAnalysis?.key === key) {
        running()
        return
      }
      if (savedAnalyses.get(key)?.expires <= now())
        deleteAnalysis(key)
      const cached = savedAnalyses.get(key)
      if (!isStart && !cached) {
        sendJSON(response, 404, { state: 'idle' })
        return
      }
      if (!isStart && !cached.base) {
        sendJSONText(response, 200, cached.body)
        return
      }

      const token = await github.tokenForRepository(repository)
      const { base } = await loadAnalysisHead(github, token, target)
      if (!isStart && cached?.base === base) {
        sendJSONText(response, 200, cached.body)
        return
      }
      if (!isStart) {
        sendJSON(response, 404, { state: 'idle' })
        return
      }
      if (activeAnalysis?.key === key) {
        running()
        return
      }
      if (activeAnalysis)
        throw new AnalysisRequestError(429, 'Another AI analysis is running. Try again shortly.')

      const selection = await modelCatalog.select(target.model)
      if (activeAnalysis?.key === key) {
        running()
        return
      }
      if (activeAnalysis)
        throw new AnalysisRequestError(429, 'Another AI analysis is running. Try again shortly.')
      const latest = savedAnalyses.get(key)
      // A concurrent start may have completed while this request was validating its model.
      if (latest !== cached && latest?.base === base && latest.expires > now()) {
        sendJSONText(response, 200, latest.body)
        return
      }

      deleteAnalysis(key)
      const controller = new AbortController()
      activeAnalysis = { key, controller }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ANALYSIS_TIMEOUT)])
      void runAnalysis(key, { ...target, base }, token, selection, signal)
      running()
    }
    catch (error) {
      const status = error instanceof AnalysisRequestError ? error.status : error?.status === 422 ? 422 : 502
      const message = error instanceof AnalysisRequestError
        ? error.message
        : status === 422 ? 'The selected model is unavailable' : 'AI analysis is unavailable'
      sendJSON(response, status, { state: 'failed', error: message })
    }
  }

  async function serveAnalysisModels(response, url) {
    if (url.searchParams.size) {
      sendJSON(response, 400, { message: '模型列表接口不接受查询参数。' })
      return
    }
    if (!modelCatalog || !aiRuntime) {
      sendJSON(response, 503, { message: 'AI 分析暂不可用。' })
      return
    }
    try {
      const { models, defaultModel } = await modelCatalog.getModels()
      const publicModels = models
        .filter(item => (item?.source === 'lm' || item?.source === 'cliproxy') && isReviewModelId(item.id))
        .map(({ id, source }) => ({ id, source }))
      sendJSON(response, 200, { models: publicModels, defaultModel })
    }
    catch {
      sendJSON(response, 502, { message: '暂时无法读取本地模型列表，请稍后重试。' })
    }
  }

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.length > 8192) {
        sendJSON(response, 400, { message: 'Invalid request target' })
        return
      }
      const url = new URL(request.url, ORIGIN)
      if (url.origin !== ORIGIN) {
        sendJSON(response, 400, { message: 'Invalid request target' })
        return
      }
      if (lanSession && (url.pathname === '/auth' || url.pathname.startsWith('/auth/'))) {
        sendJSON(response, 404, { message: 'Not found' })
        return
      }
      if (lanSession && url.pathname.startsWith('/api/') && !isTrustedLanProxy(request, gatewayKey)) {
        sendJSON(response, 401, { accessMode, message: 'Local network access required' })
        return
      }
      if (url.pathname === '/auth/logout' && request.method === 'POST') {
        logOut(request, response)
        return
      }
      const analysisModels = url.pathname === AI_MODELS
      const analysis = url.pathname.startsWith(AI_ANALYSIS_PREFIX + '/')
      if (request.method !== 'GET' && !(analysis && request.method === 'POST')) {
        response.setHeader('Allow', analysis ? 'GET, POST' : url.pathname === '/auth/logout' ? 'POST' : 'GET')
        sendJSON(response, 405, { message: 'Method not allowed' })
        return
      }
      if (url.pathname === '/auth/login') {
        startLogin(request, response, url)
        return
      }
      if (url.pathname === '/auth/callback') {
        await finishLogin(request, response, url)
        return
      }
      if (url.pathname === '/auth/signed-out') {
        sendPage(response, 200, '已退出登录', '可使用有仓库权限的 GitHub 账号再次登录。')
        return
      }
      const identity = url.pathname === '/api/session' || url.pathname === '/api/github/user'
      if (!identity && !analysis && !analysisModels && !url.pathname.startsWith('/api/github/')) {
        sendJSON(response, 404, { message: 'Not found' })
        return
      }
      const session = lanSession ?? await getSession(request)
      if (!session) {
        sendJSON(response, 401, { message: 'Sign in with GitHub' })
        return
      }
      if (identity) {
        if (lanSession) {
          if (url.pathname === '/api/session')
            sendJSON(response, 200, lanSession)
          else
            sendJSON(response, 404, { message: 'GitHub user identity unavailable' })
          return
        }
        const data = url.pathname === '/api/session' ? { ...session.user, repositories: session.repositories } : session.user
        sendJSON(response, 200, data)
        return
      }
      if (analysis) {
        await serveAnalysis(request, response, url, session)
        return
      }
      if (analysisModels) {
        await serveAnalysisModels(response, url)
        return
      }
      const query = clientRequest(url, request.headers.accept)
      if (!query || !session.repositories.includes(query.repository)) {
        sendJSON(response, 404, { message: 'GitHub resource unavailable' })
        return
      }
      await serveGithub(response, query)
    }
    catch (error) {
      if (error instanceof URIError) {
        sendJSON(response, 400, { message: 'Invalid encoded path' })
        return
      }
      if (response.headersSent) {
        response.destroy()
        return
      }
      // Avoid logging OAuth codes, upstream response data, or request URLs.
      if (request.url?.startsWith('/auth/')) {
        sendPage(response, 502, 'GitHub 暂不可用', '未完成登录，请稍后重试。')
      }
      else {
        sendJSON(response, 502, { message: 'GitHub service unavailable' })
      }
    }
  })
  server.on('close', () => {
    clearInterval(cleanup)
    activeAnalysis?.controller.abort()
  })
  return server
}

export function verifyApp(credentials, { httpFetch = fetch, now = Date.now } = {}) {
  return githubClient(credentials, httpFetch, now).checkInstallation()
}

async function main() {
  const credentialsDirectory = process.env.CREDENTIALS_DIRECTORY
  const credentials = await loadCredentials(credentialsDirectory)
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--check-app') {
    const result = await verifyApp(credentials)
    process.stdout.write(JSON.stringify(result) + '\n')
    return
  }
  if (args.length)
    throw new ServiceError('Usage: node server.mjs [--check-app]')

  const cliproxyApiKey = await loadCliProxyApiKey(credentialsDirectory)
  const accessMode = process.env.PULLS_REVIEW_ACCESS
  const lanGatewayKey = accessMode === 'lan' ? await loadLanGatewayKey(credentialsDirectory) : undefined
  const aiRuntime = await import('./native-ai-runtime.mjs')
  const server = createTeamServer(credentials, {
    aiRuntime,
    modelCatalog: createModelCatalog({ cliproxyApiKey }),
    accessMode,
    lanGatewayKey,
  })
  server.listen(18783, '127.0.0.1', () => process.stdout.write('pulls.review team API listening on 127.0.0.1:18783\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write((error instanceof ServiceError ? error.message : 'Unable to initialize the team API') + '\n')
    process.exitCode = 1
  })
}
