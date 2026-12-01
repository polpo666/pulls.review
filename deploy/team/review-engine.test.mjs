import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createReviewEngine, DEFAULT_REVIEW_MODEL, isReviewModelId, ReviewCapacityError } from './review-engine.mjs'

const modelService = 'https://models.example.com/v1'
const cliproxyService = 'https://model-proxy.example.com/v1'
const secondModel = 'model-registry/second-model:latest'

const target = {
  repository: 'example-team/product-platform',
  number: 1234,
  head: 'a'.repeat(40),
}
const change = {
  filename: 'lib/review.js',
  status: 'modified',
  additions: 2,
  deletions: 1,
  patch: [
    '@@ -7,3 +7,4 @@',
    ' context',
    '-oldCall()',
    '+newCall()',
    '+extraCall()',
    ' after',
  ].join('\n'),
}
const validFinding = {
  file: change.filename,
  line: 8,
  severity: 'medium',
  title: '缺少返回结果检查',
  evidence: '调用失败时仍会执行下一步。',
  quote: 'newCall()',
}
const load = async () => ({ title: 'Untrusted title', body: 'Untrusted description', files: [change] })

function response(findings) {
  return Response.json({
    choices: [{ message: { content: JSON.stringify({ findings }) }, finish_reason: 'stop' }],
  })
}

async function fixture(t, completions, options = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'team-local-review-'))
  t.after(() => rm(stateDirectory, { recursive: true, force: true }))
  const getModels = options.getModels ?? (() => Response.json({ data: [{ id: DEFAULT_REVIEW_MODEL }] }))
  function httpFetch(url, init) {
    if (url === modelService + '/models')
      return getModels(init)
    if (url === cliproxyService + '/models')
      return options.getProxyModels(init)
    return completions(url, init)
  }
  return {
    stateDirectory,
    engine: createReviewEngine({ stateDirectory, httpFetch, now: options.now, cliproxyApiKey: options.cliproxyApiKey }),
  }
}

test('uses only the internal LM, validates exact diff anchors, and persists only sanitized findings', async (t) => {
  const { stateDirectory, engine } = await fixture(t, async (url, init) => {
    assert.equal(url, 'https://models.example.com/v1/chat/completions')
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.deepEqual(Object.keys(init.headers), ['Accept', 'Content-Type'])
    const body = JSON.parse(init.body)
    assert.equal(body.model, 'inkling-2-mini')
    assert.equal(body.max_tokens, 8192)
    assert.equal(body.reasoning_effort, 'low')
    assert.deepEqual(body.response_format, { type: 'json_object' })
    assert.equal(body.tools, undefined)
    assert.match(body.messages[0].content, /untrusted data/)
    const input = JSON.parse(body.messages[1].content)
    assert.deepEqual(input.files, [{ file: change.filename, patch: change.patch }])
    return response([
      validFinding,
      validFinding,
      { ...validFinding, file: 'lib/other.js' },
      { ...validFinding, line: 7, quote: 'context' },
      { ...validFinding, quote: 'inventedCode()' },
      { ...validFinding, severity: 'urgent' },
    ])
  })

  assert.deepEqual(await engine.get(target), { status: 'idle', head: target.head, model: DEFAULT_REVIEW_MODEL })
  const binary = { filename: 'logo.png', status: 'modified', additions: 0, deletions: 0 }
  assert.equal((await engine.start(target, async () => ({ ...await load(), files: [binary, change] }))).status, 'running')
  const { quote, ...expected } = validFinding
  const result = await engine.wait(target)
  assert.deepEqual(result, {
    status: 'completed',
    head: target.head,
    model: DEFAULT_REVIEW_MODEL,
    findings: [expected],
    reviewedFiles: 1,
    skippedFiles: 1,
    discardedFindings: 4,
    reviewedChunks: 1,
    reviewedChangedLines: 3,
    omittedFindings: 0,
  })
  const files = await readdir(stateDirectory)
  assert.deepEqual(files, ['example-team__product-platform-1234-' + target.head + '.json'])
  assert.equal((await stat(join(stateDirectory, files[0]))).mode & 0o777, 0o600)
  const resumed = createReviewEngine({ stateDirectory })
  assert.deepEqual(await resumed.get(target), result)
  assert.deepEqual(await resumed.get({ ...target, head: 'b'.repeat(40) }), { status: 'idle', head: 'b'.repeat(40), model: DEFAULT_REVIEW_MODEL })
  assert.deepEqual(await resumed.get({ ...target, repository: 'example-team/product-miniapp' }), { status: 'idle', head: target.head, model: DEFAULT_REVIEW_MODEL })
  await assert.rejects(resumed.get({ ...target, repository: 'example-team/../secrets' }), TypeError)
})

