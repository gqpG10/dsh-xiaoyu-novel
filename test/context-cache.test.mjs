/** context-cache.test.mjs —— 多后端内容缓存（内存 / 自定义 / harness-cache / sqlite / json）*/

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_TTL_MS,
  createContextCache,
  resolveBackend,
  probeSqlite,
  fingerprintKey,
  cachedDoc,
} from '../lib/context-cache.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 建临时目录，并在测试结束后清理。 */
function tmpDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xiaoyu-ctxcache-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响断言
    }
  })
  return dir
}

/** 一个最朴素的内存 backend，用来当「显式 backend」。 */
function mapBackend() {
  const m = new Map()
  return {
    map: m,
    async get(k) {
      return m.has(k) ? m.get(k) : null
    },
    async set(k, v) {
      m.set(k, v)
    },
    async delete(k) {
      return m.delete(k)
    },
    async clear() {
      m.clear()
    },
  }
}

// ---------------------------------------------------------------------------

test('默认 TTL 常量与基本 get/set/stats', async (t) => {
  const c = await createContextCache()
  assert.equal(DEFAULT_TTL_MS, 3600000)
  assert.equal(c.backend, 'memory')
  assert.deepEqual(await c.get('a'), { value: null, hit: false, stale: false, ageMs: null, source: 'memory' })
  assert.equal(await c.set('a', { x: 1 }), true)
  const r = await c.get('a')
  assert.equal(r.hit, true)
  assert.equal(r.stale, false)
  assert.equal(r.source, 'memory')
  assert.equal(typeof r.ageMs, 'number')
  assert.deepEqual(r.value, { x: 1 })
  const s = c.stats()
  assert.equal(s.backend, 'memory')
  assert.equal(s.namespace, 'default')
  assert.equal(s.entries, 1)
  assert.equal(s.hits, 1)
  assert.equal(s.misses, 1)
  assert.equal(s.hitRate, 0.5)
  assert.equal(s.ttlMs, DEFAULT_TTL_MS)
  assert.equal(typeof s.reason, 'string')
  c.close()
  c.close() // 重复调用安全
})

test('stats.hitRate 两位小数，无访问为 null', async () => {
  const c = await createContextCache()
  assert.equal(c.stats().hitRate, null)
  await c.get('nope')
  await c.get('nope')
  await c.set('nope', 1)
  await c.get('nope')
  assert.equal(c.stats().hitRate, 0.33)
  c.close()
})

test('过期 → stale=true 并顺手删除；getSync 同步只查内存层', async () => {
  const c = await createContextCache({ ttlMs: 25 })
  await c.set('k', 'v')
  assert.deepEqual(c.getSync('k'), { value: 'v', hit: true, source: 'memory' })
  assert.deepEqual(c.getSync('zzz'), { value: null, hit: false, source: 'memory' })
  await sleep(40)
  const r = await c.get('k')
  assert.equal(r.hit, false)
  assert.equal(r.stale, true)
  assert.equal(r.value, null)
  assert.equal(c.getSync('k').hit, false)
  // 再取一次：已被删掉，不再是 stale
  assert.equal((await c.get('k')).stale, false)
  c.close()
})

test('TTL 可按条覆盖：短 TTL 过期、默认 TTL 仍在', async () => {
  const c = await createContextCache({ ttlMs: 2000 })
  await c.set('short', 1, { ttlMs: 15 })
  await c.set('long', 2)
  await sleep(40)
  assert.equal((await c.get('short')).hit, false)
  assert.equal((await c.get('long')).hit, true)
  c.close()
})

test('set 非 JSON 可序列化值返回 false 不抛', async () => {
  const c = await createContextCache()
  const circ = {}
  circ.self = circ
  assert.equal(await c.set('circ', circ), false)
  assert.equal(await c.set('undef', undefined), false)
  assert.equal(await c.set('fn', () => 1), false)
  assert.equal(await c.set('', 1), false)
  assert.equal(await c.set(null, 1), false)
  assert.equal((await c.get('circ')).hit, false)
  assert.equal((await c.get(42)).hit, false)
  c.close()
})

