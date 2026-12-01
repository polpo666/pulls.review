import { createHash, createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_REVIEW_MODEL, createReviewEngine, isReviewModelId } from './review-engine.mjs'

const ORIGIN = 'https://review.example.com'
const GITHUB_API = 'https://api.github.com'
const GITHUB_OAUTH = 'https://github.com/login/oauth/'
const REDIRECT_URI = ORIGIN + '/auth/callback'
const OWNER = 'example-team'
const REPOSITORIES = new Map([
  [OWNER + '/product-platform', 1000000001],
  [OWNER + '/product-international', 1000000002],
  [OWNER + '/product-miniapp', 1000000003],
])
const APP_PERMISSIONS = { contents: 'read', pull_requests: 'read' }
const SESSION_COOKIE = '__Host-cr-session'
const LOGIN_COOKIE = '__Host-cr-login'
const LOGIN_TTL = 10 * 60_000
const SESSION_TTL = 60 * 60_000
const ACCESS_CHECK_TTL = 5 * 60_000
const STATE_LIMIT = 1024
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const MAX_REVIEW_FILES = 500
const REVIEW_FILES_PER_PAGE = 50
const MAX_REVIEW_JOB_BYTES = 3 * 1024 * 1024
const MAX_REVIEW_PAGE_BYTES = 2 * 1024 * 1024
const MAX_REVIEW_RAW_DIFF_BYTES = 8 * 1024 * 1024
const LOCAL_REVIEW_PREFIX = '/api/local-review'
const LOCAL_REVIEW_MODELS = LOCAL_REVIEW_PREFIX + '/models'
const RANDOM_ID = /^[a-zA-Z0-9_-]{43}$/
const SHA = /^[0-9a-fA-F]{40}$/
const POSITIVE_INTEGER = /^[1-9][0-9]*$/
const JSON_MEDIA = 'application/vnd.github+json'
const DIFF_MEDIA = 'application/vnd.github.diff'
const RAW_MEDIA = 'application/vnd.github.raw'

class ServiceError extends Error {}

class ReviewRequestError extends ServiceError {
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

