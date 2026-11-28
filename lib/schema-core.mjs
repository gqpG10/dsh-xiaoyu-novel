/**
 * 【OPTIMIZE】结构化校验 lib/schema-core.mjs —— 输入 / 输出的结构化校验（防格式漂移）
 *
 * 为什么：插件里大量参数由模型或前端传来，以前都是手写 if 逐个判类型，
 * 漏一处就穿透到底层报出莫名其妙的错；而工具返回给模型的 payload 又被
 * 当作「一定有 ok 字段」来用，格式一漂移整个编排就静默出错。
 *
 * 做法：用一个极小的 schema 描述符（type / enum / pattern / min / max /
 * properties / required / items / validate）统一校验，产出带路径的错误列表；
 * 再配三个 payload 工具：okPayload / failPayload 统一成功与失败形状，
 * checkResponseShape 在出口处兜底检查。不引入任何 JSON Schema 依赖。
 *
 * 边界：
 *   - 数字型字符串不自动转类型（'1' 不是 number）；NaN 不算 number；
 *   - 对象里未在 properties 声明的键一律放过（不限制 additionalProperties）；
 *   - description / example 等说明性键在校验时忽略，只在 describeSchema 里用；
 *   - 全部是纯函数；validate 对任何输入都不抛异常（只有 assertValid /
 *     okPayload 按文档抛 SchemaError）。
 */

const TYPE_NAMES = ['string', 'number', 'boolean', 'object', 'array', 'null', 'any']
const MAX_MESSAGE_ERRORS = 5

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 把 schema 归一成对象描述；字符串简写（'string'）等价于 { type }。 */
function normalizeSchema(schema) {
  if (typeof schema === 'string') return { type: schema }
  return isPlainObject(schema) ? schema : {}
}

function actualTypeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function typeMatches(name, value) {
  switch (name) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && !Number.isNaN(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'object':
      return isPlainObject(value)
    case 'array':
      return Array.isArray(value)
    case 'null':
      return value === null
    case 'any':
      return true
    default:
      return true
  }
}

function fail(errors, path, message) {
  errors.push({ path, message })
}

/** 递归校验一个节点。isRequired 由父对象的 required 列表传下来。 */
function validateNode(schema, value, path, errors, isRequired) {
  const typeDesc = schema.type
  const types = Array.isArray(typeDesc) ? typeDesc.filter((t) => typeof t === 'string') : typeof typeDesc === 'string' ? [typeDesc] : []

  // undefined / null：不在 required 且 optional !== false 时直接通过；type 含 null 时 null 通过
  if (value === undefined) {
    if (isRequired) fail(errors, path, '缺少必填字段')
    return
  }
  if (value === null) {
    if (types.includes('null')) return
    if (!isRequired && schema.optional !== false) return
    if (types.length > 0) {
      fail(errors, path, '类型应为 ' + types.join('|') + '，实际为 null')
      return
    }
    if (isRequired || schema.optional === false) {
      // 没声明 type 但显式必填：null 仍视为缺失
      fail(errors, path, '缺少必填字段')
      return
    }
    return
  }

  if (types.length > 0 && !types.some((t) => typeMatches(t, value))) {
    fail(errors, path, '类型应为 ' + types.join('|') + '，实际为 ' + actualTypeName(value))
    return
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    fail(errors, path, '不在枚举范围内')
  }

  if (schema.pattern instanceof RegExp && typeof value === 'string') {
    const re = new RegExp(schema.pattern.source, schema.pattern.flags.replace(/[gy]/g, ''))
    if (!re.test(value)) fail(errors, path, '不符合格式要求 /' + schema.pattern.source + '/')
  }

  if (typeof value === 'number') {
    if (typeof schema.min === 'number' && value < schema.min) fail(errors, path, '不能小于 ' + schema.min)
    if (typeof schema.max === 'number' && value > schema.max) fail(errors, path, '不能大于 ' + schema.max)
  }

  const length = typeof value === 'string' ? value.length : Array.isArray(value) ? value.length : null
  if (length !== null) {
    if (typeof schema.minLength === 'number' && length < schema.minLength) fail(errors, path, '长度不能小于 ' + schema.minLength)
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) fail(errors, path, '长度不能超过 ' + schema.maxLength)
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) fail(errors, path, '元素数量不能少于 ' + schema.minItems)
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) fail(errors, path, '元素数量不能超过 ' + schema.maxItems)
    if (schema.items !== undefined) {
      value.forEach((item, i) => {
        const child = Array.isArray(schema.items) ? normalizeSchema(schema.items[i]) : normalizeSchema(schema.items)
        if (child !== undefined) validateNode(child, item, path + '[' + i + ']', errors, false)
      })
    }
  }

  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties) ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required.filter((k) => typeof k === 'string') : []
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        fail(errors, path + '.' + key, '缺少必填字段')
      }
    }
    for (const key of Object.keys(props)) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        // 缺失的键只在 required 里报过；非必填且 optional !== false 的，交给子 schema 决定
        if (required.includes(key)) continue
        const child = normalizeSchema(props[key])
        if (child.optional === false) {
          validateNode(child, value[key], path + '.' + key, errors, true)
        }
        continue
      }
      validateNode(normalizeSchema(props[key]), value[key], path + '.' + key, errors, required.includes(key))
    }
    if (typeof schema.maxKeys === 'number' && Object.keys(value).length > schema.maxKeys) {
      fail(errors, path, '键数量不能超过 ' + schema.maxKeys)
    }
  }

  if (typeof schema.validate === 'function') {
    let r
    try {
      r = schema.validate(value)
    } catch (err) {
      fail(errors, path, err instanceof Error && err.message ? err.message : '自定义校验抛出异常')
      return
    }
    if (r === false) fail(errors, path, '自定义校验未通过')
    else if (typeof r === 'string' && r !== '') fail(errors, path, r)
  }
}