test('wrap：同步/async compute，命中后不再计算；compute 抛错原样抛且不写缓存', async () => {
  const c = await createContextCache()
  let calls = 0
  const r1 = await c.wrap('w', () => ++calls)
  assert.deepEqual({ value: r1.value, hit: r1.hit }, { value: 1, hit: false })
  const r2 = await c.wrap('w', () => ++calls)
  assert.deepEqual({ value: r2.value, hit: r2.hit }, { value: 1, hit: true })
  assert.equal(calls, 1)
  const r3 = await c.wrap('w2', async () => 'async-' + (++calls))
  assert.deepEqual({ value: r3.value, hit: r3.hit }, { value: 'async-2', hit: false })
  const boom = new Error('boom')
  await assert.rejects(c.wrap('bad', () => { throw boom }), (e) => e === boom)
  await assert.rejects(c.wrap('bad2', async () => { throw boom }), (e) => e === boom)
  assert.equal((await c.get('bad')).hit, false)
  assert.equal((await c.get('bad2')).hit, false)
  assert.deepEqual(await c.wrap('x', 'not-a-function'), { value: null, hit: false })
  c.close()
})

test('内存层 LRU 守 maxMemoryEntries 上限', async () => {
  const c = await createContextCache({ maxMemoryEntries: 3 })
  for (let i = 0; i < 5; i++) await c.set('k' + i, i)
  assert.equal(c.stats().entries, 3)
  assert.equal(c.getSync('k0').hit, false)
  assert.equal(c.getSync('k4').hit, true)
  c.close()
})

test('显式 backend 优先于 dir/ctx，kind=custom', async () => {
  const dir = path.join(os.tmpdir(), 'xiaoyu-ctxcache-unused-' + Date.now())
  const b = mapBackend()
  let ctxCalls = 0
  const ctx = { async get() { ctxCalls += 1; return null } }
  const r = await resolveBackend({ backend: b, dir, ctx })
  assert.equal(r.kind, 'custom')
  assert.equal(typeof r.backend.get, 'function')
  assert.match(r.reason, /backend/)

  const c = await createContextCache({ backend: b, dir, ctx, namespace: 'nsA', ttlMs: 5000 })
  assert.equal(c.backend, 'custom')
  await c.set('k', { hello: '世界' })
  assert.equal(b.map.has('nsA::k'), true) // 非 default 命名空间加前缀
  assert.equal(ctxCalls, 0) // 显式 backend 命中后不再探测 ctx
  c.close()

  // 新实例（同一 backend）跨实例读到，source 为 'custom'
  const c2 = await createContextCache({ backend: b, namespace: 'nsA' })
  const got = await c2.get('k')
  assert.equal(got.hit, true)
  assert.equal(got.source, 'custom')
  assert.deepEqual(got.value, { hello: '世界' })
  // invalidateAll 只删本实例已知的键
  assert.equal(await c2.invalidateAll(), 1)
  assert.equal((await c2.get('k')).hit, false)
  c2.close()
})

test('自定义 backend：sync 方法、抛错不向调用方传播、无 namespace 隔离', async () => {
  let broken = false
  const store = new Map()
  const b = {
    get(k) { if (broken) throw new Error('backend down'); return store.has(k) ? store.get(k) : undefined },
    set(k, v, opts) { store.set(k, v); assert.equal(typeof opts.ttlMs, 'number'); return true },
    delete(k) { return store.delete(k) },
  }
  const c = await createContextCache({ backend: b, ttlMs: 1000 })
  const other = await createContextCache({ backend: b, namespace: 'other' })
  await c.set('k', 'default-ns')
  await other.set('k', 'other-ns')
  assert.equal((await c.get('k')).value, 'default-ns')
  assert.equal((await other.get('k')).value, 'other-ns')
  broken = true
  const r = await c.get('k')
  assert.equal(r.hit, true) // 内存层命中
  const c3 = await createContextCache({ backend: b })
  assert.equal((await c3.get('k')).hit, false) // 后端抛错 → 本次未命中
  assert.doesNotReject(async () => { broken = true; await c3.set('x', 1); await c3.invalidate('x'); await c3.invalidateAll() })
  c.close(); other.close(); c3.close()
})

