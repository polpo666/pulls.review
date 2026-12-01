import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_REVIEW_MODEL, createReviewEngine } from './review-engine.mjs'
import { createTeamServer, loadCliProxyApiKey, verifyApp } from './server.mjs'

const origin = 'https://review.example.com'
const apiPrefix = '/api/github'
const repo = '/repos/example-team/product-platform'
const intl = '/repos/example-team/product-international'
const weapp = '/repos/example-team/product-miniapp'
const repos = new Map([[repo, 1000000001], [intl, 1000000002], [weapp, 1000000003]])
const repositoryNames = [...repos.keys()].map(path => path.slice('/repos/'.length))
const pr = repo + '/pulls/1234'
const page = '/gh/example-team/product-platform/1234'
const reviewHead = 'a'.repeat(40)
const localReview = '/api/local-review/example-team/product-platform/1234?head=' + reviewHead
const modelCatalog = '/api/local-review/models'
const selectedModel = 'local/model:v2'
const proxyModel = 'cliproxy:provider/model:v2'
const selectedReview = localReview + '&model=' + encodeURIComponent(proxyModel)
const reviewFile = {
  filename: 'src/example.js',
  status: 'modified',
  patch: '@@ -1 +1 @@\n-oldLine()\n+newLine()',
  additions: 1,
  deletions: 1,
}
const permissions = { contents: 'read', pull_requests: 'read', metadata: 'read' }
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const credentials = {
  appId: 42,
  clientId: 'test-app-client',
  clientSecret: 'test-app-secret',
  key: privateKey,
  sessionSecret: Buffer.alloc(32, 1),
}

