import test from 'node:test'
import assert from 'node:assert/strict'
import { SchemaError, validate, assertValid, okPayload, failPayload, checkResponseShape, describeSchema } from '../lib/schema-core.mjs'

// ── validate：类型 ──────────────────────────────────────────────────────

test('validate：基本类型，数字型字符串不自动转类型', () => {
  assert.deepEqual(validate({ type: 'string' }, 'x'), { ok: true, errors: [] })
  assert.deepEqual(validate({ type: 'number' }, 1.5), { ok: true, errors: [] })
  assert.equal(validate({ type: 'number' }, '1').ok, false)
  assert.equal(validate({ type: 'number' }, NaN).ok, false)
  assert.equal(validate({ type: 'boolean' }, true).ok, true)
  assert.equal(validate({ type: 'boolean' }, 'true').ok, false)
  assert.equal(validate({ type: 'object' }, { a: 1 }).ok, true)
  assert.equal(validate({ type: 'object' }, [1]).ok, false)
  assert.equal(validate({ type: 'object' }, null).ok, true)
  assert.equal(validate({ type: 'array' }, [1]).ok, true)
  assert.equal(validate({ type: 'array' }, { length: 1 }).ok, false)
  assert.equal(validate({ type: 'null' }, null).ok, true)
  assert.equal(validate({ type: 'null' }, 0).ok, false)
  assert.equal(validate({ type: 'any' }, { whatever: 1 }).ok, true)
  assert.equal(validate('string', 'ok').ok, true)
  assert.equal(validate('number', 'no').ok, false)
})

test('validate：错误形状与路径', () => {
  const r = validate({ type: 'string' }, 42)
  assert.deepEqual(r, { ok: false, errors: [{ path: '$', message: '类型应为 string，实际为 number' }] })
  const r2 = validate({ type: 'string' }, null, { path: '$' })
  assert.equal(r2.ok, true)
  const r3 = validate({ type: 'string', optional: false }, null)
  assert.equal(r3.ok, false)
  assert.equal(r3.errors[0].message, '类型应为 string，实际为 null')
  const r4 = validate({ type: ['string'] }, [])
  assert.equal(r4.errors[0].message, '类型应为 string，实际为 array')
})

test('validate：联合类型', () => {
  const s = { type: ['string', 'null'] }
  assert.equal(validate(s, 'a').ok, true)
  assert.equal(validate(s, null).ok, true)
  assert.equal(validate(s, 1).ok, false)
  assert.equal(validate({ type: ['string', 'number'] }, 3).ok, true)
})

test('validate：enum / pattern', () => {
  const s = { type: 'string', enum: ['a', 'b'] }
  assert.equal(validate(s, 'a').ok, true)
  assert.equal(validate(s, 'c').ok, false)
  assert.equal(validate(s, 'c').errors[0].message, '不在枚举范围内')
  const p = { type: 'string', pattern: /^\d{3}$/ }
  assert.equal(validate(p, '123').ok, true)
  assert.equal(validate(p, '12').ok, false)
  assert.equal(validate(p, 123).ok, false, 'pattern 仅对 string 生效，但类型先报错')
  assert.equal(validate({ pattern: /^\d+$/ }, 123).ok, true, '没声明 type 时非字符串不做 pattern 检查')
  // 带 g 标志的正则重复调用不串状态
  const g = { pattern: /\d/g }
  assert.equal(validate(g, 'a1').ok, true)
  assert.equal(validate(g, 'a1').ok, true)
  assert.equal(validate(g, 'aa').ok, false)
})

test('validate：min / max / minLength / maxLength', () => {
  const s = { type: 'number', min: 1, max: 10 }
  assert.equal(validate(s, 1).ok, true)
  assert.equal(validate(s, 10).ok, true)
  assert.equal(validate(s, 0.99).ok, false)
  assert.equal(validate(s, 10.01).ok, false)
  const sl = { type: 'string', minLength: 2, maxLength: 4 }
  assert.equal(validate(sl, 'ab').ok, true)
  assert.equal(validate(sl, 'abcd').ok, true)
  assert.equal(validate(sl, 'a').ok, false)
  assert.equal(validate(sl, 'abcde').ok, false)
  assert.equal(validate(sl, 'abcde').errors[0].message, '长度不能超过 4')
  const al = { type: 'array', minLength: 1, maxLength: 2 }
  assert.equal(validate(al, ['x']).ok, true)
  assert.equal(validate(al, []).ok, false)
  assert.equal(validate(al, [1, 2, 3]).ok, false)
})

