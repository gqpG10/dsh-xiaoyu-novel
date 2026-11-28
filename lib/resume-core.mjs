/** resume-core —— 断点续写检测（只读）：扫描章节/章纲/账本，找出中断后第一件该做的事 */
/*
 * 为什么：长会话中途中断（正文写了一半、审到一半、定稿维护没做完），下次开工
 * 要自动找到断点。本模块只读不写：按章节顺序过一遍 chapters/，对照 frontmatter
 * status、正文字数、章纲/蓝图、三本账的记账情况与 foreshadows.yml 的回收排期，
 * 产出一份有序的待办清单（points），第一项就是 next。
 *
 * 口径全部复用现有模块，不另起一套：
 *   - 章节：novel-parse.collectChapters（字数 = CJK 计数，与 stats/index 一致）；
 *   - 账本：ledger-stats.chapterLedgerHint（missing 非空即算本章缺记录）；
 *   - 章纲：novel-parse.readOutline；蓝图：chapter-blueprint.readBlueprint + checkSixBeats；
 *   - 伏笔：novel-parse.parseFlatYamlArray + chapterSortKey。
 *
 * 排序：章序优先（断在前面的先续），同一章内 draft → review → ledger → write →
 * outline → foreshadow。所有导出函数对异常输入不抛错：读不到的文件一律按「没有」。
 */

import path from 'node:path'

import { checkSixBeats, readBlueprint } from './chapter-blueprint.mjs'
import { chapterLedgerHint } from './ledger-stats.mjs'
import { chapterSortKey, collectChapters, parseFlatYamlArray, readOutline, readTextOrNull } from './novel-parse.mjs'

/** 默认「写完了」的字数门槛（CJK 字数；低于它算没写完）。 */
export const DEFAULT_MIN_CHAPTER_CHARS = 1500
/**
 * pending 章的「已起笔」门槛：pending 章正文只有几个字（「（待写）」这类占位）时
 * 算没动笔，走 write/outline；超过它才算写了一半被掐断，走 draft。
 */
export const DRAFT_FLOOR_CHARS = 50
/** draft 的 detail 里正文结尾摘要长度。 */
export const TAIL_EXCERPT_CHARS = 200

/** 同一章内各类断点的先后（越靠前越先做）。 */
const KIND_ORDER = { draft: 0, review: 1, ledger: 2, write: 3, outline: 4, foreshadow: 5 }
/** 伏笔的「未回收」状态。 */
const OPEN_FORESHADOW_STATUSES = ['planted', 'progressing']

/** 读 project.yml 的平键映射；读不到/解析不了返回 {}。 */
function readProject(novelDir) {
  const text = readTextOrNull(path.join(novelDir, 'project.yml'))
  const parsed = text === null ? null : parseFlatYamlArray(text)
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

/** 书名：project.yml 的 title，缺省回退目录名。 */
function bookName(novelDir, project) {
  const title = typeof project.title === 'string' ? project.title.trim() : ''
  if (title !== '') return title
  const name = typeof project.name === 'string' ? project.name.trim() : ''
  if (name !== '') return name
  const base = path.basename(path.resolve(novelDir))
  return base === '' ? '（未命名）' : base
}

/** 正文结尾摘要：去换行（空白折叠成单空格）后取末尾 limit 字；空正文给提示。 */
function tailExcerpt(body, limit) {
  const flat = String(body ?? '').replace(/\s+/g, ' ').trim()
  if (flat === '') return ''
  return flat.slice(-limit)
}

/** 章节引用 → 可比较的序：v01-c002 走 chapterSortKey；裸章号无卷信息（vol 记 null）。 */
function refOrdinal(ref) {
  if (typeof ref === 'number' && Number.isInteger(ref)) return { vol: null, num: ref }
  const raw = String(ref ?? '').trim().replace(/\.md$/i, '')
  const key = chapterSortKey(raw)
  if (key !== null) return key
  const m = /^(\d+)-(\d+)$/.exec(raw)
  if (m !== null) return { vol: Number(m[1]), num: Number(m[2]) }
  if (/^\d+$/.test(raw)) return { vol: null, num: Number(raw) }
  return null
}

/** 期望回收章是否已到/已过：扫描范围内有任一章的序 ≥ 期望序即算到期。 */
function isDue(expected, chapters) {
  if (expected === null) return false
  for (const ch of chapters) {
    if (expected.vol === null) {
      if (ch.num !== null && ch.num >= expected.num) return true
      continue
    }
    const key = ch.sortKey
    if (key === null) continue
    if (key.vol > expected.vol || (key.vol === expected.vol && key.num >= expected.num)) return true
  }
  return false
}

/** 期望回收章对应的 stem（找不到已存在的章时，stem 形引用原样返回，裸章号给 null）。 */
function dueChapterRef(expected, chapters) {
  if (expected === null) return null
  for (const ch of chapters) {
    const key = ch.sortKey
    if (expected.vol === null) {
      if (ch.num === expected.num) return ch.stem
    } else if (key !== null && key.vol === expected.vol && key.num === expected.num) return ch.stem
  }
  return expected.vol === null ? null : `v${String(expected.vol).padStart(2, '0')}-c${String(expected.num).padStart(3, '0')}`
}

/** 期望回收章在扫描范围里的落点：第一个序 ≥ 期望序的下标；没有就落在最末章。 */
function dueIndex(expected, chapters) {
  if (expected === null) return chapters.length - 1
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]
    if (expected.vol === null) {
      if (ch.num !== null && ch.num >= expected.num) return i
      continue
    }
    const key = ch.sortKey
    if (key === null) continue
    if (key.vol > expected.vol || (key.vol === expected.vol && key.num >= expected.num)) return i
  }
  return chapters.length - 1
}

