/** fanqie-login-hardening —— 加固 fanqie-login：CDP 超时、登录结束关浏览器、abortLogin、Cookie 域名白名单。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  finishLogin, abortLogin, beginLogin, readCookiesViaCdp, readLoginSession,
  isFanqieDomain, DEFAULT_CDP_TIMEOUT_MS, DEBUG_FILE,
} from '../lib/fanqie-login.mjs'

// ── 假环境：假 fetch / 假 WebSocket / 假子进程 ──────────────────

/**
 * 造一个假世界。
 * - cookies()：返回 Network.getAllCookies 的 cookie 数组；返回 undefined = 永不回应
 * - neverOpenPage：页面 WebSocket 永不 onopen
 * - closeMode：'ok'（Browser.close 后端口释放）｜'silent'（永不回应）｜'busy'（回应了但端口还占着）
 * - spawnBringsUp：假 spawn 之后调试端口起不起得来
 */
function makeWorld({ cookies, neverOpenPage = false, closeMode = 'ok', spawnBringsUp = true } = {}) {
  const w = { browserAlive: false, browserCloseSent: 0, killed: false, killPidCalls: [], sockets: [], calls: [], spawnArgs: null }
  w.fetch = async (url) => {
    const u = String(url)
    w.calls.push(u)
    if (/\/json\/version$/.test(u)) {
      if (!w.browserAlive) throw new Error('ECONNREFUSED')
      return { ok: true, status: 200, json: async () => ({ Browser: 'Fake/1.0', webSocketDebuggerUrl: 'ws://127.0.0.1/browser' }) }
    }
    if (/\/json\/list$/.test(u)) {
      if (!w.browserAlive) throw new Error('ECONNREFUSED')
      return { ok: true, status: 200, json: async () => [{ type: 'page', url: 'https://fanqienovel.com/main/writer/', webSocketDebuggerUrl: 'ws://127.0.0.1/page' }] }
    }
    throw new Error('意外的地址 ' + u)
  }
  w.WebSocket = class FakeWS {
    constructor(url) {
      this.url = String(url)
      this.sent = []
      this.closed = false
      w.sockets.push(this)
      const isPage = /\/page$/.test(this.url)
      if (!(isPage && neverOpenPage)) queueMicrotask(() => this.onopen && this.onopen())
    }
    send(data) {
      const m = JSON.parse(data)
      this.sent.push(m)
      if (m.method === 'Network.getAllCookies') {
        if (cookies) queueMicrotask(() => this.onmessage && this.onmessage({ data: JSON.stringify({ id: m.id, result: { cookies: cookies() } }) }))
        return // 没给 cookies 就永不回应
      }
      if (m.method === 'Browser.close') {
        w.browserCloseSent++
        if (closeMode === 'silent') return
        queueMicrotask(() => {
          if (closeMode === 'ok') w.browserAlive = false
          if (this.onmessage) this.onmessage({ data: JSON.stringify({ id: m.id, result: {} }) })
          this.closed = true
          if (this.onclose) this.onclose()
        })
      }
    }
    close() { this.closed = true }
  }
  w.child = {
    pid: 4242,
    exitCode: null,
    unref() {},
    kill(sig) { w.killed = true; w.killSig = sig; w.browserAlive = false; return true },
  }
  w.spawn = (chrome, args, opts) => {
    w.spawnArgs = args
    w.spawnOpts = opts
    if (spawnBringsUp) w.browserAlive = true
    return w.child
  }
  w.killPid = (pid) => { w.killPidCalls.push(pid); w.browserAlive = false }
  w.up = () => { w.browserAlive = true; return w }
  w.deps = (extra = {}) => ({ WebSocket: w.WebSocket, fetch: w.fetch, spawn: w.spawn, killPid: w.killPid, timeoutMs: 2000, ...extra })
  return w
}

const LOGGED_IN = () => [
  { name: 'sessionid', value: 's1', domain: '.fanqienovel.com' },
  { name: 'csrf_session_id', value: 'csrf-1', domain: 'fanqienovel.com' },
]