test('validate：array items / minItems / maxItems', () => {
  const s = { type: 'array', items: { type: 'number', min: 0 }, minItems: 1, maxItems: 2 }
  assert.equal(validate(s, [1, 2]).ok, true)
  assert.equal(validate(s, []).ok, false)
  assert.equal(validate(s, [1, 2, 3]).ok, false)
  const r = validate(s, [-1, 'x'])
  assert.deepEqual(r.errors, [
    { path: '$[0]', message: '不能小于 0' },
    { path: '$[1]', message: '类型应为 number，实际为 string' },
  ])
})

test('validate：object properties / required / maxKeys', () => {
  const s = {
    type: 'object',
    properties: { name: { type: 'string' }, age: { type: 'number' }, tags: { type: 'array', items: { type: 'string' } } },
    required: ['name'],
    maxKeys: 5,
  }
  assert.equal(validate(s, { name: 'a', age: 1, extra: true }).ok, true)
  const r = validate(s, { age: 'x', tags: ['a', 1], z: 1, y: 1, w: 1, v: 1 })
  assert.deepEqual(r.errors, [
    { path: '$.name', message: '缺少必填字段' },
    { path: '$.age', message: '类型应为 number，实际为 string' },
    { path: '$.tags[1]', message: '类型应为 string，实际为 number' },
    { path: '$', message: '键数量不能超过 5' },
  ])
  assert.equal(validate(s, { name: 'a', age: undefined }).ok, true)
})

test('validate：嵌套 + 自定义 path', () => {
  const s = {
    type: 'object',
    properties: { a: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } },
  }
  const r = validate(s, { a: {} }, { path: 'root' })
  assert.deepEqual(r.errors, [{ path: 'root.a.b', message: '缺少必填字段' }])
  const r2 = validate(s, { a: { b: 1 } }, { path: 'root' })
  assert.deepEqual(r2.errors, [{ path: 'root.a.b', message: '类型应为 string，实际为 number' }])
})

test('validate：optional / undefined / null 规则', () => {
  const s = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string', optional: false }, c: { type: ['string', 'null'] } }, required: ['c'] }
  assert.equal(validate(s, {}).errors.length, 2, '缺 required 的 c，缺 optional:false 的 b')
  assert.deepEqual(validate(s, {}).errors, [
    { path: '$.c', message: '缺少必填字段' },
    { path: '$.b', message: '缺少必填字段' },
  ])
  assert.equal(validate(s, { a: undefined, b: 'x', c: null }).ok, true)
  assert.equal(validate(s, { b: 'x', c: null }).ok, true)
  assert.equal(validate(s, { a: null, b: 'x', c: null }).ok, true, '非必填的 a 为 null 通过')
  const r = validate({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }, { a: null })
  assert.equal(r.ok, false, 'required 字段为 null 且 type 不含 null → 报错')
  assert.equal(validate({ type: 'string' }, undefined).ok, true)
  assert.deepEqual(validate({ type: 'string', optional: false }, undefined, { path: '$.x' }).errors, [{ path: '$.x', message: '缺少必填字段' }])
})

test('validate：自定义 validate 函数', () => {
  const s = { type: 'string', validate: (v) => v.length % 2 === 0 }
  assert.equal(validate(s, 'ab').ok, true)
  assert.equal(validate(s, 'a').errors[0].message, '自定义校验未通过')
  const s2 = { validate: (v) => (v > 0 ? true : '必须是正数') }
  assert.equal(validate(s2, 1).ok, true)
  assert.equal(validate(s2, -1).errors[0].message, '必须是正数')
  const s3 = { validate: () => { throw new Error('内部炸了') } }
  assert.equal(validate(s3, 1).errors[0].message, '内部炸了')
  const s4 = { validate: () => '' }
  assert.equal(validate(s4, 1).ok, true)
})

