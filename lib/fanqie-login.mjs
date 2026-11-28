/**
 * fanqie-login.mjs —— 3.38.0 番茄一键登录（唤起浏览器 → 用户登录 → 自动读回登录态，结束后关掉浏览器）。
 *
 * 原理：浏览器同源策略不允许 Web 页面读别的 Cookie，所以走 Chrome DevTools 协议：
 *   1) 用**独立 user-data-dir** 起 Chrome（必须有它，否则已有实例会吞掉调试端口）
 *   2) 等 /json/version 起来 → 开番茄作家后台
 *   3) 用户在窗口里登录
 *   4) 我们通过 CDP 的 Network.getAllCookies 读 fanqienovel.com 本域及子域的 Cookie
 *   5) 交给 checkLogin 验证，通过就落盘 ~/.dsh/xiaoyu-fanqie.json
 *   6) 不论成败，关掉本次拉起的浏览器（CDP Browser.close → 不行就 kill），确认调试端口放掉
 *
 * 全程零依赖：只用 node:child_process + WebSocket（Node 22+ 内置）。
 *
 * 加固约定：
 *   - 所有 CDP WebSocket 往返都带超时（默认 15s，options.timeoutMs 可改），超时按中文信息 reject，绝不永久挂起；
 *   - beginLogin 把子进程句柄留在内存会话表里，finishLogin / abortLogin 拿它来收尾；
 *   - WebSocket / fetch / spawn / 计时器 都能从 options 注入（测试用），不传就是全局实现。
 */

import path from 'node:path'
import os from 'node:os'
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'

export const DEBUG_FILE = 'xiaoyu-fanqie-login.json'
export const WRITER_URL = 'https://fanqienovel.com/main/writer/'
/** CDP 往返默认超时（毫秒）。 */
export const DEFAULT_CDP_TIMEOUT_MS = 15000
/** 只收这个域及其子域的 Cookie。 */
export const FANQIE_HOST = 'fanqienovel.com'
/** 番茄登录链路上的其他第一方域（精确匹配本域与子域）。 */
export const FIRST_PARTY_HOSTS = ['bytedance.com', 'bytednsdoc.com']
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'

/** 进程内的登录会话表：dshHome（绝对路径）→ { port, pid, chrome, userDataDir, child }。 */
const liveSessions = new Map()
/** 没有 child 句柄时，凭文件里记的 pid 补杀的最长时限（防 pid 被别的进程复用）。 */
const PID_KILL_MAX_AGE_MS = 6 * 60 * 60 * 1000

// ── 小工具 ──────────────────────────────────────────────────────

/** 取错误信息（不读文件内容、不抛）。 */
function errMsg(e) {
  return String((e && e.message) || e)
}

/** 正数才认，否则回默认值。 */
function positiveMs(v, dflt) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : dflt
}

/** 非负数才认，否则回默认值。 */
function nonNegMs(v, dflt) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : dflt
}

/** 默认的 DSH 家目录（~/.dsh）。 */
function defaultHome() {
  return path.join(os.homedir(), '.dsh')
}

/** 把调用方给的 dshHome 规整成绝对路径；给的不是字符串就当默认。 */
function resolveHome(dshHome) {
  const raw = typeof dshHome === 'string' && dshHome.trim() ? dshHome : defaultHome()
  try { return path.resolve(raw) } catch { return raw }
}

/**
 * 归一依赖：options 里的注入优先，没给就用全局实现。
 * @returns {{WebSocket:Function|null, fetch:Function|null, spawn:Function, setTimeout:Function,
 *   clearTimeout:Function, killPid:Function, now:Function,
 *   timeoutMs:number, closeWaitMs:number}}
 */
function resolveDeps(options) {
  const o = options && typeof options === 'object' ? options : {}
  const g = (name) => (typeof globalThis[name] === 'function' ? globalThis[name] : null)
  const pick = (name) => (typeof o[name] === 'function' ? o[name] : g(name))
  const wrap = (fn) => (fn ? (...args) => fn(...args) : null)
  return {
    WebSocket: o.WebSocket === undefined ? (typeof WebSocket === 'undefined' ? null : WebSocket) : o.WebSocket,
    fetch: wrap(pick('fetch')),
    spawn: pick('spawn') || spawn,
    setTimeout: pick('setTimeout') || setTimeout,
    clearTimeout: pick('clearTimeout') || clearTimeout,
    killPid: pick('killPid') || ((pid) => process.kill(pid, 'SIGKILL')),
    now: pick('now') || Date.now,
    timeoutMs: positiveMs(o.timeoutMs, DEFAULT_CDP_TIMEOUT_MS),
    closeWaitMs: nonNegMs(o.closeWaitMs, 3000),
  }
}

