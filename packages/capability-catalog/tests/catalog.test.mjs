import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { test } from 'node:test'
import semver from 'semver'
import { Catalog, compactSignature, resolvePointer, tokenize, withoutNativeCatalog } from '../lib/index.js'
import { summarize, summarizeFamilies } from '../lib/catalog.js'
import { assignFamilies, passesFilter } from '../lib/families.js'
import { McpSource } from '../lib/sources/mcp.js'
import { skillFamilies, SkillSource } from '../lib/sources/skills.js'
import { createTools, renderMcpContent } from '../lib/tools.js'
import { ToggleStore } from '../lib/toggles.js'
import { clipEnd, clipHead, hasLoneSurrogate, wellFormed, wellFormedDeep } from '../lib/text.js'
import { DEFAULT_DISCOVERY_FILES, parseDiscoveryFile, scanMcpConfigFiles, serverName } from '../lib/discovery.js'
import { parseSkillFile, readSkillFile, scanSkillDirs } from '../lib/skill-dirs.js'

const here = dirname(fileURLToPath(import.meta.url))
const reaTools = JSON.parse(gunzipSync(readFileSync(join(here, 'fixtures/rea-6.7.0-tools.json.gz'))).toString('utf8'))
const NAMES = { search: 'capability_search', describe: 'capability_describe', call: 'capability_call', skill: 'skill' }
const LIMITS = { searchLimit: 8, maxSearchLimit: 60, schemaInlineMaxBytes: 6000, describeMaxChars: 14000, callResultMaxChars: 120000 }
const quiet = { info() {}, warn() {}, debug() {} }

function reaEntries(rules = []) {
  const { family } = assignFamilies(reaTools.map((tool) => tool.name), rules)
  return reaTools.map((tool) => ({
    id: `mcp:rea/${tool.name}`, kind: 'tool', source: 'mcp:rea', name: tool.name, family: family.get(tool.name),
    summary: summarize(tool.description ?? ''), description: tool.description ?? '', inputSchema: tool.inputSchema,
    schemaBytes: Buffer.byteLength(JSON.stringify(tool.inputSchema)),
  }))
}

function reaCatalog() {
  const entries = reaEntries()
  const catalog = new Catalog()
  catalog.add({
    key: 'mcp:rea',
    entries: () => entries,
    index: (_view, list) => ({ source: 'mcp:rea', title: 'mcp:rea — REA', total: list.length, families: summarizeFamilies(list) }),
    call: async (entry, args) => ({ content: [{ type: 'text', text: `${entry.name} ${JSON.stringify(args)}` }] }),
  })
  return catalog
}

const exec = (args) => ({ callId: 'c1', name: 'x', arguments: args, signal: AbortSignal.timeout(10_000) })
const view = async () => ({})

test('tokenize splits identifiers and indexes CJK bigrams', () => {
  assert.deepEqual(tokenize('analyze_javascript_application'), ['analyze', 'javascript', 'applic'])
  assert.deepEqual(tokenize('applications'), tokenize('application'), 'light stemming joins inflections')
  assert.deepEqual(tokenize('inspectAndroidClass'), ['inspect', 'android', 'class'])
  assert.deepEqual(tokenize('逆向分析'), ['逆向', '向分', '分析'])
})

test('search ranks the expected REA tools first', () => {
  const catalog = reaCatalog()
  const top = (query) => catalog.search(query, {}, {}, 3).map((hit) => hit.entry.name)
  assert.equal(top('analyze javascript electron app modules')[0], 'analyze_javascript_application')
  assert.equal(top('android apk classes')[0], 'search_android_classes')
  assert.equal(top('sqlite database tables')[0], 'inspect_sqlite_database')
  assert.equal(top('har network capture')[0], 'inspect_web_network_capture')
  assert.equal(top('procedure_pseudo_code')[0], 'procedure_pseudo_code', 'an exact name wins')
})

test('family browsing lists one family deterministically', () => {
  const catalog = reaCatalog()
  const hits = catalog.search('', {}, { family: 'frida' }, 60)
  assert.ok(hits.length >= 5)
  assert.ok(hits.every((hit) => hit.entry.family === 'frida'))
})

test('the standing index stays small and byte-stable', () => {
  const catalog = reaCatalog()
  const first = catalog.renderIndex({}, NAMES, true)
  const second = catalog.renderIndex({}, NAMES, true)
  assert.equal(first, second)
  assert.ok(first.length < 4000, `index has ${first.length} characters`)
  assert.match(first, /mcp:rea — REA \(207\)/u)
  assert.match(first, /replaces the separate skill list/u, 'takeover text overrides the native empty-catalog reminder')
  assert.doesNotMatch(catalog.renderIndex({}, NAMES, false), /replaces the separate skill list/u)
  const total = reaTools.reduce((sum, tool) => sum + JSON.stringify(tool.inputSchema).length, 0)
  assert.ok(total / first.length > 150, 'index is two orders of magnitude smaller than the schemas')
})

test('compact signatures collapse large schemas behind resolvable pointers', () => {
  const tool = reaTools.find((candidate) => candidate.name === 'compare_web_captures')
  const signature = compactSignature(tool.name, tool.inputSchema, '', { maxDepth: 2 })
  assert.ok(JSON.stringify(tool.inputSchema).length > 100_000)
  assert.ok(signature.length < 6000, `signature has ${signature.length} characters`)
  const pointers = [...signature.matchAll(/→ (\/\S+)/gu)].map((match) => match[1])
  assert.ok(pointers.every((pointer) => !pointer.endsWith('[]')), 'pointers carry no array marker')
  assert.ok(pointers.length > 0)
  for (const pointer of pointers) assert.notEqual(resolvePointer(tool.inputSchema, pointer), undefined, pointer)
  assert.notEqual(resolvePointer(tool.inputSchema, `${pointers[0]}[]`), undefined, 'a trailing [] is tolerated')
})