  async function rest(token, path, { method = 'GET', body, accept = JSON_MEDIA } = {}) {
    return httpFetch(GITHUB_API + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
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
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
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

async function reviewJSON(github, token, path) {
  const upstream = await github.rest(token, path)
  if (!upstream.ok) {
    await upstream.body?.cancel()
    if (upstream.status === 404) {
      throw new ReviewRequestError(404, 'Pull request unavailable')
    }
    throw new ReviewRequestError(502, 'Could not read pull request from GitHub')
  }
  const body = await proxyBody(upstream, MAX_REVIEW_PAGE_BYTES)
  if (!body) {
    throw new ReviewRequestError(413, 'Pull request is too large for local review')
  }
  try {
    return JSON.parse(body.toString('utf8'))
  }
  catch {
    throw new ReviewRequestError(502, 'Invalid pull request data from GitHub')
  }
}

function hasExpectedPatchCounts(file, patch) {
  if (file.additions === 0 && file.deletions === 0) {
    return patch === ''
  }
  if (!patch.startsWith('@@ ')) {
    return false
  }
  let additions = 0
  let deletions = 0
  for (let start = 0; start < patch.length;) {
    if (patch[start] === '+') additions++
    if (patch[start] === '-') deletions++
    const end = patch.indexOf('\n', start)
    if (end < 0) break
    start = end + 1
  }
  return additions === file.additions && deletions === file.deletions
}

const GIT_PATH_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

function rawDiffPath(header, side) {
  const name = header?.slice(4).split('\t', 1)[0]
  if (name === '/dev/null') {
    return null
  }
  let path = name
  if (name?.startsWith('"')) {
    if (!name.endsWith('"')) return undefined
    const quoted = name.slice(1, -1)
    const parts = /\\([abtnvfr"\\]|[0-3][0-7]{2})|([^\\"]+)/gy
    const bytes = []
    let offset = 0
    while (offset < quoted.length) {
      const match = parts.exec(quoted)
      if (!match) return undefined
      const [, escape, literal] = match
      bytes.push(escape ? Buffer.from([GIT_PATH_ESCAPES[escape] ?? Number.parseInt(escape, 8)]) : Buffer.from(literal))
      offset = parts.lastIndex
    }
    try {
      path = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes))
    }
    catch {
      return undefined
    }
  }
  return path?.startsWith(side + '/') ? path.slice(2) : undefined
}

async function fillReviewPatches(github, token, prPath, missing) {
  const incomplete = () => new ReviewRequestError(422, 'GitHub did not provide a complete patch for this pull request')
  const response = await github.rest(token, prPath, { accept: DIFF_MEDIA })
  if (!response.ok) {
    await response.body?.cancel()
    throw incomplete()
  }
  const body = await proxyBody(response, MAX_REVIEW_RAW_DIFF_BYTES)
  if (!body) {
    throw new ReviewRequestError(413, 'Pull request raw diff is too large for local review')
  }
  const found = new Map()
  for (const section of body.toString('utf8').split(/(?:^|\n)diff --git /).slice(1)) {
    const hunk = section.indexOf('\n@@ ')
    if (hunk < 0) continue
    const headers = section.slice(0, hunk).split('\n')
    const oldPath = rawDiffPath(headers.find(line => line.startsWith('--- ')), 'a')
    const newPath = rawDiffPath(headers.find(line => line.startsWith('+++ ')), 'b')
    const name = newPath === null ? oldPath : newPath
    const item = missing.get(name)
    if (!item) continue
    const { file, previousFilename } = item
    const expectedOld = file.status === 'added' ? null : previousFilename ?? file.filename
    const expectedNew = file.status === 'removed' ? null : file.filename
    const patch = section.slice(hunk + 1)
    if (found.has(name) || oldPath !== expectedOld || newPath !== expectedNew || !hasExpectedPatchCounts(file, patch)) {
      throw incomplete()
    }
    found.set(name, patch)
  }
  if (found.size !== missing.size) {
    throw incomplete()
  }
  return found
}

function createReviewSource(github) {
  async function metadata(token, repository, number) {
    const pr = await reviewJSON(github, token, repoPath(repository) + '/pulls/' + number)
    if (pr?.number !== number || !SHA.test(pr.head?.sha ?? '') || !SHA.test(pr.base?.sha ?? '')
      || !Number.isSafeInteger(pr.changed_files) || pr.changed_files < 0 || typeof pr.title !== 'string') {
      throw new ReviewRequestError(502, 'Invalid pull request metadata from GitHub')
    }
    return pr
  }

  async function getHead(repository, number) {
    const token = await github.tokenForRepository(repository)
    return (await metadata(token, repository, number)).head.sha.toLowerCase()
  }

  async function load({ repository, number, head }) {
    const token = await github.tokenForRepository(repository)
    const pr = await metadata(token, repository, number)
    if (pr.head.sha.toLowerCase() !== head) {
      throw new ReviewRequestError(409, 'Pull request head changed. Reload the pull request.')
    }
    if (pr.changed_files > MAX_REVIEW_FILES) {
      throw new ReviewRequestError(413, 'Pull request has too many files for local review')
    }
    const prPath = repoPath(repository) + '/pulls/' + number
    const paths = new Set()
    const missing = new Map()
    const files = []
    let bytes = 0
    function addBytes(value) {
      bytes += Buffer.byteLength(value)
      if (bytes > MAX_REVIEW_JOB_BYTES) {
        throw new ReviewRequestError(413, 'Pull request exceeds the local review job size limit')
      }
    }
    for (let page = 1; page <= Math.ceil(pr.changed_files / REVIEW_FILES_PER_PAGE); page++) {
      const path = prPath + '/files?per_page=' + REVIEW_FILES_PER_PAGE + '&page=' + page
      const items = await reviewJSON(github, token, path)
      if (!Array.isArray(items) || items.length !== Math.min(REVIEW_FILES_PER_PAGE, pr.changed_files - files.length)) {
        throw new ReviewRequestError(409, 'Pull request files changed. Reload the pull request.')
      }
      for (const item of items) {
        const { filename, status, patch, additions, deletions, previous_filename: previousFilename } = item ?? {}
        if (typeof filename !== 'string' || !filename || filename.length > 4096 || /[\u0000-\u001f\u007f]/u.test(filename)
          || typeof status !== 'string' || !/^[a-z]{1,16}$/.test(status)
          || !Number.isSafeInteger(additions) || additions < 0 || !Number.isSafeInteger(deletions) || deletions < 0
          || paths.has(filename)) {
          throw new ReviewRequestError(502, 'Invalid pull request files from GitHub')
        }
        const file = { filename, status, patch: '', additions, deletions }
        addBytes(filename)
        if (additions || deletions) {
          if (typeof patch === 'string' && hasExpectedPatchCounts(file, patch)) {
            addBytes(patch)
            file.patch = patch
          }
          else {
            missing.set(filename, { file, previousFilename })
          }
        }
        paths.add(filename)
        files.push(file)
      }
    }
    if (missing.size) {
      const patches = await fillReviewPatches(github, token, prPath, missing)
      for (const [filename, patch] of patches) {
        addBytes(patch)
        missing.get(filename).file.patch = patch
      }
    }
    const latest = await metadata(token, repository, number)
    if (latest.head.sha.toLowerCase() !== head || latest.base.sha !== pr.base.sha || latest.changed_files !== pr.changed_files) {
      throw new ReviewRequestError(409, 'Pull request changed while reading its files. Reload the pull request.')
    }
    return { title: pr.title.slice(0, 512), body: typeof pr.body === 'string' ? pr.body.slice(0, 4096) : '', files }
  }

  return { getHead, load }
}

function localReviewTarget(url) {
  const path = url.pathname.slice(LOCAL_REVIEW_PREFIX.length)
  const repository = repoFromPath(path, '')
  if (!repository) {
    return undefined
  }
  const number = path.slice(repository.length + 2)
  const heads = url.searchParams.getAll('head')
  const models = url.searchParams.getAll('model')
  const [head] = heads
  const [model = DEFAULT_REVIEW_MODEL] = models
  if (path !== '/' + repository + '/' + number || !/^[1-9][0-9]{0,9}$/.test(number)
    || heads.length !== 1 || models.length > 1 || url.searchParams.size !== heads.length + models.length
    || !SHA.test(head ?? '')) {
    throw new ReviewRequestError(400, 'A pull request number and exact head SHA are required')
  }
  if (!isReviewModelId(model)) {
    throw new ReviewRequestError(400, '请选择有效的本地审查模型。')
  }
  return { repository, number: Number(number), head: head.toLowerCase(), model }
}

export function createTeamServer(credentials, { httpFetch = fetch, now = Date.now, reviewEngine } = {}) {
  const github = githubClient(credentials, httpFetch, now)
  const reviewSource = createReviewSource(github)
  const flows = new Map()
  const sessions = new Map()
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

  async function serveLocalReview(request, response, url, session) {
    let target
    try {
      const repository = repoFromPath(url.pathname, LOCAL_REVIEW_PREFIX)
      if (!repository || !session.repositories.includes(repository)) {
        sendJSON(response, 404, { message: 'Pull request unavailable' })
        return
      }
      target = localReviewTarget(url)
      if (request.method === 'POST') {
        if (request.headers.origin !== ORIGIN) {
          sendJSON(response, 403, { message: 'Invalid request origin' })
          return
        }
        if (request.headers['transfer-encoding'] || (request.headers['content-length'] ?? '0') !== '0') {
          sendJSON(response, 400, { message: 'Local review does not accept a request body' })
          return
        }
      }
      if (!reviewEngine) {
        throw new ReviewRequestError(503, 'Local review is unavailable')
      }
      const cached = request.method === 'GET' ? await reviewEngine.get(target) : undefined
      if (cached?.status === 'running') {
        sendJSON(response, 200, { ...cached, model: target.model })
        return
      }
      if (await reviewSource.getHead(target.repository, target.number) !== target.head) {
        throw new ReviewRequestError(409, 'Pull request head changed. Reload the pull request.')
      }
      const state = cached ?? await reviewEngine.start(target, () => reviewSource.load(target))
      sendJSON(response, 200, { ...state, model: target.model })
    }
    catch (error) {
      const staticMessages = {
        422: '所选本地模型当前不可用。请刷新列表并重新选择。',
        429: 'Local review is busy. Try again shortly.',
      }
      const status = error instanceof ReviewRequestError || Object.hasOwn(staticMessages, error?.status) ? error.status : 502
      const message = error instanceof ReviewRequestError ? error.message : staticMessages[status] ?? 'Local review is unavailable'
      sendJSON(response, status, target ? { status: 'failed', head: target.head, model: target.model, error: message } : { message })
    }
  }

  async function serveLocalReviewModels(response, url) {
    if (url.searchParams.size) {
      sendJSON(response, 400, { message: '模型列表接口不接受查询参数。' })
      return
    }
    if (!reviewEngine) {
      sendJSON(response, 503, { message: '本地审查暂不可用。' })
      return
    }
    try {
      const { models, defaultModel } = await reviewEngine.getModels()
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
      if (url.pathname === '/auth/logout' && request.method === 'POST') {
        logOut(request, response)
        return
      }
      const localReviewModels = url.pathname === LOCAL_REVIEW_MODELS
      const localReview = url.pathname.startsWith(LOCAL_REVIEW_PREFIX + '/') && !localReviewModels
      if (request.method !== 'GET' && !(localReview && request.method === 'POST')) {
        response.setHeader('Allow', localReview ? 'GET, POST' : url.pathname === '/auth/logout' ? 'POST' : 'GET')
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
      if (!identity && !localReview && !localReviewModels && !url.pathname.startsWith('/api/github/')) {
        sendJSON(response, 404, { message: 'Not found' })
        return
      }
      const session = await getSession(request)
      if (!session) {
        sendJSON(response, 401, { message: 'Sign in with GitHub' })
        return
      }
      if (identity) {
        const data = url.pathname === '/api/session' ? { ...session.user, repositories: session.repositories } : session.user
        sendJSON(response, 200, data)
        return
      }
      if (localReview) {
        await serveLocalReview(request, response, url, session)
        return
      }
      if (localReviewModels) {
        await serveLocalReviewModels(response, url)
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
  server.on('close', () => clearInterval(cleanup))
  return server
}

export function verifyApp(credentials, { httpFetch = fetch, now = Date.now } = {}) {
  return githubClient(credentials, httpFetch, now).checkInstallation()
}

async function runReviewOnce(credentials, reviewEngine, repository, number, model, expectedHead) {
  const source = createReviewSource(githubClient(credentials, fetch, Date.now))
  const head = await source.getHead(repository, number)
  if (expectedHead && head !== expectedHead.toLowerCase()) {
    throw new ReviewRequestError(409, 'Pull request head does not match the expected SHA')
  }
  const target = { repository, number, head, model }
  const started = await reviewEngine.start(target, () => source.load(target))
  const result = started.status === 'running' ? await reviewEngine.wait(target) : started
  if (result.status === 'completed' && await source.getHead(repository, number) !== head) {
    throw new ReviewRequestError(409, 'Pull request head changed during review')
  }
  const { status, error, reviewedFiles, skippedFiles, reviewedChunks, reviewedChangedLines } = result
  process.stdout.write(JSON.stringify({
    status, head, model, count: result.findings?.length ?? 0, reviewedFiles, skippedFiles, reviewedChunks, reviewedChangedLines, error,
  }) + '\n')
  if (result.status !== 'completed') {
    process.exitCode = 1
  }
}

async function main() {
  const credentialsDirectory = process.env.CREDENTIALS_DIRECTORY
  const credentials = await loadCredentials(credentialsDirectory)
  const args = process.argv.slice(2)
  const [command, repository, number, model = DEFAULT_REVIEW_MODEL, expectedHead] = args
  if (args.length === 1 && command === '--check-app') {
    const result = await verifyApp(credentials)
    process.stdout.write(JSON.stringify(result) + '\n')
    return
  }
  const isOneShot = args.length >= 3 && args.length <= 5 && command === '--review-pr' && REPOSITORIES.has(repository)
    && /^[1-9][0-9]{0,9}$/.test(number) && isReviewModelId(model) && (expectedHead === undefined || SHA.test(expectedHead))
  if (args.length && !isOneShot) {
    throw new ServiceError('Usage: node server.mjs [--check-app | --review-pr <owner/repo> <PR number> [model [expected head SHA]]]')
  }
  const stateDirectory = process.env.STATE_DIRECTORY
  const cliproxyApiKey = await loadCliProxyApiKey(credentialsDirectory)
  const reviewEngine = stateDirectory ? createReviewEngine({ stateDirectory, cliproxyApiKey }) : undefined
  if (isOneShot) {
    if (!reviewEngine) {
      throw new ServiceError('Set STATE_DIRECTORY to the private local review state directory')
    }
    await runReviewOnce(credentials, reviewEngine, repository, Number(number), model, expectedHead)
    return
  }
  const server = createTeamServer(credentials, { reviewEngine })
  server.listen(18783, '127.0.0.1', () => process.stdout.write('pulls.review team API listening on 127.0.0.1:18783\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write((error instanceof ServiceError ? error.message : 'Unable to initialize the team API') + '\n')
    process.exitCode = 1
  })
}