test('deduplicates concurrent starts and admits only one active model job', async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const { engine } = await fixture(t, async () => {
    calls++
    await gate
    return response([])
  })
  try {
    const starts = await Promise.all([
      engine.start(target, load),
      engine.start(target, load),
    ])
    assert.deepEqual(starts.map(state => state.status), ['running', 'running'])
    assert.equal((await engine.get(target)).status, 'running')
    await assert.rejects(
      engine.start({ ...target, number: 2451 }, load),
      error => error instanceof ReviewCapacityError && error.status === 429,
    )
  }
  finally {
    release()
  }
  assert.equal((await engine.wait(target)).status, 'completed')
  assert.equal((await engine.start(target, load)).status, 'completed')
  assert.equal(calls, 1)
})

test('fails safely on an incomplete GitHub patch or response and can retry', async (t) => {
  let calls = 0
  const { stateDirectory, engine } = await fixture(t, async () => {
    calls++
    if (calls === 1)
      return new Response('untrusted model transcript', { status: 503 })
    return response([])
  })
  await engine.start(target, async () => ({ ...await load(), files: [{ ...change, patch: change.patch.replace(' after', '') }] }))
  assert.match((await engine.wait(target)).error, /完整的文本 diff/)
  assert.equal(calls, 0)
  await engine.start(target, load)
  const failed = await engine.wait(target)
  assert.equal(failed.status, 'failed')
  assert.doesNotMatch(failed.error, /transcript/)
  assert.deepEqual(await readdir(stateDirectory), [])
  await engine.start(target, load)
  assert.equal((await engine.wait(target)).status, 'completed')
  assert.equal(calls, 2)
})

test('does not present a false clean review when every reported finding has bad coordinates', async (t) => {
  const { engine } = await fixture(t, async () => response([{ ...validFinding, line: 10 }]))
  await engine.start(target, load)
  const result = await engine.wait(target)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /无法定位/)
})

test('describes a stale GitHub input without exposing the underlying error', async (t) => {
  const { engine } = await fixture(t, () => assert.fail('stale input must not arrive at the model'))
  await engine.start(target, async () => {
    throw Object.assign(new Error('private upstream response'), { status: 409 })
  })
  const result = await engine.wait(target)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /PR 已更新/)
  assert.doesNotMatch(result.error, /private upstream response/)
})

test('reviews deletion-only changes using verified old-side coordinates', async (t) => {
  const finding = { ...validFinding, side: 'old', line: 2, quote: 'returnOnFailure()' }
  const { engine } = await fixture(t, async () => response([finding, { ...finding, side: 'new' }]))
  await engine.start(target, async () => ({
    ...await load(),
    files: [{
      filename: change.filename,
      additions: 0,
      deletions: 1,
      patch: '@@ -1,2 +1 @@\n context\n-returnOnFailure()',
    }],
  }))
  const result = await engine.wait(target)
  const { quote, ...expected } = finding
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.findings, [expected])
  assert.equal(result.discardedFindings, 1)
})

test('separates truncated, missing, and unexpected model answers without returning transcripts', async (t) => {
  let result
  const { engine } = await fixture(t, async () => Response.json(result))
  const cases = [
    [{ choices: [{ finish_reason: 'length', message: { content: null } }] }, /输出长度限制/],
    [{ choices: [{ finish_reason: 'stop', message: { content: '[No answer: private transcript]' } }] }, /未返回审查正文/],
    [{ choices: [{ finish_reason: 'stop', message: { content: null, reasoning_content: 'private transcript' } }] }, /未返回审查正文/],
    [{ choices: [{ finish_reason: 'tool_calls', message: { content: 'private transcript' } }] }, /不支持的方式结束/],
    [{ choices: [] }, /未返回审查正文/],
  ]
  for (const [payload, message] of cases) {
    result = payload
    await engine.start(target, load)
    const state = await engine.wait(target)
    assert.equal(state.status, 'failed')
    assert.match(state.error, message)
    assert.doesNotMatch(state.error, /private transcript/)
  }
})