test('compact signatures keep required markers, enums and defaults', () => {
  const signature = compactSignature('t', {
    type: 'object',
    properties: { path: { type: 'string', description: 'Input path.' }, mode: { enum: ['a', 'b'], default: 'a' }, depth: { type: 'integer', minimum: 1, maximum: 5 } },
    required: ['path'],
  })
  assert.match(signature, /^ {2}path: string {2}\/\/ Input path\.$/mu)
  assert.match(signature, /mode\?: "a" \| "b" = "a"/u)
  assert.match(signature, /depth\?: integer \(1\.\.5\)/u)
})

test('heuristic families keep REA tools grouped', () => {
  const entries = reaEntries()
  const byFamily = Map.groupBy(entries, (entry) => entry.family)
  assert.ok(byFamily.get('javascript').some((entry) => entry.name === 'analyze_javascript_application'))
  assert.ok(byFamily.get('adb').length >= 20)
  for (const [name, members] of byFamily) if (name !== 'misc') assert.ok(members.length >= 3, `${name} has ${members.length}`)
})

test('curated rules win over the heuristic', () => {
  const { family, descriptions } = assignFamilies(['inspect_go_binary', 'inspect_rust_binary', 'list_adb_devices'], [{ name: 'toolchains', description: 'Go and Rust metadata', match: ['inspect_go_*', 'inspect_rust_*'] }])
  assert.equal(family.get('inspect_go_binary'), 'toolchains')
  assert.equal(family.get('inspect_rust_binary'), 'toolchains')
  assert.equal(descriptions.get('toolchains'), 'Go and Rust metadata')
})

test('allow and deny filters use globs and deny wins', () => {
  assert.equal(passesFilter('push_adb_file', [], ['*_adb_*']), false)
  assert.equal(passesFilter('list_adb_devices', ['list_*'], []), true)
  assert.equal(passesFilter('inspect_go_binary', ['list_*'], []), false)
  assert.equal(passesFilter('list_adb_devices', ['list_*'], ['*adb*']), false)
})

test('skill families group shared prefixes and suffixes', () => {
  const families = skillFamilies(['wiki-query', 'wiki-lint', 'wiki-setup', 'claude-history-ingest', 'codex-history-ingest', 'pi-history-ingest', 'tdd', 'pr'])
  assert.equal(families.get('wiki-lint'), 'wiki')
  assert.equal(families.get('codex-history-ingest'), 'history-ingest')
  assert.equal(families.get('tdd'), 'general')
})

test('skill source indexes names with brief descriptions and refreshes per scope', async () => {
  const skills = [
    { name: 'tdd', description: 'Test-driven development. Use when building features test-first.', invocation: { modelInvocable: true, userInvocable: true }, source: 'user-agents', provider: 'fs' },
    { name: 'hidden', description: 'Not for models.', invocation: { modelInvocable: false, userInvocable: true }, source: 'user-agents', provider: 'fs' },
  ]
  const source = new SkillSource({ snapshot: async () => ({ skills, complete: true }) }, { indexMode: 'brief', briefChars: 80, families: [], allow: [], deny: [] })
  const scope = {}
  await source.refresh({ scope }, AbortSignal.timeout(1000))
  assert.deepEqual(source.entries({ scope }).map((entry) => entry.id), ['skill:tdd'])
  const index = source.index({ scope }, source.entries({ scope }))
  assert.equal(index.total, 1)
  assert.equal(index.families[0].members[0].brief, 'Test-driven development.')
})

test('call validates arguments against the raw schema before dispatch', async () => {
  const catalog = reaCatalog()
  const { call } = createTools(() => undefined, catalog, NAMES, LIMITS, view)
  await assert.rejects(
    call.execute({ id: 'mcp:rea/analyze_javascript_application', arguments: { format: 'zip' } }, exec()),
    (error) => /input_path/u.test(error.message) && /must be equal to one of the allowed values/u.test(error.message),
  )
  const ok = await call.execute({ id: 'analyze_javascript_application', arguments: { input_path: '/tmp/app' } }, exec())
  assert.match(ok.text, /analyze_javascript_application \{"input_path":"\/tmp\/app"\}/u)
})

test('describe returns exact small schemas and compact large ones', async () => {
  const catalog = reaCatalog()
  const { describe } = createTools(() => undefined, catalog, NAMES, LIMITS, view)
  const small = await describe.execute({ id: 'mcp:rea/inspect_sqlite_database' }, exec())
  const large = await describe.execute({ id: 'mcp:rea/compare_web_captures' }, exec())
  assert.match(large.text, /compact view/u)
  assert.ok(large.text.length < LIMITS.describeMaxChars + 2000)
  const expanded = await describe.execute({ id: 'mcp:rea/compare_web_captures', path: '/properties/normalization' }, exec())
  assert.match(expanded.text, /Schema at \/properties\/normalization/u)
  assert.ok(small.text.length > 0)
  await assert.rejects(describe.execute({ id: 'mcp:rea/compare_web_captures', path: '/nope' }, exec()), /does not resolve/u)
})

test('unknown and ambiguous ids explain how to recover', async () => {
  const catalog = new Catalog()
  const entry = (source) => ({ id: `${source}/same`, kind: 'tool', source, name: 'same', family: 'x', summary: '', description: '' })
  catalog.add({ key: 'mcp:a', entries: () => [entry('mcp:a')], index: () => undefined })
  catalog.add({ key: 'mcp:b', entries: () => [entry('mcp:b')], index: () => undefined })
  const { describe } = createTools(() => undefined, catalog, NAMES, LIMITS, view)
  await assert.rejects(describe.execute({ id: 'same' }, exec()), /mcp:a\/same, mcp:b\/same/u)
  await assert.rejects(describe.execute({ id: 'nothing' }, exec()), /capability_search/u)
})