/** 读 foreshadows.yml 里未回收的条目（解析不了/不是数组按没有）。 */
function readOpenForeshadows(novelDir) {
  const text = readTextOrNull(path.join(novelDir, 'foreshadows.yml'))
  const parsed = text === null ? null : parseFlatYamlArray(text)
  if (!Array.isArray(parsed)) return []
  return parsed.filter((it) => it !== null && typeof it === 'object' && !Array.isArray(it) && OPEN_FORESHADOW_STATUSES.includes(it.status))
}

/** 章纲是否就绪：outlines/<stem>.md 非空，或蓝图存在且六节拍齐（按项目 beat_mode）。 */
function hasOutline(novelDir, stem, beatMode) {
  const outline = readOutline(novelDir, stem)
  if (outline !== null && String(outline.body ?? '').trim() !== '') return true
  const bp = readBlueprint(novelDir, stem)
  if (bp === null) return false
  if (!checkSixBeats(bp, beatMode).pass) return false
  // 非六节拍模式：checkSixBeats 不看老三填，空蓝图文件不算章纲
  return ['goal', 'conflict', 'hook'].some((k) => String(bp[k] ?? '').trim() !== '')
}

/**
 * 断点续写检测（只读）。
 * @param {string} novelDir novel/ 根目录
 * @param {{minChapterChars?: number, current?: string|null}} options
 *   minChapterChars「写完了」的字数门槛（默认 1500）；current 只扫到指定 stem（含）为止，
 *   缺省取 chapters/ 排序最末一章。
 * @returns {{ok: boolean, reason?: string, book: string|null, written: string|null,
 *   points: {kind: string, chapter: string|null, file: string|null, num: number|null,
 *   words: number, status: string|null, detail: string, action: string}[], next: object|null}}
 */
