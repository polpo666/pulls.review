import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_REVIEW_MODEL } from './ai-models.mjs'
import { createTeamServer, loadCliProxyApiKey, loadLanGatewayKey, verifyApp } from './server.mjs'

const origin = 'https://review.example.com'
const fixtureGatewayKey = 'a1'.repeat(32)
const apiPrefix = '/api/github'
const repo = '/repos/example-team/product-platform'
const intl = '/repos/example-team/product-international'
const weapp = '/repos/example-team/product-miniapp'
const handoff = '/repos/example-team/product-webapp-handoff'
const repos = new Map([[repo, 1000000001], [intl, 1000000002], [weapp, 1000000003], [handoff, 1000000004]])
const repositoryNames = [...repos.keys()].map(path => path.slice('/repos/'.length))
const pr = repo + '/pulls/1234'
const page = '/gh/example-team/product-platform/1234'
const reviewHead = 'a'.repeat(40)
const analysis = '/api/ai/analysis/example-team/product-platform/1234?head=' + reviewHead + '&model=' + DEFAULT_REVIEW_MODEL + '&locale=zh-CN'
const modelCatalogPath = '/api/ai/models'
const selectedModel = 'local/model:v2'
const proxyModel = 'cliproxy:provider/model:v2'
const baseHead = 'b'.repeat(40)
const mergeHead = 'c'.repeat(40)
const permissions = { contents: 'read', pull_requests: 'read', metadata: 'read' }
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const credentials = {
  appId: 42,
  clientId: 'test-app-client',
  clientSecret: 'test-app-secret',
  key: privateKey,
  sessionSecret: Buffer.alloc(32, 1),
}

async function fixture(t, { aiRuntime, modelCatalog, accessMode, lanGatewayKey, peerAddress } = {}) {
  let now = 1_800_000_000_000
  const authorized = new Set(repos.keys())
  let oauthVerifier
  let selectedPermissions = permissions
  let head = reviewHead
  let base = baseHead
  const upstream = []
  const response = (value, status = 200) => new Response(JSON.stringify(value), { status })
  const server = createTeamServer(credentials, {
    accessMode,
    lanGatewayKey,
    now: () => now,
    aiRuntime,
    modelCatalog,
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
      if (aiRuntime && (url.pathname === pr + '/files' || url.pathname === pr + '/commits')) {
        assert.equal(url.search, '?per_page=100&page=1')
        return response([])
      }
      if (aiRuntime && url.pathname === repo + '/compare/' + base + '...' + head) {
        assert.equal(url.search, '?per_page=1&page=2')
        return response({ merge_base_commit: { sha: mergeHead } })
      }
      assert.equal(url.pathname, repoApi + '/pulls/1234')
      if (aiRuntime) {
        return response({ number: 1234, head: { sha: head }, base: { sha: base } })
      }
      return response({ number: 1234 })
    },
  })
  if (peerAddress) {
    server.prependListener('request', incoming => {
      Object.defineProperty(incoming.socket, 'remoteAddress', { value: peerAddress })
    })
  }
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
    advanceTime: milliseconds => { now += milliseconds },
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
    setHead: sha => { head = sha },
    setBase: sha => { base = sha },
  }
}

test('requires a team session and exposes no anonymous upstream path', async t => {
  const { call, upstream } = await fixture(t, { lanGatewayKey: fixtureGatewayKey })
  assert.equal((await call('/api/session', { headers: { 'X-Pulls-Review-Access': 'lan' } })).status, 401)
  assert.equal((await call('/api/session', { headers: { 'X-Pulls-Review-Access': fixtureGatewayKey } })).status, 401)
  for (const path of ['/api/session', apiPrefix + '/user', apiPrefix + pr]) {
    const result = await call(path, { headers: { Authorization: 'Bearer browser-supplied-token' } })
    assert.equal(result.status, 401)
    assert.equal(result.headers['cache-control'], 'no-store')
  }
  assert.equal((await call(apiPrefix + pr, { method: 'POST' })).status, 405)
  assert.equal((await call('/unrelated')).status, 404)
  assert.equal(upstream.length, 0)
})