test('reads the existing default-model result independently of catalog availability', async (t) => {
  const { engine, stateDirectory } = await fixture(t, () => assert.fail('must not contact completions'), {
    getModels: () => assert.fail('must not fetch the catalog for saved results'),
  })
  const result = {
    status: 'completed',
    head: target.head,
    findings: [],
    reviewedFiles: 1,
    skippedFiles: 0,
    discardedFindings: 0,
  }
  const legacyFilename = 'example-team__product-platform-1234-' + target.head + '.json'
  await writeFile(join(stateDirectory, legacyFilename), JSON.stringify({ ...target, result }), { mode: 0o600 })
  assert.deepEqual(await engine.get(target), { ...result, model: DEFAULT_REVIEW_MODEL })
  assert.deepEqual(await engine.wait({ ...target, model: DEFAULT_REVIEW_MODEL }), { ...result, model: DEFAULT_REVIEW_MODEL })
})

test('validates advertised IDs and isolates requests and stored results by selected model', async (t) => {
  const requests = []
  const { engine, stateDirectory } = await fixture(t, async (url, init) => {
    assert.equal(url, modelService + '/chat/completions')
    requests.push(JSON.parse(init.body))
    return response(JSON.parse(init.body).model === secondModel ? [validFinding] : [])
  }, {
    getModels(init) {
      assert.equal(init.redirect, 'error')
      assert.deepEqual(init.headers, { Accept: 'application/json' })
      return Response.json({ data: [
        { id: DEFAULT_REVIEW_MODEL, owned_by: 'never return server metadata' },
        { id: 'https://outside.example/model' },
        { id: secondModel },
        { id: secondModel },
      ] })
    },
  })
  assert.deepEqual(await engine.getModels(), {
    models: [{ id: DEFAULT_REVIEW_MODEL, source: 'lm' }, { id: secondModel, source: 'lm' }],
    defaultModel: DEFAULT_REVIEW_MODEL,
  })
  assert.equal(isReviewModelId(secondModel), true)
  assert.equal(isReviewModelId('https://outside.example/model'), false)
  assert.equal(isReviewModelId('../escape'), false)
  await assert.rejects(engine.start({ ...target, model: 'unadvertised' }, load), error => error.status === 422)
  assert.equal(requests.length, 0)

  const secondTarget = { ...target, model: secondModel }
  await engine.start(target, load)
  const baseline = await engine.wait(target)
  assert.equal((await engine.get(secondTarget)).status, 'idle')
  assert.deepEqual(await engine.start(secondTarget, load), { status: 'running', head: target.head, model: secondModel })
  const second = await engine.wait(secondTarget)
  assert.equal(second.model, secondModel)
  assert.equal(second.findings.length, 1)
  assert.deepEqual(await engine.get(target), baseline)
  assert.deepEqual(requests.map(request => request.model), [DEFAULT_REVIEW_MODEL, secondModel])
  assert.equal(requests[1].reasoning_effort, undefined)
  const files = await readdir(stateDirectory)
  assert.equal(files.length, 2)
  const secondFile = files.find(name => name.includes('-model-'))
  assert.match(secondFile, /-model-[0-9a-f]{64}\.json$/)
  const path = join(stateDirectory, secondFile)
  const stored = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...stored, model: DEFAULT_REVIEW_MODEL }))
  assert.equal((await engine.get(secondTarget)).status, 'idle')
  assert.deepEqual(await engine.get(target), baseline)
})

test('coalesces and expires successful model discovery, then fails closed when the catalog is unavailable', async (t) => {
  let now = 1000
  let catalogRequests = 0
  const { engine } = await fixture(t, () => assert.fail('must not contact completions'), {
    now: () => now,
    getModels() {
      catalogRequests++
      if (catalogRequests === 1)
        return Response.json({ data: [{ id: DEFAULT_REVIEW_MODEL }] })
      return new Response('upstream diagnostics must remain private', { status: 503 })
    },
  })
  const states = await Promise.all([engine.getModels(), engine.getModels()])
  assert.deepEqual(states[0], states[1])
  assert.equal(catalogRequests, 1)
  await engine.getModels()
  assert.equal(catalogRequests, 1)
  now += 15_001
  await assert.rejects(engine.start(target, load), error => (
    error.status === 502 && !error.message.includes('upstream diagnostics')
  ))
  assert.equal(catalogRequests, 2)
})