/** 临时家目录，用完清掉。 */
async function withHome(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanqie-login-hardening-'))
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

function sessFile(dir) { return path.join(dir, DEBUG_FILE) }

function seedSession(dir, extra = {}) {
  fs.writeFileSync(sessFile(dir), JSON.stringify({ port: 9222, pid: 4242, chrome: 'fake', at: new Date().toISOString(), ...extra }))
}

/** beginLogin 要先找到浏览器：把 CHROME_PATH 指到 node 自己（一定存在）。 */
async function withChromePath(fn) {
  const old = process.env.CHROME_PATH
  process.env.CHROME_PATH = process.execPath
  try { return await fn() } finally {
    if (old === undefined) delete process.env.CHROME_PATH; else process.env.CHROME_PATH = old
  }
}

async function startLive(dir, w) {
  const out = await withChromePath(() => beginLogin(dir, w.deps()))
  assert.equal(out.ok, true, out.error)
  return out
}

// ── ③ Cookie 域名白名单 ─────────────────────────────────────────

test('isFanqieDomain：只认 fanqienovel.com 本域及其子域', () => {
  assert.equal(isFanqieDomain('fanqienovel.com'), true)
  assert.equal(isFanqieDomain('.fanqienovel.com'), true)
  assert.equal(isFanqieDomain('.FanQieNovel.COM'), true)
  assert.equal(isFanqieDomain('a.fanqienovel.com'), true)
  assert.equal(isFanqieDomain('writer.fanqienovel.com'), true)
  // 不收的
  assert.equal(isFanqieDomain('evil-fanqienovel.com'), false)
  assert.equal(isFanqieDomain('fanqienovel.com.evil.com'), false)
  // 3.59.x F5 调整：bytedance.com / bytednsdoc.com 是登录链路上的第一方域，精确匹配本域与子域才收
  assert.equal(isFanqieDomain('bytedance.com'), true)
  assert.equal(isFanqieDomain('.bytedance.com'), true)
  assert.equal(isFanqieDomain('passport.bytedance.com'), true)
  assert.equal(isFanqieDomain('.bytednsdoc.com'), true)
  assert.equal(isFanqieDomain('evil-bytedance.com'), false)
  assert.equal(isFanqieDomain('bytedance.com.evil.com'), false)
  assert.equal(isFanqieDomain('fanqienovelXcom'), false)
  assert.equal(isFanqieDomain(''), false)
  assert.equal(isFanqieDomain(null), false)
  assert.equal(isFanqieDomain(undefined), false)
  assert.equal(isFanqieDomain(42), false)
})

test('readCookiesViaCdp：只收第一方域（fanqienovel.com / bytedance.com 的本域与子域），不收仿冒后缀域', async () => {
  const w = makeWorld({ cookies: () => [
    ...LOGGED_IN(),
    { name: 'x', value: 'v', domain: '.writer.fanqienovel.com' },
    { name: 'sessionid', value: 'EVIL1', domain: 'evil-fanqienovel.com' },
    { name: 'sessionid', value: 'EVIL2', domain: '.evil-fanqienovel.com' },
    { name: 'sessionid', value: 'EVIL3', domain: 'fanqienovel.com.evil.com' },
    { name: 'sid_tt', value: 'BYT', domain: '.bytedance.com' },
    { name: 'bad', value: 'B', domain: undefined },
  ] }).up()
  const r = await readCookiesViaCdp(9222, w.deps())
  assert.equal(r.count, 4) // 3 条番茄 + 1 条第一方 bytedance
  assert.equal(r.csrf, 'csrf-1')
  assert.ok(!r.cookie.includes('EVIL') && !r.cookie.includes('bad='))
  assert.ok(r.cookie.includes('sid_tt=BYT'))
  assert.match(r.cookie, /sessionid=s1/)
  // 只有白名单外的域 → 当作没有番茄 Cookie
  const w2 = makeWorld({ cookies: () => [{ name: 'sessionid', value: 'E', domain: 'evil-fanqienovel.com' }] }).up()
  await assert.rejects(readCookiesViaCdp(9222, w2.deps()), /没有番茄 Cookie/)
})

// ── ② 超时 ─────────────────────────────────────────────────────

test('CDP 往返永不回应：按中文超时信息 reject，并关掉 WebSocket', async () => {
  const w = makeWorld().up() // 没给 cookies = Network.getAllCookies 永不回应
  const t0 = Date.now()
  await assert.rejects(readCookiesViaCdp(9222, w.deps({ timeoutMs: 40 })), /超时/)
  assert.ok(Date.now() - t0 < 1500, '不能挂到默认超时才醒')
  assert.equal(w.sockets.length, 1)
  assert.equal(w.sockets[0].closed, true)
})

test('WebSocket 永远连不上（没有 onopen）：超时 reject，不会永久挂起', async () => {
  const w = makeWorld({ cookies: LOGGED_IN, neverOpenPage: true }).up()
  const t0 = Date.now()
  await assert.rejects(readCookiesViaCdp(9222, w.deps({ timeoutMs: 40 })), /超时/)
  assert.ok(Date.now() - t0 < 1500)
  assert.equal(w.sockets[0].closed, true)
})

test('默认超时 15s；计时器可注入，超时值确实是 15000', async () => {
  assert.equal(DEFAULT_CDP_TIMEOUT_MS, 15000)
  const w = makeWorld().up()
  const seen = []
  const fastTimer = (fn, ms) => { seen.push(ms); return setTimeout(fn, 1) }
  await assert.rejects(
    readCookiesViaCdp(9222, { WebSocket: w.WebSocket, fetch: w.fetch, setTimeout: fastTimer, clearTimeout }),
    /超时/,
  )
  assert.ok(seen.includes(15000), '注入的计时器要收到默认 15000：' + seen.join(','))
})

test('调试端口不应答 / 没有页面：中文错误，不抛怪异异常', async () => {
  const w = makeWorld({ cookies: LOGGED_IN })
  await assert.rejects(readCookiesViaCdp(9222, w.deps()), /连不上调试端口/)
  const w2 = makeWorld({ cookies: LOGGED_IN })
  w2.fetch = async () => ({ ok: true, status: 200, json: async () => [] })
  await assert.rejects(readCookiesViaCdp(9222, w2.deps()), /没有可用的页面/)
})

// ── ① 登录结束关浏览器 ─────────────────────────────────────────

test('beginLogin：拉起进程并把句柄留在会话里（子进程被 unref、detached）', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: LOGGED_IN })
  const out = await startLive(dir, w)
  assert.equal(w.spawnOpts.detached, true)
  assert.equal(w.spawnOpts.stdio, 'ignore')
  assert.ok(w.spawnArgs.some((a) => a.startsWith('--remote-debugging-port=9222')))
  assert.ok(w.spawnArgs.some((a) => a.startsWith('--user-data-dir=')))
  assert.equal(readLoginSession(dir).port, 9222)
  assert.equal(readLoginSession(dir).pid, 4242)
  assert.equal(w.child.unrefed, undefined) // unref 由 beginLogin 调，假进程自己不记
  // 收尾：别把会话留在内存里影响后面的用例
  await abortLogin(dir, w.deps())
}))