test('自定义 backend：TTL 到期后 stale，并通知后端删除', async () => {
  const store = new Map()
  let deleted = null
  const b = {
    async get(k) { return store.has(k) ? store.get(k) : null },
    async set(k, v) { store.set(k, v) },
    async delete(k) { deleted = k; return store.delete(k) },
  }
  await createContextCache({ backend: b, ttlMs: 20 }).then((c) => c.set('k', 'v').then(() => c.close()))
  await sleep(40)
  const c2 = await createContextCache({ backend: b })
  const r = await c2.get('k')
  assert.equal(r.hit, false)
  assert.equal(r.stale, true)
  assert.equal(deleted, 'k')
  c2.close()
})

test('ctx 探测：harnessCache 命中 → kind=harness-cache；探测抛错静默降级且只探测一次', async () => {
  const b = mapBackend()
  const calls = []
  const ctx = { async get(name) { calls.push(name); return name === 'harness-cache' ? b : null } }
  const r = await resolveBackend({ ctx })
  assert.equal(r.kind, 'harness-cache')
  assert.deepEqual(calls, ['harnessCache', 'harness-cache'])
  const c = await createContextCache({ ctx, namespace: 'hc' })
  assert.equal(c.backend, 'harness-cache')
  await c.set('k', [1, 2])
  assert.equal((await c.get('k')).source, 'memory') // set 后先命中内存层
  assert.equal(b.map.has('hc::k'), true)
  // 新实例无内存层：从 harness-cache 读回
  const c1b = await createContextCache({ ctx, namespace: 'hc' })
  const back = await c1b.get('k')
  assert.equal(back.source, 'harness-cache')
  assert.deepEqual(back.value, [1, 2])
  c1b.close()
  assert.equal(await c.invalidate('k'), true) // 内存层 + 后端都删
  assert.equal(b.map.has('hc::k'), false)
  assert.equal(await c.invalidate('k'), false)
  assert.equal((await c.get('k')).hit, false)
  await c.set('k2', 'zz')
  assert.equal(await c.invalidateAll(), 1)
  assert.equal(b.map.has('hc::k2'), false)
  c.close()

  // 会抛错的 ctx.get：不抛、各探测一次、降级到 memory（无 dir）
  const badCalls = []
  const badCtx = { get(name) { badCalls.push(name); throw new Error('no such service') } }
  const c2 = await createContextCache({ ctx: badCtx })
  assert.equal(c2.backend, 'memory')
  assert.deepEqual(badCalls, ['harnessCache', 'harness-cache'])
  await c2.set('k', 1)
  assert.equal((await c2.get('k')).hit, true)
  c2.close()

  // ctx.get 返回 Promise 拒绝 / ctx 不是对象 / 只有 get 没有 set：都静默
  const rej = await resolveBackend({ ctx: { get() { return Promise.reject(new Error('x')) } } })
  assert.equal(rej.kind, 'memory')
  assert.equal((await resolveBackend({ ctx: null })).kind, 'memory')
  assert.equal((await resolveBackend({ ctx: { get: async () => ({ get() {} }) } })).kind, 'memory')
})

test('ctx 没有可用服务但有 dir → 继续走持久层，不被 ctx 阻断', async (t) => {
  const dir = tmpDir(t)
  const r = await resolveBackend({ dir, ctx: { get() { throw new Error('x') } } })
  assert.ok(r.kind === 'sqlite' || r.kind === 'json', 'kind=' + r.kind)
  r.backend.close()
})

test('probeSqlite 返回形状', async () => {
  const r = await probeSqlite()
  assert.equal(typeof r.ok, 'boolean')
  assert.equal(typeof r.reason, 'string')
  assert.ok(r.reason.length > 0)
})