test('routes only the selected source, authenticates CLIProxy, and isolates identically named models', async (t) => {
  const requests = []
  const authorization = 'Bearer fixture-only-key'
  const proxyId = 'cliproxy:' + DEFAULT_REVIEW_MODEL
  const proxyTaggedId = 'provider/other:preview'
  const { engine, stateDirectory } = await fixture(t, (url, init) => {
    requests.push({ url, init })
    return response(url === cliproxyService + '/chat/completions' ? [validFinding] : [])
  }, {
    cliproxyApiKey: 'fixture-only-key',
    getModels(init) {
      assert.deepEqual(init.headers, { Accept: 'application/json' })
      assert.equal(init.redirect, 'error')
      return Response.json({ data: [{ id: DEFAULT_REVIEW_MODEL }, { id: 'cliproxy:colliding-local' }] })
    },
    getProxyModels(init) {
      assert.deepEqual(init.headers, { Accept: 'application/json', Authorization: authorization })
      assert.equal(init.redirect, 'error')
      return Response.json({ data: [
        { id: DEFAULT_REVIEW_MODEL },
        { id: proxyTaggedId },
        { id: 'gpt-image-2' },
        { id: 'openai/gpt-image-1' },
        { id: 'http://outside.example/model' },
      ] })
    },
  })
  assert.deepEqual(await engine.getModels(), {
    models: [
      { id: DEFAULT_REVIEW_MODEL, source: 'lm' },
      { id: proxyId, source: 'cliproxy' },
      { id: 'cliproxy:' + proxyTaggedId, source: 'cliproxy' },
    ],
    defaultModel: DEFAULT_REVIEW_MODEL,
  })
  assert.equal(isReviewModelId('cliproxy:' + proxyTaggedId), true)
  assert.equal(isReviewModelId('cliproxy:https://outside.example/model'), false)
  await assert.rejects(engine.start({ ...target, model: 'cliproxy:gpt-image-2' }, load), error => error.status === 422)

  await engine.start(target, load)
  const localResult = await engine.wait(target)
  const proxyTarget = { ...target, model: proxyId }
  assert.equal((await engine.get(proxyTarget)).status, 'idle')
  await engine.start(proxyTarget, load)
  assert.equal((await engine.wait(proxyTarget)).findings.length, 1)
  assert.deepEqual(await engine.get(target), localResult)
  assert.equal((await readdir(stateDirectory)).length, 2)

  const [local, proxy] = requests
  assert.equal(local.url, modelService + '/chat/completions')
  assert.equal(local.init.headers.Authorization, undefined)
  assert.equal(proxy.url, cliproxyService + '/chat/completions')
  assert.equal(proxy.init.headers.Authorization, authorization)
  assert.equal(proxy.init.redirect, 'error')
  const proxyBody = JSON.parse(proxy.init.body)
  assert.equal(proxyBody.model, DEFAULT_REVIEW_MODEL)
  assert.equal(proxyBody.max_completion_tokens, 8192)
  assert.equal(proxyBody.reasoning_effort, 'low')
  assert.deepEqual(proxyBody.response_format, { type: 'json_object' })
  assert.equal(proxyBody.max_tokens, undefined)
  assert.equal(proxyBody.temperature, undefined)
})

