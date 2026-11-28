/** lorebook —— 设定按需注入：按「触发关键词」从设定条目里挑出与本章相关的，带字数预算（纯规则，不用向量、不调模型）。 */
/**
 * 为什么：角色卡 / 世界设定一多，写手每章该读哪些全靠章纲点名，点漏了就写崩
 * 人设；全带又把上下文塞满。这里走 SillyTavern Lorebook 的老路子——每个条目
 * 有一组触发词，章纲 / 前章结尾里出现了哪几个，就按命中数打分，再按字数预算
 * 截断。纯字符串匹配，零成本、可解释（每条带 reason：always / keys / recursive）。
 *
 * 条目形状：{ slug, kind: 'character'|'world'|'science'|'research', name, keys: string[],
 *            text, always?: boolean, priority?: number }
 * 三个入口：selectLore（纯函数，内存条目）、loreEntries（从磁盘加载）、
 * relevantSetting（前两者串起来的端到端，给写手组装上下文用）。
 * 全部导出对异常输入不抛：读不到的文件按「没有」处理。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { parseChapterFile } from './novel-parse.mjs'

/** 默认扫描的设定目录（目录名即 kind）。 */
export const LORE_KINDS = ['character', 'world', 'science', 'research']
/** 默认字数预算（按 text.length 计）。 */
export const LORE_DEFAULT_BUDGET = 4000
/** 递归扫描时每条已选条目取正文前多少字追加进扫描文本。 */
export const LORE_RECURSIVE_CHARS = 500
/** relevantSetting 返回的 text 截断上限。 */
export const LORE_TEXT_MAX = 1200

// lore_keys / aliases 字符串写法的分隔符：顿号为主，顺手认中英文逗号 / 分号 / 竖线
// （frontmatter 的平键解析不认流式列表，`[a, b]` 会原样成串，这里替它收尾）
const LIST_SPLIT_RE = /[、，,;；|]/

/** 触发词归一：小写 + 去空白（含零宽字符与 BOM）。非字符串安全。 */
export function normalizeKey(s) {
  return String(s ?? '').toLowerCase().replace(/[\s\u200b-\u200d\ufeff]/g, '')
}

/** kind 目录名白名单形态（防路径穿越：kind 只允许字母数字下划线连字符）。 */
const SAFE_KIND_RE = /^[A-Za-z0-9_-]+$/

/**
 * 把 frontmatter 的 lore_keys / aliases 字段拆成数组：数组原样收（多层拍平），
 * 字符串按分隔符切（顺手剥掉流式列表的方括号与块列表的「- 」前缀），其余给 []。
 * 块列表写法（`lore_keys:\n  - 甲\n  - 乙`）经 frontmatter 平键解析会折叠成
 * 「- 甲 - 乙」，所以「空白 + - 」也当分隔符。
 */
const STRING_SPLIT_RE = /\s+-\s*|[、，,;；|]/

function splitList(value) {
  if (Array.isArray(value)) return value.flat(Infinity)
  if (typeof value !== 'string') return []
  const s = value.trim().replace(/^\[|\]$/g, '')
  if (s === '') return []
  return s.split(STRING_SPLIT_RE).map((x) => x.replace(/^[-•]\s*/, '').trim()).filter((x) => x !== '')
}

/**
 * 角色卡 / 设定卡的自动触发词：name、slug、slug 按连字符拆出的各段（归一后长度 ≥ 2）、
 * frontmatter 的 lore_keys 与 aliases（数组或「、」分隔字符串）。全部归一、去重、去空。
 * @returns {string[]}
 */
export function keysOfCard(meta, slug) {
  const out = []
  const push = (raw) => {
    const key = normalizeKey(raw)
    if (key !== '' && !out.includes(key)) out.push(key)
  }
  const m = meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}
  if (typeof m.name === 'string' && m.name.trim() !== '') push(m.name)
  const sl = typeof slug === 'string' ? slug : ''
  if (sl !== '') push(sl)
  for (const seg of sl.split('-')) {
    if (normalizeKey(seg).length >= 2) push(seg)
  }
  for (const k of splitList(m.lore_keys)) push(k)
  for (const k of splitList(m.aliases)) push(k)
  return out
}