test('MCP content renders text, elides media, and truncates', () => {
  const text = renderMcpContent([{ type: 'text', text: 'hello' }, { type: 'image', mimeType: 'image/png', data: 'x' }], undefined, 1000)
  assert.equal(text, 'hello\n[image omitted: image/png]')
  assert.match(renderMcpContent([{ type: 'text', text: 'x'.repeat(50) }], undefined, 10), /truncated 40 characters/u)
  assert.equal(renderMcpContent([], { a: 1 }, 100), '{\n "a": 1\n}')
})

test('MCP source discovers, caches, connects lazily and disconnects when idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capability-catalog-'))
  const starts = join(dir, 'starts')
  const config = {
    name: 'fake', enabled: true, transport: 'stdio', command: process.execPath, args: [join(here, 'fixtures/fake-mcp-server.mjs')],
    env: { FAKE_MCP_STARTS: starts }, headers: {}, allowTools: [], denyTools: ['fail_*'], families: [],
    idleDisconnectMs: 1000, callTimeoutMs: 5000, discoveryTimeoutMs: 10_000, catalogTtlMs: 1e9,
  }
  const first = new McpSource(config, dir, quiet)
  await first.start()
  assert.deepEqual(first.entries().map((entry) => entry.id), ['mcp:fake/echo_text', 'mcp:fake/inspect_widget_config'])
  assert.equal(first.entries()[0].readOnly, true)
  assert.equal(first.entries()[0].family, 'echo', 'a family declared in _meta is used')
  assert.equal(first.connected, false, 'startup discovery closes its connection')
  assert.ok(existsSync(join(dir, 'mcp-fake.json')))
  const outcome = await first.call(first.entries()[0], { text: 'hi' }, AbortSignal.timeout(5000))
  assert.deepEqual(outcome.content, [{ type: 'text', text: 'echo_text:{"text":"hi"}' }])
  assert.equal(first.connected, true)
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal(first.connected, false, 'idle connection closes')
  await first.dispose()

  const second = new McpSource(config, dir, quiet)
  await second.start()
  assert.equal(second.entries().length, 2, 'cached catalog is reused')
  await second.dispose()
  assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 2, 'only discovery and the call started a process')
})

test('toggles resolve session over global over configured defaults and persist', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capability-toggles-'))
  const path = join(dir, 'toggles.json')
  const store = new ToggleStore(path)
  await store.load()
  assert.equal(store.enabled('skill', 'tdd', 's1'), true)
  assert.equal(store.enabled('server', 'rea', 's1', false), false, 'configured default applies')
  await store.set('global', 'skill', 'tdd', false)
  assert.equal(store.enabled('skill', 'tdd', 's1'), false)
  await store.set({ sessionId: 's1' }, 'skill', 'tdd', true)
  assert.equal(store.enabled('skill', 'tdd', 's1'), true, 'session override wins')
  assert.equal(store.enabled('skill', 'tdd', 's2'), false, 'other sessions keep the global value')
  const reloaded = new ToggleStore(path)
  await reloaded.load()
  assert.equal(reloaded.enabled('skill', 'tdd', 's1'), true)
  await reloaded.set({ sessionId: 's1' }, 'skill', 'tdd', null)
  assert.equal(reloaded.session('s1'), undefined, 'empty session layers are dropped')
})

test('switched-off capabilities leave the index, search and calls', async () => {
  const catalog = reaCatalog()
  const off = new Set(['mcp:rea/inspect_sqlite_database'])
  catalog.isEnabled = (entry, view) => !(view.sessionId === 's1' && off.has(entry.id))
  assert.equal(catalog.search('sqlite database tables', { sessionId: 's1' }, {}, 3)[0]?.entry.name === 'inspect_sqlite_database', false)
  assert.equal(catalog.search('sqlite database tables', { sessionId: 's2' }, {}, 3)[0].entry.name, 'inspect_sqlite_database')
  assert.match(catalog.renderIndex({ sessionId: 's1' }, NAMES, true), /\(206\)/u)
  const { call } = createTools(() => undefined, catalog, NAMES, LIMITS, async () => ({ sessionId: 's1' }))
  await assert.rejects(call.execute({ id: 'mcp:rea/inspect_sqlite_database', arguments: { path: '/x' } }, exec()), /switched off/u)
})

const fakeConfig = (dir, extra = {}) => ({
  name: 'fake', enabled: true, transport: 'stdio', command: process.execPath, args: [join(here, 'fixtures/fake-mcp-server.mjs')],
  env: { FAKE_MCP_STARTS: join(dir, 'starts') }, headers: {}, allowTools: [], denyTools: [], families: [],
  idleDisconnectMs: 1000, callTimeoutMs: 5000, discoveryTimeoutMs: 10_000, catalogTtlMs: 1e9, ...extra,
})

test('a server that did not start globally is discovered on demand for a session that wants it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capability-ondemand-'))
  const source = new McpSource(fakeConfig(dir), dir, quiet)
  source.isWanted = (view) => view.sessionId === 'wanted'
  await source.start({ discover: false })
  assert.equal(source.entries().length, 0)
  await source.refresh({ sessionId: 'other' })
  assert.equal(source.entries().length, 0, 'other sessions do not trigger discovery')
  await source.refresh({ sessionId: 'wanted' })
  assert.equal(source.entries().length, 3)
  await source.dispose()
})

test('a handshake timeout closes the child process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capability-timeout-'))
  const config = fakeConfig(dir, { env: { FAKE_MCP_STARTS: join(dir, 'starts'), FAKE_MCP_HANG: '1' }, discoveryTimeoutMs: 1000 })
  const source = new McpSource(config, dir, quiet)
  await source.start()
  assert.match(source.problem ?? '', /timed out/u)
  const pid = Number(readFileSync(join(dir, 'starts'), 'utf8').trim())
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.throws(() => process.kill(pid, 0), 'the timed-out server process is gone')
  await source.dispose()
})

