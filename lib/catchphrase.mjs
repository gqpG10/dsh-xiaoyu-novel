/**
 * catchphrase —— 口头禅落实检查：角色卡写了口头禅，近期出场的章节里到底说没说（只读）。
 *
 * 为什么：角色卡 frontmatter 里常写「catchphrase: 道友请留步」，可正文写到十有八九
 * 忘了让人物说。本模块只读角色卡与章节正文，统计每个角色「出场几次 / 说了几次」，
 * 只有「出场够多且最近几次一次都没说」才给 warn——偶发漏说不算事，长期不说才是人设掉线。
 *
 * 口径：
 *   - 出场：章节正文（去 frontmatter）里出现角色 name 或 slug（文件名 stem）；
 *   - 说了：该章正文里出现任一口头禅（纯文本匹配，不区分是谁说的）；
 *   - 角色卡 catchphrase 可写成「、」「；」「/」「|」或逗号分隔的字符串、行内列表 [a, b]、
 *     缩进块列表（- a / - b）或块标量（| / >）。novel-parse 的平键解析会把缩进续行
 *     折叠成一串字符串，所以块形态从围栏原文（parseChapterFile().raw）里单独捞。
 *
 * 零依赖：只用 node:path 与本仓库 lib/ 下的解析层。读不到的文件一律按「没有」处理，不抛。
 */

import path from 'node:path'

import { collectChapters, isBlockScalarMarker, parseChapterFile, stripInlineComment } from './novel-parse.mjs'
import { listDirCached, readTextCached } from './read-cache.mjs'

/** 默认回看窗口：最近几次出场。 */
export const DEFAULT_RECENT = 5

/** 口头禅分隔符：顿号 / 中英文分号 / 中英文逗号 / 斜杠 / 竖线。 */
const SPLIT_RE = /[、；;，,/|]+/
/** 空值占位（YAML 常见写法）：不算口头禅。 */
const PLACEHOLDERS = new Set(['~', 'null', 'Null', 'NULL', '-'])
/** frontmatter 里的键行（键名允许带引号）。 */
const KEY_RE = /^['"]?catchphrase['"]?\s*:/

/** 单项清洗：去列表项前缀（- * •）、去包裹引号、去空白。 */
function normalizeItem(value) {
  let s = String(value ?? '').trim()
  if (s === '') return ''
  s = s.replace(/^[-*•]\s+/, '').trim()
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1)
    if (value.trim().startsWith("'")) s = s.replace(/''/g, "'")
  }
  s = s.trim()
  return PLACEHOLDERS.has(s) ? '' : s
}

/**
 * 解析角色卡的 catchphrase 值 → 口头禅列表（去空白、去空项、去重，保持书写顺序）。
 * 接受：字符串（分隔符多项 / 行内 [a, b] / 换行多项）、字符串数组（可嵌一层）、
 * 其他一律按「没写」返回 []。绝不抛。
 * @param {string|string[]|null|undefined} raw
 * @returns {string[]}
 */
export function parseCatchphrase(raw) {
  const out = []
  const seen = new Set()
  const push = (item) => {
    const s = normalizeItem(item)
    if (s === '' || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const one of value) walk(one)
      return
    }
    if (typeof value !== 'string') return
    // 行内列表的方括号只是包装，先剥掉再按分隔符/换行切
    const parts = value.replace(/[\[\]]/g, '').split(/\r?\n/)
    for (const line of parts) {
      for (const part of line.split(SPLIT_RE)) push(part)
    }
  }
  try {
    walk(raw)
  } catch {
    return out
  }
  return out
}

/**
 * 从 frontmatter 围栏原文里捞 catchphrase：键行有值（且不是块标量标记）按行内值解析；
 * 否则把紧随其后、缩进更深的行当块列表 / 块标量正文，一行一项。找不到键返回 []。
 * @param {string|null} raw parseChapterFile().raw
 * @returns {string[]}
 */
function catchphraseFromRaw(raw) {
  if (typeof raw !== 'string' || raw === '') return []
  const lines = raw.split(/\r?\n/)
  let keyLine = -1
  for (let i = 0; i < lines.length; i++) {
    const text = stripInlineComment(lines[i]).replace(/\s+$/, '')
    if (text.length === text.trimStart().length && KEY_RE.test(text.trim())) {
      keyLine = i
      break
    }
  }
  if (keyLine < 0) return []
  const value = stripInlineComment(lines[keyLine]).trim().replace(KEY_RE, '').trim()
  if (value !== '' && !isBlockScalarMarker(value)) {
    // 整体带引号的值先剥引号：否则 "行吧/好吧" 会被分隔符切在引号中间
    const quoted = value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    return parseCatchphrase(quoted ? value.slice(1, -1) : value)
  }
  const block = []
  for (let i = keyLine + 1; i < lines.length; i++) {
    const original = lines[i]
    const text = stripInlineComment(original).replace(/\s+$/, '')
    if (text.trim() === '') continue
    if (text.length === text.trimStart().length) break // 缩进回到 0：块结束
    if (text.trim().startsWith('#')) continue
    block.push(text.trim())
  }
  return parseCatchphrase(block)
}