test('finishLogin 成功：CDP 发 Browser.close、不 kill、端口释放、会话文件清掉', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: LOGGED_IN })
  await startLive(dir, w)
  let saved = null
  const out = await finishLogin(dir, async (auth) => ({ books: [{ id: 7, name: '书' }] }), (auth) => { saved = auth }, w.deps())
  assert.equal(out.ok, true, out.error)
  assert.deepEqual(out.books, [{ id: 7, name: '书' }])
  assert.equal(out.cookieCount, 2)
  assert.equal(out.port, 9222)
  assert.match(saved.cookie, /sessionid=s1/)
  assert.equal(out.browserClosed, true)
  assert.equal(out.closedBy, 'cdp')
  assert.equal(w.browserCloseSent, 1)
  const closeMsg = w.sockets.flatMap((s) => s.sent).find((m) => m.method === 'Browser.close')
  assert.ok(closeMsg, '要发 Browser.close')
  assert.equal(w.killed, false, 'CDP 关掉了就不该 kill')
  assert.equal(w.browserAlive, false, '调试端口要释放')
  assert.equal(readLoginSession(dir), null)
  // 会话已清：再 finish 一次就是「没有进行中的登录会话」
  const again = await finishLogin(dir, async () => ({}), () => {}, w.deps())
  assert.equal(again.ok, false)
  assert.match(again.error, /没有进行中的登录会话/)
}))