test('a switched-off source leaves the index even when it reports a problem', () => {
  const catalog = new Catalog()
  catalog.add({ key: 'mcp:broken', entries: () => [], index: () => ({ source: 'mcp:broken', title: 'mcp:broken', total: 0, families: [], note: 'discovery failed' }) })
  assert.match(catalog.renderIndex({}, NAMES, false), /discovery failed/u)
  catalog.isSourceEnabled = (source) => source.key !== 'mcp:broken'
  assert.equal(catalog.renderIndex({}, NAMES, false), '')
})

test('every pointer in every REA signature resolves, at every depth', () => {
  const failures = []
  for (const tool of reaTools) {
    for (const maxDepth of [1, 2, 3]) {
      const signature = compactSignature(tool.name, tool.inputSchema, '', { maxDepth })
      for (const match of signature.matchAll(/→ (\S+)/gu)) {
        const pointer = match[1]
        if (!/^\/[^\s\[\])]*$/u.test(pointer) || resolvePointer(tool.inputSchema, pointer) === undefined) failures.push(`${tool.name}@${maxDepth}: ${pointer}`)
      }
    }
  }
  assert.deepEqual(failures.slice(0, 10), [])
})

test('manifest opens the DSH floor and still bounds the 0.2.2 peer line', () => {
  const manifest = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8'))
  const floor = manifest.engines.dsh
  assert.equal(floor, '>=0.2.1-rc.2')
  for (const version of ['0.2.1-rc.2', '0.2.1-rc.5', '0.2.1', '0.2.2-alpha.3', '0.2.2-rc.3', '0.2.2', '0.2.3', '0.3.0-alpha.1']) {
    assert.ok(semver.satisfies(version, floor, { includePrerelease: true }), `${version} must be admitted`)
  }
  for (const version of ['0.2.0', '0.2.1-rc.1']) {
    assert.equal(semver.satisfies(version, floor, { includePrerelease: true }), false, `${version} must not be admitted`)
  }
  // The peer packages are versioned with the host, so they keep the closed 0.2.2 line.
  const peers = '>=0.2.1-rc.2 <0.2.3-0'
  for (const name of ['@deepseek-ai/dsh-subprocess', '@deepseek-ai/dsh-typert-protocol']) assert.equal(manifest.peerDependencies[name], peers)
  assert.ok(semver.satisfies('0.2.2', peers, { includePrerelease: true }))
  assert.equal(semver.satisfies('0.2.3', peers, { includePrerelease: true }), false)
})

test('native activation registers, restores, prunes and releases tools per agent', async () => {
  const { Activator, nativeToolName } = await import('../lib/activation.js')
  const registered = new Map()
  const agentCtx = {
    effect(fn) { const cleanup = fn(); return () => cleanup() },
    tools: { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) } },
  }
  const agent = { id: 'session-a', ctx: agentCtx }
  const exec = { callId: 'c1', name: 'capability_describe', arguments: {}, agent, signal: AbortSignal.timeout(5000) }
  const ran = []
  const run = async (id, args) => { ran.push([id, args]); return { text: 'ok' } }
  const entry = (name, bytes = 100) => ({ id: `mcp:rea/${name}`, kind: 'tool', source: 'mcp:rea', name, family: 'x', summary: '', description: 'd', inputSchema: { type: 'object' }, schemaBytes: bytes })
  const activator = new Activator({ mode: 'native', maxActive: 3, maxSchemaBytes: 0 }, run, 'capability_call', () => {})
  assert.equal(nativeToolName(entry('list_unknowns')), 'mcp__rea__list_unknowns')
  assert.match(activator.activate(entry('list_unknowns'), exec), /Loaded as the native tool `mcp__rea__list_unknowns`/u)
  assert.match(activator.activate(entry('list_unknowns'), exec), /also available/u)
  assert.deepEqual(await registered.get('mcp__rea__list_unknowns').execute({ a: 1 }, exec), { text: 'ok' })
  assert.deepEqual(ran, [['mcp:rea/list_unknowns', { a: 1 }]])
  // No size limit by default.
  assert.match(activator.activate(entry('huge', 200_000), exec), /Loaded as the native tool/u)
  activator.activate(entry('third'), exec)
  assert.match(activator.activate(entry('fourth'), exec), /configured maximum/u)
  assert.deepEqual(activator.list('session-a').map((tool) => tool.name).sort(), ['mcp__rea__huge', 'mcp__rea__list_unknowns', 'mcp__rea__third'])
  // Switching a capability off releases it.
  activator.prune((id) => id !== 'mcp:rea/huge')
  assert.equal(registered.has('mcp__rea__huge'), false)
  activator.release('session-a', 'mcp__rea__third')
  assert.deepEqual([...registered.keys()], ['mcp__rea__list_unknowns'])
  activator.dispose()
  assert.equal(registered.size, 0)
  // Restore after a restart, skipping names the catalog no longer resolves.
  const restored = new Activator({ mode: 'native', maxActive: 3, maxSchemaBytes: 0 }, run, 'capability_call', () => {})
  const names = restored.restore(agent, ['mcp__rea__list_unknowns', 'mcp__rea__gone'], (name) => name === 'mcp__rea__list_unknowns' ? entry('list_unknowns') : undefined)
  assert.deepEqual(names, ['mcp__rea__list_unknowns'])
  assert.ok(registered.has('mcp__rea__list_unknowns'))
  restored.dispose()
  // A size limit, when configured, keeps large schemas behind the meta call.
  const limited = new Activator({ mode: 'native', maxActive: 3, maxSchemaBytes: 1000 }, run, 'capability_call', () => {})
  assert.match(limited.activate(entry('huge', 5000), exec), /too large/u)
  // auto mode follows the route; off never activates.
  let allows = false
  const auto = new Activator({ mode: 'auto', maxActive: 3, maxSchemaBytes: 0 }, run, 'capability_call', () => {}, () => allows)
  assert.equal(auto.activate(entry('list_unknowns'), exec), undefined)
  allows = true
  assert.match(auto.activate(entry('list_unknowns'), exec), /Loaded/u)
  auto.dispose()
  const off = new Activator({ mode: 'off', maxActive: 3, maxSchemaBytes: 0 }, run, 'capability_call', () => {})
  assert.equal(off.activate(entry('list_unknowns'), exec), undefined)
})

