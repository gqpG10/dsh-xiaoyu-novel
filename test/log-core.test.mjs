/** log-core.test.mjs —— 脱敏 / 级别过滤 / 错误摘要 / 行格式 / 日志器回落 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LOG_LEVELS, resolveLogLevel, redactSecrets, summarizeError, summarizeLong,
  formatLogLine, createLogger,
} from '../lib/log-core.mjs'

const GHP = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4' // 28 位，满足 {16,}
const GHSA = 'github_pat_' + 'a1B2c3D4e5F6g7H8i9J0k1L2'
const HEX64 = 'a3f1c9d2e4b6a8c0d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2b4c6d8e0f2a4b6c8'

test('LOG_LEVELS 数值与顺序', () => {
  assert.deepEqual(LOG_LEVELS, { debug: 10, info: 20, warn: 30, error: 40 })
})

test('resolveLogLevel：大小写不敏感、非法回落 info', () => {
  assert.equal(resolveLogLevel({ XIAOYU_LOG_LEVEL: 'WARN' }), 'warn')
  assert.equal(resolveLogLevel({ XIAOYU_LOG_LEVEL: ' Error ' }), 'error')
  assert.equal(resolveLogLevel({ XIAOYU_LOG_LEVEL: 'debug' }), 'debug')
  assert.equal(resolveLogLevel({ XIAOYU_LOG_LEVEL: 'nonsense' }), 'info')
  assert.equal(resolveLogLevel({}), 'info')
  assert.equal(resolveLogLevel(null), 'info')
  assert.equal(resolveLogLevel(undefined), process.env.XIAOYU_LOG_LEVEL && /^(debug|info|warn|error)$/i.test(process.env.XIAOYU_LOG_LEVEL) ? process.env.XIAOYU_LOG_LEVEL.toLowerCase() : 'info')
})

test('redactSecrets：GitHub 凭据保留前 4 字', () => {
  assert.equal(redactSecrets('token is ' + GHP + ' ok'), 'token is ghp_<redacted:token> ok')
  assert.equal(redactSecrets(GHSA), 'gith<redacted:token>')
  assert.equal(redactSecrets('x' + GHP), 'x' + GHP) // \b 不满足：不是独立凭据
  assert.equal(redactSecrets('ghp_short'), 'ghp_short') // 长度不够不算
  assert.ok(!redactSecrets('leak ' + GHP).includes(GHP))
})

test('redactSecrets：敏感键名三种写法', () => {
  assert.equal(redactSecrets('token=abcdefghijklmnop'), 'token=abcd<redacted:token>')
  assert.equal(redactSecrets('"refresh_token": "abcdefghijklmnopqrstuvwxyz"'), '"refresh_token": "abcd<redacted:token>"'.replace('token>', 'refresh_token>'))
  assert.equal(redactSecrets('password: hunter2hunter2'), 'password: hunt<redacted:password>')
  assert.equal(redactSecrets("Cookie: a=1; b=2"), "Cookie: <redacted:cookie>")
  assert.equal(redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'), 'Authorization: Bearer <redacted:authorization>')
  assert.equal(redactSecrets('Set-Cookie: sid=abcdefghijklmnop; Path=/; HttpOnly'), 'Set-Cookie: <redacted:cookie>')
  assert.equal(redactSecrets('GITHUB_TOKEN=ghp_notmatchingprefix12345'), 'GITHUB_TOKEN=ghp_<redacted:token>')
  assert.equal(redactSecrets('api-key: 0123456789abcdef'), 'api-key: 0123<redacted:api-key>')
  assert.equal(redactSecrets('sid_tt=0123456789abcdef;'), 'sid_tt=0123<redacted:sid_tt>;')
})

test('redactSecrets：不误伤', () => {
  assert.equal(redactSecrets('sha256=' + HEX64), 'sha256=' + HEX64)
  assert.equal(redactSecrets('file_hash: ' + HEX64), 'file_hash: ' + HEX64)
  assert.equal(redactSecrets('tokenizer=abcdefghijklmnop'), 'tokenizer=abcdefghijklmnop')
  assert.equal(redactSecrets('tokens: 1200'), 'tokens: 1200')
  assert.equal(redactSecrets('第三章 大纲 token_count: 500，伏笔 12 处'), '第三章 大纲 token_count: 500，伏笔 12 处')
  assert.equal(redactSecrets('这是一段中文正文，没有任何键值对。'), '这是一段中文正文，没有任何键值对。')
  assert.equal(redactSecrets(''), '')
})

test('redactSecrets：幂等且不抛错', () => {
  const once = redactSecrets('Authorization: Bearer abc.def.ghi\napi_key=sk-live-abcdefghijklmnop')
  assert.equal(redactSecrets(once), once)
  assert.equal(redactSecrets(null), '')
  assert.equal(redactSecrets(undefined), '')
  assert.equal(redactSecrets(12345), '12345')
  assert.equal(redactSecrets({ message: 'token=abcdefghijklmnop' }), 'token=abcd<redacted:token>')
})

test('summarizeError：帧裁剪、去重、封顶', () => {
  const here = fileURLToPath(import.meta.url).replace(/\\/g, '/')
  const pluginDir = dirname(dirname(here))
  const inPlugin = (f) => '    at fn (file://' + pluginDir + '/lib/' + f + ':10:5)'
  const stack = [
    'TypeError: boom',
    '    at Object.readFileSync (node:internal/fs/readline:123:4)',
    '    at x (C:/proj/node_modules/yaml/dist/index.js:1:1)',
    inPlugin('a.mjs'),
    inPlugin('a.mjs'), // 重复
    inPlugin('b.mjs'),
    '    at userLand (C:/elsewhere/user.mjs:2:2)',
    '    at later (C:/elsewhere/other.mjs:3:3)',
    '    at async C:/elsewhere/again.mjs:4:4',
  ].join('\n')
  const s = summarizeError({ name: 'TypeError', message: 'boom', stack })
  assert.equal(s.name, 'TypeError')
  assert.equal(s.message, 'boom')
  assert.equal(s.stack, [
    'TypeError: boom',
    inPlugin('a.mjs'),
    inPlugin('b.mjs'),
    '    at userLand (C:/elsewhere/user.mjs:2:2)',
  ].join('\n'))
})

test('summarizeError：maxStackLines 封顶并提示省略', () => {
  const here = fileURLToPath(import.meta.url).replace(/\\/g, '/')
  const frames = Array.from({ length: 20 }, (_, i) => '    at f' + i + ' (' + dirname(dirname(here)) + '/lib/x.mjs:' + i + ':1)')
  const s = summarizeError({ name: 'Error', message: 'm', stack: ['Error: m', ...frames].join('\n') }, { maxStackLines: 5 })
  const lines = s.stack.split('\n')
  assert.equal(lines.length, 5)
  assert.equal(lines[0], 'Error: m')
  assert.match(lines[4], /另有 \d+ 帧省略/)
  assert.equal(summarizeError(new Error('x'), { maxStackLines: 0 }).stack, '')
})

test('summarizeError：message 截断与空值', () => {
  const long = '字'.repeat(400)
  const s = summarizeError(new RangeError(long), { maxMessageChars: 300 })
  assert.equal(s.name, 'RangeError')
  assert.equal(s.message, '字'.repeat(300) + '…(共 400 字)')
  assert.deepEqual(summarizeError(null), { name: 'Error', message: 'null', stack: '' })
  assert.deepEqual(summarizeError(undefined), { name: 'Error', message: 'undefined', stack: '' })
  assert.deepEqual(summarizeError('oops'), { name: 'Error', message: 'oops', stack: '' })
  assert.equal(summarizeError({ name: 'E', message: 'm', stack: 'not-a-stack' }).stack, 'not-a-stack')
})

test('summarizeLong：短的原样、长的头尾保留', () => {
  assert.equal(summarizeLong('short'), 'short')
  assert.equal(summarizeLong('x'.repeat(2000)), 'x'.repeat(2000))
  const text = Array.from({ length: 4000 }, (_, i) => (i % 10).toString()).join('')
  const out = summarizeLong(text, 1000)
  assert.ok(out.length <= 1000, '总长不超过 maxChars')
  assert.match(out, /…（中间省略 (\d+) 字）…/)
  const n = Number(out.match(/…（中间省略 (\d+) 字）…/)[1])
  assert.equal(n, 4000 - 600 - 250) // 头 60% 尾 25%
  assert.ok(out.startsWith(text.slice(0, 600)))
  assert.ok(out.endsWith(text.slice(-250)))
  assert.equal(summarizeLong(null), '')
  assert.equal(summarizeLong('abc', NaN), 'abc')
})

test('formatLogLine：基本形状、meta 脱敏、截断', () => {
  assert.equal(formatLogLine('info', 'git', 'pushed'), '[git] pushed')
  assert.equal(formatLogLine('info', undefined, 'hello'), '[xiaoyu-novel] hello')
  const line = formatLogLine('warn', 'http', 'request', { token: 'abcdefghijklmnopqrstuvwxyz', url: '/x?api_key=0123456789abcdef', n: 3 })
  assert.equal(line, '[http] request {"token":"abcd<redacted:token>","url":"/x?api_key=0123<redacted:api_key>","n":3}')
  const err = Object.assign(new Error('token=abcdefghijklmnop'), { stack: 'Error: token=abcdefghijklmnop\n    at x (node:internal/x:1:1)' })
  const eline = formatLogLine('error', 'scope', err)
  assert.ok(eline.startsWith('[scope] Error: token=abcd<redacted:token>'))
  assert.ok(!eline.includes('abcdefghijklmnop'))
  const big = formatLogLine('info', 's', 'x'.repeat(5000))
  assert.ok(big.length <= 2000)
  assert.match(big, /中间省略/)
  const circ = {}; circ.self = circ
  assert.equal(formatLogLine('info', 's', 'm', circ), '[s] m {"self":"[Circular]"}')
  assert.equal(formatLogLine('info', 's', { a: 1 }), '[s] {"a":1}')
})

test('createLogger：级别过滤、脱敏、Error 展开', () => {
  const calls = []
  const base = { debug: (m) => calls.push(['debug', m]), info: (m) => calls.push(['info', m]), warn: (m) => calls.push(['warn', m]), error: (m) => calls.push(['error', m]) }
  const log = createLogger(base, 'scope', { env: { XIAOYU_LOG_LEVEL: 'warn' } })
  assert.deepEqual(Object.keys(log).sort(), ['debug', 'error', 'info', 'warn'])
  log.debug('d')
  log.info('i')
  log.warn('w token=abcdefghijklmnop')
  log.error(new Error('boom'))
  assert.equal(calls.length, 2)
  assert.equal(calls[0][0], 'warn')
  assert.equal(calls[0][1], '[scope] w token=abcd<redacted:token>')
  assert.equal(calls[1][0], 'error')
  assert.ok(calls[1][1].startsWith('[scope] Error: boom'))
  const quiet = createLogger(base, 'scope', { env: { XIAOYU_LOG_LEVEL: 'error' } })
  quiet.error('e')
  assert.equal(calls[2][1], '[scope] e')
})

test('createLogger：base 缺方法时回落，写入异常自吞', () => {
  const seen = []
  const realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
  console.log = (...a) => seen.push(['log', ...a])
  console.info = (...a) => seen.push(['info', ...a])
  console.warn = (...a) => seen.push(['warn', ...a])
  console.error = (...a) => seen.push(['error', ...a])
  try {
    const onlyWarn = { warn: (m) => seen.push(['base.warn', m]) }
    const a = createLogger(onlyWarn, 't', { env: { XIAOYU_LOG_LEVEL: 'debug' } })
    a.error('x') // error→warn
    a.info('y') // 无 info/log → console.info
    a.debug('z') // 无 debug/info/log → console.debug(真 console，这里未替换，忽略)
    assert.deepEqual(seen[0], ['base.warn', '[t] x'])
    assert.deepEqual(seen[1], ['info', '[t] y'])
    const broken = { info() { throw new Error('sink broke') }, warn: 'not-a-function', error: undefined }
    const b = createLogger(broken, 't2', { env: { XIAOYU_LOG_LEVEL: 'info' } })
    assert.doesNotThrow(() => b.info('q'))
    assert.doesNotThrow(() => b.warn('w'))
    assert.doesNotThrow(() => b.error('e'))
    assert.deepEqual(seen[2], ['warn', '[t2] w'])
    assert.deepEqual(seen[3], ['error', '[t2] e'])
    const c = createLogger(null, 't3', { env: { XIAOYU_LOG_LEVEL: 'info' } })
    assert.doesNotThrow(() => c.info('via console'))
    assert.equal(seen[4][0], 'info')
  } finally {
    Object.assign(console, realConsole)
  }
})

test('createLogger：默认参数不抛错', () => {
  assert.doesNotThrow(() => createLogger())
  const l = createLogger(console, '', {})
  assert.equal(typeof l.info, 'function')
})
