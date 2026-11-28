/** error-core.test.mjs —— classifyError 各分支 / toErrorPayload / AgentError / withRetry */
import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyError, toErrorPayload, AgentError, isRetryable, withRetry } from '../lib/error-core.mjs'

test('classifyError：statusCode 优先，code 缺省 HTTP_<status>', () => {
  assert.deepEqual(classifyError({ statusCode: 404 }), { status: 404, code: 'HTTP_404', retryable: false, hint: '目标不存在，请检查路径' })
  assert.deepEqual(classifyError({ statusCode: 404, code: 'ENOENT' }), { status: 404, code: 'ENOENT', retryable: false, hint: '目标不存在，请检查路径' })
  // statusCode 优先于 ENOENT 映射
  assert.equal(classifyError(Object.assign(new Error('x'), { statusCode: 500, code: 'ENOENT' })).status, 500)
  assert.equal(classifyError({ statusCode: 200 }).status, 400)
  assert.equal(classifyError({ statusCode: 999 }).status, 599)
  assert.equal(classifyError({ statusCode: '429' }).retryable, true)
})

test('classifyError：各 status 的 retryable 与 hint', () => {
  const table = [
    [400, false, '参数不合法，请检查后重试'],
    [403, false, '没有权限访问该路径或执行该操作'],
    [404, false, '目标不存在，请检查路径'],
    [409, false, '内容已被外部修改，请刷新后基于最新内容重做'],
    [413, false, '请求体过大'],
    [423, true, '文件被占用，稍后重试'],
    [429, true, '请求失败'],
    [500, false, '请求失败'],
    [503, true, '请求失败'],
    [504, true, '请求失败'],
    [418, false, '请求失败'],
  ]
  for (const [status, retryable, hint] of table) {
    const c = classifyError({ statusCode: status, message: 'ignored' })
    assert.equal(c.status, status, String(status))
    assert.equal(c.retryable, retryable, String(status))
    assert.equal(c.code, 'HTTP_' + status)
    assert.equal(c.hint, hint, String(status))
    assert.equal(classifyError({ statusCode: 408 }).retryable, true)
  }
  const long = 'x'.repeat(100)
  const c422 = classifyError({ statusCode: 422, message: long })
  assert.equal(c422.hint, '入参不合法或当前状态不允许该操作：' + 'x'.repeat(80))
  assert.equal(c422.retryable, false)
})

test('classifyError：文件系统 code', () => {
  assert.deepEqual(classifyError({ code: 'ENOENT' }), { status: 404, code: 'ENOENT', retryable: false, hint: '目标文件或目录不存在，请检查路径（勿重复提交同一请求）' })
  assert.equal(classifyError({ code: 'ENOTDIR' }).status, 404)
  assert.equal(classifyError({ code: 'ENOTDIR' }).retryable, false)
  assert.deepEqual(classifyError({ code: 'EACCES' }), { status: 403, code: 'EACCES', retryable: false, hint: '没有权限，请检查文件权限' })
  assert.equal(classifyError({ code: 'EPERM' }).code, 'EACCES')
  assert.deepEqual(classifyError({ code: 'EBUSY' }), { status: 423, code: 'EBUSY', retryable: true, hint: '文件被其他程序占用，稍后重试' })
  assert.equal(classifyError({ code: 'ENOSPC' }).status, 507)
  assert.equal(classifyError({ code: 'ENOSPC' }).retryable, false)
  assert.equal(classifyError({ code: 'EMFILE' }).status, 503)
  assert.equal(classifyError({ code: 'ENFILE' }).retryable, true)
})

test('classifyError：spawn 找不到命令 与 fs ENOENT 区分', () => {
  const spawnErr = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', errno: -4058, syscall: 'spawn git', path: 'git', spawnargs: ['status'] })
  assert.deepEqual(classifyError(spawnErr), { status: 422, code: 'COMMAND_NOT_FOUND', retryable: false, hint: '外部命令未安装（如 git），请先安装后再试' })
  assert.equal(classifyError({ code: 'ENOENT', path: 'git', syscall: 'spawn git' }).code, 'COMMAND_NOT_FOUND')
  assert.equal(classifyError({ code: 'ENOENT', spawnargs: [] }).code, 'COMMAND_NOT_FOUND')
  // fs 的 ENOENT 也带 path，但 syscall 是 open → 仍是 404
  assert.equal(classifyError({ code: 'ENOENT', syscall: 'open', path: 'C:/x/y.md' }).status, 404)
})

test('classifyError：网络与超时', () => {
  for (const code of ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ABORT_ERR']) {
    assert.deepEqual(classifyError({ code }), { status: 504, code, retryable: true, hint: '网络超时或连接中断，可重试' }, code)
  }
  assert.equal(classifyError({ name: 'TimeoutError', message: 'The operation was aborted due to timeout' }).retryable, true)
  assert.equal(classifyError(new Error('Request Timeout after 10s')).status, 504)
  assert.equal(classifyError(new Error('upstream TIMEOUT')).retryable, true)
})