async function fixture(t, { reviewEngine } = {}) {
  let now = 1_800_000_000_000
  const authorized = new Set(repos.keys())
  let oauthVerifier
  let selectedPermissions = permissions
  let head = reviewHead
  let nextHead
  let files = [reviewFile]
  let rawDiff
  const upstream = []
  const response = (value, status = 200) => new Response(JSON.stringify(value), { status })
  const server = createTeamServer(credentials, {
    now: () => now,
    reviewEngine,
    async httpFetch(address, options) {
      upstream.push({ address, options })
      assert.equal(options.redirect, 'error')
      const url = new URL(address)
      const auth = options.headers.Authorization
      const method = options.method
      if (url.origin === 'https://github.com') {
        assert.equal(url.pathname, '/login/oauth/access_token')
        assert.equal(method, 'POST')
        assert.equal(options.body.has('repository_id'), false)
        assert.equal(options.body.get('redirect_uri'), origin + '/auth/callback')
        assert.equal(options.body.get('code'), 'test_callback_code')
        assert.equal(options.body.get('client_secret'), credentials.clientSecret)
        oauthVerifier = options.body.get('code_verifier')
        return response({ access_token: 'ghu_testing', expires_in: 28800 })
      }
      assert.equal(url.origin, 'https://api.github.com')
      if (url.pathname === '/user') {
        assert.equal(auth, 'Bearer ghu_testing')
        return response({ login: 'team-member', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' })
      }
      if (repos.has(url.pathname)) {
        assert.equal(auth, 'Bearer ghu_testing')
        return authorized.has(url.pathname)
          ? response({ full_name: url.pathname.slice('/repos/'.length), id: repos.get(url.pathname), private: true }) : response({}, 404)
      }
      const repoApi = [...repos.keys()].find(path => url.pathname.startsWith(path + '/'))
      if (repoApi && url.pathname === repoApi + '/pulls') {
        assert.equal(auth, 'Bearer ghu_testing')
        assert.equal(url.search, '?state=all&per_page=1')
        return response([])
      }
      if (url.pathname.endsWith('/installation') || url.pathname === '/app/installations/123/access_tokens') {
        const [header, claims, signature] = auth.slice('Bearer '.length).split('.')
        assert.equal(verify('RSA-SHA256', Buffer.from(header + '.' + claims), publicKey, Buffer.from(signature, 'base64url')), true)
        assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, credentials.clientId)
      }
      if (repoApi && url.pathname === repoApi + '/installation') {
        return response({
          id: 123, app_id: credentials.appId, suspended_at: null, repository_selection: 'selected',
          permissions: selectedPermissions, account: { login: 'example-team' },
        })
      }
      if (url.pathname === '/app/installations/123/access_tokens') {
        assert.equal(method, 'POST')
        const payload = JSON.parse(options.body)
        assert.deepEqual(payload.permissions, { contents: 'read', pull_requests: 'read' })
        assert.equal(payload.repository_ids.length, 1)
        assert.ok([...repos.values()].includes(payload.repository_ids[0]))
        return response({ token: 'ghs_42_repo' + payload.repository_ids[0] + '.jwt.signature', permissions, expires_at: new Date(now + 3600_000).toISOString() })
      }
      assert.equal(method, 'GET')
      const searchRepo = url.pathname === '/search/issues' ? [...repos.keys()]
        .find(path => url.searchParams.get('q') === 'repo:' + path.slice('/repos/'.length) + ' is:pr is:open') : undefined
      assert.equal(auth, 'Bearer ghs_42_repo' + repos.get(repoApi ?? searchRepo) + '.jwt.signature')
      if (url.pathname === repo + '/contents/src/example.html') {
        assert.equal(options.headers.Accept, 'application/vnd.github.raw')
        assert.equal(url.searchParams.get('ref'), 'a'.repeat(40))
        return new Response('<p>repository file</p>', { headers: { 'Content-Type': 'text/html' } })
      }
      if (url.pathname === '/search/issues') {
        assert.ok(searchRepo)
        return response({ items: [{ number: 1234 }], total_count: 1 })
      }
      if (reviewEngine && url.pathname === pr + '/files') {
        assert.equal(url.searchParams.get('per_page'), '50')
        const page = Number(url.searchParams.get('page'))
        assert.ok(Number.isSafeInteger(page) && page > 0)
        if (nextHead) {
          head = nextHead
        }
        return response(files.slice((page - 1) * 50, page * 50))
      }
      if (reviewEngine && url.pathname === pr && options.headers.Accept === 'application/vnd.github.diff') {
        return rawDiff === undefined ? response({}, 406) : new Response(rawDiff)
      }
      assert.equal(url.pathname, repoApi + '/pulls/1234')
      if (reviewEngine) {
        return response({
          number: 1234, title: 'Review title', body: 'Review description',
          head: { sha: head }, base: { sha: 'b'.repeat(40) }, changed_files: files.length,
        })
      }
      return response({ number: 1234 })
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    await once(server, 'close')
  })

  function call(path, { method, headers } = {}) {
    return new Promise((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, response => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString(),
        }))
        response.on('error', reject)
      })
      client.on('error', reject)
      client.end()
    })
  }

  async function start({ path = '/auth/login', originalPath = page } = {}) {
    const redirect = await call(path, { headers: { 'X-Original-URI': originalPath } })
    assert.equal(redirect.status, 303)
    const location = new URL(redirect.headers.location)
    assert.equal(location.origin, 'https://github.com')
    assert.equal(location.pathname, '/login/oauth/authorize')
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(location.searchParams.get('redirect_uri'), origin + '/auth/callback')
    assert.match(redirect.headers['set-cookie'][0], /Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax/)
    return {
      cookie: redirect.headers['set-cookie'][0].split(';')[0],
      state: location.searchParams.get('state'),
      challenge: location.searchParams.get('code_challenge'),
    }
  }

  async function finish(flow, state = flow.state) {
    return call('/auth/callback?code=test_callback_code&state=' + state, { headers: { Cookie: flow.cookie } })
  }

  async function login() {
    const flow = await start()
    const callback = await finish(flow)
    assert.equal(callback.status, 303)
    assert.equal(callback.headers.location, page)
    assert.equal(createHash('sha256').update(oauthVerifier).digest('base64url'), flow.challenge)
    const header = callback.headers['set-cookie'].find(item => item.startsWith('__Host-cr-session='))
    assert.match(header, /Path=\/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax/)
    assert.doesNotMatch(header, /ghu_|ghs_|test-app-secret/)
    return header.split(';')[0]
  }

  return {
    call, login, start, finish, upstream,
    revoke: path => {
      if (path) authorized.delete(path)
      else authorized.clear()
      now += 5 * 60_000
    },
    deny: path => {
      if (path) authorized.delete(path)
      else authorized.clear()
    },
    overprivilege: () => { selectedPermissions = { ...permissions, issues: 'write' } },
    setHeadAfterFiles: sha => { nextHead = sha },
    setFiles: value => { files = value },
    setRawDiff: value => { rawDiff = value },
  }
}

test('requires a team session and exposes no anonymous upstream path', async t => {
  const { call, upstream } = await fixture(t)
  for (const path of ['/api/session', apiPrefix + '/user', apiPrefix + pr]) {
    const result = await call(path, { headers: { Authorization: 'Bearer browser-supplied-token' } })
    assert.equal(result.status, 401)
    assert.equal(result.headers['cache-control'], 'no-store')
  }
  assert.equal((await call(apiPrefix + pr, { method: 'POST' })).status, 405)
  assert.equal((await call('/unrelated')).status, 404)
  assert.equal(upstream.length, 0)
})