/** recent 归一：正整数原样，其余（缺省 / 0 / 负数 / 非数字）回落默认 5。 */
function normalizeRecent(recent) {
  const n = Number(recent)
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_RECENT
}

/**
 * 口头禅落实审计（只读）。
 * @param {string} novelDir 小说目录（含 characters/ 与 chapters/）
 * @param {{ recent?: number }} options recent = 回看窗口（最近几次出场），默认 5
 * @returns {{
 *   ok: boolean,
 *   characters: Array<{ slug: string, name: string, catchphrase: string[],
 *     appearances: number, spoken: number, missingRecent: string[] }>,
 *   problems: Array<{ level: 'warn', file: string, message: string }>
 * }}
 *   characters 只列写了口头禅的角色；problems 只在「出场 ≥ recent 且最近 recent 次出场
 *   一次都没说」时产生。characters/ 不存在、目录读不到、novelDir 不合法 → 全空且 ok。
 */
export function catchphraseAudit(novelDir, options = {}) {
  const empty = { ok: true, characters: [], problems: [] }
  if (typeof novelDir !== 'string' || novelDir.trim() === '') return empty
  let dir
  try {
    dir = path.resolve(novelDir)
  } catch {
    return empty
  }
  let cardFiles = []
  try {
    const names = listDirCached(path.join(dir, 'characters'))
    if (names === null) return empty
    cardFiles = names
      .filter((f) => typeof f === 'string' && /\.md$/i.test(f))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  } catch {
    return empty
  }
  const recent = normalizeRecent(options && typeof options === 'object' ? options.recent : undefined)
  let chapters = []
  try {
    chapters = collectChapters(dir) ?? []
  } catch {
    chapters = []
  }
  const characters = []
  const problems = []
  for (const file of cardFiles) {
    let text = null
    try {
      text = readTextCached(path.join(dir, 'characters', file))
    } catch {
      text = null
    }
    if (text === null) continue
    let parsed
    try {
      parsed = parseChapterFile(text)
    } catch {
      continue
    }
    const meta = parsed && parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {}
    const list = catchphraseFromRaw(parsed.raw)
    if (list.length === 0) list.push(...parseCatchphrase(meta.catchphrase))
    if (list.length === 0) continue // 没写口头禅的角色不查、不报
    const slug = file.replace(/\.md$/i, '')
    const name = typeof meta.name === 'string' && meta.name.trim() !== '' ? meta.name.trim() : slug
    const keys = slug === name ? [name] : [name, slug]
    const appearances = []
    const spoken = []
    for (const ch of chapters) {
      const body = typeof ch.body === 'string' ? ch.body : ''
      if (!keys.some((k) => k !== '' && body.includes(k))) continue
      appearances.push(ch.file)
      if (list.some((c) => body.includes(c))) spoken.push(ch.file)
    }
    const window = appearances.slice(-recent)
    const missingRecent = window.filter((f) => !spoken.includes(f))
    characters.push({
      slug,
      name,
      catchphrase: list,
      appearances: appearances.length,
      spoken: spoken.length,
      missingRecent,
    })
    if (appearances.length >= recent && missingRecent.length === window.length && window.length > 0) {
      problems.push({
        level: 'warn',
        file: 'characters/' + file,
        message: '角色「' + name + '」最近 ' + recent + ' 次出场都没出现口头禅「' + list.join('、') + '」',
      })
    }
  }
  return { ok: problems.length === 0, characters, problems }
}

/**
 * 一句中文汇总（给 CLI / 面板状态行用）。入参不是审计结果时也不抛。
 * @param {ReturnType<typeof catchphraseAudit>} audit
 * @returns {string}
 */
export function summarizeCatchphrase(audit) {
  const characters = audit && Array.isArray(audit.characters) ? audit.characters : []
  const problems = audit && Array.isArray(audit.problems) ? audit.problems : []
  if (characters.length === 0) return '口头禅落实：没有角色写口头禅，无需检查'
  if (problems.length === 0) return '口头禅落实：检查了 ' + characters.length + ' 个角色的口头禅，没有告警'
  const names = characters
    .filter((c) => problems.some((p) => p && p.file === 'characters/' + c.slug + '.md'))
    .map((c) => c.name)
  const who = names.length > 0 ? names.join('、') : ''
  return '口头禅落实：' + characters.length + ' 个角色里 ' + problems.length + ' 个最近几次出场没说口头禅' + (who === '' ? '' : '（' + who + '）')
}