/**
 * 按 schema 校验一个值。
 * @param {object|string} schema 描述符（见文件头）；非对象视为 any
 * @param {unknown} value
 * @param {{ path?: string }} [options] 根路径，默认 '$'
 * @returns {{ ok: boolean, errors: { path: string, message: string }[] }}
 */
export function validate(schema, value, { path = '$' } = {}) {
  const errors = []
  const root = typeof path === 'string' && path !== '' ? path : '$'
  try {
    validateNode(normalizeSchema(schema), value, root, errors, normalizeSchema(schema).optional === false)
  } catch {
    // 任何意外（如 getter 抛错）都归为一条错误，不向外抛
    errors.length = 0
    fail(errors, root, '校验过程发生异常')
  }
  return { ok: errors.length === 0, errors }
}

/**
 * schema 描述符校验失败时抛出的错误。
 */
export class SchemaError extends Error {
  /**
   * @param {{ path: string, message: string }[] | string} errors 错误列表或单条消息
   */
  constructor(errors) {
    const list = (Array.isArray(errors) ? errors : errors === undefined || errors === null ? [] : [errors]).map((e) => {
      if (typeof e === 'string') return { path: '$', message: e }
      if (isPlainObject(e)) {
        return { path: typeof e.path === 'string' ? e.path : '$', message: typeof e.message === 'string' ? e.message : String(e.message ?? '') }
      }
      return { path: '$', message: String(e ?? '') }
    })
    const shown = list.slice(0, MAX_MESSAGE_ERRORS)
    let message = 'schema 校验失败：' + (shown.length > 0 ? shown.map((e) => e.path + ': ' + e.message).join('; ') : '未知错误')
    if (list.length > MAX_MESSAGE_ERRORS) message += '; 等共 ' + list.length + ' 处'
    super(message)
    this.name = 'SchemaError'
    /** 错误码，固定 'SCHEMA_INVALID'。 */
    this.code = 'SCHEMA_INVALID'
    /** 全部错误 [{ path, message }]。 */
    this.errors = list
    /** HTTP 语义状态码，固定 422。 */
    this.statusCode = 422
  }
}

/**
 * 校验，不通过抛 SchemaError。
 * @param {object|string} schema
 * @param {unknown} value
 * @param {{ path?: string }} [options]
 * @returns {{ ok: true, errors: [] }}
 */
export function assertValid(schema, value, options) {
  const result = validate(schema, value, options)
  if (!result.ok) throw new SchemaError(result.errors)
  return { ok: true, errors: [] }
}

/**
 * 归一成功 payload：{ ok: true, ...data }。
 * @param {object} [data] undefined / null 归一为 {}
 * @returns {{ ok: true, [key: string]: any }}
 * @throws {SchemaError} data.ok === false（失败结果不能当成功载荷），或 data 不是对象
 */