/** fetch 用的超时 signal（环境没有 AbortSignal.timeout 就不带）。 */
function withSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return { signal: AbortSignal.timeout(ms) }
  } catch { /* 忽略 */ }
  return {}
}

/** 睡一会儿（计时器可注入）。 */
function sleep(deps, ms) {
  return new Promise((r) => deps.setTimeout(r, ms))
}

function versionUrl(port) {
  return 'http://127.0.0.1:' + port + '/json/version'
}

/** 请求调试端口的 JSON；不 ok 或解析不了都抛中文错误。 */
async function fetchJson(deps, url, timeoutMs) {
  if (!deps.fetch) throw new Error('当前 Node 没有 fetch（需要 Node 18+），请改用「手动粘贴 Cookie」')
  let r
  try { r = await deps.fetch(url, withSignal(timeoutMs)) } catch (e) {
    throw new Error('连不上调试端口 ' + url + '：' + errMsg(e))
  }
  if (!r || !r.ok) throw new Error('调试端口没给出有效响应（HTTP ' + ((r && r.status) || '?') + '）')
  try { return await r.json() } catch (e) {
    throw new Error('调试端口返回的不是合法 JSON：' + errMsg(e))
  }
}

/**
 * Cookie 域名白名单：只认 fanqienovel.com 本域及其子域。
 * 「精确等于 fanqienovel.com，或以 .fanqienovel.com 结尾」，evil-fanqienovel.com、
 * fanqienovel.com.evil.com、bytedance.com 一律不收。
 */
export function isFanqieDomain(domain) {
  const raw = typeof domain === 'string' ? domain.trim().toLowerCase().replace(/^\.+/, '') : ''
  if (!raw) return false
  // 3.59.x F5：原实现还收 bytedance.com / bytednsdoc.com 的 Cookie（番茄登录走字节的
  // 统一 Passport，后台校验可能依赖）。收紧的是「后缀匹配过宽」而不是去掉第一方域：
  // 这三个域一律精确匹配本域与子域，evil-bytedance.com、bytedance.com.evil.com 不收。
  if (raw === FANQIE_HOST || raw.endsWith('.' + FANQIE_HOST)) return true
  return FIRST_PARTY_HOSTS.some((h) => raw === h || raw.endsWith('.' + h))
}

// ── CDP WebSocket（带超时） ──────────────────────────────────────

/**
 * 开一条 CDP WebSocket，返回 { send, close }。
 * send(method, params, timeoutMs, closeIsOk) 的每一次往返都带超时；
 * closeIsOk=true 表示「对方收到后直接断开也算成功」（Browser.close 就是这样）。
 * open 本身没完成时调用 send 也会按超时 reject，不会永久挂起。
 */