test('keeps source availability independent and preserves the local default under partial outage', async (t) => {
  let localAvailable = true
  let proxyAvailable = false
  let now = 1000
  const requests = []
  const { engine } = await fixture(t, (url) => {
    requests.push(url)
    return response([])
  }, {
    now: () => now,
    cliproxyApiKey: 'fixture-only-key',
    getModels: () => localAvailable
      ? Response.json({ data: [{ id: DEFAULT_REVIEW_MODEL }] })
      : new Response('local private failure', { status: 503 }),
    getProxyModels: () => proxyAvailable
      ? Response.json({ data: [{ id: 'gpt-6' }] })
      : new Response('proxy private failure', { status: 503 }),
  })
  assert.deepEqual(await engine.getModels(), {
    models: [{ id: DEFAULT_REVIEW_MODEL, source: 'lm' }],
    defaultModel: DEFAULT_REVIEW_MODEL,
  })
  await engine.start(target, load)
  await engine.wait(target)
  const proxyTarget = { ...target, model: 'cliproxy:gpt-6' }
  await assert.rejects(engine.start(proxyTarget, load), error => error.status === 502)

  now += 15_001
  localAvailable = false
  proxyAvailable = true
  assert.deepEqual(await engine.getModels(), {
    models: [{ id: 'cliproxy:gpt-6', source: 'cliproxy' }],
    defaultModel: DEFAULT_REVIEW_MODEL,
  })
  await engine.start(proxyTarget, load)
  await engine.wait(proxyTarget)
  await assert.rejects(engine.start(target, load), error => error.status === 502)
  assert.deepEqual(requests, [
    modelService + '/chat/completions',
    cliproxyService + '/chat/completions',
  ])

  now += 15_001
  proxyAvailable = false
  await assert.rejects(engine.getModels(), error => (
    error.status === 502 && !error.message.includes('private failure')
  ))
})

function additionDiff(filename, lines, start = 1) {
  return {
    filename,
    additions: lines.length,
    deletions: 0,
    patch: '@@ -0,0 +' + start + ',' + lines.length + ' @@\n' + lines.map(line => '+' + line).join('\n'),
  }
}

function changedFromWire(entry, side = 'new') {
  const changed = []
  let oldLine
  let newLine
  for (const row of entry.patch.split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
      continue
    }
    if (side === 'new' && row.startsWith('+'))
      changed.push({ file: entry.file, line: newLine, text: row.slice(1), fragment: entry.lineFragment })
    if (side === 'old' && row.startsWith('-'))
      changed.push({ file: entry.file, line: oldLine, text: row.slice(1), fragment: entry.lineFragment })
    if (row.startsWith(' ') || row.startsWith('+'))
      newLine++
    if (row.startsWith(' ') || row.startsWith('-'))
      oldLine++
  }
  return changed
}

function additionsFromWire(entry) {
  return changedFromWire(entry)
}

test('chunks an escaped large diff, covers every changed coordinate, and aggregates results stably', async (t) => {
  const lines = Array.from({ length: 1000 }, (_, index) => index + '\\'.repeat(200))
  const large = additionDiff('generated/a-escaped.js', lines)
  const second = additionDiff('z-test.js', ['verify()'], 61)
  assert.ok(Buffer.byteLength(large.patch) < 256 * 1024)
  assert.ok(Buffer.byteLength(JSON.stringify(large.patch)) > 384 * 1024)

  const emitted = []
  let requests = 0
  let previousFinding
  const { engine, stateDirectory } = await fixture(t, async (url, init) => {
    assert.equal(url, cliproxyService + '/chat/completions')
    assert.ok(Buffer.byteLength(init.body) <= 128 * 1024)
    assert.equal(JSON.parse(init.body).model, 'gpt-6.2-sol')
    requests++
    const files = JSON.parse(JSON.parse(init.body).messages[1].content).files
    const added = files.flatMap(additionsFromWire)
    emitted.push(...added)
    const { file, line, text } = added[0]
    const current = {
      ...validFinding, file, line, quote: text.slice(0, 10), severity: requests === 1 ? 'low' : 'high',
    }
    const result = response(previousFinding ? [previousFinding, current, current] : [current, current])
    previousFinding = current
    return result
  }, {
    cliproxyApiKey: 'fixture-only-key',
    getProxyModels: () => Response.json({ data: [{ id: 'gpt-6.2-sol' }] }),
  })
  const proxyTarget = { ...target, model: 'cliproxy:gpt-6.2-sol' }
  await engine.start(proxyTarget, async () => ({ ...await load(), files: [large, second] }))
  const result = await engine.wait(proxyTarget)
  assert.ok(requests > 1)
  assert.deepEqual(emitted, [
    ...lines.map((text, index) => ({ file: large.filename, line: index + 1, text, fragment: undefined })),
    { file: second.filename, line: 61, text: 'verify()', fragment: undefined },
  ])
  assert.equal(result.status, 'completed')
  assert.equal(result.reviewedFiles, 2)
  assert.equal(result.reviewedChangedLines, 1001)
  assert.equal(result.reviewedChunks, requests)
  assert.equal(result.discardedFindings, requests - 1)
  assert.equal(result.findings.length, requests)
  assert.equal(result.findings.at(-1).severity, 'low')
  assert.deepEqual(await createReviewEngine({ stateDirectory }).get(proxyTarget), result)
})