test('describe lists the branches of a discriminated union on one line each', () => {
  const tool = reaTools.find((candidate) => candidate.name === 'inspect_analysis_view')
  const signature = compactSignature(tool.name, tool.inputSchema, '', { maxDepth: 2 })
  assert.match(signature, /view: oneOf<31> by kind → \/properties\/view\/oneOf/u)
  assert.match(signature, /\| kind: "page" \{collection, offset, limit\} → \/properties\/view\/oneOf\/3/u)
  assert.match(signature, /\| kind: "qlog" \{offset\?, limit\?, trace_index, facet="streams"\} → \/properties\/view\/oneOf\/17\/oneOf\/1/u)
})

test('a union expanded by path puts its head line before the branches', () => {
  const tool = reaTools.find((candidate) => candidate.name === 'inspect_analysis_view')
  const lines = compactSignature(tool.name, tool.inputSchema.properties.view, '/properties/view', { maxDepth: 2 }).split('\n')
  assert.match(lines[0], /^inspect_analysis_view: oneOf<31> by kind → \/properties\/view\/oneOf$/u)
  assert.match(lines[1], /^ {2}\| kind: "summary"/u)
})

test('a cut inside a surrogate pair drops the half instead of splitting it', () => {
  const text = `${'x'.repeat(9)}🔹${'y'.repeat(40)}` // 51 code units; the diamond occupies 9 and 10
  assert.equal(clipEnd(text, 10), 9, 'an end that would keep the high surrogate moves back one unit')
  assert.equal(clipEnd(text, 11), 11, 'a cut after the pair is untouched')
  assert.equal(clipEnd(text, 51), 51)
  assert.equal(clipEnd(text, 0), 0)
  assert.equal(clipHead(text, 10), 'x'.repeat(9))
  assert.equal(clipHead(text, 5), 'x'.repeat(5))
  assert.equal(clipHead('short', 10), 'short')
  assert.equal(hasLoneSurrogate('\udd39'), true, 'a low surrogate without its leading half is lone')
  assert.equal(hasLoneSurrogate('\ud83d'), true, 'a high surrogate without its trailing half is lone')
  assert.equal(hasLoneSurrogate('🔹'), false)
  assert.equal(hasLoneSurrogate(text), false)
})

test('truncated tool results never carry a lone surrogate', () => {
  const payload = `${'x'.repeat(9)}🔹${'y'.repeat(40)}`
  const rendered = renderMcpContent([{ type: 'text', text: payload }], undefined, 10)
  assert.equal(hasLoneSurrogate(rendered), false)
  assert.equal(rendered, `${'x'.repeat(9)}\n…[truncated 42 characters; narrow the request or use paging arguments if the tool offers them]`)
  assert.match(renderMcpContent([{ type: 'text', text: 'x'.repeat(50) }], undefined, 10), /truncated 40 characters/u, 'a cut outside a pair keeps the full budget')
})

test('shortened summaries and schema descriptions never end on half a character', () => {
  const summary = summarize(`${'字'.repeat(158)}🔹${'尾'.repeat(20)}`, 160)
  assert.equal(hasLoneSurrogate(summary), false)
  assert.equal(summary, `${'字'.repeat(158)}…`)

  const schema = { type: 'object', properties: { q: { type: 'string', description: `${'a'.repeat(98)}🔹${'b'.repeat(20)}` } } }
  const signature = compactSignature('t', schema, '', { maxDepth: 2, maxDescription: 100 })
  assert.equal(hasLoneSurrogate(signature), false)
  assert.ok(signature.includes(`${'a'.repeat(98)}…`), signature)
})

test('a describe signature over budget is truncated without splitting a pair', async () => {
  const description = '🔹'.repeat(120)
  const entry = {
    id: 'mcp:astral/tool', kind: 'tool', source: 'mcp:astral', name: 'tool', family: 'general',
    summary: 'astral', description,
    inputSchema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`p${String(index).padStart(2, '0')}`, { type: 'string', description }])) },
    schemaBytes: 1,
  }
  const catalog = new Catalog()
  catalog.add({ key: 'mcp:astral', entries: () => [entry], index: () => undefined })
  const { describe } = createTools(() => undefined, catalog, NAMES, { ...LIMITS, describeMaxChars: 400 }, view)
  const output = await describe.execute({ id: 'mcp:astral/tool' }, exec())
  assert.match(output.text, /signature truncated/u)
  assert.equal(hasLoneSurrogate(output.text), false)
})

test('text that arrives broken is repaired before it reaches the model', async () => {
  // A server string decoded from binary data can carry half a character on its own.
  const broken = `before \ud83d after \udd39 end`
  assert.equal(wellFormed(broken), 'before \ufffd after \ufffd end')
  assert.equal(wellFormed('🔹 intact'), '🔹 intact')
  assert.deepEqual(wellFormedDeep({ description: broken, enum: ['\udd39'], nested: [{ title: 'ok' }] }), { description: 'before \ufffd after \ufffd end', enum: ['\ufffd'], nested: [{ title: 'ok' }] })

  const rendered = renderMcpContent([{ type: 'text', text: broken }], undefined, 1000)
  assert.equal(hasLoneSurrogate(rendered), false)
  assert.equal(hasLoneSurrogate(summarize(`Tool ${broken}.`)), false)

  const catalog = new Catalog()
  const entry = { id: 'mcp:bin/strings', kind: 'tool', source: 'mcp:bin', name: 'strings', family: 'general', summary: summarize(broken), description: broken, inputSchema: { type: 'object', properties: { q: { type: 'string', description: broken } } }, schemaBytes: 80 }
  catalog.add({ key: 'mcp:bin', entries: () => [entry], index: (_view, entries) => ({ source: 'mcp:bin', title: `mcp:bin — ${broken}`, total: entries.length, families: summarizeFamilies(entries, new Map()) }) })
  assert.equal(hasLoneSurrogate(catalog.renderIndex({}, NAMES, false)), false)
  const { describe, search } = createTools(() => undefined, catalog, NAMES, LIMITS, view)
  assert.equal(hasLoneSurrogate((await describe.execute({ id: 'mcp:bin/strings' }, exec())).text), false)
  const found = await search.execute({ query: 'strings' }, exec())
  assert.equal(hasLoneSurrogate(search.output.render({}, found).map((block) => block.text).join('')), false)

  const { Activator } = await import('../lib/activation.js')
  const registered = new Map()
  const agentCtx = { effect(fn) { const cleanup = fn(); return () => cleanup() }, tools: { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) } } }
  const activator = new Activator({ mode: 'native', maxActive: 4, maxSchemaBytes: 0 }, async () => ({ text: broken }), 'capability_call', () => {})
  activator.activate(entry, { callId: 'c', name: 'capability_describe', arguments: {}, agent: { id: 's', ctx: agentCtx }, signal: AbortSignal.timeout(5000) })
  const definition = registered.get('mcp__bin__strings')
  assert.equal(hasLoneSurrogate(definition.description), false)
  assert.equal(hasLoneSurrogate(definition.parameters.properties.q.description), false)
  assert.equal(hasLoneSurrogate(definition.output.render({}, { text: broken })[0].text), false)
  activator.dispose()
})

