/**
 * chapter-context.mjs —— 3.21.0 每章智能上下文（参考 oh-story「只加载不知道就会写错的信息」）。
 *
 * 为什么：写手写第 N 章时把全书设定全量塞过去，75+ 章的书既超上下文又淹没重点，
 * 还会提前泄底。本模块按章扫描，只输出三类「不知道就会写错」的信息：
 *   1) 本章命中角色（cast-matrix 已有出场数据，直接复用）
 *   2) 本章需推进/回收的伏笔（planted/expected 落在窗口内的）
 *   3) 涉及设定条目（world/setting 里被本章正文或章纲提及关键词命中）
 *
 * 同时输出信息差警戒表：reader_known 晚于本章的伏笔 = 读者还不知道，
 * 写手不得在正文提及；characters 里标 secret 的设定同理。
 *
 * 纯函数 + 只读文件；路由层缓存 30s TTL（cast-matrix 同款策略）。
 */

import path from 'node:path'
import { readTextCached, listDirCached } from './read-cache.mjs'
import { chapterSortKey, parseFlatYamlArray } from './novel-parse.mjs'
import { indexBrief } from './index-brief.mjs'
// 3.59.x N1/N2：设定按需注入 + 角色状态截至本章（都只读，失败不影响其余字段）。
import { relevantSetting } from './lorebook.mjs'
import { asOf, renderAsOf } from './character-state-time.mjs'

/** 伏笔已了结的状态集合（与 lib/foreshadow-audit.mjs 的 CLOSED_STATUS 同口径）。 */
const FORESHADOW_CLOSED = ['resolved', 'abandoned', 'closed', 'dropped']

const ordOfStem = (stem) => {
  const key = chapterSortKey(String(stem ?? '').replace(/\.md$/i, ''))
  return key === null ? null : key.vol * 1e6 + key.num
}

/** 伏笔台账行级读取（与 audit-core 同款轻量解析，坏行跳过）。 */
function readForeshadows(novelDir) {
  const raw = readTextCached(path.join(path.resolve(novelDir), 'foreshadows.yml'))
  if (raw === null) return []
  const out = []
  let cur = null
  for (const line of String(raw).split(/\r?\n/)) {
    const m = /^\s*-?\s*(id|title|status|planted_chapter|reader_known|expected_resolve)\s*:\s*(.*)$/.exec(line)
    if (m === null) continue
    let v = m[2].trim()
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1)
    if (m[1] === 'id') { cur = { id: v }; out.push(cur) }
    else if (cur !== null) cur[m[1]] = v
  }
  return out.filter((e) => String(e.id ?? '') !== '')
}

/** 角色卡名提取（characters/*.yml 的 name/出场名）。 */
function readCastNames(novelDir) {
  const dir = path.join(path.resolve(novelDir), 'characters')
  const files = listDirCached(dir) || []
  const names = []
  for (const f of files) {
    if (!/\.ya?ml$/i.test(f)) continue
    const raw = readTextCached(path.join(dir, f))
    if (raw === null) continue
    const m = /^\s*(?:name|名字)\s*:\s*(.+)$/m.exec(String(raw))
    if (m !== null) {
      let v = m[1].trim()
      if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1)
      names.push({ file: f, name: v })
    }
  }
  return names
}

/**
 * 每章智能上下文。
 * @param {string} novelDir 书目录
 * @param {string} chapterFile 章文件名（如 v02-c076.md）
 * @param {object} castRows cast-matrix 的出场数据（可选；缺省自扫正文）
 * @returns {{ chapter, cast, foreshadows: {due:[],warm:[]}, secrets: [], stats }}
 */
/**
 * 3.57.0 文风规则摘要：写作前该知道的「不能怎么写」。
 * 取自 style.md 的「## 语言」节（最多 12 条），外加当前档位文件的标题与要点。
 */
function buildStyleRules(novelDir) {
  const dir = path.resolve(novelDir)
  const out = { md: '', register: '', points: [] }
  try {
    const md = readTextCached(path.join(dir, 'style.md'))
    if (md) {
      // 只取「## 语言」到下一个「## 」之间（旧写法里 (?=\s*$) 会在首行后就命中，取到空串）
      const m = /^##\s*语言\s*$([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(md)
      if (m) {
        out.md = m[1].split(/\r?\n/)
          .filter((l) => /^-\s+/.test(l.trim()))
          .slice(0, 12)
          .map((l) => l.replace(/^-\s+/, '').trim())
          .join('\n')
      }
    }
  } catch (e) { /* 没 style.md 就只给档位 */ }
  // 当前档位：style.md 的「语言档位」行里会写 style-presets/xxx.md
  try {
    const md = readTextCached(path.join(dir, 'style.md')) || ''
    const m = /style-presets\/([a-z0-9-]+)\.md/.exec(md)
    if (m) {
      out.register = m[1]
      const pre = readTextCached(path.join(dir, 'style-presets', m[1] + '.md'))
      if (pre) {
        out.points = pre.split(/\r?\n/)
          .filter((l) => /^-\s+/.test(l.trim()))
          .slice(0, 8)
          .map((l) => l.replace(/^-\s+/, '').trim())
      }
    }
  } catch (e) { /* 没档位就不带 */ }
  return { md: out.md, register: out.register, points: out.points }
}