/** slug 列表 → Set（非数组给空集，只收非空字符串）。 */
function slugSet(value) {
  return new Set((Array.isArray(value) ? value : []).filter((s) => typeof s === 'string' && s !== ''))
}

/** 预算归一：非有限数 / 负数 / 缺省 → 默认 4000。 */
function toBudget(value) {
  if (value === undefined || value === null) return LORE_DEFAULT_BUDGET
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : LORE_DEFAULT_BUDGET
}

/**
 * 按触发词挑条目。
 *   ① texts 拼成扫描文本并归一；每条按命中的**不同触发词个数**打分（0 分不选）；
 *   ② always（options.always 指定或 entry.always）即使 0 分也选，reason='always'；
 *   ③ 排序：always 优先 → 分数高 → priority 高 → 字数少 → 原始顺序；
 *   ④ recursive：把已选条目 text 前 500 字追加进扫描文本，给未选条目补一次分，
 *      补上的 reason='recursive'；
 *   ⑤ 按 budgetChars 截断（第一条哪怕超预算也带），其余放不下的计入 skipped。
 * exclude 里的 slug 整条忽略（不再选、也不参与递归触发，always 同样让位）。
 * @param {object[]} entries
 * @param {string[]|string} texts
 * @param {{budgetChars?: number, exclude?: string[], always?: string[], recursive?: boolean}} [options]
 * @returns {{picked: {slug: string, kind: string, name: string, reason: 'always'|'keys'|'recursive', chars: number}[], usedChars: number, budgetChars: number, skipped: number}}
 */
export function selectLore(entries, texts, options = {}) {
  const opts = options !== null && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const budget = toBudget(opts.budgetChars)
  const excludeSet = slugSet(opts.exclude)
  const alwaysSet = slugSet(opts.always)
  const recursive = opts.recursive !== false

  const pieces = (Array.isArray(texts) ? texts : [texts]).map(normalizeKey).filter((t) => t !== '')
  const scan0 = pieces.join(' ')

  const cands = []
  const seen = new Set()
  const list = Array.isArray(entries) ? entries : []
  list.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return
    const slug = typeof entry.slug === 'string' ? entry.slug : ''
    if (slug === '' || excludeSet.has(slug) || seen.has(slug)) return
    seen.add(slug)
    cands.push({
      entry,
      slug,
      index,
      keys: [...new Set((Array.isArray(entry.keys) ? entry.keys : []).map(normalizeKey).filter((k) => k !== ''))],
      text: typeof entry.text === 'string' ? entry.text : String(entry.text ?? ''),
      priority: typeof entry.priority === 'number' && Number.isFinite(entry.priority) ? entry.priority : 0,
      always: entry.always === true || alwaysSet.has(slug),
      score: 0,
      reason: null,
    })
  })

  const scoreOf = (c, scan) => {
    let n = 0
    for (const k of c.keys) if (scan.includes(k)) n += 1
    return n
  }
  for (const c of cands) {
    c.score = scoreOf(c, scan0)
    if (c.always) c.reason = 'always'
    else if (c.score > 0) c.reason = 'keys'
  }
  if (recursive) {
    const extra = cands
      .filter((c) => c.reason !== null)
      .map((c) => normalizeKey(c.text.slice(0, LORE_RECURSIVE_CHARS)))
      .filter((t) => t !== '')
    if (extra.length > 0) {
      const scan1 = scan0 + ' ' + extra.join(' ')
      for (const c of cands) {
        if (c.reason !== null) continue
        c.score = scoreOf(c, scan1)
        if (c.score > 0) c.reason = 'recursive'
      }
    }
  }

  const chosen = cands.filter((c) => c.reason !== null)
  chosen.sort(
    (a, b) =>
      Number(b.always) - Number(a.always) ||
      b.score - a.score ||
      b.priority - a.priority ||
      a.text.length - b.text.length ||
      a.index - b.index,
  )

  const picked = []
  let usedChars = 0
  let skipped = 0
  chosen.forEach((c, i) => {
    const chars = c.text.length
    if (i > 0 && usedChars + chars > budget) {
      skipped += 1
      return
    }
    usedChars += chars
    picked.push({
      slug: c.slug,
      kind: typeof c.entry.kind === 'string' ? c.entry.kind : '',
      name: typeof c.entry.name === 'string' ? c.entry.name : '',
      reason: c.reason,
      chars,
    })
  })
  return { picked, usedChars, budgetChars: budget, skipped }
}