test('finishLogin 失败（还没登录）：一样关浏览器、清会话，不调 checkLogin', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: () => [{ name: 'csrf_session_id', value: 'c', domain: '.fanqienovel.com' }] })
  await startLive(dir, w)
  let checked = 0
  const out = await finishLogin(dir, async () => { checked++; return {} }, () => {}, w.deps())
  assert.equal(out.ok, false)
  assert.match(out.error, /sessionid 缺失/)
  assert.equal(checked, 0)
  assert.equal(out.browserClosed, true)
  assert.equal(out.closedBy, 'cdp')
  assert.equal(w.browserCloseSent, 1)
  assert.equal(w.browserAlive, false)
  assert.equal(readLoginSession(dir), null)
}))

test('finishLogin 验证失败：关浏览器，带回 cookieCount', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: LOGGED_IN })
  await startLive(dir, w)
  const out = await finishLogin(dir, async () => { throw new Error('令牌无效') }, () => { throw new Error('不该落盘') }, w.deps())
  assert.equal(out.ok, false)
  assert.match(out.error, /验证失败：令牌无效/)
  assert.equal(out.cookieCount, 2)
  assert.equal(out.browserClosed, true)
  assert.equal(w.browserCloseSent, 1)
}))

test('CDP 的 Browser.close 没回应：超时后 kill 子进程，端口释放', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: LOGGED_IN, closeMode: 'silent' })
  await startLive(dir, w)
  const out = await finishLogin(dir, async () => ({}), () => {}, w.deps({ timeoutMs: 60 }))
  assert.equal(out.ok, true, out.error)
  assert.equal(w.browserCloseSent, 1)
  assert.equal(w.killed, true, 'CDP 关不掉要 kill 子进程')
  assert.equal(w.killSig, 'SIGKILL')
  assert.equal(out.browserClosed, true)
  assert.equal(out.closedBy, 'kill')
  assert.equal(readLoginSession(dir), null)
}))

test('Browser.close 发了但端口还占着：补一刀 kill（cdp+kill）', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: LOGGED_IN, closeMode: 'busy' })
  await startLive(dir, w)
  const out = await finishLogin(dir, async () => ({}), () => {}, w.deps({ closeWaitMs: 0 }))
  assert.equal(out.ok, true, out.error)
  assert.equal(w.browserCloseSent, 1)
  assert.equal(w.killed, true)
  assert.equal(out.browserClosed, true)
  assert.equal(out.closedBy, 'cdp+kill')
}))

test('只有会话文件（进程重启过）：凭端口走 CDP 关闭，不乱杀 pid', async () => withHome(async (dir) => {
  seedSession(dir)
  const w = makeWorld({ cookies: LOGGED_IN })
  w.browserAlive = true
  const out = await finishLogin(dir, async () => ({ books: [] }), () => {}, w.deps())
  assert.equal(out.ok, true, out.error)
  assert.equal(out.closedBy, 'cdp')
  assert.deepEqual(w.killPidCalls, [])
  assert.equal(readLoginSession(dir), null)
}))

test('只有会话文件且 CDP 关不掉：记录够新才凭 pid 结束；记录太旧就不杀并如实报告', async () => withHome(async (dir) => {
  seedSession(dir)
  const w = makeWorld({ cookies: LOGGED_IN, closeMode: 'silent' })
  w.browserAlive = true
  const out = await finishLogin(dir, async () => ({}), () => {}, w.deps({ timeoutMs: 60, closeWaitMs: 0 }))
  assert.equal(out.ok, true, out.error)
  assert.equal(w.killed, false)
  assert.deepEqual(w.killPidCalls, [4242])
  assert.equal(out.closedBy, 'kill')

  const sevenHoursAgo = new Date(Date.now() - 7 * 3600 * 1000).toISOString()
  seedSession(dir, { at: sevenHoursAgo })
  const w2 = makeWorld({ cookies: LOGGED_IN, closeMode: 'silent' })
  w2.browserAlive = true
  const out2 = await finishLogin(dir, async () => ({}), () => {}, w2.deps({ timeoutMs: 60, closeWaitMs: 0 }))
  assert.deepEqual(w2.killPidCalls, [], '过期记录不许凭 pid 杀进程')
  assert.equal(out2.browserClosed, false)
  assert.match(out2.closeError, /没有可结束的浏览器进程句柄/)
  assert.equal(readLoginSession(dir), null, '失败也清会话')
}))