// ---------------------------------------------------------------------------
// MCP discovery from other clients' configuration files
// ---------------------------------------------------------------------------

test('discovery maps another client\'s mcpServers onto catalog servers', () => {
  const file = {
    mcpServers: {
      'code graph': { type: 'stdio', command: 'node', args: ['server.mjs'], env: { TOKEN: 'x', RETRIES: 3 } },
      remote: { url: 'http://127.0.0.1:9000/mcp', headers: { Authorization: 'Bearer y' } },
      legacy: { type: 'sse', url: 'http://127.0.0.1:9001/sse' },
      paused: { command: 'x', disabled: true },
      incomplete: { args: ['nothing'] },
    },
  }
  const { servers, problems } = parseDiscoveryFile(file, 'C:/cfg/a.json')
  assert.deepEqual(servers.map((server) => server.name), ['code_graph', 'remote'])
  const [stdio, http] = servers.map((server) => server.config)
  assert.equal(stdio.transport, 'stdio')
  assert.equal(stdio.command, 'node')
  assert.deepEqual(stdio.args, ['server.mjs'])
  assert.deepEqual(stdio.env, { TOKEN: 'x' })
  assert.equal(http.transport, 'streamable-http')
  assert.deepEqual(http.headers, { Authorization: 'Bearer y' })
  // The sse entry and the one with neither command nor url are reported, not silently dropped.
  assert.equal(problems.length, 2)
  assert.ok(problems.some((problem) => problem.includes('sse')))
  assert.ok(problems.some((problem) => problem.includes('neither command nor url')))
})

test('server names are sanitised into catalog keys', () => {
  assert.equal(serverName('code graph'), 'code_graph')
  assert.equal(serverName('  my-server_2 '), 'my-server_2')
  assert.equal(serverName('***'), undefined)
  assert.equal(serverName('a'.repeat(40)).length, 32)
})

test('discovery reads files in order, first name wins, and honours deny', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-discovery-'))
  const first = join(dir, 'first.json')
  writeFileSync(first, JSON.stringify({ mcpServers: { alpha: { command: 'a' }, beta: { command: 'b' } } }))
  const second = join(dir, 'second.json')
  writeFileSync(second, JSON.stringify({ mcpServers: { alpha: { command: 'other' }, gamma: { command: 'c' } } }))
  const found = await scanMcpConfigFiles({ enabled: true, files: [first, second, join(dir, 'missing.json')], include: [], deny: ['gamma'], rescanMs: 1000 })
  assert.deepEqual(found.servers.map((server) => server.name), ['alpha', 'beta'])
  assert.equal(found.servers[0].origin, first)
  assert.equal(found.servers[0].config.command, 'a')
  assert.ok(found.problems.some((problem) => problem.includes('already discovered')))

  const bad = join(dir, 'bad.json')
  writeFileSync(bad, '{oops')
  const again = await scanMcpConfigFiles({ enabled: true, files: [bad], include: [], deny: [], rescanMs: 1000 })
  assert.deepEqual(again.servers, [])
  assert.ok(again.problems.some((problem) => problem.includes('invalid JSON')))
  assert.equal(DEFAULT_DISCOVERY_FILES.length, 3)
})

// ---------------------------------------------------------------------------
// Skills found in extra directories
// ---------------------------------------------------------------------------

function writeSkill(root, folder, text) {
  mkdirSync(join(root, folder), { recursive: true })
  writeFileSync(join(root, folder, 'SKILL.md'), text)
}

test('skill files keep their front matter out of the instructions', () => {
  const parsed = parseSkillFile('---\nname: alpha\ndescription: "Does A"\n---\n# Alpha\n\nBody.')
  assert.deepEqual(parsed.data, { name: 'alpha', description: 'Does A' })
  assert.equal(parsed.body, '# Alpha\n\nBody.')
  const plain = parseSkillFile('no front matter here')
  assert.deepEqual(plain.data, {})
  assert.equal(plain.body, 'no front matter here')
})

test('extra skill directories are scanned, deduplicated and loadable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-skills-'))
  const first = join(dir, 'first')
  const second = join(dir, 'second')
  writeSkill(first, 'alpha', '---\nname: alpha-skill\ndescription: Does A\n---\nAlpha body.')
  writeSkill(first, 'beta', 'Beta body without front matter.')
  writeSkill(second, 'alpha', '---\nname: alpha-skill\ndescription: Other\n---\nNope.')
  const scan = await scanSkillDirs([first, second, join(dir, 'missing')])
  assert.deepEqual([...scan.skills.keys()].sort(), ['alpha-skill', 'beta'])
  assert.equal(scan.skills.get('alpha-skill').directory, join(first, 'alpha'))
  assert.equal(scan.skills.get('alpha-skill').description, 'Does A')
  assert.ok(scan.problems.some((problem) => problem.includes('duplicate')))
  const definition = await readSkillFile(scan.skills.get('alpha-skill'))
  assert.equal(definition.provider, 'filesystem')
  assert.equal(definition.content, 'Alpha body.')
  assert.deepEqual(definition.resourceBase, { kind: 'directory', path: join(first, 'alpha') })
})

