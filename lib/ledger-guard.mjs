/**
 * 【OPTIMIZE】台账防污染 lib/ledger-guard.mjs —— 账本条目的纯逻辑校验（防幻觉章 / 幽灵角色 / 超长灌水 / id 重复）
 *
 * 为什么：六本账（memories / timeline / foreshadows / clue-board / relations /
 * character-states）都是「顶层数组、每条平键对象」的 yml，模型会直接改文件。
 * 最典型的污染：引用不存在的章或尚未写到的未来章（幻觉）、关系账引用不存在的
 * 角色卡、必填缺失或枚举越界、把整段正文灌进账本、伏笔 id 重复。panel-core
 * 的 3.58.6 入口闸只在 appendCharacterState 一个入口挡，其余入口没有同款闸。
 *
 * 做法：规则表按账本声明（必填 / 枚举 / 数值区间 / 布尔 / 文本上限 / 章节字段 /
 * 角色字段 / id 字段），validateLedger 逐条跑规则并汇总成 errors / warnings /
 * issues；本模块不读盘——章节存不存在、写到哪了、角色卡在不在，全部由调用方
 * 以「上下文对象」注入（createLedgerContext 带缓存，同参数只算一次）。
 * changedEntryIndexes 让调用方只校验本次新增/改动的条目（onlyEntries）。
 *
 * 边界：
 *   - 纯逻辑、零 IO、零依赖；node 18 可解析（不用 TS / using）。
 *   - 对外函数遇异常输入不抛（条目有抛错的 getter 时降级为一条 VALIDATE_FAILED）。
 *   - 调用方没注入 chapterExists 就跳过 CHAPTER_*，没注入 characterExists 就跳过
 *     UNKNOWN_CHARACTER，maxWritten 为 null 就跳过 CHAPTER_NOT_WRITTEN——
 *     不因为「没给事实」而误报。
 *   - 裸章号（source_chapter: 3）只在能换出 stem（注入 findChapterStem）时查
 *     存在性；「尚未写到」按章号与 maxWritten 比。
 *   - 只做结构/事实校验，不评价内容好坏；文案给人读，severity 给闸门用。
 *   - 本模块不记任何日志（账本内容可能含正文，不往外吐）。
 */

/** 受管账本清单（顺序即校验/展示顺序；不含 volumes.yml 与 decisions.yml）。 */
export const LEDGER_FILES = ['memories.yml', 'timeline.yml', 'foreshadows.yml', 'clue-board.yml', 'relations.yml', 'character-states.yml']

/** 规范章号 stem：v + 至少 2 位数字 + -c + 至少 3 位数字（大小写不敏感）。 */
export const CHAPTER_REF_RE = /^v\d{2,}-c\d{3,}$/i

/** issue.code 的全集（闸门/测试按它对账；NOT_* / DUP_ID / UNKNOWN_LEDGER / VALIDATE_FAILED 是结构性问题）。 */
export const ISSUE_CODES = [
  'EMPTY_REQUIRED', 'BAD_ENUM', 'OUT_OF_RANGE', 'NOT_BOOLEAN', 'BAD_ID',
  'TOO_LONG', 'TOO_LONG_SOFT', 'BAD_CHAPTER_REF', 'CHAPTER_NOT_FOUND',
  'CHAPTER_NOT_WRITTEN', 'UNKNOWN_CHARACTER', 'RESOLVED_WITHOUT_CHAPTER',
  'NOT_OBJECT', 'NOT_ARRAY', 'DUP_ID', 'UNKNOWN_LEDGER', 'VALIDATE_FAILED',
]

/** 规范化时的宽松形（允许 v1-c2 少位写法，补零后升成规范形）。 */
const LOOSE_REF_RE = /^v(\d+)-c(\d+)$/i
/** 纯数字串（裸章号）。 */
const BARE_NUM_RE = /^\d+$/
const BOOLEAN_OK = new Set(['true', 'false', 'yes', 'no'])
const pad = (digits, width) => digits.padStart(width, '0')