test('sqlite：真实落盘、跨实例读取、过期清扫、namespace 隔离、hits 累加', async (t) => {
  const p = await probeSqlite()
  if (!p.ok) {
    t.skip('本机 node:sqlite 不可用：' + p.reason)
    return
  }
  const dir = tmpDir(t)
  const r = await resolveBackend({ dir, namespace: 's1' })
  assert.equal(r.kind, 'sqlite')
  const file = path.join(dir, 'xiaoyu-context-cache.sqlite')
  assert.ok(statSync(file).size > 0)

  const a = await createContextCache({ dir, namespace: 's1', ttlMs: 3000 })
  await a.set('k', { text: 'hello 中文', n: 42 })
  await a.set('gone', 1, { ttlMs: 15 })
  a.close()

  // 新实例：无内存层，必须从 sqlite 读回
  const b = await createContextCache({ dir, namespace: 's1', ttlMs: 3000 })
  const got = await b.get('k')
  assert.equal(got.hit, true)
  assert.equal(got.source, 'sqlite')
  assert.deepEqual(got.value, { text: 'hello 中文', n: 42 })
  await sleep(30)
  assert.equal((await b.get('gone')).stale, true)

  // 其它命名空间读不到
  const o = await createContextCache({ dir, namespace: 's2' })
  assert.equal((await o.get('k')).hit, false)
  await o.set('k', 'other')
  o.close()
  assert.equal((await b.get('k')).value.text, 'hello 中文')
  assert.equal(await b.invalidateAll() >= 1, true)
  assert.equal((await b.get('k')).hit, false)
  b.close()

  // 清掉后 s2 的仍在：invalidateAll 只清本命名空间
  const o2 = await createContextCache({ dir, namespace: 's2' })
  assert.equal((await o2.get('k')).value, 'other')
  o2.close()
})

test('sqlite：dir 不可用 / 打开失败时降级不抛错', async (t) => {
  const p = await probeSqlite()
  // dir 指向一个普通文件：mkdir 失败 → memory
  const dir = tmpDir(t)
  const asFile = path.join(dir, 'i-am-a-file.txt')
  writeFileSync(asFile, 'x')
  const r1 = await resolveBackend({ dir: asFile })
  assert.equal(r1.kind, 'memory')
  assert.match(r1.reason, /内存/)
  const c1 = await createContextCache({ dir: asFile })
  assert.equal(c1.backend, 'memory')
  await c1.set('k', 1)
  assert.equal((await c1.get('k')).hit, true)
  c1.close()

  // sqlite 文件位置被一个目录占住：sqlite 打不开 → 降级 JSON（或 memory），不抛错
  const dir2 = path.join(dir, 'd2')
  mkdirSync(path.join(dir2, 'xiaoyu-context-cache.sqlite'), { recursive: true })
  const r2 = await resolveBackend({ dir: dir2 })
  assert.ok(r2.kind === 'json' || r2.kind === 'memory', 'kind=' + r2.kind)
  const c2 = await createContextCache({ dir: dir2 })
  await c2.set('k', 'v')
  assert.equal((await c2.get('k')).hit, true)
  c2.close()
  if (p.ok) assert.notEqual(r2.kind, 'sqlite')
})

test('sqlite 运行期故障（连接已关闭）只算未命中/未写入', async (t) => {
  const p = await probeSqlite()
  if (!p.ok) { t.skip('本机 node:sqlite 不可用'); return }
  const dir = tmpDir(t)
  const r = await resolveBackend({ dir })
  assert.equal(r.kind, 'sqlite')
  r.backend.close()
  assert.equal(await r.backend.get('k'), (await r.backend.get('k'))) // 都返回同一个冻结 miss 对象
  assert.equal((await r.backend.get('k')).status, 'miss')
  assert.equal(await r.backend.set('k', 1, Date.now(), Date.now() + 1000), false)
  assert.equal(await r.backend.delete('k'), false)
  assert.equal(await r.backend.clear(), 0)
  r.backend.close()
})

test('json 后端：原子写、文件结构、跨实例读取', async (t) => {
  const dir = tmpDir(t)
  // 用一个坏 ctx 让 sqlite 之外的路径也可被测；json 通过预占 sqlite 文件位置来强制
  mkdirSync(path.join(dir, 'xiaoyu-context-cache.sqlite'), { recursive: true })
  const r = await resolveBackend({ dir, namespace: 'j' })
  assert.equal(r.kind, 'json')
  assert.match(r.reason, /JSON/)
  const file = path.join(dir, 'xiaoyu-context-cache.json')

  const a = await createContextCache({ dir, namespace: 'j', ttlMs: 5000 })
  assert.equal(a.backend, 'json')
  await a.set('k', 'v1')
  await a.set('k2', { a: [1, 2] })
  // 原子写：没有残留 .tmp，文件是合法 JSON 且结构正确
  const names = readdirSync(dir)
  assert.equal(names.some((n) => n.endsWith('.tmp')), false)
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(parsed.version, 1)
  const entry = parsed.entries['j\u0000k'.replace('\u0000', '\u0000')]
  assert.ok(entry, 'entries 键应为 "<namespace>\u0000<key>"')
  assert.equal(entry.value, 'v1')
  assert.equal(typeof entry.createdAt, 'number')
  assert.equal(typeof entry.expiresAt, 'number')
  assert.equal(entry.hits, 0)
  assert.equal(entry.bytes, 4)
  a.close()

  // 新实例从文件读回，source 为 json，hits 落盘
  const b = await createContextCache({ dir, namespace: 'j', ttlMs: 5000 })
  const got = await b.get('k')
  assert.equal(got.hit, true)
  assert.equal(got.source, 'json')
  assert.equal(got.value, 'v1')
  assert.deepEqual((await b.get('k2')).value, { a: [1, 2] })
  await b.set('k3', 3) // 触发一次落盘，把 hits 写回去
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries['j\u0000k'.replace('\u0000', '\u0000')].hits, 1)
  b.close()
})