test('extra skills join the index behind native ones and load through the skill tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-extra-'))
  writeSkill(dir, 'native-dup', '---\nname: native\ndescription: from disk\n---\nDisk body.')
  writeSkill(dir, 'only-extra', '---\nname: only-extra\ndescription: Only on disk\n---\nExtra body.')
  const skills = {
    snapshot: async () => ({ skills: [{ name: 'native', description: 'Native skill.', invocation: { modelInvocable: true, userInvocable: true }, source: 'user-agents', provider: 'fs' }], complete: true }),
    get: async () => undefined,
    list: async () => [],
  }
  const source = new SkillSource(skills, { indexMode: 'names', briefChars: 80, families: [], allow: [], deny: [], extra: { dirs: ['{cwd}'], projectDirs: [], rescanMs: 0 } })
  const scope = {}
  await source.refresh({ scope, cwd: dir }, AbortSignal.timeout(5000))
  assert.deepEqual(source.entries({ scope }).map((entry) => entry.id), ['skill:native', 'skill:only-extra'])
  // The native skill keeps its name and its description.
  assert.equal(source.entries({ scope }).find((entry) => entry.name === 'native').description, 'Native skill.')

  const catalog = new Catalog()
  catalog.add(source)
  const tools = createTools(() => skills, catalog, NAMES, LIMITS, async () => ({ scope, cwd: dir }), { loadSkill: (name, view) => source.load(name, view) })
  const exec = (name) => ({ callId: 'c', name: 'skill', arguments: { name }, signal: AbortSignal.timeout(5000) })
  const loaded = await tools.skill.execute({ name: 'only-extra' }, exec('only-extra'))
  assert.equal(loaded.content, 'Extra body.')
  assert.equal(loaded.provider, 'filesystem')
  await assert.rejects(() => tools.skill.execute({ name: 'missing-skill' }, exec('missing-skill')), /unknown or no longer available/)
})

test('services that start after the plugin still reach the catalog, and leave it when they stop', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const plugin = await import('../lib/index.js')
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (check, what) => {
    for (let i = 0; i < 100; i++) { if (check()) return; await sleep(10) }
    assert.fail(`timed out waiting for ${what}`)
  }
  const root = new Context()
  const registered = new Map()
  root.provide('tools', {
    register(def) { registered.set(def.name, def); return () => registered.delete(def.name) },
    restrict() { return () => {} },
    get(name) { return registered.get(name) },
  })
  const sections = new Map()
  root.provide('systemPrompt', {
    section(section) { sections.set(section.name, section); return () => sections.delete(section.name) },
    getSectionOrder() { return 0 },
  })
  // Agents as DSH builds them: the native skill tool is registered in the agent's own scope (a preset
  // component), so only that agent's view sees it; a lookup without a scope gets the global view.
  const nativeSkill = { name: 'skill' }
  const makeAgent = (id, withSkill = true) => {
    const layer = new Map(withSkill ? [['skill', nativeSkill]] : [])
    const agent = { id }
    agent.ctx = {
      tools: {
        get: (name, scope) => (scope === agent ? layer.get(name) ?? registered.get(name) : registered.get(name)),
        register(def) { const before = layer.get(def.name); layer.set(def.name, def); return () => (before === undefined ? layer.delete(def.name) : layer.set(def.name, before)) },
      },
      effect(execute) { const dispose = execute(); return () => dispose?.() },
    }
    return { agent, skillTool: () => agent.ctx.tools.get('skill', agent) }
  }
  // One agent is already live, like a resumed session.
  const live = makeAgent('agent-1')
  const { agent } = live
  const agentTools = { get: (name) => (name === 'skill' ? live.skillTool() : undefined) }
  const agents = [agent]
  root.provide('agents', { list: () => [...agents], get: (id) => agents.find((a) => a.id === id) })

  root.plugin(plugin, {
    mcp: [],
    cacheDir: mkdtempSync(join(tmpdir(), 'catalog-late-')),
    discover: { enabled: false },
    skills: { extraDirs: [], extraProjectDirs: [] },
  })
  await until(() => registered.has('capability_search') && sections.has('capability-catalog'), 'the catalog to start')
  const index = () => sections.get('capability-catalog').text({ scope: agent })
  assert.ok(!index().includes('skill'), 'no skill registry yet: no skills in the index')
  assert.equal(agentTools.get('skill'), nativeSkill, 'no registry yet: the native skill tool is untouched')

  // The registry starts later, as an asynchronously initialised service would. A project skill
  // is only visible with the session's working directory, which also starts late.
  const projectSkill = { name: 'drone3d-new-scene', description: 'Start a new scene.', invocation: { modelInvocable: true, userInvocable: true }, source: 'project', provider: 'fs' }
  const globalSkill = { name: 'tdd', description: 'Test-driven development.', invocation: { modelInvocable: true, userInvocable: true }, source: 'user-agents', provider: 'fs' }
  const visible = (options) => (options?.cwd === '/work/drone' ? [globalSkill, projectSkill] : [globalSkill])
  const registry = {
    snapshot: async (options) => ({ skills: visible(options), complete: true }),
    list: async (options) => visible(options),
    get: async (name, options) => {
      const found = visible(options).find((skill) => skill.name === name)
      return found && { ...found, content: `${name} body`, resourceBase: { kind: 'opaque', description: 'test' } }
    },
  }
  const stopSkills = root.provide('skills', registry)
  await until(() => agentTools.get('skill') !== nativeSkill, 'the skill tool to be shadowed')
  await until(() => index().includes('tdd'), 'skills to join the index')
  const shadow = agentTools.get('skill')
  const load = (name) => shadow.execute({ name }, { callId: 'c', name: 'skill', arguments: { name }, agent, signal: AbortSignal.timeout(5000) })
  assert.equal((await load('tdd')).content, 'tdd body')
  await assert.rejects(() => load('drone3d-new-scene'), /unknown or no longer available/, 'no working directory yet')

  root.provide('workingDirectory', { ensure: async () => '/work/drone' })
  assert.equal((await load('drone3d-new-scene')).content, 'drone3d-new-scene body', 'the late working-directory service is used')

  // The registry goes away: skills leave the index and the native tool is back.
  stopSkills()
  await until(() => agentTools.get('skill') === nativeSkill, 'the shadow to be removed')
  assert.ok(!index().includes('tdd'), 'skills left the index')
  // And a replacement registry is picked up again.
  root.provide('skills', registry)
  await until(() => agentTools.get('skill') !== nativeSkill && index().includes('tdd'), 'the replacement registry')

  // An agent created later is shadowed when it is announced; one whose preset has no skill tool gets none.
  const later = makeAgent('agent-2')
  const bare = makeAgent('agent-3', false)
  agents.push(later.agent, bare.agent)
  await root.parallel('agent/created', { agent: later.agent })
  await root.parallel('agent/created', { agent: bare.agent })
  await until(() => later.skillTool() !== nativeSkill, 'the new agent to be shadowed')
  assert.equal(later.skillTool().name, 'skill')
  assert.equal(bare.skillTool(), undefined, 'an agent without the native skill tool gets no skill tool')
})