/**
 * 章节引用规范化。
 * @param {unknown} value
 * @returns {string|{kind:'bare',num:number}|null}
 *   规范 stem 字符串（小写、卷 ≥2 位、章 ≥3 位）；纯数字 → { kind: 'bare', num }；
 *   其他（'第三章'、'chapter 3'、空串、对象…）→ null
 */
export function normalizeChapterRef(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? { kind: 'bare', num: value } : null
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  const m = LOOSE_REF_RE.exec(text)
  if (m !== null) return 'v' + pad(m[1], 2) + '-c' + pad(m[2], 3)
  if (BARE_NUM_RE.test(text)) return { kind: 'bare', num: Number(text) }
  return null
}

/** 把字符串/数字/规范对象统一成 { vol, chap, bare, norm }；认不出返回 null。 */
function refParts(value) {
  let norm = value
  if (typeof value === 'string' || typeof value === 'number') norm = normalizeChapterRef(value)
  if (norm === null || norm === undefined) return null
  if (typeof norm === 'string') {
    const m = /^v(\d+)-c(\d+)$/.exec(norm)
    return m === null ? null : { vol: Number(m[1]), chap: Number(m[2]), bare: false, norm }
  }
  if (typeof norm === 'object' && norm.kind === 'bare') {
    return Number.isSafeInteger(norm.num) ? { vol: null, chap: norm.num, bare: true, norm } : null
  }
  return null
}

/**
 * 比较两个章节引用：先卷后章；一方为裸章号时按章号比（卷取另一方的卷）。
 * 入参可以是规范 stem、原始值（会先 normalize）或 { kind: 'bare', num }。
 * @returns {-1|0|1} 无法比较返回 0
 */
export function compareChapterRefs(a, b) {
  const pa = refParts(a)
  const pb = refParts(b)
  if (pa === null || pb === null) return 0
  const volA = pa.bare ? pb.vol : pa.vol
  const volB = pb.bare ? pa.vol : pb.vol
  if (volA !== null && volB !== null && volA !== volB) return volA < volB ? -1 : 1
  if (pa.chap !== pb.chap) return pa.chap < pb.chap ? -1 : 1
  return 0
}

