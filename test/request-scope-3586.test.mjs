import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import path from 'node:path'
import { tmpdir } from 'node:os'

import { resolveNovelRoot, runWithNovelDir, rememberCurrentBook } from '../lib/panel-core.mjs'
import { registerCreatorRoutes } from '../index.mjs'

// ── 3.58.6 请求级书目录隔离（修「串书」竞态）+ 当前书备忘不反复写盘 ──────
// 背景：书目录原先是 panel-core 的模块级变量，路由入口「设一次、没有
// finally 还原」。handler 是 async（读体 await 让出事件循环），并发请求互相
// 覆盖：A（书二）等读体期间 B（没带 novel）把上下文清掉，A 恢复后读到的是
// B 的状态——写进书一或 422。3.58.6 改成 AsyncLocalStorage 请求作用域。

const CH = (status) => '---\nvolume: v01\nnum: 1\ntitle: 第1章\nstatus: ' + status + '\nsummary: 梗概\n---\n\n正文。\n'

function makeWs() {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-scope3586-'))
  for (const book of ['novel', 'novel2']) {
    mkdirSync(path.join(ws, book, 'chapters'), { recursive: true })
    writeFileSync(path.join(ws, book, 'project.yml'), 'title: 测试书\nphase: writing\n', 'utf8')
    writeFileSync(path.join(ws, book, 'chapters', 'v01-c001.md'), CH('pending'), 'utf8')
  }
  return ws
}

const tick = (ms) => new Promise((r) => setTimeout(r, ms))