export function detectResumePoint(novelDir, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const minRaw = Number(opts.minChapterChars)
  const minChapterChars = Number.isFinite(minRaw) && minRaw >= 0 ? minRaw : DEFAULT_MIN_CHAPTER_CHARS
  const empty = { ok: false, reason: '', book: null, written: null, points: [], next: null }

  if (typeof novelDir !== 'string' || novelDir.trim() === '') {
    return { ...empty, reason: '没有指定 novel/ 目录' }
  }
  let chapters
  try {
    chapters = collectChapters(novelDir)
  } catch {
    chapters = null
  }
  let project = {}
  try {
    project = readProject(novelDir)
  } catch {
    project = {}
  }
  const book = bookName(novelDir, project)
  if (chapters === null) {
    return { ...empty, book, reason: `${path.basename(path.resolve(novelDir))}/ 下没有 chapters/ 目录` }
  }

  // current：只扫到指定章（含）为止；写了 .md 后缀也认
  let current = typeof opts.current === 'string' ? opts.current.trim().replace(/\.md$/i, '') : ''
  if (current !== '' && !chapters.some((ch) => ch.stem === current)) {
    return { ...empty, book, reason: `current「${current}」不在 chapters/ 里` }
  }
  if (current === '') current = chapters.length > 0 ? chapters[chapters.length - 1].stem : ''
  const scoped = chapters.filter((ch) => current === '' || compareStems(ch.stem, current) <= 0)

  if (scoped.length === 0) {
    const point = {
      kind: 'outline', chapter: null, file: null, num: null, words: 0, status: null, detail: '',
      action: '还没有章节：先让大纲师出前三章章纲',
    }
    return { ok: true, book, written: null, points: [point], next: point }
  }

  const beatMode = typeof project.beat_mode === 'string' ? project.beat_mode : ''
  const groups = scoped.map(() => [])
  const written = [...scoped].reverse().find((ch) => ch.status !== 'pending' || ch.words >= minChapterChars) ?? null

  for (let i = 0; i < scoped.length; i++) {
    const ch = scoped[i]
    const file = `chapters/${ch.file}`
    const base = { chapter: ch.stem, file, num: ch.num, words: ch.words, status: ch.status }
    const short = ch.words < minChapterChars
    // 待写章只有占位几个字不算起笔（见 DRAFT_FLOOR_CHARS）
    const started = ch.status !== 'pending' || ch.words >= DRAFT_FLOOR_CHARS
    const isDraft = ch.status === 'writing' || (short && ch.status !== 'accepted' && started)
    if (isDraft) {
      const tail = tailExcerpt(ch.body, TAIL_EXCERPT_CHARS)
      const why = ch.status === 'writing'
        ? `状态写作中，已 ${ch.words} 字`
        : `仅 ${ch.words} 字（不足 ${minChapterChars}）`
      groups[i].push({
        ...base, kind: 'draft', action: '续写本章正文',
        detail: tail === '' ? `${why}，正文为空` : `${why}；结尾：${tail}`,
      })
    }
    if (ch.status === 'review') {
      groups[i].push({ ...base, kind: 'review', action: '委派审校', detail: `${ch.words} 字待审` })
    }
    if (ch.status === 'accepted') {
      let hint = null
      try {
        hint = chapterLedgerHint(novelDir, ch.file, ch.num)
      } catch {
        hint = null
      }
      const missing = hint === null || hint.ok === false || !Array.isArray(hint.missing)
        ? ['memories.yml', 'timeline.yml', 'clue-board.yml']
        : hint.missing
      if (missing.length > 0) {
        groups[i].push({ ...base, kind: 'ledger', action: '补定稿维护', detail: `账本缺记录：${missing.join('、')}` })
      }
    }
    if (ch.status === 'pending' && !isDraft) {
      if (hasOutline(novelDir, ch.stem, beatMode)) {
        groups[i].push({
          ...base, kind: 'write', action: '按章纲写正文',
          detail: ch.words > 0 ? `章纲就绪；已有 ${ch.words} 字可接续` : '章纲就绪',
        })
      } else {
        groups[i].push({ ...base, kind: 'outline', action: '先出章纲', detail: '没有章纲也没有蓝图' })
      }
    }
    groups[i].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  }

  // 伏笔回收：未回收且 expected_resolve ≤ 当前章序
  let foreshadows = []
  try {
    foreshadows = readOpenForeshadows(novelDir)
  } catch {
    foreshadows = []
  }
  for (const f of foreshadows) {
    const expected = refOrdinal(f.expected_resolve)
    if (!isDue(expected, scoped)) continue
    const id = String(f.id ?? '').trim()
    const title = typeof f.title === 'string' ? f.title.trim() : ''
    const chapter = dueChapterRef(expected, scoped)
    const num = expected.vol === null ? expected.num : expected.num
    const ref = chapter ?? (expected.vol === null ? `第${expected.num}章` : `${expected.vol}-${expected.num}`)
    groups[dueIndex(expected, scoped)].push({
      kind: 'foreshadow', chapter, file: 'foreshadows.yml', num: chapter === null ? null : num,
      words: 0, status: String(f.status), action: '回收或改期',
      detail: `伏笔 ${id !== '' ? id : '（缺 id）'}${title !== '' ? `「${title}」` : ''}（${f.status}）排期 ${ref} 已到期`,
    })
  }

  const points = groups.flat()
  return { ok: true, book, written: written === null ? null : written.stem, points, next: points[0] ?? null }
}

/** 两章 stem 的先后：按 chapterSortKey，不合规范的沉底（返回 -1/0/1）。 */
function compareStems(a, b) {
  const ka = chapterSortKey(a)
  const kb = chapterSortKey(b)
  if (ka !== null && kb !== null) return ka.vol !== kb.vol ? (ka.vol < kb.vol ? -1 : 1) : (ka.num === kb.num ? 0 : ka.num < kb.num ? -1 : 1)
  if (ka !== null) return -1
  if (kb !== null) return 1
  return a === b ? 0 : a.localeCompare(b, 'en', { numeric: true }) < 0 ? -1 : 1
}

/** 「第 N 章」标签：优先全局章号，其次 stem，都没有给「无章节」。 */
function chapterLabel(point) {
  if (Number.isInteger(point.num)) return `第 ${point.num} 章`
  if (typeof point.chapter === 'string' && point.chapter !== '') return `第 ${point.chapter} 章`
  return '无章节'
}

/**
 * 把检测结果渲染成给 agent/人读的多行文本。
 * @param {ReturnType<typeof detectResumePoint>|null|undefined} result
 * @returns {string}
 */
export function renderResume(result) {
  if (result === null || typeof result !== 'object') return '断点：无法检测（没有检测结果）'
  if (result.ok !== true) return `断点：无法检测——${typeof result.reason === 'string' && result.reason !== '' ? result.reason : '未知原因'}`
  const points = Array.isArray(result.points) ? result.points : []
  if (points.length === 0) return '没有待续的工作：全部章节已定稿。'
  const book = typeof result.book === 'string' ? result.book : '（未命名）'
  const head = `断点：《${book}》写到 ${typeof result.written === 'string' ? result.written : '（尚无正文）'}，共 ${points.length} 处待续`
  const lines = points.map((p) => {
    const point = p !== null && typeof p === 'object' ? p : {}
    const action = typeof point.action === 'string' ? point.action : ''
    const detail = typeof point.detail === 'string' ? point.detail.trim() : ''
    return `· [${String(point.kind ?? '?')}] ${chapterLabel(point)}：${action}${detail !== '' ? `（${detail}）` : ''}`
  })
  return [head, ...lines].join('\n')
}