/** 'stages[].chapter' → { key: 'stages', sub: 'chapter' }；普通字段 → { key, sub: null }。 */
function splitField(field) {
  const m = /^([^\[]+)\[\]\.(.+)$/.exec(String(field))
  return m === null ? { key: field, sub: null } : { key: m[1], sub: m[2] }
}

function isEmptyValue(value) {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

/**
 * 从条目收集章节引用（空值跳过）。
 * @param {object} entry
 * @param {string[]} fields 形如 'chapter' 或 'stages[].chapter'
 * @returns {{ field: string, raw: string|number, norm: ReturnType<normalizeChapterRef> }[]}
 *   数组字段的元素是对象时取其 chapter 子键（field 写 'stages[].chapter'），
 *   元素是字符串/数字时 field 写 '<字段>[]'。非字符串/数字的值跳过。
 */
export function collectChapterRefs(entry, fields) {
  const out = []
  if (entry === null || typeof entry !== 'object') return out
  for (const field of Array.isArray(fields) ? fields : []) {
    const { key, sub } = splitField(field)
    let value
    try { value = entry[key] } catch { continue }
    if (isEmptyValue(value)) continue
    const push = (raw, name) => {
      if (isEmptyValue(raw)) return
      if (typeof raw !== 'string' && typeof raw !== 'number') return
      out.push({ field: name, raw, norm: normalizeChapterRef(raw) })
    }
    if (Array.isArray(value)) {
      value.forEach((item) => {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          let inner
          try { inner = sub === null ? item.chapter : item[sub] } catch { inner = undefined }
          push(inner, sub === null ? field + '[]' : field)
        } else {
          push(item, field + '[]')
        }
      })
    } else {
      push(value, field)
    }
  }
  return out
}

/**
 * 建校验上下文（带缓存）。
 * @param {{ chapterExists?: (stem: string) => boolean, maxWritten?: string|null,
 *           characterExists?: (nameOrSlug: string) => boolean,
 *           findChapterStem?: (num: number) => string|null }} [deps]
 *   三个函数缺省为「未提供」；注入的函数抛错按「查不出来」处理（视为存在，不据此
 *   误报）。可选 findChapterStem(num) 把裸章号换成 stem——给不出就不查裸章号的存在性。
 * @returns {{ maxWritten: string|null, hasChapterCheck: boolean, hasCharacterCheck: boolean,
 *            chapterExists: (stem: string) => boolean,
 *            characterExists: (nameOrSlug: string) => boolean }}
 */
export function createLedgerContext(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const chapterFn = typeof d.chapterExists === 'function' ? d.chapterExists : null
  const charFn = typeof d.characterExists === 'function' ? d.characterExists : null
  const stemFn = typeof d.findChapterStem === 'function' ? d.findChapterStem : null
  const maxNorm = typeof d.maxWritten === 'string' ? normalizeChapterRef(d.maxWritten) : null
  const cache = new Map()
  const keyOf = (v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' ? typeof v + ':' + String(v) : 'o:' + stableStringify(v))
  const cached = (name, arg, compute) => {
    const key = name + '|' + keyOf(arg) // 缓存键：字符串/数字直接拼，对象走 stableStringify
    if (cache.has(key)) return cache.get(key)
    let result
    try { result = compute(arg) } catch { result = null }
    cache.set(key, result)
    return result
  }
  // 只调一次：注入的函数可能要读盘（existsSync），同参数不能算两遍
  const truthy = (fn, s) => {
    let r
    try { r = fn(s) } catch { return true }
    return r !== false && r !== null && r !== undefined
  }
  const ctx = {
    maxWritten: typeof maxNorm === 'string' ? maxNorm : null,
    hasChapterCheck: chapterFn !== null,
    hasCharacterCheck: charFn !== null,
    chapterExists: (stem) => (chapterFn === null ? true : (cached('c', stem, (s) => truthy(chapterFn, s)) ?? true)),
    characterExists: (nameOrSlug) => (charFn === null ? true : (cached('p', nameOrSlug, (s) => truthy(charFn, s)) ?? true)),
    stemForBare: (num) => {
      if (stemFn === null || !Number.isSafeInteger(num)) return null
      return cached('s', num, (n) => {
        const v = stemFn(n)
        const norm = typeof v === 'string' ? normalizeChapterRef(v) : null
        return typeof norm === 'string' ? norm : null
      })
    },
  }
  Object.defineProperty(ctx, '__ledgerContext', { value: true, enumerable: false })
  return ctx
}

/** 上下文归一：已是 createLedgerContext 的产物直接用，否则按入参对象建（缺省全「未提供」）。 */
function ctxOf(ledgerCtx) {
  if (ledgerCtx !== null && typeof ledgerCtx === 'object' && ledgerCtx.__ledgerContext === true) return ledgerCtx
  return createLedgerContext(ledgerCtx && typeof ledgerCtx === 'object' ? ledgerCtx : {})
}

/** 每本账的规则表（共享冻结对象；ledgerRules 每次返回同一引用，调用方不要改）。 */
const RULES = Object.freeze({
  'memories.yml': {
    chapterFields: ['source_chapter'],
    required: ['category', 'content', 'source_chapter'],
    enums: { category: ['character', 'location', 'item', 'event', 'promise', 'appearance', 'arc', 'other'] },
    textLimits: { content: 200 },
  },
  'timeline.yml': {
    chapterFields: ['chapter'],
    required: ['year', 'title', 'chapter'],
    enums: {},
    ranges: { importance: [1, 5] },
    textLimits: { title: 80, description: 300 },
  },
  'foreshadows.yml': {
    chapterFields: ['planted_chapter', 'reader_known', 'expected_resolve', 'resolved_chapter'],
    required: ['id', 'title', 'status', 'planted_chapter'],
    enums: {
      status: ['planted', 'progressing', 'resolved', 'abandoned'],
      priority: ['high', 'normal', 'low'],
      source: ['plan', 'backfill'],
    },
    textLimits: { title: 100, notes: 300 },
    idField: 'id',
    idPattern: /^fs-\d{3,}$/,
    // 预期回收章天然是未来章：只验格式，不查存在/已写
    futureOk: ['expected_resolve'],
    conditionalRequired: [{ when: 'status', is: 'resolved', field: 'resolved_chapter', code: 'RESOLVED_WITHOUT_CHAPTER', message: 'status 已 resolved 但 resolved_chapter 为空——回收章必填' }],
  },
  'clue-board.yml': {
    chapterFields: ['related_chapter'],
    required: ['kind', 'content', 'related_chapter'],
    enums: { kind: ['clue', 'red-herring', 'deduction', 'question'] },
    booleans: ['resolved'],
    textLimits: { content: 200 },
  },
  'relations.yml': {
    chapterFields: ['started', 'ended', 'stages[].chapter'],
    required: ['a', 'b', 'type'],
    characterFields: ['a', 'b'],
    ranges: { intensity: [1, 5] },
    textLimits: { description: 300 },
  },
  'character-states.yml': {
    chapterFields: ['chapter'],
    required: ['chapter', 'character', 'note'],
    characterFields: ['character'],
    characterFieldSeverity: 'warn',
    textLimits: { note: 200 },
  },
})

/**
 * 账本规则表。
 * @param {string} file
 * @returns {object|null} 未知文件返回 null
 */
export function ledgerRules(file) {
  const key = String(file)
  return Object.prototype.hasOwnProperty.call(RULES, key) ? RULES[key] : null
}

function textLength(value) {
  return typeof value === 'string' ? value.length : String(value).length
}

/** 文本上限：超过 → error TOO_LONG；达到上限一半及以上 → warn TOO_LONG_SOFT。 */
function lengthIssues(field, value, limit) {
  const len = textLength(value)
  if (len > limit) {
    return [{ field, code: 'TOO_LONG', severity: 'error', message: '超长（' + len + ' 字，上限 ' + limit + '）——账本只记一句话，不要把正文灌进来' }]
  }
  if (len >= Math.ceil(limit / 2)) {
    return [{ field, code: 'TOO_LONG_SOFT', severity: 'warn', message: '偏长（' + len + ' 字，上限 ' + limit + '）——建议压成一句话' }]
  }
  return []
}

function chapterIssues(rules, ctx, ref, required) {
  const base = { field: ref.field }
  if (ref.norm === null) {
    return [{ ...base, code: 'BAD_CHAPTER_REF', severity: required ? 'error' : 'warn', message: '不是章节号（应为 vNN-cNNN，如 v01-c003）：「' + String(ref.raw).slice(0, 40) + '」' }]
  }
  const parts = refParts(ref.norm)
  if (parts === null) return []
  if (Array.isArray(rules.futureOk) && rules.futureOk.includes(ref.field)) return []
  if (!ctx.hasChapterCheck) return []
  let stem = parts.norm
  if (parts.bare) stem = ctx.stemForBare(parts.chap)
  if (stem !== null && !ctx.chapterExists(stem)) {
    return [{ ...base, code: 'CHAPTER_NOT_FOUND', severity: 'error', message: '章节不存在（chapters/' + stem + '.md 不存在）' }]
  }
  if (ctx.maxWritten !== null && compareChapterRefs(parts.norm, ctx.maxWritten) > 0) {
    const label = stem === null ? '第 ' + parts.chap + ' 章' : stem
    return [{ ...base, code: 'CHAPTER_NOT_WRITTEN', severity: 'error', message: label + ' 尚未写到的章，不能记为已发生事实（已写到 ' + ctx.maxWritten + '）' }]
  }
  return []
}

function entryIssues(rules, entry, idx, ctx) {
  const out = []
  const add = (list) => { for (const it of list) out.push({ index: idx, ...it }) }
  const get = (key) => entry[key]

  // ① 必填
  for (const field of rules.required ?? []) {
    if (isEmptyValue(get(field))) add([{ field, code: 'EMPTY_REQUIRED', severity: 'error', message: '缺少必填字段「' + field + '」' }])
  }
  // ② 枚举
  for (const [field, allowed] of Object.entries(rules.enums ?? {})) {
    const value = get(field)
    if (isEmptyValue(value)) continue
    if (typeof value !== 'string' || !allowed.includes(value.trim())) {
      add([{ field, code: 'BAD_ENUM', severity: 'error', message: '枚举越界：「' + String(value).slice(0, 40) + '」，只认 ' + allowed.join('|') }])
    }
  }
  // ③ 数值区间
  for (const [field, range] of Object.entries(rules.ranges ?? {})) {
    const value = get(field)
    if (isEmptyValue(value)) continue
    const num = typeof value === 'number' ? value : Number(String(value).trim())
    if (!Number.isFinite(num) || num < range[0] || num > range[1]) {
      add([{ field, code: 'OUT_OF_RANGE', severity: 'error', message: '超出范围 ' + range[0] + '-' + range[1] + '：「' + String(value).slice(0, 40) + '」' }])
    }
  }
  // ④ 布尔
  for (const field of rules.booleans ?? []) {
    const value = get(field)
    if (isEmptyValue(value)) continue
    const ok = typeof value === 'boolean' || (typeof value === 'string' && BOOLEAN_OK.has(value.trim().toLowerCase()))
    if (!ok) add([{ field, code: 'NOT_BOOLEAN', severity: 'error', message: '须为 true|false：「' + String(value).slice(0, 40) + '」' }])
  }
  // ⑤ 文本上限（只对字符串/数字值量长度）
  for (const [field, limit] of Object.entries(rules.textLimits ?? {})) {
    const value = get(field)
    if (isEmptyValue(value)) continue
    if (typeof value !== 'string' && typeof value !== 'number') continue
    add(lengthIssues(field, value, limit))
  }
  // ⑥ id
  if (typeof rules.idField === 'string' && !isEmptyValue(get(rules.idField))) {
    const id = String(get(rules.idField)).trim()
    if (rules.idPattern instanceof RegExp && !rules.idPattern.test(id)) {
      add([{ field: rules.idField, code: 'BAD_ID', severity: 'error', message: '编号不合规范（' + rules.idPattern.source + '，如 fs-001，不复用）：「' + id.slice(0, 40) + '」' }])
    }
  }
  // ⑦ 章节引用（必填字段上的坏格式是 error，可选字段上是 warn）
  const requiredSet = new Set(rules.required ?? [])
  for (const ref of collectChapterRefs(entry, rules.chapterFields ?? [])) {
    add(chapterIssues(rules, ctx, ref, requiredSet.has(ref.field)))
  }
  // ⑧ 角色引用（character-states 只 warn：角色名可能与角色卡 name 不完全对齐）
  const charSeverity = rules.characterFieldSeverity === 'warn' ? 'warn' : 'error'
  for (const field of rules.characterFields ?? []) {
    const value = get(field)
    if (isEmptyValue(value) || (typeof value !== 'string' && typeof value !== 'number')) continue
    if (ctx.hasCharacterCheck && !ctx.characterExists(value)) {
      add([{ field, code: 'UNKNOWN_CHARACTER', severity: charSeverity, message: '角色不存在（' + field + '=「' + String(value).slice(0, 40) + '」：characters/ 下无对应角色卡）' }])
    }
  }
  // ⑨ 条件必填（伏笔 resolved 必须带回收章）
  for (const rule of rules.conditionalRequired ?? []) {
    const when = get(rule.when)
    if (typeof when === 'string' && when.trim() === rule.is && isEmptyValue(get(rule.field))) {
      add([{ field: rule.field, code: rule.code, severity: 'error', message: rule.message }])
    }
  }
  return out
}

/**
 * 校验单条。
 * @param {string} file 账本文件名
 * @param {unknown} entry
 * @param {number} index 下标（原样写进 issue.index）
 * @param {object} [ledgerCtx] createLedgerContext 的返回值（或它的入参对象）
 * @returns {{ index:number, field:string, code:string, message:string, severity:'error'|'warn' }[]}
 *   条目不是平键对象 → [{ index, field: '', code: 'NOT_OBJECT', severity: 'error', message }]
 */
export function validateLedgerEntry(file, entry, index, ledgerCtx, options = {}) {
  const idx = Number.isInteger(index) ? index : -1
  const rules = ledgerRules(file)
  if (rules === null) {
    return [{ index: idx, field: '', code: 'UNKNOWN_LEDGER', severity: 'error', message: '不是受管账本：' + String(file) }]
  }
  let plain = false
  try {
    plain = entry !== null && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length > 0
  } catch { plain = false }
  if (!plain) {
    return [{ index: idx, field: '', code: 'NOT_OBJECT', severity: 'error', message: '条目不是平键对象（每条须是「- key: value」的平键对象，空对象同样不收）' }]
  }
  try {
    return entryIssues(rules, entry, idx, ctxOf(ledgerCtx))
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    return [{ index: idx, field: '', code: 'VALIDATE_FAILED', severity: 'error', message: '条目校验时出错（字段读取抛错或值形状异常）：' + String(why).slice(0, 80) }]
  }
}

/** onlyEntries 归一：undefined/null → null（全表）；非数组 → 空集（什么都不查）。 */
function normalizeOnly(only) {
  if (only === undefined || only === null) return null
  if (!Array.isArray(only)) return new Set()
  return new Set(only.map(Number).filter((n) => Number.isInteger(n) && n >= 0))
}

/**
 * 校验整本账。
 * @param {string} file
 * @param {unknown} entries 解析出的顶层数组
 * @param {object} [ledgerCtx]
 * @param {{ onlyEntries?: number[] }} [options] 只检查这些下标的条目；DUP_ID 仍对全表判
 * @returns {{ ok:boolean, file:string, errors:object[], warnings:object[], issues:object[] }}
 *   ok = 无 error 级；errors / warnings 是 issues 按 severity 的过滤视图
 */
export function validateLedger(file, entries, ledgerCtx, options = {}) {
  const name = String(file)
  if (!Array.isArray(entries)) {
    const issue = { index: -1, field: '', code: 'NOT_ARRAY', severity: 'error', message: name + ' 顶层不是数组——账本只接受「- key: value」条目列表' }
    return { ok: false, file: name, errors: [issue], warnings: [], issues: [issue] }
  }
  const rules = ledgerRules(name)
  if (rules === null) {
    const issue = { index: -1, field: '', code: 'UNKNOWN_LEDGER', severity: 'error', message: '不是受管账本：' + name }
    return { ok: false, file: name, errors: [issue], warnings: [], issues: [issue] }
  }
  const opts = options !== null && typeof options === 'object' ? options : {}
  const only = normalizeOnly(opts.onlyEntries)
  const ctx = ctxOf(ledgerCtx)
  const issues = []
  entries.forEach((entry, index) => {
    if (only !== null && !only.has(index)) return
    issues.push(...validateLedgerEntry(name, entry, index, ctx))
  })
  // DUP_ID：永远对全表判——重复的另一方可以是旧条目（不在 onlyEntries 里）。
  // 全表模式下报在「第二次及以后出现」的条目上；onlyEntries 模式下只要该下标的 id 与
  // 任何别的条目撞了就报（哪怕它才是首次出现的那条）。
  if (typeof rules.idField === 'string') {
    const seen = new Map()
    entries.forEach((entry, index) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return
      let id
      try { id = entry[rules.idField] } catch { id = undefined }
      if (isEmptyValue(id)) return
      const key = String(id).trim().toLowerCase()
      const list = seen.get(key)
      if (list === undefined) seen.set(key, [index])
      else list.push(index)
    })
    for (const [key, list] of seen) {
      if (list.length < 2) continue
      const hits = only !== null ? list.filter((i) => only.has(i)) : list.slice(1)
      for (const i of hits) {
        const first = list[0] === i ? list[1] : list[0]
        issues.push({ index: i, field: rules.idField, code: 'DUP_ID', severity: 'error', message: 'id 重复：' + key + '（与第 ' + (first + 1) + ' 条相同；id 不复用，新条目另起编号）' })
      }
    }
  }
  issues.sort((a, b) => a.index - b.index) // Node 的 sort 稳定：同一下标内保持检查顺序
  const errors = issues.filter((it) => it.severity === 'error')
  const warnings = issues.filter((it) => it.severity !== 'error')
  return { ok: errors.length === 0, file: name, errors, warnings, issues }
}

function safeString(v) {
  try { return String(v) } catch { return '[Unserializable]' }
}

/**
 * 键排序的稳定序列化（用于比较条目内容是否变化）。
 * 循环引用 / BigInt / 函数 / symbol 这类 JSON 不收的值，就地回落 String(value)，
 * 整体不抛。
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  const seen = new Set()
  const walk = (v) => {
    if (v === null) return 'null'
    const t = typeof v
    if (t === 'string') return JSON.stringify(v)
    if (t === 'number') return Number.isFinite(v) ? String(v) : 'null'
    if (t === 'boolean') return v ? 'true' : 'false'
    if (t === 'undefined') return 'undefined'
    if (t === 'bigint' || t === 'function' || t === 'symbol') return safeString(v)
    if (t !== 'object') return safeString(v)
    if (seen.has(v)) return safeString(v)
    seen.add(v)
    let out
    try {
      if (Array.isArray(v)) out = '[' + v.map((item) => walk(item)).join(',') + ']'
      else out = '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + walk(v[k])).join(',') + '}'
    } catch { out = safeString(v) }
    seen.delete(v)
    return out
  }
  try {
    return walk(value)
  } catch {
    return safeString(value)
  }
}

/**
 * next 中「新增或内容变化」的下标列表（每条 stableStringify；prev 中每个序列化串只
 * 抵消一次）。纯顺序变化 / 删除不算；非数组入参按空表处理。
 * @param {unknown} prev
 * @param {unknown} next
 * @returns {number[]} 升序
 */
export function changedEntryIndexes(prev, next) {
  const pool = new Map()
  for (const item of Array.isArray(prev) ? prev : []) {
    const s = stableStringify(item)
    pool.set(s, (pool.get(s) ?? 0) + 1)
  }
  const changed = []
  if (Array.isArray(next)) {
    next.forEach((item, index) => {
      const s = stableStringify(item)
      const left = pool.get(s) ?? 0
      if (left > 0) pool.set(s, left - 1)
      else changed.push(index)
    })
  }
  return changed
}

/**
 * 给 Agent 读的中文一句话摘要：只汇总 error 级，最多 max 条，多的写「等共 N 处」。
 * @param {object|object[]} result validateLedger 的返回值，或 issues 数组
 * @param {{ max?: number, file?: string }} [options] 直接传 issues 数组时用 file 指定账本名
 * @returns {string} 无 error 返回 ''
 */
export function summarizeIssues(result, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 5
  let list
  let file
  if (Array.isArray(result)) {
    list = result
  } else if (result !== null && typeof result === 'object' && Array.isArray(result.errors)) {
    list = result.errors
    file = typeof result.file === 'string' ? result.file : undefined
  } else {
    return ''
  }
  const name = typeof opts.file === 'string' && opts.file !== '' ? opts.file : (file ?? '账本')
  const errors = list.filter((it) => it !== null && typeof it === 'object' && it.severity === 'error')
  if (errors.length === 0) return ''
  const where = (it) => {
    const n = Number(it.index)
    const pos = Number.isInteger(n) && n >= 0 ? ' 第 ' + (n + 1) + ' 条' : ''
    return name + pos + (typeof it.field === 'string' && it.field !== '' ? ' ' + it.field : '') + '：' + String(it.message ?? it.code)
  }
  const parts = errors.slice(0, max).map(where)
  if (errors.length > max) parts.push('等共 ' + errors.length + ' 处')
  return parts.join('；')
}

/**
 * 解析账本文本：解析抛错或结果非数组返回 null（不抛）。text 非字符串也返回 null。
 * @param {unknown} text
 * @param {(text: string) => unknown} parse 注入的解析函数（parseFlatYamlArray / yaml.parse）
 * @returns {object[]|null}
 */
export function parseLedgerText(text, parse) {
  if (typeof text !== 'string' || typeof parse !== 'function') return null
  try {
    const data = parse(text)
    return Array.isArray(data) ? data : null
  } catch {
    return null
  }
}