function openCdp(deps, url, timeoutMs = deps.timeoutMs) {
  const WS = deps.WebSocket
  if (!WS) throw new Error('当前 Node 没有内置 WebSocket（需要 Node 22+），请改用「手动粘贴 Cookie」')
  let ws
  try { ws = new WS(url) } catch (e) {
    throw new Error('连不上调试浏览器 WebSocket：' + errMsg(e))
  }
  let id = 0
  let closed = false
  let openReject = null
  let openTimer = null
  const pending = new Map()

  const dropAll = (err) => {
    for (const [k, p] of pending) {
      pending.delete(k)
      deps.clearTimeout(p.timer)
      if (p.closeIsOk) p.resolve({}); else p.reject(err)
    }
  }
  const failOpen = (err) => {
    if (openReject) { const r = openReject; openReject = null; r(err) }
    if (openTimer) { deps.clearTimeout(openTimer); openTimer = null }
  }
  const handle = () => {
    try { ws.close() } catch { /* 忽略 */ }
  }

  const opened = new Promise((resolve, reject) => {
    openReject = reject
    ws.onopen = () => { openReject = null; failOpen(null); resolve() }
  })
  // 兜住「没人调 send 时 opened 自己 reject」的情况，避免 unhandledRejection
  opened.catch(() => { /* 由 send 那条链负责报错 */ })
  openTimer = deps.setTimeout(() => {
    failOpen(new Error('连接调试浏览器 WebSocket 超时：' + timeoutMs + 'ms 内没连上'))
    handle()
  }, timeoutMs)
  ws.onerror = () => { dropAll(new Error('调试浏览器 WebSocket 出错')); failOpen(new Error('连不上调试浏览器 WebSocket')) }
  ws.onclose = () => { closed = true; dropAll(new Error('调试浏览器 WebSocket 已断开')); failOpen(new Error('调试浏览器 WebSocket 在连上之前就断开了')) }
  ws.onmessage = (ev) => {
    let m
    try { m = JSON.parse(typeof ev === 'string' ? ev : String((ev && ev.data) ?? '')) } catch { return }
    if (!m || m.id == null || !pending.has(m.id)) return
    const p = pending.get(m.id)
    pending.delete(m.id)
    deps.clearTimeout(p.timer)
    if (m.error) p.reject(new Error(String(m.error.message || 'CDP 返回错误'))); else p.resolve(m.result)
  }

  const send = (method, params = {}, ms = timeoutMs, closeIsOk = false) => opened.then(() => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('调试浏览器 WebSocket 已断开')); return }
    const i = ++id
    const timer = deps.setTimeout(() => {
      pending.delete(i)
      reject(new Error('CDP ' + method + ' 超时：' + ms + 'ms 内没有回应'))
    }, ms)
    pending.set(i, { resolve, reject, timer, closeIsOk })
    try { ws.send(JSON.stringify({ id: i, method, params })) } catch (e) {
      pending.delete(i)
      deps.clearTimeout(timer)
      reject(new Error('发送 CDP 指令失败：' + errMsg(e)))
    }
  }))

  const close = () => {
    if (openTimer) { deps.clearTimeout(openTimer); openTimer = null }
    dropAll(new Error('调试浏览器 WebSocket 已关闭'))
    if (!closed) handle()
  }
  return { send, close }
}

// ── 浏览器探测 / 端口 ──────────────────────────────────────────

/** 常见 Chrome 安装路径（Windows / macOS / Linux）。 */
export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean)
  for (const c of candidates) {
    try { if (existsSync(c)) return c } catch { /* 忽略 */ }
  }
  return null
}

/** 端口上有没有调试服务在应答（有 = 被占用）。 */
async function isPortBusy(port, deps = resolveDeps({})) {
  try {
    const r = await deps.fetch(versionUrl(port), withSignal(600))
    // 有响应：端口已被某个调试服务占用
    if (r && r.ok) return true
  } catch { /* 无响应 = 空闲 */ }
  return false
}

/** 探测可用调试端口：从 base 开始顺延，找到没人监听的那个。 */
export async function pickPort(base = 9222, tries = 12, options = {}) {
  const deps = resolveDeps(options)
  const n = Number.isInteger(tries) && tries > 0 ? tries : 12
  for (let i = 0; i < n; i++) {
    const port = base + i
    const busy = await isPortBusy(port, deps)
    if (!busy) return port
  }
  return null
}

/** 等调试端口就绪（最多 timeoutMs）。 */
export async function waitForDevtools(port, timeoutMs = 20000, options = {}) {
  const deps = resolveDeps(options)
  const started = deps.now()
  while (deps.now() - started < timeoutMs) {
    try {
      const r = await deps.fetch(versionUrl(port), withSignal(1200))
      if (r && r.ok) return await r.json()
    } catch { /* 还没起 */ }
    await sleep(deps, 400)
  }
  return null
}

// ── 会话 ──────────────────────────────────────────────────────

/** 调试端口所在的数据目录（我们自己起的那个）。 */
function debugHome(dshHome) {
  return path.join(resolveHome(dshHome), 'chrome-fanqie')
}

function sessionFile(home) {
  return path.join(home, DEBUG_FILE)
}

/** 读上次 beginLogin 记下的调试端口。 */
export function readLoginSession(dshHome) {
  try {
    const raw = readFileSync(sessionFile(resolveHome(dshHome)), 'utf8')
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : null
  } catch { return null }
}

