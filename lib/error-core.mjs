/** 【OPTIMIZE】错误 lib/error-core.mjs —— 统一错误分类，给 Agent 一份可读可判的错误负载
 *
 * 为什么：各路由各写各的 catch——有的回 { error: String(e) }（带绝对路径、
 * 堆栈、甚至 token），有的回 500 一刀切。Agent 拿到后既不知道能不能重试，
 * 也不知道下一步该干什么，于是原样重试直到把文件写坏。
 *
 * 做法：
 *   - classifyError：把任意 thrown 值压成 { status, code, retryable, hint }，
 *     status 夹在 400..599，hint 是一句中文「该做什么」；
 *     优先用 err.statusCode（HTTP 语义已明确），其次按 err.code（文件系统 / 网络 /
 *     子进程）映射，最后才按 name / message 猜；
 *   - toErrorPayload：Agent 读的那份——{ ok: false, error, code, status, retryable, hint }，
 *     error 文本过调用方给的 sanitize（去绝对路径等），hint 末尾标「可重试 / 请勿原样重试」；
 *   - AgentError：路由里主动抛的「业务错误」，带 status / code / retryable / hint；
 *   - withRetry：只对 retryable 的错误做指数退避重试，sleep 可注入便于测试。
 *
 * 边界：
 *   - 分类是启发式的：只覆盖已知 code；未知一律 500 INTERNAL 且不可重试；
 *   - classifyError 不读 err.message 里的绝对路径，只取 422 时的前 80 字；
 *   - 任何输入（null / 字符串 / 普通对象）都不会抛错。
 */

/** HTTP 状态码 → 一句中文提示。 */
const HTTP_HINTS = {
  400: '参数不合法，请检查后重试',
  403: '没有权限访问该路径或执行该操作',
  404: '目标不存在，请检查路径',
  409: '内容已被外部修改，请刷新后基于最新内容重做',
  413: '请求体过大',
  422: '入参不合法或当前状态不允许该操作：',
  423: '文件被占用，稍后重试',
}
/** 4xx 里这几条值得重试。 */
const RETRYABLE_4XX = new Set([408, 423, 429])
/** 5xx 里只有这几条重试有意义（其余多半是确定性失败）。 */
const RETRYABLE_5XX = new Set([503, 504])

const NET_HINT = '网络超时或连接中断，可重试'
/** 网络类 code → 可重试的 504。 */
const NET_CODES = new Set([
  'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH',
  'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ABORT_ERR',
])
/** 文件系统类 code → { status, code, retryable, hint }。 */
const FS_MAP = {
  ENOENT: { status: 404, code: 'ENOENT', retryable: false, hint: '目标文件或目录不存在，请检查路径（勿重复提交同一请求）' },
  ENOTDIR: { status: 404, code: 'ENOTDIR', retryable: false, hint: '目标路径中某一级不是目录，请检查路径' },
  EACCES: { status: 403, code: 'EACCES', retryable: false, hint: '没有权限，请检查文件权限' },
  EPERM: { status: 403, code: 'EACCES', retryable: false, hint: '没有权限，请检查文件权限' },
  EBUSY: { status: 423, code: 'EBUSY', retryable: true, hint: '文件被其他程序占用，稍后重试' },
  ENOSPC: { status: 507, code: 'ENOSPC', retryable: false, hint: '磁盘空间不足，请清理后重试' },
  EMFILE: { status: 503, code: 'EMFILE', retryable: true, hint: '打开的文件过多，稍后重试' },
  ENFILE: { status: 503, code: 'ENFILE', retryable: true, hint: '打开的文件过多，稍后重试' },
}

/** 夹到 400..599；非法值给 500。 */
function clampStatus(value, fallback = 500) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
  if (!Number.isInteger(n)) return fallback
  if (n < 400) return 400
  if (n > 599) return 599
  return n
}

/** 从 thrown 值上安全读一个字符串属性。 */
function strProp(obj, key) {
  const v = obj !== null && typeof obj === 'object' ? obj[key] : undefined
  return typeof v === 'string' ? v : undefined
}
function messageOf(err) {
  if (err === null || err === undefined) return ''
  try {
    return typeof err === 'string' ? err : String(err.message ?? '')
  } catch {
    return ''
  }
}
function hasStatusCode(err) {
  if (err === null || typeof err !== 'object') return false
  const v = err.statusCode
  if (Number.isInteger(v)) return true
  return typeof v === 'string' && /^\d+$/.test(v.trim())
}

/** statusCode 路径上的提示：调用方显式给了 hint 就用它，否则按 status 查表。 */
function httpHint(err, status) {
  const own = strProp(err, 'hint')
  if (own) return own
  if (status === 422) return HTTP_HINTS[422] + messageOf(err).slice(0, 80)
  return HTTP_HINTS[status] || '请求失败'
}

/**
 * 把任意 thrown 值分类。有 statusCode 时按 HTTP 语义；否则按 code 映射；
 * 都不认得就是 500 INTERNAL。
 * @param {unknown} err
 * @returns {{ status: number, code: string, retryable: boolean, hint: string }}
 */