test('LAN access requires one valid local gateway credential and uses the read-only repository allowlist', async t => {
  const headers = { 'X-Pulls-Review-Access': fixtureGatewayKey }
  const runNativeAnalysis = async () => ({ result: { overallSummary: 'Fixture grouping' }, transcript: [] })
  const site = await fixture(t, {
    accessMode: 'lan', lanGatewayKey: fixtureGatewayKey,
    aiRuntime: mockRuntime(runNativeAnalysis), modelCatalog: mockCatalog([DEFAULT_REVIEW_MODEL]),
  })
  assert.equal((await site.call('/api/session')).status, 401)
  assert.equal((await site.call('/api/session', { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 401)
  for (const access of ['lan', 'b'.repeat(64), fixtureGatewayKey.toUpperCase(), [fixtureGatewayKey, fixtureGatewayKey]]) {
    const denied = await site.call('/api/session', { headers: { 'X-Pulls-Review-Access': access } })
    assert.equal(denied.status, 401)
    assert.equal(JSON.parse(denied.body).accessMode, 'lan')
    assert.ok(!denied.body.includes(fixtureGatewayKey))
  }
  assert.equal((await site.call(apiPrefix + pr)).status, 401)
  const session = await site.call('/api/session', { headers })
  assert.equal(session.status, 200)
  assert.deepEqual(JSON.parse(session.body), { accessMode: 'lan', repositories: repositoryNames })
  assert.equal(session.headers['set-cookie'], undefined)
  assert.equal((await site.call(apiPrefix + '/user', { headers })).status, 404)
  for (const path of ['/auth/login', '/auth/callback', '/auth/signed-out']) {
    const disabled = await site.call(path, { headers })
    assert.equal(disabled.status, 404)
    assert.equal(disabled.headers['set-cookie'], undefined)
  }
  assert.equal((await site.call('/auth/logout', { method: 'POST', headers: { ...headers, Origin: origin } })).status, 404)

  assert.equal((await site.call(apiPrefix + pr, { headers })).status, 200)
  assert.equal((await site.call(apiPrefix + pr.replace(repo, '/repos/example/other'), { headers })).status, 404)
  assert.equal((await site.call(apiPrefix + pr + '/reviews', { method: 'POST', headers })).status, 405)
  assert.equal((await site.call(analysis, { method: 'POST', headers })).status, 403)
  assert.equal((await site.call(analysis, { method: 'POST', headers: { ...headers, Origin: origin } })).status, 202)
  assert.equal((await pollAnalysis(site, analysis, headers)).status, 200)
  assert.ok(site.upstream.some(({ options }) => options.headers.Authorization?.startsWith('Bearer ghs_')))
  assert.ok(site.upstream.every(({ address }) => new URL(address).origin === 'https://api.github.com'))
})

test('LAN access rejects a non-local socket even with a gateway credential and a forwarded loopback address', async t => {
  const { call, upstream } = await fixture(t, { accessMode: 'lan', lanGatewayKey: fixtureGatewayKey, peerAddress: '192.0.2.10' })
  const headers = { 'X-Pulls-Review-Access': fixtureGatewayKey, 'X-Forwarded-For': '127.0.0.1' }
  assert.equal((await call('/api/session', { headers })).status, 401)
  assert.equal((await call(apiPrefix + pr, { headers })).status, 401)
  assert.deepEqual(upstream, [])
})

test('rejects an unknown access mode at startup', () => {
  assert.throws(() => createTeamServer(credentials, { accessMode: 'public' }), /PULLS_REVIEW_ACCESS must be oauth or lan/)
})

test('requires a valid gateway credential to start in LAN mode', async t => {
  for (const lanGatewayKey of [undefined, 'lan', fixtureGatewayKey.toUpperCase()]) {
    assert.throws(() => createTeamServer(credentials, { accessMode: 'lan', lanGatewayKey }), /must be 64 lowercase hex characters/)
  }
  const directory = await mkdtemp(join(tmpdir(), 'pulls-review-lan-credentials-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await assert.rejects(loadLanGatewayKey(directory), /Cannot read the LAN gateway credential/)
  const credential = join(directory, 'lan-gateway-secret')
  await writeFile(credential, fixtureGatewayKey.toUpperCase() + '\n', { mode: 0o600 })
  await assert.rejects(loadLanGatewayKey(directory), /must be 64 lowercase hex characters/)
  await writeFile(credential, fixtureGatewayKey + '\n', { mode: 0o600 })
  assert.equal(await loadLanGatewayKey(directory), fixtureGatewayKey)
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
  assert.deepEqual((await session()).repositories, repositoryNames.filter(name => name !== 'example-team/product-miniapp'))
  assert.equal((await testSite.call(apiPrefix + weapp + '/pulls/1234', { headers })).status, 404)
  const deniedSearch = new URLSearchParams({
    q: 'repo:example-team/product-miniapp is:pr is:open', sort: 'updated', order: 'desc', per_page: '100', page: '1',
  })
  assert.equal((await testSite.call(apiPrefix + '/search/issues?' + deniedSearch, { headers })).status, 404)
  assert.equal((await testSite.call(apiPrefix + pr, { headers })).status, 200)
  assert.equal((await testSite.call(apiPrefix + intl + '/pulls/1234', { headers })).status, 200)
  const handoffSearch = new URLSearchParams({
    q: 'repo:example-team/product-webapp-handoff is:pr is:open', sort: 'updated', order: 'desc', per_page: '100', page: '1',
  })
  assert.equal((await testSite.call(apiPrefix + '/search/issues?' + handoffSearch, { headers })).status, 200)
  assert.equal((await testSite.call(apiPrefix + handoff + '/pulls/1234', { headers })).status, 200)
  assert.deepEqual(testSite.upstream.filter(item => item.address.endsWith('/access_tokens')).map(item => JSON.parse(item.options.body).repository_ids), [[1000000001], [1000000002], [1000000004]])
  testSite.revoke(intl)
  assert.deepEqual((await session()).repositories, ['example-team/product-platform', 'example-team/product-webapp-handoff'])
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

function appCheckFixture({ anonymousStatus = 404, properties = {}, inventory = repos } = {}) {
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
          assert.equal(url.searchParams.get('per_page'), '5')
          return json({
            total_count: inventory.size,
            repositories: [...inventory].map(([path, id]) => ({ full_name: path.slice('/repos/'.length), id, private: true })),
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
  assert.ok(calls.includes(handoff + '/pulls'))
})

test('requires an App installation inventory with exactly the four approved repository IDs', async () => {
  const previousInventory = new Map([...repos].filter(([path]) => path !== handoff))
  const wrongId = new Map(repos).set(handoff, 42)
  const extraRepository = new Map(repos).set('/repos/example-team/extra', 43)
  for (const inventory of [previousInventory, wrongId, extraRepository]) {
    await assert.rejects(appCheckFixture({ inventory }).run(), /Install the GitHub App only on the approved private/)
  }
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

test('the model catalog is authenticated, read-only and exposes model IDs and source enums only', async t => {
  let calls = 0
  let unavailable = false
  const modelCatalog = {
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
  const site = await fixture(t, { aiRuntime: mockRuntime(), modelCatalog })
  assert.equal((await site.call(modelCatalogPath, { headers: { Authorization: 'Bearer browser-supplied-token' } })).status, 401)
  assert.equal(calls, 0)
  const headers = { Cookie: await site.login(), Origin: origin }
  const invalidMethod = await site.call(modelCatalogPath, { method: 'POST', headers })
  assert.equal(invalidMethod.status, 405)
  assert.equal(invalidMethod.headers.allow, 'GET')
  assert.equal((await site.call(modelCatalogPath + '?model=unused', { headers })).status, 400)
  assert.equal(calls, 0)
  const catalog = await site.call(modelCatalogPath, { headers })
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
  const failure = await site.call(modelCatalogPath, { headers })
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

function mockRuntime(runNativeAnalysis = async () => assert.fail('analysis must stay idle')) {
  return { isLocale: value => ['en', 'zh-CN'].includes(value), runNativeAnalysis }
}

function mockCatalog(ids = []) {
  return {
    async select(id) {
      if (!ids.includes(id)) {
        throw Object.assign(new Error('private credential and provider details'), { status: 422 })
      }
      return { rawModel: id === proxyModel ? 'provider/model:v2' : id, config: { url: 'https://model.invalid/v1', apiKey: 'backend-only-test-key' } }
    },
  }
}

async function pollAnalysis(site, path, headers) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const current = await site.call(path, { headers })
    if (current.status !== 202)
      return current
    await new Promise(setImmediate)
  }
  assert.fail('analysis stayed in the running state')
}

test('retired review routes are gone and native analysis requires repository membership and a same-origin start', async t => {
  const site = await fixture(t, { aiRuntime: mockRuntime(), modelCatalog: mockCatalog() })
  assert.equal((await site.call('/api/local-review/models')).status, 404)
  assert.equal((await site.call('/api/local-review/example-team/product-platform/1234')).status, 404)
  assert.equal((await site.call(analysis)).status, 401)
  assert.equal((await site.call(analysis, { method: 'POST' })).status, 401)
  site.deny(weapp)
  const headers = { Cookie: await site.login(), Origin: origin }
  const noAccess = analysis.replace('product-platform', 'product-miniapp')
  assert.equal((await site.call(noAccess, { headers })).status, 404)
  assert.equal((await site.call(noAccess, { method: 'POST', headers })).status, 404)
  assert.equal((await site.call(analysis, { method: 'POST', headers: { ...headers, Origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await site.call(analysis + '&head=' + reviewHead, { headers })).status, 400)
  assert.equal((await site.call(analysis.replace('zh-CN', 'zz'), { headers })).status, 400)
  assert.equal((await site.call(analysis, { headers })).status, 404)
  assert.equal(site.upstream.some(item => item.address.includes('/access_tokens')), false)
})

test('starts native analysis with one scoped GitHub token and reuses the result only for authorized readers', async t => {
  const selected = analysis.replace(DEFAULT_REVIEW_MODEL, encodeURIComponent(proxyModel))
  const expected = { result: { overallSummary: 'Fixture grouping' }, transcript: [] }
  let starts = 0
  let done
  const gate = new Promise(resolve => { done = resolve })
  t.after(done)
  const aiRuntime = mockRuntime(async ({ owner, repo: repoName, number, head, locale, modelId, baseURL, apiKey, githubRequest }) => {
    starts++
    assert.deepEqual({ owner, repoName, number, head, locale, modelId, baseURL, apiKey }, {
      owner: 'example-team', repoName: 'product-platform', number: '1234', head: reviewHead, locale: 'zh-CN',
      modelId: 'provider/model:v2', baseURL: 'https://model.invalid/v1', apiKey: 'backend-only-test-key',
    })
    assert.equal((await githubRequest(pr + '/files?per_page=100&page=1', { method: 'GET' })).ok, true)
    assert.equal((await githubRequest(repo + '/compare/' + baseHead + '...' + reviewHead + '?per_page=1&page=2', { method: 'GET' })).ok, true)
    await assert.rejects(() => githubRequest(pr + '/comments?per_page=100&page=1', { method: 'GET' }), /Invalid GitHub analysis request/)
    await assert.rejects(() => githubRequest(pr, { method: 'POST' }), /Invalid GitHub analysis request/)
    await assert.rejects(() => githubRequest(pr.replace(repo, weapp), { method: 'GET' }), /Invalid GitHub analysis request/)
    await assert.rejects(() => githubRequest(repo + '/contents/wrong?ref=' + 'd'.repeat(40), { method: 'GET' }), /Invalid GitHub analysis request/)
    await gate
    return expected
  })
  const site = await fixture(t, { aiRuntime, modelCatalog: mockCatalog([proxyModel]) })
  const headers = { Cookie: await site.login(), Origin: origin }
  const invalidModel = await site.call(analysis, { method: 'POST', headers })
  assert.equal(invalidModel.status, 422)
  assert.doesNotMatch(invalidModel.body, /private credential/)
  const simultaneous = await Promise.all([site.call(selected, { method: 'POST', headers }), site.call(selected, { method: 'POST', headers })])
  for (const reply of simultaneous) {
    assert.equal(reply.status, 202)
    assert.deepEqual(JSON.parse(reply.body), { state: 'running' })
  }
  assert.equal((await site.call(selected, { headers })).status, 202)
  assert.equal((await site.call(selected.replace('zh-CN', 'en'), { method: 'POST', headers })).status, 429)
  assert.equal(starts, 1)
  done()
  const completed = await pollAnalysis(site, selected, headers)
  assert.equal(completed.status, 200)
  assert.deepEqual(JSON.parse(completed.body), { state: 'completed', ...expected })
  assert.equal(completed.headers['cache-control'], 'no-store')
  const cached = await site.call(selected, { headers })
  assert.equal(cached.status, 200)
  assert.deepEqual(JSON.parse(cached.body), { state: 'completed', ...expected })
  assert.equal(starts, 1)
  const restarted = await site.call(selected, { method: 'POST', headers })
  assert.equal(restarted.status, 202)
  assert.equal((await pollAnalysis(site, selected, headers)).status, 200)
  assert.doesNotMatch(completed.body, /backend-only-test-key|model.invalid/)
  assert.equal((await site.call(analysis, { headers })).status, 404)
  assert.equal((await site.call(selected, {})).status, 401)
  site.revoke(repo)
  assert.equal((await site.call(selected, { headers })).status, 404)
  assert.equal(starts, 2)
})

test('rejects a stale head before starting and drops analysis when the base moves during inference', async t => {
  let starts = 0
  let site
  const aiRuntime = mockRuntime(async () => {
    starts++
    site.setBase('d'.repeat(40))
    return { result: { overallSummary: 'Stale result' }, transcript: [] }
  })
  site = await fixture(t, { aiRuntime, modelCatalog: mockCatalog([DEFAULT_REVIEW_MODEL]) })
  const headers = { Cookie: await site.login(), Origin: origin }
  site.setHead('e'.repeat(40))
  assert.equal((await site.call(analysis, { method: 'POST', headers })).status, 409)
  assert.equal(starts, 0)
  site.setHead(reviewHead)
  assert.equal((await site.call(analysis, { method: 'POST', headers })).status, 202)
  const failed = await pollAnalysis(site, analysis, headers)
  assert.equal(failed.status, 200)
  assert.deepEqual(JSON.parse(failed.body), { state: 'failed', error: 'Pull request changed. Reload the pull request.' })
  assert.equal(starts, 1)
})

test('retains an analysis result for exactly eight hours', async t => {
  const hour = 60 * 60_000
  const result = { overallSummary: 'Cached grouping' }
  let starts = 0
  const site = await fixture(t, {
    accessMode: 'lan', lanGatewayKey: fixtureGatewayKey,
    aiRuntime: mockRuntime(async () => {
      starts++
      return { result, transcript: [] }
    }),
    modelCatalog: mockCatalog([DEFAULT_REVIEW_MODEL]),
  })
  const headers = { 'X-Pulls-Review-Access': fixtureGatewayKey, Origin: origin }
  assert.equal((await site.call(analysis, { method: 'POST', headers })).status, 202)
  assert.equal((await pollAnalysis(site, analysis, headers)).status, 200)

  site.advanceTime(hour + 1)
  const afterOneHour = await site.call(analysis, { headers })
  assert.equal(afterOneHour.status, 200)
  assert.deepEqual(JSON.parse(afterOneHour.body), { state: 'completed', result, transcript: [] })

  site.advanceTime(7 * hour - 2)
  assert.equal((await site.call(analysis, { headers })).status, 200)
  site.advanceTime(1)
  const expired = await site.call(analysis, { headers })
  assert.equal(expired.status, 404)
  assert.deepEqual(JSON.parse(expired.body), { state: 'idle' })
  assert.equal(starts, 1)
})