test('validate：description / example 等说明键被忽略；非法 schema 视为 any', () => {
  assert.equal(validate({ type: 'string', description: '名字', example: 'x', title: 't' }, 'y').ok, true)
  assert.deepEqual(validate(null, 1), { ok: true, errors: [] })
  assert.deepEqual(validate(undefined, undefined), { ok: true, errors: [] })
  assert.deepEqual(validate(42, { a: 1 }), { ok: true, errors: [] })
  assert.deepEqual(validate({}, undefined), { ok: true, errors: [] })
  // 多个错误一起返回
  const r = validate({ type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } }, required: ['a', 'b'] }, { a: 1 })
  assert.equal(r.errors.length, 2)
  assert.equal(r.ok, false)
})

// ── SchemaError / assertValid ───────────────────────────────────────────

test('SchemaError：属性与消息格式', () => {
  const errs = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((m) => ({ path: '$.' + m, message: 'msg' + m }))
  const err = new SchemaError(errs)
  assert.equal(err instanceof Error, true)
  assert.equal(err.name, 'SchemaError')
  assert.equal(err.code, 'SCHEMA_INVALID')
  assert.equal(err.statusCode, 422)
  assert.equal(err.errors.length, 7)
  assert.equal(err.message, 'schema 校验失败：$.a: msga; $.b: msgb; $.c: msgc; $.d: msgd; $.e: msge; 等共 7 处')
  const one = new SchemaError([{ path: '$.name', message: '缺少必填字段' }])
  assert.equal(one.message, 'schema 校验失败：$.name: 缺少必填字段')
  assert.deepEqual(new SchemaError('坏了').errors, [{ path: '$', message: '坏了' }])
  assert.equal(new SchemaError().message, 'schema 校验失败：未知错误')
})

test('assertValid：通过返回，不通过抛 SchemaError', () => {
  assert.deepEqual(assertValid({ type: 'string' }, 'x'), { ok: true, errors: [] })
  const s = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }
  assert.throws(() => assertValid(s, { n: '1' }), (e) => e instanceof SchemaError && e.code === 'SCHEMA_INVALID' && e.message === 'schema 校验失败：$.n: 类型应为 number，实际为 string')
  assert.throws(() => assertValid(s, {}), (e) => e.statusCode === 422 && e.errors[0].path === '$.n')
})

// ── payload 工具 ────────────────────────────────────────────────────────

test('okPayload：归一成功载荷', () => {
  assert.deepEqual(okPayload(), { ok: true })
  assert.deepEqual(okPayload(undefined), { ok: true })
  assert.deepEqual(okPayload(null), { ok: true })
  assert.deepEqual(okPayload({ data: 1, ok: true }), { ok: true, data: 1 })
  assert.deepEqual(okPayload({ ok: undefined, x: 1 }), { ok: true, x: 1 })
  assert.deepEqual(okPayload({ ok: 'yes' }), { ok: true })
  assert.throws(() => okPayload({ ok: false }), SchemaError)
  assert.throws(() => okPayload({ ok: false }), /ok 为 false 的结果不能作为成功载荷/)
  assert.throws(() => okPayload('text'), SchemaError)
  assert.throws(() => okPayload([1]), SchemaError)
})

test('failPayload：归一失败载荷', () => {
  assert.deepEqual(failPayload(new Error('boom')), { ok: false, error: 'boom' })
  assert.deepEqual(failPayload('字面量'), { ok: false, error: '字面量' })
  assert.deepEqual(failPayload({ code: 'E_NOT_FOUND' }), { ok: false, error: 'E_NOT_FOUND' })
  assert.deepEqual(failPayload({ code: 'E', message: '有消息' }), { ok: false, error: '有消息' })
  assert.deepEqual(failPayload(null), { ok: false, error: '未知错误' })
  assert.deepEqual(failPayload(undefined), { ok: false, error: '未知错误' })
  assert.deepEqual(failPayload(''), { ok: false, error: '未知错误' })
  assert.deepEqual(failPayload(0), { ok: false, error: '0' })
  assert.deepEqual(failPayload(new Error('x'), { stage: 'write', ok: true }), { ok: false, error: 'x', stage: 'write' })
  assert.deepEqual(failPayload('x', null), { ok: false, error: 'x' })
  assert.deepEqual(failPayload('x', 'extra'), { ok: false, error: 'x' })
})