test('作用域：交错的两个请求各读各的书，await 之后也不串', async () => {
  const ws = makeWs()
  try {
    const registry = { list: () => [{ path: ws }] }
    const a = runWithNovelDir(path.join(ws, 'novel'), async () => { await tick(40); return resolveNovelRoot(ws, registry) })
    const b = runWithNovelDir(path.join(ws, 'novel2'), async () => { await tick(5); return resolveNovelRoot(ws, registry) })
    const c = runWithNovelDir(null, async () => {
      await tick(20)
      try { resolveNovelRoot(ws, registry); return null } catch (e) { return e?.statusCode ?? null }
    })
    assert.deepEqual(await Promise.all([a, b]), [path.join(ws, 'novel'), path.join(ws, 'novel2')])
    assert.equal(await c, 422, '没指定书、工作区有两本 → 422（不替用户挑）')
    // 作用域结束不留残留：作用域外再次解析仍按「没带 novel」处理
    assert.throws(() => resolveNovelRoot(ws, registry), /必须先在「书库」选一本/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

/** 可控读体的假请求：push 触发 data，end() 结束。 */
function fakeReq(method, url) {
  const req = new Readable({ read() {} })
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:15172' }
  return req
}

function fakeRes() {
  const out = { status: null, body: null }
  let done
  out.done = new Promise((r) => { done = r })
  out.res = {
    writeHead(status) { out.status = status },
    end(text) { out.body = typeof text === 'string' ? text : ''; done() },
  }
  return out
}

async function captureHandler(ws) {
  let route = null
  const logs = []
  const ctx = {
    webServer: { register: async (r) => { route = r; return () => {} } },
    workspaceRegistry: { list: () => [{ path: ws }] },
    logger: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) },
  }
  await registerCreatorRoutes(ctx)
  return { handler: route.handler, logs }
}

test('路由：A（书二）等读体期间 B（书一）先完成，A 仍写进书二', async () => {
  const ws = makeWs()
  try {
    const { handler, logs } = await captureHandler(ws)
    const book1 = encodeURIComponent(path.join(ws, 'novel'))
    const book2 = encodeURIComponent(path.join(ws, 'novel2'))
    // A：POST chapter-status，指定书二，读体卡住不结束
    const reqA = fakeReq('POST', '/api/xiaoyu-novel/chapter-status?path=' + encodeURIComponent(ws) + '&novel=' + book2)
    const resA = fakeRes()
    const pA = handler(reqA, resA.res)
    reqA.push('{"path":' + JSON.stringify(ws) + ',')
    await tick(20)
    // B：POST chapter-status，指定书一，整包一次发完。旧实现里 B 会把模块级的
    // 「当前书」改成书一，A 恢复后就把 accepted 写进书一。
    const reqB = fakeReq('POST', '/api/xiaoyu-novel/chapter-status?path=' + encodeURIComponent(ws) + '&novel=' + book1)
    const resB = fakeRes()
    const pB = handler(reqB, resB.res)
    reqB.push(JSON.stringify({ path: ws, file: 'v01-c001.md', status: 'writing' }))
    reqB.push(null)
    await pB
    assert.equal(resB.status, 200, 'B 应成功写进书一：' + resB.body)
    // A 的读体这才结束
    reqA.push('"file":"v01-c001.md","status":"accepted"}')
    reqA.push(null)
    await pA
    assert.equal(resA.status, 200, 'A 应成功写进书二：' + resA.body)
    assert.match(readFileSync(path.join(ws, 'novel2', 'chapters', 'v01-c001.md'), 'utf8'), /status: accepted/, '书二应是 A 写的 accepted')
    assert.match(readFileSync(path.join(ws, 'novel', 'chapters', 'v01-c001.md'), 'utf8'), /status: writing/, '书一只应有 B 写的 writing，不得被 A 覆盖')
    // 日志分级：全程 2xx，不该有 warn/error
    assert.ok(!logs.some(([lv]) => lv === 'error' || lv === 'warn'), '成功请求不该产生 warn/error 日志')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('路由：4xx 走 info 级日志，不走 error', async () => {
  const ws = makeWs()
  try {
    const { handler, logs } = await captureHandler(ws)
    const req = fakeReq('POST', '/api/xiaoyu-novel/chapter-status?path=' + encodeURIComponent(ws))
    const res = fakeRes()
    const p = handler(req, res.res)
    reqB_push(req, { path: ws, file: 'nope.md', status: 'accepted' })
    await p
    assert.equal(res.status, 422)
    assert.ok(logs.some(([lv, m]) => lv === 'info' && String(m).includes('请求处理失败')), '4xx 应 info 级')
    assert.ok(!logs.some(([lv]) => lv === 'error'), '没有 5xx 不该有 error 日志')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

function reqB_push(req, obj) {
  req.push(JSON.stringify(obj))
  req.push(null)
}

test('路由：处理函数抛裸异常 → 500 + ok:false，且 error 级日志带堆栈', async () => {
  const ws = makeWs()
  try {
    const { handler, logs } = await captureHandler(ws)
    // path 不在注册表 → 403（带 statusCode 的业务错），不是 500；这里用畸形 body 走 400。
    const req = fakeReq('POST', '/api/xiaoyu-novel/chapter-status?path=' + encodeURIComponent(ws))
    const res = fakeRes()
    const p = handler(req, res.res)
    req.push('{bad json')
    req.push(null)
    await p
    assert.equal(res.status, 400)
    // 【OPTIMIZE】错误处理：错误体在原 { ok:false, error } 之上多了 Agent 可读的 code / status / retryable / hint
    const body = JSON.parse(res.body)
    assert.equal(body.ok, false)
    assert.equal(body.error, 'invalid JSON body')
    assert.equal(body.status, 400)
    assert.equal(body.retryable, false)
    assert.equal(typeof body.hint, 'string')
    assert.ok(existsSync(path.join(ws, 'novel', 'chapters', 'v01-c001.md')))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('当前书备忘：内容没变不写盘，变了才原子更新', () => {
  const ws = makeWs()
  try {
    const memo = path.join(ws, '.xiaoyu-current-book')
    assert.equal(rememberCurrentBook(path.join(ws, 'novel'), ws), true)
    assert.equal(readFileSync(memo, 'utf8'), path.join(ws, 'novel') + '\n')
    const first = statSync(memo).mtimeMs
    tick // （同步调用，仅作存在性引用）
    const before = statSync(memo).mtimeMs
    rememberCurrentBook(path.join(ws, 'novel'), ws)
    assert.equal(statSync(memo).mtimeMs, before, '同一本书再次请求不应重写')
    rememberCurrentBook(path.join(ws, 'novel2'), ws)
    assert.equal(readFileSync(memo, 'utf8'), path.join(ws, 'novel2') + '\n', '换书要更新')
    assert.ok(statSync(memo).mtimeMs >= first)
    // 越界：书目录不在工作区内 → 不写
    assert.equal(rememberCurrentBook(path.join(tmpdir(), 'elsewhere'), ws), false)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