test('fragments a single oversized Unicode line without dropping text or changing its coordinate', async (t) => {
  const source = 'unique-start_' + 'a\\😀'.repeat(30_000) + '_unique-end'
  const large = additionDiff('minified.js', [source], 12)
  const emitted = []
  const { engine } = await fixture(t, async (url, init) => {
    assert.ok(Buffer.byteLength(init.body) <= 128 * 1024)
    const files = JSON.parse(JSON.parse(init.body).messages[1].content).files
    const rows = files.flatMap(additionsFromWire)
    emitted.push(...rows)
    const row = rows[0]
    const evidence = rows[0].text.startsWith('unique-start_') ? 'first' : 'next'
    const current = { ...validFinding, file: large.filename, line: 12, evidence, quote: row.text.slice(0, 16) }
    return response([current])
  })
  await engine.start(target, async () => ({ ...await load(), files: [large] }))
  const result = await engine.wait(target)
  assert.equal(result.status, 'completed')
  assert.ok(emitted.length > 1)
  assert.ok(emitted.every(({ line, fragment, text }) => line === 12 && fragment === true && !/\p{Surrogate}/u.test(text)))
  assert.equal(emitted.map(row => row.text).join(''), source)
  assert.equal(result.reviewedChangedLines, 1)
  assert.equal(result.reviewedFiles, 1)
  assert.equal(result.reviewedChunks, emitted.length)
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].evidence, 'first')
})

test('preserves original old and new coordinates across a deletion-heavy split file with multiple hunks', async (t) => {
  const lines = Array.from({ length: 3700 }, (_, index) => 'remove_' + index + 'a'.repeat(40))
  const filename = 'obsolete.ts'
  const patch = [
    '@@ -10,3702 +10,3 @@',
    ' firstContext',
    ...lines.map(line => '-' + line),
    '+replacement()',
    ' secondContext',
    '@@ -5001 +1300 @@',
    '-prior()',
    '+next()',
  ].join('\n')
  const old = []
  const next = []
  const { engine } = await fixture(t, async (url, init) => {
    assert.ok(Buffer.byteLength(init.body) <= 128 * 1024)
    const entries = JSON.parse(JSON.parse(init.body).messages[1].content).files
    old.push(...entries.flatMap(entry => changedFromWire(entry, 'old')))
    next.push(...entries.flatMap(additionsFromWire))
    return response([])
  })
  await engine.start(target, async () => ({
    ...await load(), files: [{ filename, patch, deletions: 3701, additions: 2 }],
  }))
  const result = await engine.wait(target)
  assert.equal(result.status, 'completed')
  assert.ok(result.reviewedChunks > 1)
  assert.equal(result.reviewedChangedLines, 3703)
  assert.deepEqual(old, [
    ...lines.map((text, index) => ({ file: filename, text, line: 11 + index, fragment: undefined })),
    { file: filename, text: 'prior()', line: 5001, fragment: undefined },
  ])
  assert.deepEqual(next, [
    { file: filename, text: 'replacement()', line: 11, fragment: undefined },
    { file: filename, text: 'next()', line: 1300, fragment: undefined },
  ])
})

test('reports real chunk progress and never saves partial findings on a later failure', async (t) => {
  const lines = Array.from({ length: 1000 }, (_, index) => index + '\\'.repeat(200))
  const large = additionDiff('large.js', lines)
  let signalSecond
  let releaseSecond
  const secondStarted = new Promise(resolve => { signalSecond = resolve })
  const blockSecond = new Promise(resolve => { releaseSecond = resolve })
  let calls = 0
  const { engine, stateDirectory } = await fixture(t, async (url, init) => {
    calls++
    if (calls === 2) {
      signalSecond()
      await blockSecond
      return new Response('private model error', { status: 503 })
    }
    const files = JSON.parse(JSON.parse(init.body).messages[1].content).files
    const { file, line, text } = additionsFromWire(files[0])[0]
    return response([{ ...validFinding, file, line, quote: text.slice(0, 10) }])
  })
  await engine.start(target, async () => ({ ...await load(), files: [large] }))
  try {
    await secondStarted
    const { status, progress } = await engine.get(target)
    assert.equal(status, 'running')
    assert.equal(progress.completedChunks, 1)
    assert.ok(progress.totalChunks > 2)
    assert.deepEqual(await readdir(stateDirectory), [])
  }
  finally {
    releaseSecond()
  }
  const result = await engine.wait(target)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /第 2\/\d+ 个分块失败/)
  assert.doesNotMatch(result.error, /private model error/)
  assert.equal(result.findings, undefined)
  assert.equal(calls, 2)
  assert.deepEqual(await readdir(stateDirectory), [])
})