export function okPayload(data = {}) {
  if (data === undefined || data === null) return { ok: true }
  if (!isPlainObject(data)) {
    throw new SchemaError([{ path: '$', message: 'payload 必须是对象' }])
  }
  if (data.ok === false) {
    throw new SchemaError([{ path: '$.ok', message: 'ok 为 false 的结果不能作为成功载荷' }])
  }
  const out = { ok: true, ...data }
  if (out.ok !== true) out.ok = true
  return out
}

/**
 * 归一失败 payload：{ ok: false, error, ...extra }。
 * @param {unknown} error Error / 字符串 / 任意值
 * @param {object} [extra] 附加字段；extra 含 ok 时仍以 false 为准
 * @returns {{ ok: false, error: string, [key: string]: any }}
 */
export function failPayload(error, extra = {}) {
  let message = String(error !== null && error !== undefined && typeof error.message === 'string' ? error.message : error !== null && error !== undefined ? error : '未知错误')
  if (message === '[object Object]' && isPlainObject(error)) {
    message = typeof error.code === 'string' && error.code !== '' ? error.code : '未知错误'
  }
  if (message.trim() === '') message = '未知错误'
  const base = isPlainObject(extra) ? { ...extra } : {}
  return { ok: false, error: message, ...base, ok: false }
}

/**
 * 检查一个响应 payload 的形状：顶层对象、布尔 ok；ok=false 必须有非空字符串 error；ok=true 不得有非空字符串 error。
 * @param {unknown} payload
 * @returns {{ ok: boolean, issues: string[] }}
 */
export function checkResponseShape(payload) {
  const issues = []
  if (!isPlainObject(payload)) {
    return { ok: false, issues: ['响应必须是对象'] }
  }
  if (typeof payload.ok !== 'boolean') {
    issues.push('ok 字段必须为布尔值')
  } else if (payload.ok === false) {
    if (typeof payload.error !== 'string' || payload.error.trim() === '') issues.push('ok 为 false 时必须提供非空字符串 error')
  } else if (typeof payload.error === 'string' && payload.error.trim() !== '') {
    issues.push('ok 为 true 时不应带有 error')
  }
  return { ok: issues.length === 0, issues }
}

/** 按类型递归给占位示例。 */
function placeholderOf(schema) {
  const s = normalizeSchema(schema)
  if (s.example !== undefined) return s.example
  const raw = s.type
  const types = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  const type = types.find((t) => t !== 'null') ?? types[0]
  if (type === 'string') return '<string>'
  if (type === 'number') return 0
  if (type === 'boolean') return true
  if (type === 'null') return null
  if (type === 'array') return [s.items === undefined ? '<item>' : placeholderOf(s.items)]
  if (type === 'object' || types.length === 0) {
    const props = isPlainObject(s.properties) ? s.properties : {}
    const out = {}
    for (const key of Object.keys(props)) out[key] = placeholderOf(props[key])
    return types.length === 0 && Object.keys(props).length === 0 && type !== 'object' ? '<any>' : out
  }
  return '<any>'
}

/**
 * 把 schema 转成人类可读的参数说明（喂给模型或渲染到面板）。
 * @param {object|string} schema
 * @returns {{ type: string, description: string, required: string[], fields: { name: string, type: string, description: string, required: boolean, enum: any[] | undefined }[], example: any }}
 */
export function describeSchema(schema) {
  const s = normalizeSchema(schema)
  const raw = s.type
  const type = Array.isArray(raw) ? raw.filter((t) => typeof t === 'string').join('|') : typeof raw === 'string' ? raw : 'any'
  const description = typeof s.description === 'string' ? s.description : ''
  const required = Array.isArray(s.required) ? s.required.filter((k) => typeof k === 'string') : []
  const props = isPlainObject(s.properties) ? s.properties : {}
  const fields = Object.keys(props).map((name) => {
    const child = normalizeSchema(props[name])
    const childType = Array.isArray(child.type) ? child.type.filter((t) => typeof t === 'string').join('|') : typeof child.type === 'string' ? child.type : 'any'
    return {
      name,
      type: childType,
      description: typeof child.description === 'string' ? child.description : '',
      required: required.includes(name),
      enum: Array.isArray(child.enum) ? child.enum.slice() : undefined,
    }
  })
  return { type, description, required, fields, example: placeholderOf(s) }
}