test('verifies session identity and reads the PR with the scoped App token', async t => {
  const { call, login, upstream } = await fixture(t)
  const cookie = await login()
  const headers = { Cookie: cookie }
  const identity = await call('/api/session', { headers })
  assert.equal(identity.status, 200)
  assert.deepEqual(JSON.parse(identity.body), {
    login: 'team-member', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', repositories: repositoryNames,
  })
  const diff = await call(apiPrefix + pr, { headers: { ...headers, Authorization: 'Bearer browser-supplied-token' } })
  assert.equal(diff.status, 200)
  assert.deepEqual(JSON.parse(diff.body), { number: 1234 })
  assert.equal(diff.headers['cache-control'], 'no-store')
  assert.doesNotMatch(JSON.stringify(diff), /ghu_|ghs_|browser-supplied-token/)
  assert.equal((await call(apiPrefix + pr, { headers })).status, 200)
  assert.equal(upstream.filter(item => item.address.includes('/access_tokens')).length, 1)
})

test('requires the signed login state and consumes valid callbacks once', async t => {
  const { start, finish, upstream } = await fixture(t)
  const wrong = await start()
  assert.equal((await finish(wrong, 'wrong')).status, 400)
  assert.equal(upstream.length, 0)
  const good = await start({ path: '/auth/login?returnTo=https%3A%2F%2Fexample.invalid' })
  const callback = await finish(good)
  assert.equal(callback.status, 303)
  assert.equal(callback.headers.location, '/')
  const used = upstream.length
  assert.equal((await finish(good)).status, 400)
  assert.equal(upstream.length, used)
})

test('denies login without repository access and expires a revoked session', async t => {
  const first = await fixture(t)
  first.deny()
  assert.equal((await first.finish(await first.start())).status, 403)
  assert.equal(first.upstream.some(item => item.address.endsWith('/user')), false)
  const second = await fixture(t)
  const cookie = await second.login()
  second.revoke()
  assert.equal((await second.call(apiPrefix + pr, { headers: { Cookie: cookie } })).status, 401)
  assert.equal(second.upstream.some(item => item.address.includes('/access_tokens')), false)
})

test('scopes installation tokens per repo and honors partial access and revocation', async t => {
  const testSite = await fixture(t)
  testSite.deny(weapp)
  const unauthorizedFlow = await testSite.start({ originalPath: '/gh/example-team/product-miniapp/1234' })
  assert.equal((await testSite.finish(unauthorizedFlow)).headers.location, '/')
  const headers = { Cookie: await testSite.login() }
  const session = () => testSite.call('/api/session', { headers }).then(response => JSON.parse(response.body))
  assert.deepEqual((await session()).repositories, repositoryNames.slice(0, 2))
  assert.equal((await testSite.call(apiPrefix + weapp + '/pulls/1234', { headers })).status, 404)
  const deniedSearch = new URLSearchParams({
    q: 'repo:example-team/product-miniapp is:pr is:open', sort: 'updated', order: 'desc', per_page: '100', page: '1',
  })
  assert.equal((await testSite.call(apiPrefix + '/search/issues?' + deniedSearch, { headers })).status, 404)
  assert.equal((await testSite.call(apiPrefix + pr, { headers })).status, 200)
  assert.equal((await testSite.call(apiPrefix + intl + '/pulls/1234', { headers })).status, 200)
  assert.deepEqual(testSite.upstream.filter(item => item.address.endsWith('/access_tokens')).map(item => JSON.parse(item.options.body).repository_ids), [[1000000001], [1000000002]])
  testSite.revoke(intl)
  assert.deepEqual((await session()).repositories, repositoryNames.slice(0, 1))
  assert.equal((await testSite.call(apiPrefix + intl + '/pulls/1234', { headers })).status, 404)
  assert.equal((await testSite.call(apiPrefix + pr, { headers })).status, 200)
})