test('repairs a chunked finding only by a unique exact quote on the requested file and side', async (t) => {
  const filename = 'anchor.js'
  const patch = [
    '@@ -20 +120,4 @@',
    '-oldOnly()',
    '+recoverUnique()',
    '+duplicate()',
    '+duplicate()',
    '+newOnly()',
  ].join('\n')
  const lines = Array.from({ length: 1000 }, (_, index) => index + '\\'.repeat(200))
  const filler = additionDiff('filler.js', lines)
  const { engine } = await fixture(t, async (url, init) => {
    const { files } = JSON.parse(JSON.parse(init.body).messages[1].content)
    if (!files.some(file => file.file === filename))
      return response([])
    return response([
      { ...validFinding, file: filename, line: 121, side: 'new', quote: 'duplicate()', title: 'Exact' },
      { ...validFinding, file: filename, line: 9999, side: 'new', quote: 'recoverUnique()', title: 'Unique new' },
      { ...validFinding, file: filename, line: 9000, side: 'old', quote: 'oldOnly()', title: 'Unique old' },
      { ...validFinding, file: filename, line: 1300, side: 'new', quote: 'duplicate()', title: 'Ambiguous' },
      { ...validFinding, file: filename, line: 9999, side: 'old', quote: 'newOnly()', title: 'Wrong side' },
      { ...validFinding, file: 'filler.js', line: 9999, side: 'new', quote: 'recoverUnique()', title: 'Wrong file' },
      { ...validFinding, file: filename, line: '9999', side: 'new', quote: 'recoverUnique()', title: 'Invalid field' },
    ])
  })
  await engine.start(target, async () => ({
    ...await load(), files: [{ filename, patch, additions: 4, deletions: 1 }, filler],
  }))
  const result = await engine.wait(target)
  assert.equal(result.status, 'completed')
  assert.equal(result.discardedFindings, 4)
  assert.deepEqual(result.findings.map(({ title, line, side }) => [title, line, side]), [
    ['Unique old', 20, 'old'],
    ['Unique new', 120, 'new'],
    ['Exact', 121, 'new'],
  ])
})

for (const findLater of [true, false]) {
  test(findLater
    ? 'continues after an unanchored batch when a later batch can verify a finding'
    : 'does not save a clean result when every proposed finding from all batches was unanchored', async (t) => {
    const lines = Array.from({ length: 1000 }, (_, index) => index + '\\'.repeat(200))
    const large = additionDiff('large.js', lines)
    const last = additionDiff('last.js', ['verify()'], 94)
    let requests = 0
    const { engine, stateDirectory } = await fixture(t, async (url, init) => {
      requests++
      const { files } = JSON.parse(JSON.parse(init.body).messages[1].content)
      if (requests === 1)
        return response([{ ...validFinding, file: large.filename, line: 1, quote: 'unavailable()' }])
      if (findLater && files.some(file => file.file === last.filename))
        return response([{ ...validFinding, file: last.filename, line: 94, quote: 'verify()' }])
      return response([])
    })
    await engine.start(target, async () => ({ ...await load(), files: [large, last] }))
    const result = await engine.wait(target)
    assert.ok(requests > 2)
    assert.equal(result.status, findLater ? 'completed' : 'failed')
    if (findLater) {
      assert.equal(result.reviewedChunks, requests)
      assert.equal(result.discardedFindings, 1)
      assert.equal(result.findings.length, 1)
      assert.equal(result.findings[0].file, last.filename)
    }
    else {
      assert.match(result.error, /无法定位/)
      assert.deepEqual(await readdir(stateDirectory), [])
    }
  })
}