export function chapterContext(novelDir, chapterFile, castRows) {
  const dir = path.resolve(novelDir)
  const stem = String(chapterFile ?? '').replace(/\.md$/i, '')
  const ord = ordOfStem(stem)
  const fs = readForeshadows(dir)
  // 正文（命中角色判定兜底用）
  const body = readTextCached(path.join(dir, 'chapters', stem + '.md')) || readTextCached(path.join(dir, stem + '.md')) || ''

  // 1) 命中角色：优先 castRows，兜底正文包含名字
  let cast = []
  if (Array.isArray(castRows)) {
    cast = castRows.filter((r) => r && (r.stem === stem || r.file === stem)).map((r) => r.name || r.id)
  }
  if (cast.length === 0) {
    cast = readCastNames(dir).map((c) => c.name).filter((n) => n.length >= 2 && body.includes(n))
  }

  // 2) 伏笔窗口：本章前后 3 章内 planted 的 = warm（背景记得），expected_resolve 落在
  //    本章或已过期未回收的 = due（本章必须处理）
  const ordNum = (v) => ordOfStem(v)
  const warm = []
  const due = []
  for (const f of fs) {
    // 3.58.6 FIX 终态口径与 foreshadow-audit 对齐：closed / dropped 也算已了结，
    // 否则已回收的伏笔仍被列为「本章必须处理」。
    if (FORESHADOW_CLOSED.includes(String(f.status || '').toLowerCase())) continue
    const p = ordNum(f.planted_chapter)
    const e = ordNum(f.expected_resolve)
    if (e !== null && ord !== null && e <= ord) {
      due.push({ id: f.id, title: f.title || '', expected: f.expected_resolve, status: f.status })
    } else if (p !== null && ord !== null && p <= ord && p >= ord - 3) {
      warm.push({ id: f.id, title: f.title || '', planted: f.planted_chapter })
    }
  }

  // 3) 信息差警戒：reader_known 缺失或晚于本章 → 读者未知，正文禁提
  const secrets = []
  for (const f of fs) {
    if (f.status === 'resolved' || f.status === 'abandoned') continue
    const k = ordNum(f.reader_known)
    const hasRK = 'reader_known' in f
    if (!hasRK || (k !== null && ord !== null && k > ord)) {
      secrets.push({ id: f.id, title: f.title || '', hint: !hasRK ? '未分家：按作者真相处理，读者视角未知' : '读者从 ' + f.reader_known + ' 才知道，本章正文不得提及' })
    }
  }

  // 3.54.0 前情改为读「索引」：index.yml 的章概要就是全书剧情账，
  // 取目标章之前最近 3 章，供写手/模型直接看到前面发生了什么。
  let prevMemory = null
  let prevBrief = null
  let prevBriefText = ''
  try {
    const brief = indexBrief(dir, stem, 3)
    if (brief.ok && brief.count > 0) {
      prevBrief = { count: brief.count, text: brief.text, items: brief.items }
      prevBriefText = brief.text || ''
      // 兼容旧字段：取最后一章当成「上一章摘要」
      const lastOne = brief.items[brief.items.length - 1]
      if (lastOne) {
        prevMemory = {
          chapter: '第 ' + lastOne.num + ' 章 ' + (lastOne.title || ''),
          text: (lastOne.summary || '') + '\n〔' + (lastOne.status || '') + ' · ' + (lastOne.words || '?') + ' 字〕',
        }
      }
    }
  } catch (e) { /* 索引读不到：不带前情 */ }
  // 3.57.0 写作时就知道文风基准：把 style.md 的「## 语言」节 + 当前档位要点带出去，
  // 不再等写完预检才发现跑偏。
  let styleRules = null
  try { styleRules = buildStyleRules(dir) } catch (e) { /* 读不到就空 */ }
  // 3.59.x N1：设定按需注入——拿章纲 + 前情做扫描文本，按触发词挑相关角色卡/世界条目，
  // 带字数预算（默认 4000 字），没命中就不带；exclude 掉已经由出场名单带过的角色。
  let setting = null
  try {
    const scanTexts = [readTextCached(path.join(dir, 'outlines', stem + '.md')) || '', readTextCached(path.join(dir, 'blueprints', stem + '.yml')) || '', prevBriefText || '', body || '']
    const picked = relevantSetting(dir, { texts: scanTexts, budgetChars: 4000, exclude: cast.map((c) => String(c).toLowerCase()) })
    if (picked.ok && picked.picked.length > 0) setting = { entries: picked.picked, usedChars: picked.usedChars, budgetChars: picked.budgetChars }
  } catch { setting = null }
  // 3.59.x N2：角色状态截至本章——写手不必再从五本账里自己拼「到这章为止伤好了没有」。
  let stateAsOf = null
  try {
    const raw = readTextCached(path.join(dir, 'character-states.yml'))
    const arr = raw === null ? [] : (parseFlatYamlArray(raw) || [])
    if (Array.isArray(arr) && arr.length > 0) {
      const view = asOf(arr, stem)
      if (view.characters.length > 0) stateAsOf = { view, text: renderAsOf(view) }
    }
  } catch { stateAsOf = null }
  return {
    chapter: stem,
    cast: Array.from(new Set(cast)),
    foreshadows: { due, warm },
    secrets,
    prevMemory,
    prevBrief,
    styleRules,
    setting,
    stateAsOf,
    stats: { castN: new Set(cast).size, dueN: due.length, warmN: warm.length, secretN: secrets.length, bodyChars: body.length },
  }
}