test('restricts requests to the fixed repo and serves raw file contents as plain text', async t => {
  const { call, login, upstream } = await fixture(t)
  const headers = { Cookie: await login() }
  const before = upstream.length
  for (const path of [
    '/repos/example-team/another/pulls/1',
    repo + '/actions/secrets',
    pr + '?unknown=1',
    '/search/issues?q=is%3Apr',
    repo + '/contents/src/example.html?ref=main',
  ]) {
    assert.equal((await call(apiPrefix + path, { headers })).status, 404)
  }
  assert.equal((await call(apiPrefix + pr + '/reviews', { method: 'POST', headers })).status, 405)
  assert.equal(upstream.length, before)
  const search = await call(apiPrefix + '/search/issues?' + new URLSearchParams({
    q: 'repo:example-team/product-platform is:pr is:open', sort: 'updated', order: 'desc', per_page: '100', page: '1',
  }), { headers })
  assert.equal(search.status, 200)
  assert.deepEqual(JSON.parse(search.body), { items: [{ number: 1234 }], total_count: 1 })
  const content = await call(apiPrefix + repo + '/contents/src/example.html?ref=' + 'a'.repeat(40), {
    headers: { ...headers, Accept: 'text/html' },
  })
  assert.equal(content.status, 200)
  assert.equal(content.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(content.headers['x-content-type-options'], 'nosniff')
  assert.equal(content.body, '<p>repository file</p>')
})

test('fails closed with an overprivileged installation', async t => {
  const { call, login, overprivilege, upstream } = await fixture(t)
  const headers = { Cookie: await login() }
  overprivilege()
  assert.equal((await call(apiPrefix + pr, { headers })).status, 502)
  assert.equal(upstream.some(item => item.address.includes('/access_tokens')), false)
})

test('logout verifies the Origin and revokes the server session', async t => {
  const { call, login } = await fixture(t)
  const headers = { Cookie: await login() }
  assert.equal((await call('/auth/logout', { method: 'POST', headers: { ...headers, Origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await call('/api/session', { headers })).status, 200)
  const logout = await call('/auth/logout', { method: 'POST', headers: { ...headers, Origin: origin } })
  assert.equal(logout.status, 303)
  assert.equal(logout.headers.location, '/auth/signed-out')
  assert.equal((await call('/auth/signed-out')).status, 200)
  assert.equal((await call('/api/session', { headers })).status, 401)
})

function appCheckFixture({ anonymousStatus = 404, properties = {} } = {}) {
  const calls = []
  const now = 1_800_000_000_000
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status })
  return {
    calls,
    run: () => verifyApp(credentials, {
      now: () => now,
      async httpFetch(address, options) {
        const url = new URL(address)
        const auth = options.headers.Authorization
        calls.push(url.pathname)
        assert.equal(url.origin, 'https://api.github.com')
        if (url.pathname === '/apps/team-review-check') {
          assert.equal(Object.hasOwn(options.headers, 'Authorization'), false)
          return json({}, anonymousStatus)
        }
        if (url.pathname === '/app') {
          assert.match(auth, /^Bearer [^\s.]+\.[^\s.]+\.[^\s.]+$/)
          return json({
            id: credentials.appId,
            owner: { login: 'example-team', type: 'Organization' },
            permissions,
            slug: 'team-review-check',
            events: [],
            ...properties,
          })
        }
        if ([...repos.keys()].some(path => url.pathname === path + '/installation')) {
          return json({
            id: 123, app_id: credentials.appId, suspended_at: null, repository_selection: 'selected',
            account: { login: 'example-team' }, permissions,
          })
        }
        if (url.pathname === '/app/installations/123/access_tokens') {
          const payload = JSON.parse(options.body)
          const scope = payload.repository_ids?.[0] ?? 'all'
          return json({ token: 'ghs_42_repo' + scope + '.jwt.signature', permissions, expires_at: new Date(now + 3600_000).toISOString() })
        }
        if (url.pathname === '/installation/repositories') {
          assert.equal(auth, 'Bearer ghs_42_repoall.jwt.signature')
          return json({
            total_count: repos.size,
            repositories: [...repos].map(([path, id]) => ({ full_name: path.slice('/repos/'.length), id, private: true })),
          })
        }
        if (url.pathname === pr) {
          assert.equal(auth, 'Bearer ghs_42_repo1000000001.jwt.signature')
          return json({ number: 1234 })
        }
        const path = [...repos.keys()].find(item => url.pathname === item + '/pulls')
        assert.ok(path)
        assert.equal(auth, 'Bearer ghs_42_repo' + repos.get(path) + '.jwt.signature')
        return json([])
      },
    }),
  }
}

test('verifies an App whose metadata omits visibility using anonymous lookup', async () => {
  const { run, calls } = appCheckFixture()
  const result = await run()
  assert.deepEqual(result.repositories, repositoryNames)
  assert.equal(calls[1], '/apps/team-review-check')
  assert.equal(calls.at(-1), pr)
})

test('rejects an anonymously visible App when metadata omits visibility', async () => {
  const { run, calls } = appCheckFixture({ anonymousStatus: 200 })
  await assert.rejects(run, /must be inaccessible to unauthenticated users/)
  assert.deepEqual(calls, ['/app', '/apps/team-review-check'])
})

test('rejects a known public App or an App subscribed to events', async () => {
  for (const properties of [{ public: true }, { visibility: 'public' }, { public: false, events: ['pull_request'] }]) {
    const { run, calls } = appCheckFixture({ properties })
    await assert.rejects(run, /must be private/)
    assert.deepEqual(calls, ['/app'])
  }
})

test('local review requires repo membership and a same-origin start', async t => {
  const engineCalls = []
  const reviewEngine = {
    get: async target => { engineCalls.push(target) },
    start: async target => { engineCalls.push(target) },
  }
  const site = await fixture(t, { reviewEngine })
  const anonymous = await site.call(localReview)
  assert.equal(anonymous.status, 401)
  assert.equal((await site.call(localReview, { method: 'POST' })).status, 401)
  site.deny(weapp)
  const member = { Cookie: await site.login() }
  const noAccess = localReview.replace('product-platform', 'product-miniapp')
  assert.equal((await site.call(noAccess, { headers: member })).status, 404)
  assert.equal((await site.call(noAccess, { method: 'POST', headers: { ...member, Origin: origin } })).status, 404)
  assert.equal((await site.call(localReview, { method: 'POST', headers: member })).status, 403)
  assert.equal((await site.call(localReview, { method: 'POST', headers: { ...member, Origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await site.call(localReview + '&head=' + reviewHead, { headers: member })).status, 400)
  assert.deepEqual(engineCalls, [])
  assert.equal(site.upstream.some(item => item.address.includes('/access_tokens')), false)
})

test('the model catalog is authenticated, read-only and exposes model IDs and source enums only', async t => {
  let calls = 0
  let unavailable = false
  const reviewEngine = {
    async getModels() {
      calls++
      if (unavailable) {
        throw new Error('internal-only catalog load details')
      }
      return {
        models: [
          { id: DEFAULT_REVIEW_MODEL, source: 'lm' },
          { id: selectedModel, source: 'lm', alias: 'internal alias' },
          { id: proxyModel, source: 'cliproxy', apiKey: 'internal secret', baseUrl: 'https://example.invalid' },
          { id: 'unrecognized-provider-model', source: 'unknown' },
        ],
        defaultModel: DEFAULT_REVIEW_MODEL,
      }
    },
  }
  const site = await fixture(t, { reviewEngine })
  assert.equal((await site.call(modelCatalog, { headers: { Authorization: 'Bearer browser-supplied-token' } })).status, 401)
  assert.equal(calls, 0)
  const headers = { Cookie: await site.login(), Origin: origin }
  const invalidMethod = await site.call(modelCatalog, { method: 'POST', headers })
  assert.equal(invalidMethod.status, 405)
  assert.equal(invalidMethod.headers.allow, 'GET')
  assert.equal((await site.call(modelCatalog + '?model=unused', { headers })).status, 400)
  assert.equal(calls, 0)
  const catalog = await site.call(modelCatalog, { headers })
  assert.equal(catalog.status, 200)
  assert.equal(catalog.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(catalog.body), {
    models: [
      { id: DEFAULT_REVIEW_MODEL, source: 'lm' },
      { id: selectedModel, source: 'lm' },
      { id: proxyModel, source: 'cliproxy' },
    ],
    defaultModel: DEFAULT_REVIEW_MODEL,
  })
  assert.equal(calls, 1)
  unavailable = true
  const failure = await site.call(modelCatalog, { headers })
  assert.equal(failure.status, 502)
  assert.match(JSON.parse(failure.body).message, /无法读取本地模型列表/)
  assert.doesNotMatch(failure.body, /internal-only catalog/)
  assert.equal(site.upstream.some(item => item.address.includes('/access_tokens')), false)
})

test('CLIProxy credentials are optional and reject malformed values without disclosing content', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pulls-review-credentials-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const credential = join(directory, 'cliproxy-api-key')
  assert.equal(await loadCliProxyApiKey(directory), undefined)
  await writeFile(credential, 'fixture-token-24\n', { mode: 0o600 })
  assert.equal(await loadCliProxyApiKey(directory), 'fixture-token-24')
  for (const invalid of ['', 'fixture-token-24\nnot-a-header']) {
    await writeFile(credential, invalid, { mode: 0o600 })
    await assert.rejects(() => loadCliProxyApiKey(directory), {
      message: 'CLIProxy API credential format is invalid',
    })
  }
})

test('review GET and POST pass exactly one validated model ID to the engine', async t => {
  const requests = []
  const reviewEngine = {
    async get(target) {
      requests.push(target)
      return { status: 'idle', head: target.head }
    },
    async start(target) {
      requests.push(target)
      const error = new Error('internal-only model validation details')
      error.status = 422
      throw error
    },
  }
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  for (const suffix of ['&model=', '&model=one&model=two', '&model=https%3A%2F%2Fexample.invalid', '&apiKey=abc']) {
    assert.equal((await site.call(localReview + suffix, { headers })).status, 400)
  }
  assert.deepEqual(requests, [])
  const selected = await site.call(selectedReview, { headers })
  assert.equal(selected.status, 200)
  assert.deepEqual(JSON.parse(selected.body), { status: 'idle', head: reviewHead, model: proxyModel })
  const rejected = await site.call(selectedReview, { method: 'POST', headers })
  assert.equal(rejected.status, 422)
  assert.deepEqual(JSON.parse(rejected.body), {
    status: 'failed', head: reviewHead, model: proxyModel, error: '所选本地模型当前不可用。请刷新列表并重新选择。',
  })
  assert.deepEqual(requests, Array(2).fill({
    repository: 'example-team/product-platform', number: 1234, head: reviewHead, model: proxyModel,
  }))
})

test('local review starts from authoritative GitHub files and checks the head before and after reading them', async t => {
  const steps = []
  let currentStatus = 'idle'
  const reviewEngine = {
    get: async target => ({ status: currentStatus, head: target.head }),
    async start(target, loadInput) {
      steps.push(target)
      const input = await loadInput()
      steps.push(input)
      return { status: 'running', head: target.head }
    },
  }
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  const idle = await site.call(localReview, { headers })
  assert.equal(idle.status, 200)
  assert.equal(idle.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(idle.body), { status: 'idle', head: reviewHead, model: DEFAULT_REVIEW_MODEL })
  const started = await site.call(localReview, { method: 'POST', headers })
  assert.equal(started.status, 200)
  assert.deepEqual(JSON.parse(started.body), { status: 'running', head: reviewHead, model: DEFAULT_REVIEW_MODEL })
  assert.deepEqual(steps, [
    { repository: 'example-team/product-platform', number: 1234, head: reviewHead, model: DEFAULT_REVIEW_MODEL },
    { title: 'Review title', body: 'Review description', files: [reviewFile] },
  ])
  const stale = await site.call(localReview.replace(reviewHead, 'c'.repeat(40)), { method: 'POST', headers })
  assert.equal(stale.status, 409)
  assert.equal(steps.length, 2)
  site.setHeadAfterFiles('d'.repeat(40))
  const changed = await site.call(localReview, { method: 'POST', headers })
  assert.equal(changed.status, 409)
  assert.match(JSON.parse(changed.body).error, /changed while reading/)
  assert.equal(steps.length, 3)
  const upstreamBeforeRunningPoll = site.upstream.length
  currentStatus = 'running'
  assert.equal((await site.call(localReview, { headers })).status, 200)
  assert.equal(site.upstream.length, upstreamBeforeRunningPoll)
  currentStatus = 'completed'
  assert.equal((await site.call(localReview, { headers })).status, 409)
})

test('rejects incomplete patches and independently bounds each GitHub page and the whole review job', async t => {
  let inputs = 0
  const reviewEngine = {
    async start(target, loadInput) {
      await loadInput()
      inputs++
      return { status: 'running', head: target.head }
    },
  }
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  site.setFiles([{ ...reviewFile, patch: undefined }])
  assert.equal((await site.call(localReview, { method: 'POST', headers })).status, 422)
  site.setFiles([{ ...reviewFile, patch: 'x'.repeat(2 * 1024 * 1024) }])
  const pageTooLarge = await site.call(localReview, { method: 'POST', headers })
  assert.equal(pageTooLarge.status, 413)
  assert.match(JSON.parse(pageTooLarge.body).error, /too large/)
  const patch = '@@ -0,0 +1 @@\n+' + 'x'.repeat(36 * 1024)
  const files = Array.from({ length: 90 }, (_, index) => ({
    filename: 'src/large-' + index + '.txt', status: 'added', patch, additions: 1, deletions: 0,
  }))
  assert.ok(Buffer.byteLength(patch) * files.length > 3 * 1024 * 1024)
  site.setFiles(files)
  const jobTooLarge = await site.call(localReview, { method: 'POST', headers })
  assert.equal(jobTooLarge.status, 413)
  assert.match(JSON.parse(jobTooLarge.body).error, /job size limit/)
  site.setFiles(Array(501).fill(reviewFile))
  const tooManyFiles = await site.call(localReview, { method: 'POST', headers })
  assert.equal(tooManyFiles.status, 413)
  assert.match(JSON.parse(tooManyFiles.body).error, /too many files/)
  assert.equal(inputs, 0)
})

test('passes a complete multi-page patch larger than the former single-request budget to the chunking engine', async t => {
  let input
  const reviewEngine = {
    async start(target, loadInput) {
      input = await loadInput()
      return { status: 'running', head: target.head }
    },
  }
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  const patch = '@@ -0,0 +1 @@\n+' + 'x'.repeat(5000)
  const files = Array.from({ length: 61 }, (_, index) => ({
    filename: 'src/large-' + index + '.txt', status: 'added', patch, additions: 1, deletions: 0,
  }))
  assert.ok(Buffer.byteLength(patch) * files.length > 256 * 1024)
  site.setFiles(files)
  const result = await site.call(localReview, { method: 'POST', headers })
  assert.equal(result.status, 200, result.body)
  assert.deepEqual(input.files, files)
  assert.deepEqual(site.upstream.map(item => new URL(item.address)).filter(url => url.pathname === pr + '/files')
    .map(url => url.searchParams.get('page')), ['1', '2'])
})

test('recovers matching GitHub raw patches for omitted and truncated text before review', async t => {
  let input
  const reviewEngine = {
    async start(target, loadInput) {
      input = await loadInput()
      return { status: 'running', head: target.head }
    },
  }
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  const renamed = {
    filename: 'src/café moved.js', previous_filename: 'src/café.js', status: 'renamed',
    patch: '@@ -1 +1 @@\n-oldLine()', additions: 1, deletions: 1,
  }
  const deleted = {
    filename: 'src/space file.txt', status: 'removed', additions: 0, deletions: 1,
  }
  const raw = [
    'diff --git "a/src/caf\\303\\251.js" "b/src/caf\\303\\251 moved.js"',
    'similarity index 90%',
    '--- "a/src/caf\\303\\251.js"',
    '+++ "b/src/caf\\303\\251 moved.js"',
    '@@ -1 +1 @@',
    '-oldLine()',
    '+newLine()',
    'diff --git a/src/space file.txt b/src/space file.txt',
    'deleted file mode 100644',
    '--- a/src/space file.txt\t',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-deleted line',
  ].join('\n')
  site.setFiles([renamed, deleted])
  site.setRawDiff(raw)
  assert.equal((await site.call(localReview, { method: 'POST', headers })).status, 200)
  assert.deepEqual(input.files, [
    { filename: renamed.filename, status: 'renamed', patch: reviewFile.patch, additions: 1, deletions: 1 },
    { ...deleted, patch: '@@ -1 +0,0 @@\n-deleted line' },
  ])
  const before = site.upstream.slice(-4)
  assert.deepEqual(before.map(item => [new URL(item.address).pathname, item.options.headers.Accept]), [
    [pr, 'application/vnd.github+json'],
    [pr + '/files', 'application/vnd.github+json'],
    [pr, 'application/vnd.github.diff'],
    [pr, 'application/vnd.github+json'],
  ])
  site.setRawDiff(raw.replace('--- "a/src/caf\\303\\251.js"', '--- a/src/not-the-original.js'))
  assert.equal((await site.call(localReview, { method: 'POST', headers })).status, 422)
  site.setRawDiff(raw.replace('-deleted line', ' unmodified line'))
  assert.equal((await site.call(localReview, { method: 'POST', headers })).status, 422)
})

test('returns a bounded busy response if local review capacity is exhausted', async t => {
  const reviewEngine = {
    async start() {
      const error = new Error('internal-only details')
      error.status = 429
      throw error
    },
  }
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  const busy = await site.call(localReview, { method: 'POST', headers })
  assert.equal(busy.status, 429)
  assert.deepEqual(JSON.parse(busy.body), {
    status: 'failed', head: reviewHead, model: DEFAULT_REVIEW_MODEL, error: 'Local review is busy. Try again shortly.',
  })
})

test('runs an end-to-end private result through the actual engine and HTTP API', async t => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'pulls-review-integration-'))
  t.after(() => rm(stateDirectory, { recursive: true, force: true }))
  const finding = {
    file: reviewFile.filename, line: 1, severity: 'medium', title: 'Example', evidence: 'Example consequence.',
  }
  const reviewEngine = createReviewEngine({
    stateDirectory,
    async httpFetch(address, requestOptions) {
      assert.equal(requestOptions.redirect, 'error')
      assert.equal(requestOptions.headers.Authorization, undefined)
      if (address === 'https://models.example.com/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: DEFAULT_REVIEW_MODEL }] }))
      }
      assert.equal(address, 'https://models.example.com/v1/chat/completions')
      const { messages, model } = JSON.parse(requestOptions.body)
      assert.equal(model, DEFAULT_REVIEW_MODEL)
      assert.deepEqual(JSON.parse(messages[1].content).files, [{ file: reviewFile.filename, patch: reviewFile.patch }])
      const output = { findings: [{ ...finding, quote: 'newLine()' }] }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] }))
    },
  })
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  const started = await site.call(localReview, { method: 'POST', headers })
  assert.equal(started.status, 200)
  assert.equal(JSON.parse(started.body).status, 'running')
  const target = { repository: 'example-team/product-platform', number: 1234, head: reviewHead }
  assert.equal((await reviewEngine.wait(target)).status, 'completed')
  const completed = await site.call(localReview, { headers })
  assert.equal(completed.status, 200)
  assert.deepEqual(JSON.parse(completed.body).findings, [finding])
  const file = await stat(join(stateDirectory, 'example-team__product-platform-1234-' + reviewHead + '.json'))
  assert.equal(file.mode & 0o777, 0o600)
})