test('json 后端：过期 stale、invalidate、invalidateAll 只清本命名空间', async (t) => {
  const dir = tmpDir(t)
  mkdirSync(path.join(dir, 'xiaoyu-context-cache.sqlite'), { recursive: true })
  const a = await createContextCache({ dir, namespace: 'na', ttlMs: 20 })
  await a.set('k', 1)
  a.close()
  await sleep(30)
  const b = await createContextCache({ dir, namespace: 'na', ttlMs: 20 })
  const r = await b.get('k')
  assert.equal(r.hit, false)
  assert.equal(r.stale, true)
  assert.equal((await b.get('k')).stale, false)

  await b.set('k', 2)
  await b.set('k2', 22)
  const other = await createContextCache({ dir, namespace: 'nb' })
  await other.set('k', 'other')
  assert.equal(await b.invalidate('k2'), true)
  assert.equal(await b.invalidate('k2'), false)
  assert.equal(await b.invalidateAll(), 1)
  other.close()
  const other2 = await createContextCache({ dir, namespace: 'nb' })
  assert.equal((await other2.get('k')).value, 'other')
  other2.close()
  b.close()
})

test('json 后端：条数上限 500，淘汰最久未命中的', async (t) => {
  const dir = tmpDir(t)
  mkdirSync(path.join(dir, 'xiaoyu-context-cache.sqlite'), { recursive: true })
  const a = await createContextCache({ dir, namespace: 'cap' })
  for (let i = 0; i < 505; i++) await a.set('k' + String(i).padStart(3, '0'), i)
  a.close()
  const parsed = JSON.parse(readFileSync(path.join(dir, 'xiaoyu-context-cache.json'), 'utf8'))
  const keys = Object.keys(parsed.entries)
  assert.ok(keys.length <= 500, 'entries=' + keys.length)
  assert.equal(keys.length, 500)
  // 最先写的（从未被命中）被淘汰，最后写的还在
  assert.equal(keys.includes('cap\u0000k000'.replace('\u0000', '\u0000')), false)
  assert.equal(keys.includes('cap\u0000k504'.replace('\u0000', '\u0000')), true)
})

test('json 后端：体积上限 8MB，淘汰最久未命中的', async (t) => {
  const dir = tmpDir(t)
  mkdirSync(path.join(dir, 'xiaoyu-context-cache.sqlite'), { recursive: true })
  const a = await createContextCache({ dir, namespace: 'big' })
  const chunk = 'x'.repeat(1024 * 1024)
  for (let i = 0; i < 10; i++) await a.set('k' + i, chunk + i)
  a.close()
  const text = readFileSync(path.join(dir, 'xiaoyu-context-cache.json'), 'utf8')
  let bytes = 0
  for (const e of Object.values(JSON.parse(text).entries)) bytes += e.bytes
  assert.ok(bytes <= 8 * 1024 * 1024, 'bytes=' + bytes)
  assert.ok(text.length < 9 * 1024 * 1024)
  assert.ok(statSync(path.join(dir, 'xiaoyu-context-cache.json')).size < 9 * 1024 * 1024)
})

