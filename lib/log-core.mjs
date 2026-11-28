/** 【OPTIMIZE】日志 lib/log-core.mjs —— 统一分级/脱敏/摘要的日志底座，敏感信息不落日志
 *
 * 为什么：各模块原先各写各的 console.xxx——级别不可调、错误栈整段打印
 * （几十行 node_modules 帧）、请求 meta 里的 token / cookie 原样落日志。
 * 日志一旦出事要么刷屏，要么泄密，而且散落在几十处没法统一改。
 *
 * 做法：
 *   - resolveLogLevel：只认 XIAOYU_LOG_LEVEL，大小写不敏感，非法值回落 info；
 *   - redactSecrets：三类模式——GitHub 凭据、敏感键名（key=value / "key": "value" /
 *     key: value）、整行取值的 HTTP 头（Authorization / Cookie / Set-Cookie），
 *     统一替换为「前 4 字 + <redacted:类型>」，可重复调用（幂等）；
 *   - summarizeError：错误栈只留插件帧 + 第一条非插件帧，丢 node:internal 与
 *     node_modules 帧，去重并封顶；message 超长截断并标注原长；
 *   - summarizeLong：超长文本留头 60% 尾 25%，中间插一行「…（中间省略 N 字）…」；
 *   - formatLogLine / createLogger：一行一条，meta 走紧凑 JSON 且字符串值先脱敏，
 *     整行超 2000 字自动摘要；写日志的任何异常都自吞。
 *
 * 边界：
 *   - 脱敏是「尽力而为」：只覆盖已知模式，不是通用 DLP；
 *   - 脱敏规则对中文正文不动（只在出现敏感键名 + 分隔符时才命中）；
 *   - 日志器在创建时解析一次级别，运行中改环境变量不生效。
 */

import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 日志级别 → 数值；数值越大越严重。 */
export const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }

/** 一行日志的默认上限。 */
const MAX_LINE_CHARS = 2000
/** 单个值的字符数达到此长度才保留前 4 字（短值整段替换，避免露底）。 */
const KEEP_PREFIX_MIN = 8
const KEEP_PREFIX_LEN = 4
/** 取整行值的 HTTP 头键（值里天然带空格和分号，不能按「不含空白」截）。 */
const HEADER_KEYS = ['authorization', 'cookie', 'set-cookie']
/** 敏感键名（匹配时大小写不敏感；可带 GITHUB_ / x- 这类前缀）。 */
const SENSITIVE_KEYS = [
  'access_token', 'refresh_token', 'passport_csrf_token', 'sessionid',
  'api-key', 'api_key', 'apikey', 'authorization', 'password', 'passwd', 'secret',
  'cookie', 'csrf', 'session', 'sid_tt', 'token',
]
/** 凭据本身的模式：命中后保留前 4 字便于辨认。 */
const CREDENTIAL_RES = [
  { re: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, type: 'token' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, type: 'token' },
  { re: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_])/g, type: 'token' },
]
/** 凭据型值的 scheme（Bearer xxx 这类，值跨多个词，得吃到行尾）。 */
const SCHEME_RE = /^(Bearer|Basic|Token|dPOP|GHSA|mac)(\s+)([^\r\n]+)$/i

function escapeRe(s) {
  return s.replace(/[.*+?^{}()|[\]\\]/g, '\\$&')
}
function buildKeyRe(keys, lineValue) {
  // 左边界 → 可选前缀（GITHUB_ / x-）→ 引号? → 键名 → 引号? → 右边界 → 分隔符 → 值
  const quoted = String.raw`("([^"\r\n]*)"|'([^'\r\n]*)'`
  const value = lineValue
    ? quoted + String.raw`|([^\r\n]*))`
    : quoted + String.raw`|(?:(?:Bearer|Basic|Token|dPOP|GHSA|mac)\s+[^\r\n]+)|([^\s,;&}\]"\']+))`
  return new RegExp(
    String.raw`(^|[^A-Za-z0-9_$.-])((?:[A-Za-z0-9]+[-_.])*)(["\']?)(` + keys.map(escapeRe).join('|') +
      String.raw`)(["\']?)(?![A-Za-z0-9_$-])(\s*[:=]\s*)` + value,
    'gi',
  )
}
const HEADER_KEY_RE = buildKeyRe(HEADER_KEYS, true)
const PLAIN_KEY_RE = buildKeyRe(SENSITIVE_KEYS.filter((k) => !HEADER_KEYS.includes(k)), false)