test('the native skill catalog message is dropped from a decision and nothing else is', () => {
  const catalogMessage = { id: 'm1', role: 'user', source: { kind: 'skill-catalog', form: 'catalog' } }
  const invocation = { id: 'm2', role: 'user', source: { kind: 'skill-invocation', name: 'tdd', form: 'instructions' } }
  const plain = { id: 'm3', role: 'user' }
  const untouched = { kind: 'accept', messages: [invocation, plain] }
  assert.equal(withoutNativeCatalog(untouched), untouched, 'no catalog message: the same object, so nothing is rewritten')
  const decision = { kind: 'accept', startsRequestSeries: true, messages: [plain, catalogMessage, invocation] }
  const filtered = withoutNativeCatalog(decision)
  assert.deepEqual(filtered, { kind: 'accept', startsRequestSeries: true, messages: [plain, invocation] })
  assert.equal(decision.messages.length, 3, 'the input decision is not mutated')
  for (const odd of [undefined, null, 'accept', { kind: 'reject' }, { messages: 'x' }]) assert.equal(withoutNativeCatalog(odd), odd)
})

test('the takeover keeps the native skill catalog out of shadowed agents\' steps on DSH 0.3', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const plugin = await import('../lib/index.js')
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (check, what) => {
    for (let i = 0; i < 100; i++) { if (check()) return; await sleep(10) }
    assert.fail(`timed out waiting for ${what}`)
  }
  const root = new Context()
  const registered = new Map()
  root.provide('tools', {
    register(def) { registered.set(def.name, def); return () => registered.delete(def.name) },
    restrict() { return () => {} },
    get(name) { return registered.get(name) },
  })
  root.provide('systemPrompt', { section() { return () => {} }, getSectionOrder() { return 0 } })
  const nativeSkill = { name: 'skill' }
  const makeAgent = (id, withSkill) => {
    const layer = new Map(withSkill ? [['skill', nativeSkill]] : [])
    const agent = { id }
    agent.ctx = {
      tools: {
        get: (name, scope) => (scope === agent ? layer.get(name) ?? registered.get(name) : registered.get(name)),
        register(def) { const before = layer.get(def.name); layer.set(def.name, def); return () => (before === undefined ? layer.delete(def.name) : layer.set(def.name, before)) },
      },
      effect(execute) { const dispose = execute(); return () => dispose?.() },
    }
    return { agent, skillTool: () => agent.ctx.tools.get('skill', agent) }
  }
  const served = makeAgent('agent-1', true)
  const bare = makeAgent('agent-2', false)
  root.provide('agents', { list: () => [served.agent, bare.agent], get: () => undefined })

  // DSH 0.3's tool-skill: appends its catalog on every step, shadowed or not, next to a `/name` load.
  // Registered before the catalog, so only a prepended listener can wrap it.
  const catalogMessage = { id: 'native-catalog', role: 'user', source: { kind: 'skill-catalog', form: 'catalog' } }
  const invocation = { id: 'invoked', role: 'user', source: { kind: 'skill-invocation', name: 'tdd', form: 'instructions' } }
  root.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    return { ...decision, messages: [...decision.messages, invocation, catalogMessage] }
  })

  root.plugin(plugin, {
    mcp: [],
    cacheDir: mkdtempSync(join(tmpdir(), 'catalog-native-')),
    discover: { enabled: false },
    skills: { extraDirs: [], extraProjectDirs: [] },
  })
  const tdd = { name: 'tdd', description: 'Test-driven development.', invocation: { modelInvocable: true, userInvocable: true }, source: 'user-agents', provider: 'fs' }
  root.provide('skills', { snapshot: async () => ({ skills: [tdd], complete: true }), list: async () => [tdd], get: async () => undefined })
  await until(() => served.skillTool() !== nativeSkill, 'the live agent to be shadowed')

  const step = (agent) => root.waterfall('agent/pre-step', { agent, signal: AbortSignal.timeout(5000) }, async () => ({ kind: 'accept', messages: [] }))
  assert.deepEqual((await step(served.agent)).messages.map((message) => message.id), ['invoked'], 'a shadowed agent loses only the native catalog')
  assert.deepEqual((await step(bare.agent)).messages.map((message) => message.id), ['invoked', 'native-catalog'], 'an agent without a shadow keeps it')
})