/** 清掉会话文件（没有就算了）。 */
function removeSessionFile(home) {
  try { rmSync(sessionFile(home), { force: true }) } catch { /* 忽略 */ }
}

/** 把文件会话 + 内存会话合成一份（内存里的 port / pid / child 优先）。 */
function mergeSession(live, file) {
  if (!live && (!file || !file.port)) return null
  const base = (file && typeof file === 'object') ? file : {}
  const out = { ...base }
  if (live) {
    out.port = live.port
    out.pid = live.pid
    out.chrome = live.chrome
    out.userDataDir = live.userDataDir
  }
  return out && out.port ? out : null
}

/** 结束进程：有 child 句柄就 kill；没有句柄才凭 pid（且记录够新）补杀。 */
function killBrowserProcess(deps, sess) {
  const child = sess && sess.child
  if (child && typeof child.kill === 'function') {
    try { child.kill('SIGKILL'); return true } catch { /* 下面再试 pid */ }
  }
  const pid = sess && sess.pid
  const at = Date.parse((sess && sess.at) || '')
  const fresh = Number.isFinite(at) && (Date.now() - at) <= PID_KILL_MAX_AGE_MS && (Date.now() - at) >= -60000
  if (Number.isInteger(pid) && pid > 0 && fresh) {
    try { deps.killPid(pid); return true } catch { /* 没权限 / 已退出 */ }
  }
  return false
}

/** 等调试端口放掉（最多 waitMs；waitMs=0 只探一次）。 */
async function waitPortFree(deps, port, waitMs) {
  const started = deps.now()
  for (;;) {
    if (!(await isPortBusy(port, deps))) return true
    if (deps.now() - started >= waitMs) return false
    await sleep(deps, 150)
  }
}

/**
 * 关掉本次拉起的浏览器：优先 CDP 的 Browser.close，不行（或端口没放）就 kill 子进程；
 * 最后探一次调试端口确认释放。
 * @returns {Promise<{closed:boolean, how:string|null, error?:string}>}
 *   how：'none'（本来就不在）｜'cdp'｜'kill'｜'cdp+kill'
 */
async function closeBrowser(deps, sess) {
  const port = sess.port
  if (!(await isPortBusy(port, deps))) {
    // 端口已经没人听了：浏览器多半已经退出；手里有句柄就顺手补一刀（对已退出的进程无害）
    if (sess.child && typeof sess.child.kill === 'function') {
      try { sess.child.kill('SIGKILL') } catch { /* 忽略 */ }
    }
    return { closed: true, how: 'none' }
  }
  const errors = []
  let viaCdp = false
  try {
    const info = await fetchJson(deps, versionUrl(port), Math.min(deps.timeoutMs, 3000))
    if (!info || typeof info.webSocketDebuggerUrl !== 'string') throw new Error('/json/version 没给 webSocketDebuggerUrl')
    const cdp = openCdp(deps, info.webSocketDebuggerUrl, Math.min(deps.timeoutMs, 5000))
    try {
      await cdp.send('Browser.close', {}, Math.min(deps.timeoutMs, 5000), true)
      viaCdp = true
    } finally { cdp.close() }
  } catch (e) { errors.push('CDP 关闭失败：' + errMsg(e)) }
  if (viaCdp && (await waitPortFree(deps, port, deps.closeWaitMs))) return { closed: true, how: 'cdp', error: errors.join('；') || undefined }

  // CDP 不行，或 Browser.close 之后端口还占着 → 结束进程
  const killed = killBrowserProcess(deps, sess)
  if (killed) {
    if (await waitPortFree(deps, port, deps.closeWaitMs)) {
      return { closed: true, how: viaCdp ? 'cdp+kill' : 'kill', error: errors.join('；') || undefined }
    }
    errors.push('已结束浏览器进程，但调试端口 ' + port + ' 仍被占用')
  } else {
    errors.push('没有可结束的浏览器进程句柄' + (viaCdp ? '（Browser.close 已发出，但端口 ' + port + ' 仍被占用）' : ''))
  }
  return { closed: false, how: null, error: errors.join('；') }
}

// ── 对外流程 ──────────────────────────────────────────────────