test('classifyError：解析错误与兜底', () => {
  assert.deepEqual(classifyError(new SyntaxError('Unexpected token')), { status: 400, code: 'BAD_JSON', retryable: false, hint: 'JSON 格式错误' })
  const yamlErr = Object.assign(new Error('bad yaml'), { name: 'YAMLParseError' })
  assert.equal(classifyError(yamlErr).status, 422)
  assert.equal(classifyError({ code: 'YAML_PARSE_ERROR' }).hint, 'YAML 格式错误')
  const other = { status: 500, code: 'INTERNAL', retryable: false, hint: '插件内部错误' }
  assert.deepEqual(classifyError(new Error('weird')), other)
  assert.deepEqual(classifyError({ code: 'EEXIST' }), other)
  assert.deepEqual(classifyError(null), other)
  assert.deepEqual(classifyError('plain string'), other)
  assert.deepEqual(classifyError({ get code() { throw new Error('boom') } }), other)
})

test('toErrorPayload：形状、sanitize、可重试标注', () => {
  const e = Object.assign(new Error('EACCES at C:/Users/me/book/ch1.md'), { code: 'EACCES' })
  const p = toErrorPayload(e, { sanitize: (s) => s.replace(/C:\/Users\/[^ ]+/g, '<path>') })
  assert.deepEqual(p, { ok: false, error: 'EACCES at <path>', code: 'EACCES', status: 403, retryable: false, hint: '没有权限，请检查文件权限（请勿原样重试）' })
  const r = toErrorPayload({ statusCode: 503 })
  assert.equal(r.retryable, true)
  assert.ok(r.hint.endsWith('（可重试）'))
  assert.equal(r.error, '未知错误')
  assert.equal(toErrorPayload(null).error, '未知错误')
  assert.equal(toErrorPayload('boom').error, 'boom')
  assert.equal(toErrorPayload({}).error, '未知错误')
  assert.equal(toErrorPayload('').error, '未知错误')
  assert.equal(toErrorPayload(new Error('x')).code, 'INTERNAL')
  assert.deepEqual(Object.keys(p), ['ok', 'error', 'code', 'status', 'retryable', 'hint'])
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p)
})

test('AgentError：属性与分类', () => {
  const e = new AgentError('章节不存在', { status: 404, code: 'CHAPTER_MISSING', hint: '先刷新章节列表' })
  assert.ok(e instanceof Error)
  assert.equal(e.name, 'AgentError')
  assert.equal(e.statusCode, 404)
  assert.equal(e.status, 404)
  assert.equal(e.code, 'CHAPTER_MISSING')
  assert.equal(e.retryable, false)
  const d = new AgentError('bad')
  assert.equal(d.statusCode, 422)
  assert.equal(d.code, 'AGENT_ERROR')
  assert.deepEqual(classifyError(e), { status: 404, code: 'CHAPTER_MISSING', retryable: false, hint: '先刷新章节列表' })
  assert.equal(classifyError(d).hint, '入参不合法或当前状态不允许该操作：bad')
})

test('isRetryable', () => {
  assert.equal(isRetryable({ code: 'EBUSY' }), true)
  assert.equal(isRetryable({ statusCode: 429 }), true)
  assert.equal(isRetryable({ statusCode: 404 }), false)
  assert.equal(isRetryable(null), false)
})

test('withRetry：只对可重试错误重试，退避时长正确', async () => {
  const delays = []
  const sleep = async (ms) => { delays.push(ms) }
  let n = 0
  const flaky = async () => { n++; if (n < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return 'ok' }
  assert.equal(await withRetry(flaky, { retries: 3, baseDelayMs: 50, sleep }), 'ok')
  assert.equal(n, 3)
  assert.deepEqual(delays, [50, 100]) // 第 k 次重试前等 base * 2^k（k 从 0 数）

  // 不可重试：一次都不重试
  let m = 0
  await assert.rejects(withRetry(async () => { m++; throw new Error('fatal') }, { retries: 5, sleep }), /fatal/)
  assert.equal(m, 1)
  assert.deepEqual(delays, [50, 100])

  // 用尽后抛最后一次错误
  let k = 0
  await assert.rejects(withRetry(async () => { k++; throw Object.assign(new Error('attempt ' + k), { code: 'ETIMEDOUT' }) }, { retries: 2, baseDelayMs: 10, sleep }), /attempt 3/)
  assert.equal(k, 3)
  assert.deepEqual(delays.slice(2), [10, 20])

  // 默认重试次数 2
  let c = 0
  await assert.rejects(withRetry(async () => { c++; throw { statusCode: 503 } }, { sleep }), (err) => err.statusCode === 503)
  assert.equal(c, 3)

  // 成功直接返回，不 sleep
  const before = delays.length
  assert.equal(await withRetry(async () => 42, { sleep }), 42)
  assert.equal(delays.length, before)

  // 注入 shouldRetry 与 fn 抛非函数
  let q = 0
  await assert.rejects(withRetry(async () => { q++; throw new Error('custom') }, { retries: 1, shouldRetry: () => true, sleep }), /custom/)
  assert.equal(q, 2)
  await assert.rejects(withRetry(null), TypeError)
  // retries 非法 → 不重试
  let z = 0
  await assert.rejects(withRetry(async () => { z++; throw { code: 'EBUSY' } }, { retries: -1, sleep }))
  assert.equal(z, 1)
  // 默认 sleep 真的会等：baseDelayMs=1
  let y = 0
  assert.equal(await withRetry(async () => { y++; if (y === 1) throw { code: 'EBUSY' }; return 'done' }, { retries: 1, baseDelayMs: 1 }), 'done')
})