/** 错误对象 → 不含文件内容的短消息（有 code 用 code，否则用 message）。 */
function errMessage(e) {
  if (e !== null && typeof e === 'object' && typeof e.code === 'string' && e.code !== '') return e.code
  return e instanceof Error && typeof e.message === 'string' ? e.message : '读取失败'
}

/**
 * 从磁盘加载设定条目：<novelDir>/<kind>/*.md（characters 之外，world / science /
 * research 目录名与 kind 同名；注意 character 的目录是 characters）。meta 用
 * parseChapterFile，name 缺省用 slug，text 用去 frontmatter 的正文，keys 用
 * keysOfCard，always = meta.lore_always === true，priority = 数字 meta.lore_priority
 * （缺省 0）。目录不存在跳过；单文件读失败记 errors 不抛。
 * @returns {{ok: boolean, entries: object[], errors: {file: string, message: string}[]}}
 */
export function loreEntries(novelDir, kinds = LORE_KINDS) {
  const entries = []
  const errors = []
  if (typeof novelDir !== 'string' || novelDir.trim() === '') return { ok: true, entries, errors }
  const root = path.resolve(novelDir)
  const kindList = (Array.isArray(kinds) ? kinds : [kinds]).filter((k) => typeof k === 'string' && SAFE_KIND_RE.test(k))
  for (const kind of kindList) {
    // character → characters（角色卡目录是复数，其余 kind 目录名同 kind）
    const dirName = kind === 'character' ? 'characters' : kind
    const dir = path.join(root, dirName)
    let names
    try {
      if (!statSync(dir).isDirectory()) continue
      names = readdirSync(dir).filter((f) => /\.md$/i.test(f))
    } catch {
      continue
    }
    names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    for (const name of names) {
      const slug = name.slice(0, -3)
      const rel = dirName + '/' + name
      let text
      try {
        text = readFileSync(path.join(dir, name), 'utf8')
      } catch (e) {
        errors.push({ file: rel, message: errMessage(e) })
        continue
      }
      let meta = {}
      let body = ''
      try {
        const parsed = parseChapterFile(text)
        meta = parsed.meta
        body = parsed.body
      } catch (e) {
        errors.push({ file: rel, message: errMessage(e) })
        continue
      }
      entries.push({
        slug,
        kind,
        name: typeof meta.name === 'string' && meta.name.trim() !== '' ? meta.name : slug,
        keys: keysOfCard(meta, slug),
        text: body,
        always: meta.lore_always === true,
        priority: typeof meta.lore_priority === 'number' && Number.isFinite(meta.lore_priority) ? meta.lore_priority : 0,
      })
    }
  }
  return { ok: errors.length === 0, entries, errors }
}

/**
 * 端到端：加载 + 挑选，picked 每条带上截到 1200 字的 text，直接可拼进写手上下文。
 * ok = 加载无错（单文件读失败时仍返回其余条目，errors 列出失败文件）。
 * @param {string} novelDir
 * @param {{texts?: string[]|string, budgetChars?: number, exclude?: string[], kinds?: string[], always?: string[], recursive?: boolean}} [options]
 * @returns {{ok: boolean, picked: {slug: string, name: string, kind: string, reason: string, chars: number, text: string}[], usedChars: number, budgetChars: number, errors: {file: string, message: string}[]}}
 */
export function relevantSetting(novelDir, options = {}) {
  const opts = options !== null && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const loaded = loreEntries(novelDir, opts.kinds)
  const sel = selectLore(loaded.entries, opts.texts, {
    budgetChars: opts.budgetChars,
    exclude: opts.exclude,
    always: opts.always,
    recursive: opts.recursive,
  })
  const bySlug = new Map(loaded.entries.map((e) => [e.slug, e]))
  const picked = sel.picked.map((p) => ({
    slug: p.slug,
    name: p.name,
    kind: p.kind,
    reason: p.reason,
    chars: p.chars,
    text: String(bySlug.get(p.slug)?.text ?? '').slice(0, LORE_TEXT_MAX),
  }))
  return { ok: loaded.ok, picked, usedChars: sel.usedChars, budgetChars: sel.budgetChars, errors: loaded.errors }
}