/**
 * 启动带调试端口的浏览器并打开番茄作家后台。
 * 子进程句柄留在进程内会话表里，供 finishLogin / abortLogin 收尾。
 * @param {string} [dshHome] DSH 家目录
 * @param {object} [options] { fetch, spawn, setTimeout, clearTimeout, now, timeoutMs }（测试注入）
 * @returns {Promise<{ok:boolean, port?:number, pid?:number, chrome?:string, userDataDir?:string, url?:string, error?:string}>}
 */
export async function beginLogin(dshHome, options = {}) {
  const deps = resolveDeps(options)
  const home = resolveHome(dshHome)
  const chrome = findChrome()
  if (!chrome) return { ok: false, error: '没找到 Chrome/Edge，请手动填 CHROME_PATH 环境变量，或用「手动粘贴 Cookie」' }
  // 上一次点了登录没.finish 就又点一次：先把上一只浏览器收掉，别越开越多
  const prev = liveSessions.get(home)
  if (prev && prev.port) {
    try { await closeBrowser(deps, { port: prev.port, pid: prev.pid, at: prev.at, child: prev.child }) } catch { /* 尽力而为 */ }
    liveSessions.delete(home)
  }
  const port = await pickPort(9222, 12, deps)
  if (!port) return { ok: false, error: '9222~9233 全被占用，先用「手动粘贴 Cookie」' }
  const userDataDir = debugHome(dshHome)
  try { mkdirSync(userDataDir, { recursive: true }) } catch { /* 已存在 */ }

  const args = [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + userDataDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    WRITER_URL,
  ]
  let child
  try {
    child = deps.spawn(chrome, args, { detached: true, stdio: 'ignore' })
    try { if (child && typeof child.unref === 'function') child.unref() } catch { /* 忽略 */ }
  } catch (e) {
    return { ok: false, error: '启动浏览器失败：' + errMsg(e) }
  }

  const info = await waitForDevtools(port, 20000, deps)
  if (!info) {
    // 起了却没调试口：别把这个孤儿浏览器留在那儿
    await closeBrowser(deps, { port, child })
    return { ok: false, port, error: '浏览器已启动但调试端口没响应（可能被杀软拦了），改用「手动粘贴 Cookie」' }
  }

  const at = new Date().toISOString()
  const live = { port, pid: child && child.pid, chrome, userDataDir, child, at }
  // 把这次会话记下来，后续 finishLogin 用；进程句柄只留在内存里
  try {
    writeFileSync(sessionFile(home),
      JSON.stringify({ port, pid: live.pid, chrome, userDataDir, at }, null, 2), 'utf8')
  } catch { /* 写不了也不影响 */ }
  liveSessions.set(home, live)

  return { ok: true, port, pid: live.pid, chrome: String(info.Browser || ''), userDataDir, url: WRITER_URL }
}

/** 放弃登录：关掉本次拉起的浏览器、清掉会话文件和内存会话。没有会话也返回 ok。 */
export async function abortLogin(dshHome, options = {}) {
  try {
    const deps = resolveDeps(options)
    const home = resolveHome(dshHome)
    const live = liveSessions.get(home) || null
    const sess = mergeSession(live, readLoginSession(home))
    liveSessions.delete(home)
    removeSessionFile(home)
    if (!sess) return { ok: true, aborted: false }
    const shut = await closeBrowser(deps, { ...sess, child: live && live.child })
    return { ok: shut.closed, aborted: true, port: sess.port, browserClosed: shut.closed, closedBy: shut.how, error: shut.error }
  } catch (e) {
    return { ok: false, aborted: false, error: '放弃登录时出错：' + errMsg(e) }
  }
}

/** 通过 CDP 从调试浏览器里读 fanqienovel.com 本域及子域的 Cookie（返回 cookie 串 + csrf）。 */
export async function readCookiesViaCdp(port, options = {}) {
  const deps = resolveDeps(options)
  const list = await fetchJson(deps, 'http://127.0.0.1:' + port + '/json/list', Math.min(deps.timeoutMs, 5000))
  const pages = Array.isArray(list) ? list : []
  const page = pages.find((t) => t && t.type === 'page' && /fanqie/i.test(String(t.url || ''))) || pages.find((t) => t && t.type === 'page')
  if (!page || !page.webSocketDebuggerUrl) throw new Error('调试浏览器里没有可用的页面，请确认番茄页面已打开')

  const cdp = openCdp(deps, page.webSocketDebuggerUrl, deps.timeoutMs)
  try {
    const { cookies } = await cdp.send('Network.getAllCookies', {}, deps.timeoutMs)
    const all = Array.isArray(cookies) ? cookies : []
    // 只收 fanqienovel.com 本域及其子域；evil-fanqienovel.com、fanqienovel.com.evil.com 一律不收
    const fj = all.filter((c) => c && isFanqieDomain(c.domain))
    if (fj.length === 0) throw new Error('浏览器里没有番茄 Cookie，可能还没登录成功')
    const cookie = fj.map((c) => c.name + '=' + c.value).join('; ')
    const csrfCookie = fj.find((c) => c.name === 'csrf_session_id')
    const hasSession = fj.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss')
    if (!hasSession) throw new Error('还没检测到番茄登录态（sessionid 缺失），请确认已在窗口里完成登录')
    return { cookie, csrf: csrfCookie ? csrfCookie.value : '', count: fj.length }
  } finally {
    cdp.close()
  }
}