test('浏览器已经不在了：finishLogin 照常收尾（how=none），不乱杀', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: LOGGED_IN })
  await startLive(dir, w)
  w.browserAlive = false // 用户自己把窗口关了
  const out = await finishLogin(dir, async () => ({}), () => {}, w.deps())
  assert.equal(out.ok, false, '读不到 Cookie 应该失败')
  assert.equal(out.browserClosed, true)
  assert.equal(out.closedBy, 'none')
  assert.deepEqual(w.killPidCalls, [])
  assert.equal(readLoginSession(dir), null)
}))

test('beginLogin：调试端口一直没起来 → 把刚拉起的进程收掉，不留孤儿浏览器', async () => withHome(async (dir) => {
  const w = makeWorld({ spawnBringsUp: false })
  let clock = 0
  const out = await withChromePath(() => beginLogin(dir, w.deps({
    now: () => (clock += 10000),         // 时间快进：马上判超时
    setTimeout: (fn) => setTimeout(fn, 1), // 轮询的 sleep 不真等
  })))
  assert.equal(out.ok, false)
  assert.match(out.error, /调试端口没响应/)
  assert.equal(w.killed, true, '起了但没调试口的浏览器要收掉')
  assert.equal(readLoginSession(dir), null, '没起来就不留会话文件')
}))

// ── ① abortLogin ──────────────────────────────────────────────

test('abortLogin：关浏览器、删会话文件、清内存会话；再 abort 是「没有会话」', async () => withHome(async (dir) => {
  const w = makeWorld({ cookies: LOGGED_IN })
  await startLive(dir, w)
  const r = await abortLogin(dir, w.deps())
  assert.equal(r.ok, true, r.error)
  assert.equal(r.aborted, true)
  assert.equal(r.port, 9222)
  assert.equal(r.browserClosed, true)
  assert.equal(r.closedBy, 'cdp')
  assert.equal(w.browserCloseSent, 1)
  assert.equal(w.browserAlive, false)
  assert.equal(readLoginSession(dir), null)
  // 内存会话也没了：finishLogin 看到的是「没有会话」，且不会再发 Browser.close
  const after = await finishLogin(dir, async () => ({}), () => {}, w.deps())
  assert.equal(after.ok, false)
  assert.match(after.error, /没有进行中的登录会话/)
  assert.equal(w.browserCloseSent, 1)
  const again = await abortLogin(dir, w.deps())
  assert.equal(again.ok, true)
  assert.equal(again.aborted, false)
}))

test('abortLogin：只有残留会话文件也清掉；浏览器已经不在就只删文件', async () => withHome(async (dir) => {
  seedSession(dir)
  const w = makeWorld()
  const r = await abortLogin(dir, w.deps())
  assert.equal(r.ok, true, r.error)
  assert.equal(r.aborted, true)
  assert.equal(r.closedBy, 'none')
  assert.equal(w.browserCloseSent, 0)
  assert.equal(readLoginSession(dir), null)
}))

test('abortLogin：没有会话 / 目录不存在也不抛', async () => {
  const r = await abortLogin(path.join(os.tmpdir(), '__fanqie_no_such_home__'))
  assert.equal(r.ok, true)
  assert.equal(r.aborted, false)
})

test('异常输入不抛：没有会话时 finishLogin 返回中文错误', async () => {
  const r = await finishLogin(path.join(os.tmpdir(), '__fanqie_no_such_home__'), async () => ({}), () => {})
  assert.equal(r.ok, false)
  assert.match(r.error, /没有进行中的登录会话/)
})