test('reviews all 151 paginated files with the selected CLIProxy model and a recovered patch', async t => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'pulls-review-large-integration-'))
  t.after(() => rm(stateDirectory, { recursive: true, force: true }))
  const proxy = 'https://model-proxy.example.com/v1'
  const model = 'gpt-6.2-sol'
  const requestedModel = 'cliproxy:' + model
  const reviewedNames = new Set()
  let chunks = 0
  const reviewEngine = createReviewEngine({
    stateDirectory, cliproxyApiKey: 'fixture-only-key',
    async httpFetch(address, options) {
      if (address === 'https://models.example.com/v1/models') {
        return Response.json({ data: [{ id: DEFAULT_REVIEW_MODEL }] })
      }
      assert.equal(options.headers.Authorization, 'Bearer fixture-only-key')
      if (address === proxy + '/models') {
        return Response.json({ data: [{ id: model }] })
      }
      assert.equal(address, proxy + '/chat/completions')
      assert.ok(Buffer.byteLength(options.body) <= 128 * 1024)
      const body = JSON.parse(options.body)
      assert.equal(body.model, model)
      for (const { file } of JSON.parse(body.messages[1].content).files) {
        reviewedNames.add(file)
      }
      chunks++
      return Response.json({ choices: [{ message: { content: '{"findings":[]}' }, finish_reason: 'stop' }] })
    },
  })
  const site = await fixture(t, { reviewEngine })
  const headers = { Cookie: await site.login(), Origin: origin }
  const patch = '@@ -0,0 +1 @@\n+' + 'x'.repeat(3800)
  const files = Array.from({ length: 150 }, (_, index) => ({
    filename: 'src/large-' + index + '.txt', status: 'added', patch, additions: 1, deletions: 0,
  }))
  const omitted = { filename: 'src/deletion-heavy.txt', status: 'modified', additions: 87, deletions: 3700 }
  files.push(omitted)
  site.setFiles(files)
  site.setRawDiff([
    'diff --git a/' + omitted.filename + ' b/' + omitted.filename,
    '--- a/' + omitted.filename,
    '+++ b/' + omitted.filename,
    '@@ -1,3700 +1,87 @@',
    ...Array(omitted.deletions).fill('-' + 'x'.repeat(46)),
    ...Array(omitted.additions).fill('+' + 'y'.repeat(46)),
  ].join('\n'))
  const reviewURL = localReview + '&model=' + encodeURIComponent(requestedModel)
  const started = await site.call(reviewURL, { method: 'POST', headers })
  assert.equal(started.status, 200)
  assert.equal(JSON.parse(started.body).status, 'running')
  const target = { repository: 'example-team/product-platform', number: 1234, head: reviewHead, model: requestedModel }
  assert.equal((await reviewEngine.wait(target)).status, 'completed')
  const completed = await site.call(reviewURL, { headers })
  assert.equal(completed.status, 200)
  const result = JSON.parse(completed.body)
  assert.equal(result.model, requestedModel)
  assert.equal(result.reviewedFiles, 151)
  assert.equal(result.skippedFiles, 0)
  assert.equal(result.reviewedChangedLines, files.length - 1 + omitted.additions + omitted.deletions)
  assert.equal(result.reviewedChunks, chunks)
  assert.ok(chunks > 1)
  assert.deepEqual(reviewedNames, new Set(files.map(file => file.filename)))
})