test('checkResponseShape：三种情况', () => {
  assert.deepEqual(checkResponseShape({ ok: true, data: 1 }), { ok: true, issues: [] })
  assert.deepEqual(checkResponseShape({ ok: true, error: '' }), { ok: true, issues: [] })
  assert.deepEqual(checkResponseShape({ ok: true, error: undefined }), { ok: true, issues: [] })
  assert.deepEqual(checkResponseShape({ ok: false, error: '出错了' }), { ok: true, issues: [] })
  assert.deepEqual(checkResponseShape({ ok: false }), { ok: false, issues: ['ok 为 false 时必须提供非空字符串 error'] })
  assert.deepEqual(checkResponseShape({ ok: false, error: '  ' }), { ok: false, issues: ['ok 为 false 时必须提供非空字符串 error'] })
  assert.deepEqual(checkResponseShape({ ok: false, error: 1 }), { ok: false, issues: ['ok 为 false 时必须提供非空字符串 error'] })
  assert.deepEqual(checkResponseShape({ ok: true, error: '不该有' }), { ok: false, issues: ['ok 为 true 时不应带有 error'] })
  assert.deepEqual(checkResponseShape({ data: 1 }), { ok: false, issues: ['ok 字段必须为布尔值'] })
  assert.deepEqual(checkResponseShape(null), { ok: false, issues: ['响应必须是对象'] })
  assert.deepEqual(checkResponseShape('ok'), { ok: false, issues: ['响应必须是对象'] })
  assert.deepEqual(checkResponseShape([true]), { ok: false, issues: ['响应必须是对象'] })
})

// ── describeSchema ─────────────────────────────────────────────────────

test('describeSchema：说明 / 必填 / 字段 / 递归占位示例', () => {
  const s = {
    type: 'object',
    description: '新建角色',
    required: ['name'],
    properties: {
      name: { type: 'string', description: '角色名', example: '陈默' },
      age: { type: ['number', 'null'], description: '年龄', min: 0 },
      tags: { type: 'array', items: { type: 'string' }, description: '标签' },
      meta: { type: 'object', properties: { home: { type: 'string' }, hero: { type: 'boolean' } } },
      kind: { type: 'string', enum: ['a', 'b'] },
      note: { description: '备注' },
    },
  }
  const d = describeSchema(s)
  assert.deepEqual(d, {
    type: 'object',
    description: '新建角色',
    required: ['name'],
    fields: [
      { name: 'name', type: 'string', description: '角色名', required: true, enum: undefined },
      { name: 'age', type: 'number|null', description: '年龄', required: false, enum: undefined },
      { name: 'tags', type: 'array', description: '标签', required: false, enum: undefined },
      { name: 'meta', type: 'object', description: '', required: false, enum: undefined },
      { name: 'kind', type: 'string', description: '', required: false, enum: ['a', 'b'] },
      { name: 'note', type: 'any', description: '备注', required: false, enum: undefined },
    ],
    example: { name: '陈默', age: 0, tags: ['<string>'], meta: { home: '<string>', hero: true }, kind: '<string>', note: '<any>' },
  })
  // example 直接取 schema.example
  assert.equal(describeSchema({ type: 'string', example: '给定的' }).example, '给定的')
  assert.deepEqual(describeSchema('number'), { type: 'number', description: '', required: [], fields: [], example: 0 })
  assert.deepEqual(describeSchema({ type: 'boolean' }).example, true)
  assert.deepEqual(describeSchema({ type: 'null' }).example, null)
  assert.deepEqual(describeSchema({ type: 'array' }).example, ['<item>'])
  assert.deepEqual(describeSchema({ type: 'object' }).example, {})
  assert.deepEqual(describeSchema(null), { type: 'any', description: '', required: [], fields: [], example: '<any>' })
})