/** 插件根目录（正斜杠形式），用来判断某一帧是不是插件自己的帧。 */
const PLUGIN_ROOT = (() => {
  try {
    return dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/')
  } catch {
    return ''
  }
})()

function toText(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return typeof value === 'object' ? String(value.message ?? value) : String(value)
  } catch {
    return ''
  }
}

/** 值 → 「前 4 字 + <redacted:类型>」；短值整段替换。 */
function maskValue(value, type) {
  const head = value.length >= KEEP_PREFIX_MIN ? value.slice(0, KEEP_PREFIX_LEN) : ''
  return head + '<redacted:' + type + '>'
}

/** Authorization / Cookie 这类整行值：带 scheme 则留 scheme，其余整段替换。 */
function maskHeaderValue(value, type) {
  const m = SCHEME_RE.exec(value)
  if (m) return m[1] + m[2] + '<redacted:' + type + '>'
  return '<redacted:' + type + '>'
}

/** 正则替换回调的公共部分：还原键名与分隔符，只换值。 */
function keyReplacer(lineValue) {
  return (m, left, prefix, q1, key, q2, sep, whole, dq, sq, schemeOrRest, bare) => {
    const type = key.toLowerCase()
    if (dq !== undefined || sq !== undefined) {
      const quote = dq !== undefined ? '"' : "'"
      const value = dq !== undefined ? dq : sq
      if (value === '') return m
      return left + prefix + q1 + key + q2 + sep + quote + maskValue(value, type) + quote
    }
    const value = schemeOrRest !== undefined ? schemeOrRest : (bare ?? '')
    if (value === '') return m
    if (lineValue) {
      // 行尾的 } ] " , 是容器收口，不属于值
      const trimmed = value.replace(/[\s}\])"',]*$/, '')
      const tail = value.slice(trimmed.length)
      return left + prefix + q1 + key + q2 + sep + maskHeaderValue(trimmed, type) + tail
    }
    const sm = SCHEME_RE.exec(value)
    const masked = sm
      ? sm[1] + sm[2] + maskValue(sm[3], type)
      : maskValue(value, type)
    return left + prefix + q1 + key + q2 + sep + masked
  }
}

/**
 * 脱敏：GitHub 凭据、敏感键名的值、Authorization / Cookie 整行值。
 * 非字符串输入先转字符串（null/undefined → 空串），不抛错；幂等。
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  const input = toText(text)
  let out = input
  for (const { re, type } of CREDENTIAL_RES) {
    out = out.replace(re, (m) => m.slice(0, 4) + '<redacted:' + type + '>')
  }
  out = out.replace(HEADER_KEY_RE, keyReplacer(true))
  out = out.replace(PLAIN_KEY_RE, keyReplacer(false))
  return out
}

/**
 * 读 XIAOYU_LOG_LEVEL（大小写不敏感）；没设或非法值回落 'info'。
 * 额外认 'warning' 别名与数值字符串（如 '30' → 'warn'）。
 * @param {Record<string, string>} [env]
 * @returns {keyof typeof LOG_LEVELS}
 */
export function resolveLogLevel(env = process.env) {
  let raw
  try {
    raw = env && typeof env === 'object' ? env.XIAOYU_LOG_LEVEL : undefined
  } catch {
    raw = undefined
  }
  const name = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (Object.prototype.hasOwnProperty.call(LOG_LEVELS, name)) return name
  if (name === 'warning') return 'warn'
  const entry = Object.entries(LOG_LEVELS).find(([, v]) => String(v) === name)
  return entry ? entry[0] : 'info'
}

