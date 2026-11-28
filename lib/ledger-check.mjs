/**
 * 【OPTIMIZE】功能 lib/ledger-check.mjs —— 台账防污染校验的磁盘侧入口。
 *
 * lib/ledger-guard.mjs 是纯规则；这里负责把「文件系统事实」喂给它：哪些章真实
 * 存在、已写到第几章、哪些角色有卡。三处调用方共用同一口径：
 *   - 面板 / CLI 的 check（全书体检，幻觉类问题报 error，格式类报 warn）；
 *   - panel-core 的受管账本保存（只校验本次新增/改动的条目，error 即 422）；
 *   - agent 侧守卫 guard.mjs（写账后复查，有问题回提示）。
 * 边界：只读；任何文件读不到按「没有」处理，绝不抛错。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { LEDGER_FILES, createLedgerContext, ledgerRules, parseLedgerText, summarizeIssues, validateLedger } from './ledger-guard.mjs'
import { chapterSortKey, countCjk, parseChapterFile, parseFlatYamlArray, splitFrontmatter } from './novel-parse.mjs'

/** 算「已写到」的正文门槛（去空白 CJK 字数）：低于它视同占位空章。 */
export const WRITTEN_MIN_CHARS = 200
/** 幻觉类问题码：引用不存在的章 / 未来章 / 不存在的角色 / 重复 id / 条目不是对象——这些是 check 里的 error。 */
export const HALLUCINATION_CODES = new Set(['CHAPTER_NOT_FOUND', 'CHAPTER_NOT_WRITTEN', 'UNKNOWN_CHARACTER', 'DUP_ID', 'NOT_OBJECT', 'BAD_CHAPTER_REF', 'NOT_ARRAY'])

export function chapterStems(novelDir) {
  const dir = path.join(path.resolve(novelDir), 'chapters')
  const out = new Set()
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const name of names) if (/\.md$/i.test(name)) out.add(name.replace(/\.md$/i, ''))
  return out
}

/** 已写到的最末章（正文 ≥ WRITTEN_MIN_CHARS 的最后一章）；没有 → null。 */
export function maxWrittenChapter(novelDir) {
  let best = null
  let bestKey = null
  for (const stem of chapterStems(novelDir)) {
    const key = chapterSortKey(stem)
    if (key === null) continue
    let text = ''
    try { text = readFileSync(path.join(path.resolve(novelDir), 'chapters', stem + '.md'), 'utf8') } catch { continue }
    if (countCjk(splitFrontmatter(text).body ?? '') < WRITTEN_MIN_CHARS) continue
    if (bestKey === null || key.vol > bestKey.vol || (key.vol === bestKey.vol && key.num > bestKey.num)) { best = stem; bestKey = key }
  }
  return best
}

/** 角色卡名单：slug（文件名）+ frontmatter 的 name，全部小写比较。 */
export function characterNames(novelDir) {
  const dir = path.join(path.resolve(novelDir), 'characters')
  const out = new Set()
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const name of names) {
    if (!/\.md$/i.test(name)) continue
    const slug = name.replace(/\.md$/i, '')
    out.add(slug.toLowerCase())
    try {
      const meta = parseChapterFile(readFileSync(path.join(dir, name), 'utf8')).meta
      if (meta !== null && typeof meta.name === 'string' && meta.name.trim() !== '') out.add(meta.name.trim().toLowerCase())
    } catch { /* 读不到就只认 slug */ }
  }
  return out
}

/** 构造 ledger-guard 的校验上下文（带缓存的是调用方的事：每次调用现算）。 */
export function ledgerContextOf(novelDir) {
  const stems = chapterStems(novelDir)
  const names = characterNames(novelDir)
  const byNum = new Map()
  for (const stem of stems) {
    const key = chapterSortKey(stem)
    if (key !== null && !byNum.has(key.num)) byNum.set(key.num, stem)
  }
  return createLedgerContext({
    chapterExists: (stem) => stems.has(stem),
    maxWritten: maxWrittenChapter(novelDir),
    characterExists: (who) => names.has(String(who ?? '').trim().toLowerCase()),
    findChapterStem: (num) => byNum.get(num) ?? null,
  })
}

/** 解析账本文本：优先真 YAML（调用方给 yamlParse），否则极简解析器；失败 → null。 */
export function parseLedger(novelDir, file, yamlParse = null) {
  let text = ''
  try { text = readFileSync(path.join(path.resolve(novelDir), file), 'utf8') } catch { return [] }
  if (text.trim() === '' || text.trim() === '[]') return []
  const parsed = typeof yamlParse === 'function' ? parseLedgerText(text, yamlParse) : null
  return Array.isArray(parsed) ? parsed : (parseLedgerText(text, parseFlatYamlArray) ?? [])
}

/**
 * 全书台账体检（check 用）：返回 checkProject 同构的 problems [{ level, file, message }]。
 * 幻觉类（引用了不存在的章/角色等）报 error，格式类（缺字段/枚举/长度）报 warn——
 * 老书的存量格式瑕疵不该把体检刷成满屏错误，但幻觉必须拦。
 */
export function ledgerGuardProblems(novelDir, { yamlParse = null, files = LEDGER_FILES } = {}) {
  const problems = []
  const ctx = ledgerContextOf(novelDir)
  for (const file of files) {
    if (ledgerRules(file) === null) continue
    if (!existsSync(path.join(path.resolve(novelDir), file))) continue
    const entries = parseLedger(novelDir, file, yamlParse)
    if (!Array.isArray(entries)) { problems.push({ level: 'error', file, message: '账本顶层不是数组' }); continue }
    const result = validateLedger(file, entries, ctx)
    for (const issue of result.issues) {
      const level = issue.severity === 'error' && HALLUCINATION_CODES.has(issue.code) ? 'error' : 'warn'
      problems.push({ level, file, message: summarizeIssues([issue], { file }) })
    }
  }
  return problems
}
