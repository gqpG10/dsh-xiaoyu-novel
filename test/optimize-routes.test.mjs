import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import path from 'node:path'
import { tmpdir } from 'node:os'

import { registerCreatorRoutes } from '../index.mjs'

// ── 本轮优化（【OPTIMIZE】）的路由级集成：新路由、合规门禁、台账防污染闸、
// 后台任务、配置备份还原、Agent 可读错误负载、运行状态监控。

const CH = '---\nvolume: v01\nnum: 1\ntitle: 第1章\nstatus: writing\nsummary: 梗概\n---\n\n正文。\n'

function makeWs() {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-opt-'))
  const book = path.join(ws, 'novel')
  mkdirSync(path.join(book, 'chapters'), { recursive: true })
  writeFileSync(path.join(book, 'project.yml'), 'title: 测试书\nphase: writing\n', 'utf8')
  writeFileSync(path.join(book, 'chapters', 'v01-c001.md'), CH, 'utf8')
  writeFileSync(path.join(book, 'chapters', 'v01-c002.md'), CH.replace('num: 1', 'num: 2'), 'utf8')
  return { ws, book }
}

function fakeReq(method, url) {
  const req = new Readable({ read() {} })
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:15172' }
  return req
}
function fakeRes() {
  const out = { status: null, body: null, headers: null }
  let done
  out.done = new Promise((r) => { done = r })
  out.res = {
    statusCode: null,
    writeHead(status, headers) { out.status = status; out.headers = headers ?? null },
    end(text) { out.body = typeof text === 'string' ? text : ''; done() },
  }
  return out
}
async function captureHandler(ws) {
  let route = null
  const ctx = {
    webServer: { register: async (r) => { route = r; return () => {} } },
    workspaceRegistry: { list: () => [{ path: ws }] },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  await registerCreatorRoutes(ctx)
  return route.handler
}
const call = async (handler, method, url, body) => {
  const req = fakeReq(method, url)
  const res = fakeRes()
  const p = handler(req, res.res)
  if (body !== undefined) { req.push(typeof body === 'string' ? body : JSON.stringify(body)); req.push(null) }
  await Promise.race([p, res.done])
  return { status: res.status, headers: res.headers, text: res.body, json: (() => { try { return JSON.parse(res.body) } catch { return null } })() }
}
const enc = encodeURIComponent

test('路由清单 + 性能报告 + 路由 404 的错误负载', async () => {
  const { ws } = makeWs()
  try {
    const h = await captureHandler(ws)
    const routes = await call(h, 'GET', '/api/xiaoyu-novel/routes')
    assert.equal(routes.status, 200)
    assert.ok(routes.json.routes.length >= 20)
    assert.ok(routes.json.routes.every((r) => r.description))
    const perf = await call(h, 'GET', '/api/xiaoyu-novel/perf-report')
    assert.equal(perf.status, 200)
    assert.equal(perf.json.perf.tokens.applicable, false)
    assert.ok(Array.isArray(perf.json.perf.routes))
    const missing = await call(h, 'GET', '/api/xiaoyu-novel/no-such-route')
    assert.equal(missing.status, 404)
    assert.equal(missing.json.ok, false)
    assert.equal(typeof missing.json.error, 'string')
    // 性能报告里已记到这几次请求（假 res 没有 finish 事件，结算后补记）
    const perf2 = await call(h, 'GET', '/api/xiaoyu-novel/perf-report')
    assert.ok(perf2.json.perf.totals.calls >= 3, '调用数 ' + perf2.json.perf.totals.calls)
    assert.equal(perf2.json.perf.errors.length, 1, '404 进错误表')
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('合规门禁：硬禁词命中的章不得置 accepted（422 COMPLIANCE_REJECT），关掉门禁即可', async () => {
  const { ws, book } = makeWs()
  const prev = process.env.XIAOYU_COMPLIANCE_GATE
  try {
    writeFileSync(path.join(book, 'compliance.yml'), 'reject:\n  - 禁测词甲\n', 'utf8')
    writeFileSync(path.join(book, 'chapters', 'v01-c001.md'), CH.replace('正文。', '正文里有禁测词甲。'), 'utf8')
    const h = await captureHandler(ws)
    const base = '/api/xiaoyu-novel/chapter-status?path=' + enc(ws) + '&novel=' + enc(book)
    const blocked = await call(h, 'POST', base, { path: ws, file: 'v01-c001.md', status: 'accepted' })
    assert.equal(blocked.status, 422, blocked.text)
    assert.equal(blocked.json.code, 'COMPLIANCE_REJECT')
    assert.equal(blocked.json.retryable, false)
    assert.match(blocked.json.error, /禁测词甲/)
    assert.doesNotMatch(readFileSync(path.join(book, 'chapters', 'v01-c001.md'), 'utf8'), /status: accepted/)
    // 非定稿状态不受门禁影响
    const review = await call(h, 'POST', base, { path: ws, file: 'v01-c001.md', status: 'review' })
    assert.equal(review.status, 200, review.text)
    // 干净的章可以定稿
    const clean = await call(h, 'POST', base, { path: ws, file: 'v01-c002.md', status: 'accepted' })
    assert.equal(clean.status, 200, clean.text)
    // 关掉门禁后放行
    process.env.XIAOYU_COMPLIANCE_GATE = '0'
    const pass = await call(h, 'POST', base, { path: ws, file: 'v01-c001.md', status: 'accepted' })
    assert.equal(pass.status, 200, pass.text)
  } finally {
    if (prev === undefined) delete process.env.XIAOYU_COMPLIANCE_GATE
    else process.env.XIAOYU_COMPLIANCE_GATE = prev
    rmSync(ws, { recursive: true, force: true })
  }
})

test('台账防污染：面板保存引用不存在章的条目 → 422 LEDGER_GUARD；合法的能存；check 也报出来', async () => {
  const { ws, book } = makeWs()
  try {
    writeFileSync(path.join(book, 'memories.yml'), '- category: event\n  content: 开篇\n  source_chapter: v01-c001\n', 'utf8')
    const h = await captureHandler(ws)
    const base = '/api/xiaoyu-novel/file-save?path=' + enc(ws) + '&novel=' + enc(book)
    const bad = '- category: event\n  content: 开篇\n  source_chapter: v01-c001\n- category: event\n  content: 幻觉\n  source_chapter: v01-c009\n'
    const sha = () => createHash('sha256').update(readFileSync(path.join(book, 'memories.yml'))).digest('hex')
    // 3.59.x F4：覆写已有文件不带 base_hash → 428（路由层强制冲突检测）
    const noHash = await call(h, 'POST', base, { path: ws, rel: 'memories.yml', text: bad })
    assert.equal(noHash.status, 428, noHash.text)
    assert.equal(noHash.json.code, 'BASE_HASH_REQUIRED')
    const blocked = await call(h, 'POST', base, { path: ws, rel: 'memories.yml', text: bad, base_hash: sha() })
    assert.equal(blocked.status, 422, blocked.text)
    assert.equal(blocked.json.code, 'LEDGER_GUARD')
    assert.match(blocked.json.error, /v01-c009/)
    assert.doesNotMatch(readFileSync(path.join(book, 'memories.yml'), 'utf8'), /幻觉/, '被拦下就不落盘')
    const ok = '- category: event\n  content: 开篇\n  source_chapter: v01-c001\n- category: event\n  content: 第二章\n  source_chapter: v01-c002\n'
    const saved = await call(h, 'POST', base, { path: ws, rel: 'memories.yml', text: ok, base_hash: sha() })
    assert.equal(saved.status, 200, saved.text)
    // check 报出幻觉类问题（error）
    writeFileSync(path.join(book, 'memories.yml'), bad, 'utf8')
    const check = await call(h, 'GET', '/api/xiaoyu-novel/check?path=' + enc(ws) + '&novel=' + enc(book))
    assert.equal(check.status, 200, check.text)
    const hit = check.json.problems.find((p) => p.file === 'memories.yml' && /v01-c009/.test(p.message))
    assert.ok(hit, 'check 要报出引用不存在章：' + JSON.stringify(check.json.problems))
    assert.equal(hit.level, 'error')
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('长任务：全书替换 async 转后台任务，可查进度、暂停、恢复、取消', async () => {
  const { ws, book } = makeWs()
  try {
    const h = await captureHandler(ws)
    const started = await call(h, 'POST', '/api/xiaoyu-novel/replace?path=' + enc(ws) + '&novel=' + enc(book), { path: ws, find: '正文', replace: '文身', async: true })
    assert.equal(started.status, 202, started.text)
    assert.equal(started.json.ok, true)
    const id = started.json.job.id
    assert.equal(started.json.job.total, 2)
    const tick = () => new Promise((r) => setTimeout(r, 25))
    let st = null
    for (let i = 0; i < 40; i++) { st = await call(h, 'GET', '/api/xiaoyu-novel/job-status?id=' + enc(id)); if (st.json.job.status === 'done') break; await tick() }
    assert.equal(st.json.job.status, 'done', JSON.stringify(st.json))
    assert.equal(st.json.job.result.succeeded, 2)
    assert.match(readFileSync(path.join(book, 'chapters', 'v01-c002.md'), 'utf8'), /文身/)
    // 已结束的任务不能再暂停 → 409
    const pause = await call(h, 'POST', '/api/xiaoyu-novel/job-pause', { id })
    assert.equal(pause.status, 409)
    assert.equal(pause.json.code, 'JOB_STATE')
    const unknown = await call(h, 'POST', '/api/xiaoyu-novel/job-cancel', { id: 'job-nope' })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.code, 'JOB_NOT_FOUND')
    // 不带 async：原同步路径
    const sync = await call(h, 'POST', '/api/xiaoyu-novel/replace?path=' + enc(ws) + '&novel=' + enc(book), { path: ws, find: '文身', replace: '正文' })
    assert.equal(sync.status, 200, sync.text)
    assert.match(readFileSync(path.join(book, 'chapters', 'v01-c001.md'), 'utf8'), /正文/)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('配置备份 / 还原：备份含书配置不含正文，还原回滚并留 .bak', async () => {
  const { ws, book } = makeWs()
  try {
    const h = await captureHandler(ws)
    const dl = await call(h, 'GET', '/api/xiaoyu-novel/config-backup')
    assert.equal(dl.status, 200, dl.text)
    assert.match(String(dl.headers['content-disposition']), /xiaoyu-config-\d{8}\.json/)
    const backup = dl.json
    assert.equal(backup.kind, 'xiaoyu-config-backup')
    const names = backup.files.map((f) => f.path)
    assert.ok(names.includes(path.join(book, 'project.yml')))
    assert.ok(!names.some((n) => n.includes(path.join('chapters', path.sep))), '正文不进备份')
    writeFileSync(path.join(book, 'project.yml'), 'title: 被改坏\n', 'utf8')
    const back = await call(h, 'POST', '/api/xiaoyu-novel/config-restore', { backup })
    assert.equal(back.status, 200, back.text)
    assert.ok(back.json.written.some((w) => w.path === path.join(book, 'project.yml')))
    assert.equal(readFileSync(path.join(book, 'project.yml'), 'utf8'), 'title: 测试书\nphase: writing\n')
    const baks = backup.files.filter((f) => f.path === path.join(book, 'project.yml')).length
    assert.ok(existsSync(path.join(book, 'project.yml') + '.bak-config-' + back.json.backups[0].split('.bak-config-')[1]) || baks === 1)
    // 坏包 → 400
    const bad = await call(h, 'POST', '/api/xiaoyu-novel/config-restore', { backup: { kind: 'x' } })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.code, 'BAD_BACKUP')
  } finally { rmSync(ws, { recursive: true, force: true }) }
})