/** 这一帧是不是 Node 内部 / 第三方依赖的帧（要丢）。 */
function isNoiseFrame(line) {
  return /node:internal[\\/]/.test(line) || /\((?:node:)?internal\//.test(line) || /node_modules\//.test(line)
}
function isPluginFrame(line) {
  if (PLUGIN_ROOT === '') return false
  let norm = line.replace(/\\/g, '/')
  try {
    norm = decodeURIComponent(norm)
  } catch {
    // 路径里的 % 不是合法转义：按原样比较
  }
  return norm.includes(PLUGIN_ROOT)
}

/** 把正整数参数收敛成安全值（NaN / 负数 / 非数字 → 0）。 */
function nonNegInt(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

/**
 * 把错误压成 { name, message, stack }：message 截断到 maxMessageChars 并标注原长；
 * stack 丢 node:internal / node_modules 帧，留插件帧 + 第一条非插件帧，去重，
 * 总行数（含首行「Error: xxx」）不超过 maxStackLines。
 * @param {unknown} err
 * @param {{ maxStackLines?: number, maxMessageChars?: number }} [options]
 * @returns {{ name: string, message: string, stack: string }}
 */
export function summarizeError(err, { maxStackLines = 8, maxMessageChars = 300 } = {}) {
  if (err === null || err === undefined) {
    return { name: 'Error', message: String(err), stack: '' }
  }
  const maxLines = nonNegInt(maxStackLines, 0)
  const maxChars = nonNegInt(maxMessageChars, 0)
  const rawName = (typeof err.name === 'string' && err.name) || 'Error'
  const rawMessage = toText(err)
  const message = rawMessage.length > maxChars
    ? rawMessage.slice(0, maxChars) + '…(共 ' + rawMessage.length + ' 字)'
    : rawMessage
  const stack = typeof err.stack === 'string' ? err.stack : ''
  if (stack === '' || maxLines === 0) return { name: rawName, message, stack: '' }
  const lines = stack.split(/\r?\n/)
  const header = lines[0]
  const frames = []
  const seen = new Set()
  let keptExternal = false
  for (const raw of lines.slice(1)) {
    const line = raw.trimEnd()
    if (!/^\s*at\b/.test(line)) continue // message 里的换行：不算帧
    if (isNoiseFrame(line)) continue
    if (!isPluginFrame(line)) {
      if (keptExternal) continue
      keptExternal = true
    }
    if (seen.has(line)) continue
    seen.add(line)
    frames.push(line)
  }
  const budget = maxLines - 1
  const out = [header]
  if (frames.length > budget) {
    const kept = frames.slice(0, Math.max(0, budget - 1))
    out.push(...kept, '    … 另有 ' + (frames.length - kept.length) + ' 帧省略')
  } else {
    out.push(...frames)
  }
  return { name: rawName, message, stack: out.join('\n') }
}

/**
 * 超过 maxChars 时保留头部 60% 与尾部 25%，中间插一行「…（中间省略 N 字）…」；
 * 结果总长（含省略行）不超过 maxChars。maxChars < 50 时只留前 maxChars 字 + '…'。
 * @param {string} text
 * @param {number} [maxChars=2000]
 * @returns {string}
 */
export function summarizeLong(text, maxChars = 2000) {
  const input = toText(text)
  const max = Number.isFinite(maxChars) ? Math.floor(maxChars) : 2000
  if (input.length <= max) return input
  if (max < 50) return input.slice(0, max) + '…'
  let head = Math.floor(max * 0.6)
  let tail = Math.floor(max * 0.25)
  let marker = ''
  for (let i = 0; i < 4; i++) {
    marker = '\n…（中间省略 ' + (input.length - head - tail) + ' 字）…\n'
    const overflow = head + tail + marker.length - max
    if (overflow <= 0) break
    const scale = Math.max(0, max - marker.length) / (head + tail)
    head = Math.floor(head * scale)
    tail = Math.floor(tail * scale)
  }
  return input.slice(0, head) + marker + input.slice(input.length - tail)
}

/** 把任意值转成可进 JSON 的东西（字符串值先脱敏，循环引用标出来）。 */
function toJsonSafe(value) {
  const seen = new WeakSet()
  return JSON.stringify(value, function (key, val) {
    if (typeof val === 'string') return redactSecrets(val)
    if (typeof val === 'bigint') return val.toString()
    if (typeof val === 'object' && val !== null) {
      if (seen.has(val)) return '[Circular]'
      seen.add(val)
    }
    if (typeof val === 'object' && val !== null && typeof val.stack === 'string' && typeof val.message === 'string') {
      return summarizeError(val)
    }
    return val
  })
}

/**
 * 组一行日志：'[scope] message'，meta 是对象时追加 ' {compact JSON}'（字符串值先脱敏）；
 * message 是 Error 时用 summarizeError 展开；整行超过 2000 字用 summarizeLong。
 * level 目前只作保留参数，不进文本。
 * @param {string} level
 * @param {string} scope
 * @param {string|Error|unknown} message
 * @param {Record<string, unknown>} [meta]
 * @returns {string}
 */
export function formatLogLine(level, scope, message, meta) {
  const tag = typeof scope === 'string' && scope !== '' ? scope : 'xiaoyu-novel'
  let msg = ''
  let extra = meta
  if (message instanceof Error || (typeof message === 'object' && message !== null && typeof message.stack === 'string' && typeof message.message === 'string')) {
    const s = summarizeError(message)
    msg = s.name + ': ' + s.message + (s.stack ? '\n' + s.stack : '')
  } else if (typeof message === 'object' && message !== null) {
    extra = meta === undefined ? message : meta
  } else {
    msg = toText(message)
  }
  msg = redactSecrets(msg)
  let line = '[' + tag + ']' + (msg ? ' ' + msg : '')
  if (extra !== undefined && extra !== null) {
    try {
      const json = typeof extra === 'object' ? toJsonSafe(extra) : redactSecrets(toText(extra))
      // 成品的 JSON 再整体过一遍：这样 { token: 'xxx' } 这种「键名敏感、值是裸串」的也盖住
      if (json) line += ' ' + (typeof json === 'string' ? redactSecrets(json) : json)
    } catch {
      line += ' ' + redactSecrets(toText(extra))
    }
  }
  return summarizeLong(line, MAX_LINE_CHARS)
}

/** 每个级别在 base 上找不到方法时的回落链（最后一环一定是 console）。 */
const FALLBACK_CHAIN = {
  debug: ['debug', 'info', 'log', '@debug', '@log'],
  info: ['info', 'log', '@info', '@log'],
  warn: ['warn', 'error', 'log', '@warn', '@error'],
  error: ['error', 'warn', '@error', '@log'],
}

/** 找出 base 上能用的写方法；都没有就回落到 console 同级别（再不行 console.log）。 */
function resolveWriter(base, level) {
  const target = base !== null && typeof base === 'object' ? base : console
  for (const name of FALLBACK_CHAIN[level]) {
    if (name.startsWith('@')) {
      const fn = console[name.slice(1)]
      if (typeof fn === 'function') return fn.bind(console)
      continue
    }
    if (typeof target[name] === 'function') return target[name].bind(target)
  }
  return console.log.bind(console)
}

/**
 * 建日志器。base 可以是 cordis 的 ctx.logger 或 console；返回 { debug, info, warn, error }，
 * 签名 (message, meta?)。低于阈值的级别直接丢弃；写入前脱敏；写入异常自吞。
 * @param {{ debug?: Function, info?: Function, warn?: Function, error?: Function, log?: Function }} [base=console]
 * @param {string} [scope='xiaoyu-novel']
 * @param {{ env?: Record<string, string>, level?: string }} [options]
 * @returns {{ debug: (message: unknown, meta?: unknown) => void, info: ..., warn: ..., error: ... }}
 */
export function createLogger(base = console, scope = 'xiaoyu-novel', options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const tag = typeof scope === 'string' && scope !== '' ? scope : 'xiaoyu-novel'
  const threshold = LOG_LEVELS[opts.level && typeof opts.level === 'string' ? resolveLogLevel({ XIAOYU_LOG_LEVEL: opts.level }) : resolveLogLevel(opts.env)]
  const logger = {}
  for (const level of Object.keys(LOG_LEVELS)) {
    logger[level] = (message, meta) => {
      if (LOG_LEVELS[level] < threshold) return
      try {
        const write = resolveWriter(base, level)
        write(formatLogLine(level, tag, message, meta))
      } catch {
        // 日志写不出去（base 抛错 / 被替换）绝不能拖垮主流程
      }
    }
  }
  return logger
}
