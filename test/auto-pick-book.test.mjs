import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const code = /<script>([\s\S]*?)<\/script>/.exec(readFileSync(path.join(root, 'lib/standalone-panel.html'), 'utf8'))[1]

// ── 3.58.4 没选书点任何按钮 → 自动弹选书 → 自动重试 ─────────

function grab(name) {
  const m = new RegExp('  function ' + name + '\\(([\\s\\S]*?)\\n  }\\n').exec(code)
  assert.ok(m, '要能抽到 ' + name); return m[0]
}

test('真实逻辑：没选书 → 弹选书框 → 带书重试 → 成功', async () => {
  const calls = []; const store = {}; const S = { ws: 'E:\\w', novelDir: null }
  const ctx = { S, API: '/api/', note: () => {}, render: () => {},
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v) } },
    window: { prompt: () => '2' },
    fetch: (url, opt) => {
      calls.push(url)
      const hasNovel = /[?&]novel=/.test(url) || (opt && opt.body && /"novel":"[^"]+"/.test(opt.body))
      const ok = hasNovel || /book-scan/.test(url)
      const payload = ok ? { ok: true, books: [{ title: 'A', chapters: 1, novelDir: 'E:\\w\\a' }, { title: 'B', chapters: 2, novelDir: 'E:\\w\\b' }] } : { ok: false, error: '这个工作区有 2 本书，必须先在「书库」选一本（请求缺少 novel 参数）' }
      return Promise.resolve({ ok, status: ok ? 200 : 422, json: async () => payload, text: async () => JSON.stringify(payload) })
    } }
  vm.createContext(ctx)
  vm.runInContext([grab('withNovel'), grab('pickBookThen'), grab('isPickBookError'), grab('get'), grab('postJson')].join('\n'), ctx)
  const r = await vm.runInContext('postJson("x", { path: S.ws })', ctx)
  assert.equal(r.ok, true, '重试后应成功')
  assert.equal(S.novelDir, 'E:\\w\\b', '应选到第 2 本')
  assert.equal(calls.filter(c => c === '/api/x').length, 2, '原请求应被重发一次')
  assert.ok(calls.some(c => /book-scan/.test(c)), '应先扫书库')
})

test('真实逻辑：GET 请求同样会自动选书重试', async () => {
  const calls = []; const S = { ws: 'E:\\w', novelDir: null }
  const ctx = { S, API: '/api/', note: () => {}, render: () => {}, localStorage: { getItem: () => null, setItem() {} }, window: { prompt: () => '1' },
    fetch: (url) => { calls.push(url); const ok = /[?&]novel=/.test(url) || /^\/api\/book-scan/.test(url)
      const p = ok ? { ok: true, books: [{ title: 'A', chapters: 1, novelDir: 'E:\\w\\a' }] } : { ok: false, error: '必须先在「书库」选一本' }
      return Promise.resolve({ ok, status: ok ? 200 : 422, json: async () => p, text: async () => JSON.stringify(p) }) } }
  vm.createContext(ctx)
  vm.runInContext([grab('withNovel'), grab('pickBookThen'), grab('isPickBookError'), grab('get'), grab('postJson')].join('\n'), ctx)
  const r = await vm.runInContext('get("y", { path: S.ws })', ctx)
  assert.equal(r.ok, true); assert.equal(S.novelDir, 'E:\\w\\a')
})

test('用户取消选书 → 明确报错，不死循环', async () => {
  const S = { ws: 'E:\\w', novelDir: null }
  const ctx = { S, API: '/api/', note: () => {}, render: () => {}, localStorage: { getItem: () => null, setItem() {} }, window: { prompt: () => null },
    fetch: (url) => { const ok = /^\/api\/book-scan/.test(url); const p = ok ? { ok: true, books: [{ title: 'A', chapters: 1, novelDir: 'E:\\w\\a' }] } : { ok: false, error: '必须先在「书库」选一本' }
      return Promise.resolve({ ok, status: ok ? 200 : 422, json: async () => p, text: async () => JSON.stringify(p) }) } }
  vm.createContext(ctx)
  vm.runInContext([grab('withNovel'), grab('pickBookThen'), grab('isPickBookError'), grab('get'), grab('postJson')].join('\n'), ctx)
  await assert.rejects(vm.runInContext('postJson("z", { path: S.ws })', ctx), /已取消/)
})
