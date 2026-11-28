import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { registerCreatorRoutes } from '../index.mjs'

function book() {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-rw-'))
  const novel = path.join(ws, 'novel')
  mkdirSync(path.join(novel, 'chapters'), { recursive: true })
  writeFileSync(path.join(novel, 'project.yml'), 'title: t\nphase: writing\n', 'utf8')
  writeFileSync(path.join(novel, 'chapters', 'v01-c001.md'), '---\nvolume: v01\nnum: 1\ntitle: 第1章\nstatus: accepted\n---\n他抬起头看天。\n', 'utf8')
  return { ws, novel }
}
async function capture(ws) {
  let route = null
  const ctx = { webServer: { register: async (r) => { route = r; return () => {} } }, workspaceRegistry: { list: () => [{ path: ws }] }, logger: { info() {}, warn() {}, error() {}, debug() {} } }
  await registerCreatorRoutes(ctx)
  return async (method, url, body) => {
    const req = new Readable({ read() {} })
    req.method = method; req.url = url; req.headers = { host: '127.0.0.1:15172' }
    let done; const fin = new Promise((r) => { done = r })
    const out = { status: null, body: null }
    const res = { writeHead(s) { out.status = s }, end(t) { out.body = typeof t === 'string' ? t : ''; done() } }
    const p = route.handler(req, res)
    if (body !== undefined) { req.push(JSON.stringify(body)); req.push(null) }
    await Promise.race([p, fin])
    let json = null; try { json = JSON.parse(out.body) } catch {}
    return { status: out.status, json }
  }
}

test('体检问题 → 定点重写指令 → 受控回写（含指纹过期与位置漂移）', async () => {
  const { ws, novel } = book()
  try {
    const call = await capture(ws)
    const base = '/api/xiaoyu-novel/ai-rewrite-plan?path=' + encodeURIComponent(ws)
    const file = path.join(novel, 'chapters', 'v01-c001.md')
    const plan = await call('POST', base, { path: ws, problem: { level: 'warn', file: 'chapters/v01-c001.md', message: '正文「他抬起头看天。」过于直白' } })
    assert.equal(plan.status, 200, JSON.stringify(plan.json))
    assert.equal(plan.json.rel, 'chapters/v01-c001.md')
    assert.ok(plan.json.snippet.includes('他抬起头看天'))
    assert.match(plan.json.prompt, /只解决下面这一条问题/)
    // 正常回写
    const ok = await call('POST', '/api/xiaoyu-novel/ai-rewrite-apply', { path: ws, rel: plan.json.rel, base_hash: plan.json.base_hash, start: plan.json.start, snippet: plan.json.snippet, rewritten: '他低下头，看地上的影子。' })
    assert.equal(ok.status, 200, JSON.stringify(ok.json))
    assert.match(readFileSync(file, 'utf8'), /他低下头，看地上的影子。/)
    assert.equal(ok.json.diff.changed, true)
    // 用旧指纹再写一次 → 409
    const stale = await call('POST', '/api/xiaoyu-novel/ai-rewrite-apply', { path: ws, rel: plan.json.rel, base_hash: plan.json.base_hash, start: plan.json.start, snippet: plan.json.snippet, rewritten: 'x' })
    assert.equal(stale.status, 409)
    assert.equal(stale.json.code, 'BASE_HASH_STALE')
    // 新指纹但片段对不上 → 409
    const h = createHash('sha256').update(readFileSync(file)).digest('hex')
    const drift = await call('POST', '/api/xiaoyu-novel/ai-rewrite-apply', { path: ws, rel: 'chapters/v01-c001.md', base_hash: h, start: 5, snippet: '不存在的片段', rewritten: 'y' })
    assert.equal(drift.status, 409)
    assert.equal(drift.json.code, 'POSITION_DRIFT')
    // 超长 → 422
    const long = await call('POST', '/api/xiaoyu-novel/ai-rewrite-apply', { path: ws, rel: 'chapters/v01-c001.md', base_hash: h, start: 0, snippet: readFileSync(file, 'utf8'), rewritten: 'z'.repeat(9000) })
    assert.equal(long.status, 422)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('不可改写路径与非本文件问题被拒', async () => {
  const { ws } = book()
  try {
    const call = await capture(ws)
    const bad1 = await call('POST', '/api/xiaoyu-novel/ai-rewrite-plan', { path: ws, problem: { level: 'warn', file: '../evil.txt', message: 'x' } })
    assert.equal(bad1.status, 422)
    assert.equal(bad1.json.code, 'NO_TARGET')
    const bad2 = await call('POST', '/api/xiaoyu-novel/ai-rewrite-apply', { path: ws, rel: '../evil.txt', base_hash: 'x', start: 0, snippet: '', rewritten: 'x' })
    assert.equal(bad2.status, 403)
    const noProblem = await call('POST', '/api/xiaoyu-novel/ai-rewrite-plan', { path: ws })
    assert.equal(noProblem.status, 422)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})