test('json 后端：文件损坏 / 不可写时自吞，不抛错', async (t) => {
  const dir = tmpDir(t)
  mkdirSync(path.join(dir, 'xiaoyu-context-cache.sqlite'), { recursive: true })
  const file = path.join(dir, 'xiaoyu-context-cache.json')
  writeFileSync(file, '{ not json')
  const c = await createContextCache({ dir })
  assert.equal((await c.get('k')).hit, false)
  await c.set('k', 'v') // 覆盖损坏文件
  assert.equal((await c.get('k')).hit, true)
  c.close()
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 1)

  // 文件位置被目录占住：读写都失败，但内存层照常工作
  const dir2 = path.join(dir, 'd3')
  mkdirSync(path.join(dir2, 'xiaoyu-context-cache.sqlite'), { recursive: true })
  mkdirSync(path.join(dir2, 'xiaoyu-context-cache.json'), { recursive: true })
  const c2 = await createContextCache({ dir: dir2 })
  assert.equal(c2.backend, 'json')
  await c2.set('k', 'v')
  assert.equal((await c2.get('k')).hit, true)
  await c2.invalidateAll()
  assert.equal((await c2.get('k')).hit, false)
  assert.equal(readdirSync(dir2).some((n) => n.endsWith('.tmp')), false)
  c2.close()
})

test('fingerprintKey：随文件变化而变，空数组为 prefix:empty', async (t) => {
  const dir = tmpDir(t)
  const f1 = path.join(dir, 'a.txt')
  const f2 = path.join(dir, 'b.txt')
  assert.equal(fingerprintKey('doc', []), 'doc:empty')
  assert.equal(fingerprintKey('doc', 'nope'), 'doc:empty')
  // 不存在的文件也编进指纹（'missing'），所以单个缺失文件仍有指纹
  assert.match(fingerprintKey('doc', [f1]), /^doc:[0-9a-f]{16}$/)
  const kMissing = fingerprintKey('doc', [f1, f2])
  assert.match(kMissing, /^doc:[0-9a-f]{16}$/)
  writeFileSync(f1, 'hello')
  const k1 = fingerprintKey('doc', [f1, f2])
  assert.notEqual(k1, kMissing)
  assert.equal(fingerprintKey('doc', [f2, f1]), k1) // 与顺序无关
  writeFileSync(f1, 'hello world!')
  const k2 = fingerprintKey('doc', [f1, f2])
  assert.notEqual(k2, k1)
  rmSync(f1)
  assert.equal(fingerprintKey('doc', [f1, f2]), kMissing)
})

test('cachedDoc：缓存命中、文件变更后失效、文件不存在返回 null', async (t) => {
  const dir = tmpDir(t)
  const f = path.join(dir, 'doc.md')
  const c = await createContextCache({ ttlMs: 60000 })
  assert.equal(await cachedDoc(path.join(dir, 'missing.md'), c), null)
  writeFileSync(f, 'v1')
  assert.equal(await cachedDoc(f, c), 'v1')
  const before = c.stats().hits
  assert.equal(await cachedDoc(f, c), 'v1')
  assert.equal(c.stats().hits, before + 1)
  writeFileSync(f, 'v2 contents')
  assert.equal(await cachedDoc(f, c), 'v2 contents')
  assert.equal(await cachedDoc(f, c, { ttlMs: 1000 }), 'v2 contents')
  rmSync(f)
  assert.equal(await cachedDoc(f, c), null)
  assert.equal(await cachedDoc('', c), null)
  assert.equal(await cachedDoc(f, null), null)
  c.close()
})

test('同键并发 set 安全：最终状态是其中一次写入的完整值', async (t) => {
  const dir = tmpDir(t)
  const c = await createContextCache({ dir, namespace: 'conc', ttlMs: 5000 })
  await Promise.all(Array.from({ length: 20 }, (_, i) => c.set('k', { i })))
  const v = (await c.get('k')).value
  assert.equal(typeof v.i, 'number')
  c.close()
  const c2 = await createContextCache({ dir, namespace: 'conc', ttlMs: 5000 })
  const v2 = (await c2.get('k')).value
  assert.equal(typeof v2.i, 'number')
  c2.close()
})

test('异常 options 不抛错', async () => {
  for (const o of [undefined, null, 1, 'x', { namespace: '' }, { ttlMs: -1 }, { dir: 123 }, { backend: {} }, { maxMemoryEntries: 0 }]) {
    const c = await createContextCache(o)
    assert.equal(typeof c.get, 'function')
    await c.set('k', 1)
    assert.equal((await c.get('k')).hit, true)
    c.close()
  }
})