export function classifyError(err) {
  try {
    if (hasStatusCode(err)) {
      const status = clampStatus(err.statusCode)
      const retryable = status < 500 ? RETRYABLE_4XX.has(status) : RETRYABLE_5XX.has(status)
      return {
        status,
        code: strProp(err, 'code') || 'HTTP_' + status,
        retryable,
        hint: httpHint(err, status),
      }
    }
    const code = strProp(err, 'code') || ''
    const message = messageOf(err)
    const name = strProp(err, 'name') || ''
    // spawn 找不到命令：Node 给的也是 ENOENT，但语义是「git 没装」而不是「文件不存在」
    const syscall = typeof err?.syscall === 'string' ? err.syscall : ''
    if (code === 'ENOENT' && ((err?.path !== undefined && err?.path !== null && /spawn/i.test(syscall)) || Array.isArray(err?.spawnargs))) {
      return { status: 422, code: 'COMMAND_NOT_FOUND', retryable: false, hint: '外部命令未安装（如 git），请先安装后再试' }
    }
    const fs = FS_MAP[code]
    if (fs) return { status: fs.status, code: fs.code, retryable: fs.retryable, hint: fs.hint }
    if (NET_CODES.has(code)) return { status: 504, code, retryable: true, hint: NET_HINT }
    if (name === 'TimeoutError' || /timeout/i.test(message)) {
      return { status: 504, code: 'TIMEOUT', retryable: true, hint: NET_HINT }
    }
    if (name === 'SyntaxError') return { status: 400, code: 'BAD_JSON', retryable: false, hint: 'JSON 格式错误' }
    if (name === 'YAMLParseError' || code === 'YAML_PARSE_ERROR') {
      return { status: 422, code: 'YAML_PARSE_ERROR', retryable: false, hint: 'YAML 格式错误' }
    }
    return { status: 500, code: 'INTERNAL', retryable: false, hint: '插件内部错误' }
  } catch {
    return { status: 500, code: 'INTERNAL', retryable: false, hint: '插件内部错误' }
  }
}

/**
 * 给 Agent 读的错误负载。error 取 err.message（没有就回落「未知错误」）并过 sanitize（调用方去绝对路径等）；hint 也过 sanitize，
 * 且 retryable 时末尾加「（可重试）」，否则「（请勿原样重试）」。
 * @param {unknown} err
 * @param {{ sanitize?: (s: string) => string }} [options]
 * @returns {{ ok: false, error: string, code: string, status: number, retryable: boolean, hint: string }}
 */
export function toErrorPayload(err, { sanitize = (s) => s } = {}) {
  const c = classifyError(err)
  const run = typeof sanitize === 'function' ? sanitize : (s) => s
  // 对象没有 message（如 { statusCode: 503 }）时 String(err) 只会得到「[object Object]」，不如回落「未知错误」
  const raw = typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : ''
  const error = run(raw) || '未知错误'
  const hint = run(c.hint) + (c.retryable ? '（可重试）' : '（请勿原样重试）')
  return { ok: false, error, code: c.code, status: c.status, retryable: c.retryable, hint }
}

/**
 * 路由里主动抛的业务错误。statusCode 等于 status，classifyError 直接按 status 走。
 * @param {string} message
 * @param {{ status?: number, code?: string, retryable?: boolean, hint?: string }} [options]
 */
export class AgentError extends Error {
  constructor(message, { status = 422, code = 'AGENT_ERROR', retryable = false, hint } = {}) {
    super(message)
    this.name = 'AgentError'
    this.status = status
    this.statusCode = status
    this.code = code
    this.retryable = retryable
    this.hint = hint
  }
}

/** 这个错误重试有意义吗（等价于 classifyError(err).retryable）。 */
export function isRetryable(err) {
  return classifyError(err).retryable
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 只对 shouldRetry(err) 为 true 的错误重试；第 k 次重试（k 从 0 数）前等
 * baseDelayMs * 2^k；用尽抛最后一次的错误；fn 成功直接返回其结果。
 * @template T
 * @param {() => Promise<T> | T} fn
 * @param {{ retries?: number, baseDelayMs?: number, shouldRetry?: (err: unknown) => boolean, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<T>}
 * @throws {TypeError} fn 不是函数时（以 rejected promise 形式）
 */
export async function withRetry(fn, { retries = 2, baseDelayMs = 50, shouldRetry = isRetryable, sleep = defaultSleep } = {}) {
  if (typeof fn !== 'function') throw new TypeError('withRetry: fn 必须是函数')
  const max = nonNegInt(retries, 0)
  const base = nonNegInt(baseDelayMs, 50)
  const judge = typeof shouldRetry === 'function' ? shouldRetry : isRetryable
  const pause = typeof sleep === 'function' ? sleep : defaultSleep
  let attempt = 0
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= max || !decide(judge, err)) throw err
      await pause(base * 2 ** attempt)
      attempt += 1
    }
  }
}

function nonNegInt(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}
function decide(judge, err) {
  try {
    return judge(err) === true
  } catch {
    return false
  }
}