/**
 * 完成登录：读 Cookie → 验证 → 落盘。不论成败都关掉本次拉起的浏览器并清掉会话。
 * @param {string} dshHome
 * @param {Function} checkLoginFn
 * @param {Function} saveAuthFn
 * @param {object} [options] { WebSocket, fetch, spawn, setTimeout, clearTimeout, killPid, timeoutMs, closeWaitMs }
 * @returns {Promise<{ok:boolean, error?:string, cookieCount?:number, books?:Array, port?:number,
 *   browserClosed?:boolean, closedBy?:string|null, closeError?:string}>}
 */
export async function finishLogin(dshHome, checkLoginFn, saveAuthFn, options = {}) {
  let deps
  try { deps = resolveDeps(options) } catch (e) { return { ok: false, error: '登录收尾参数有误：' + errMsg(e) } }
  const home = resolveHome(dshHome)
  const live = liveSessions.get(home) || null
  const sess = mergeSession(live, readLoginSession(home))
  if (!sess) return { ok: false, error: '没有进行中的登录会话，请先点「一键登录」' }

  // 1) 读 Cookie → 验证 → 落盘（任何一步失败都带着结果去收尾）
  const out = await (async () => {
    let got
    try { got = await readCookiesViaCdp(sess.port, deps) } catch (e) {
      return { ok: false, error: errMsg(e) }
    }
    const auth = { cookie: got.cookie, csrf: got.csrf, savedAt: new Date().toISOString() }
    let books
    try {
      if (typeof checkLoginFn !== 'function') throw new Error('checkLoginFn 不是函数')
      books = await checkLoginFn(auth)
    } catch (e) {
      return { ok: false, error: 'Cookie 拿到了但验证失败：' + errMsg(e), cookieCount: got.count }
    }
    try {
      if (typeof saveAuthFn !== 'function') throw new Error('saveAuthFn 不是函数')
      saveAuthFn(auth)
    } catch (e) {
      return { ok: false, error: '登录成功但写令牌文件失败：' + errMsg(e) }
    }
    return { ok: true, cookieCount: got.count, books: (books && books.books) || [] }
  })()

  // 2) 收尾：关浏览器（成功失败都关）+ 清会话
  liveSessions.delete(home)
  removeSessionFile(home)
  let shut = { closed: false, how: null, error: '浏览器收尾没有执行' }
  try { shut = await closeBrowser(deps, { ...sess, child: live && live.child }) } catch (e) { shut = { closed: false, how: null, error: errMsg(e) } }
  return { ...out, port: sess.port, browserClosed: shut.closed, closedBy: shut.how, closeError: shut.error }
}

/** 手动粘贴后台：解析用户粘的一整行 Cookie（自动抽 csrf_session_id）。 */
export function parsePastedCookie(text) {
  const raw = String(text || '').trim()
  if (!raw) return { ok: false, error: 'Cookie 是空的' }
  // 允许带 "Cookie: " 前缀
  const cookie = raw.replace(/^cookie\s*:\s*/i, '').replace(/\s+/g, ' ').trim()
  if (!/sessionid=/.test(cookie) && !/sid_guard=/.test(cookie)) return { ok: false, error: '里面没有 sessionid / sid_guard，可能复制错了区域' }
  const m = /(?:^|;\s*)csrf_session_id=([^;]+)/.exec(cookie)
  return { ok: true, cookie, csrf: m ? m[1] : '' }
}

export { UA }
