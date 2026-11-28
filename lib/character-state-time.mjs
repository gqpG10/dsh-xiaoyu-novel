/**
 * character-state-time.mjs —— 角色状态按属性时序化（N2，3.59.x）。
 *
 * 现状：character-states.yml 每条只有 { chapter, character, note（一句话自由文本） }，
 * 交接时写手只能拿「整串一句话」，没法问「到这章为止他的伤势/位置/持有物是什么」。
 * 本模块不换格式、只加字段：新条目可写 { attrs: { 伤势: '左臂包扎', 位置: '城北' } }，
 * 旧条目（只有 note）照常读、照常生效——attrs 缺省时从 note 里按「键：值 / 键=值」
 * 松散抽取，抽不到就当没有，绝不把 note 整句塞进某个属性。
 *
 * 读法：
 *   - asOf(states, chapter) → 截至该章（含）最后一个值：{ character: { 属性: { value, chapter, source } } }；
 *   - history(states, character?) → 每个属性的变化链（值变化才记一条，重复值忽略）；
 *   - renderAsOf(view) → 给交接卡/写作卡的多行文本。
 * 只读、纯函数，不碰磁盘。
 */
import { chapterSortKey } from './novel-parse.mjs'

/** 章序比较键：vNN-cNNN → vol*1e6+num；裸章号 → 0*1e6+n；认不出 → null。 */
export function ordOf(ref) {
  if (ref === null || ref === undefined) return null
  const s = String(ref).trim().replace(/\.md$/i, '')
  const k = chapterSortKey(s)
  if (k !== null) return k.vol * 1e6 + k.num
  if (/^\d+$/.test(s)) return Number(s)
  return null
}

/** 从自由文本 note 松散抽取属性：只认「键：值」/「键=值」，键限 2-8 字、不含标点。 */
export function attrsFromNote(note) {
  const out = {}
  const text = String(note ?? '')
  for (const m of text.matchAll(/([\u4e00-\u9fa5A-Za-z]{2,8})\s*[:：=]\s*([^,，;；。\s]{1,40})/g)) {
    const key = m[1].trim()
    const value = m[2].trim()
    if (key === '' || value === '' || /^(如下|以下|其中)$/.test(key)) continue
    if (!(key in out)) out[key] = value
  }
  return out
}

/** 一条状态记录 → { key, value, chapter } 列表（attrs 优先，note 抽取兜底）。 */
export function attributesOf(entry) {
  const chapter = String(entry?.chapter ?? entry?.file ?? '').replace(/\.md$/i, '')
  const attrs = entry !== null && typeof entry === 'object' && entry.attrs !== null && typeof entry.attrs === 'object' && !Array.isArray(entry.attrs) ? entry.attrs : null
  const fromNote = attrs === null ? attrsFromNote(entry?.note) : {}
  const source = attrs !== null ? attrs : fromNote
  const out = []
  for (const [k, v] of Object.entries(source)) {
    if (v === null || v === undefined || String(v).trim() === '') continue
    out.push({ key: String(k).trim(), value: String(v).trim(), chapter })
  }
  return out
}

/** 规范化整份账本：按章序稳定排序，丢弃没有章号/没有角色名的条目。 */
export function normalizeStates(states) {
  const list = (Array.isArray(states) ? states : [])
    .filter((s) => s !== null && typeof s === 'object' && typeof s.character === 'string' && s.character.trim() !== '')
    .map((s) => ({ entry: s, ord: ordOf(s.chapter) ?? Number.MAX_SAFE_INTEGER }))
  list.sort((a, b) => a.ord - b.ord)
  return list.map((x) => x.entry)
}

/**
 * 截至某章的状态视图。
 * @returns {{ asOf: string, characters: Array<{ character, attrs: Array<{key,value,chapter,source}>, note, chapter }> }}
 */
export function asOf(states, chapter) {
  const limit = ordOf(chapter)
  const sorted = normalizeStates(states)
  const chars = new Map()
  for (const entry of sorted) {
    const ord = ordOf(entry.chapter)
    if (ord !== null && limit !== null && ord > limit) continue
    const name = entry.character.trim()
    if (!chars.has(name)) chars.set(name, { character: name, values: new Map(), note: '', chapter: '' })
    const slot = chars.get(name)
    for (const a of attributesOf(entry)) slot.values.set(a.key, { value: a.value, chapter: a.chapter, source: entry.attrs ? 'attrs' : 'note' })
    // note 只留最近一条（一句话处境），不参与属性
    if (typeof entry.note === 'string' && entry.note.trim() !== '') { slot.note = entry.note.trim(); slot.chapter = a_chapter(entry) }
  }
  return {
    asOf: String(chapter ?? '').replace(/\.md$/i, '') || '',
    characters: [...chars.values()].map((c) => ({ character: c.character, attrs: [...c.values.entries()].map(([key, v]) => ({ key, ...v })), note: c.note, chapter: c.chapter })),
  }
}
function a_chapter(entry) { return String(entry?.chapter ?? '').replace(/\.md$/i, '') }

/** 属性变化链：值真正变化才记一条。 */
export function history(states, character) {
  const sorted = normalizeStates(states)
  const only = typeof character === 'string' && character.trim() !== '' ? character.trim() : null
  const chains = new Map()
  for (const entry of sorted) {
    const name = entry.character.trim()
    if (only !== null && name !== only) continue
    for (const a of attributesOf(entry)) {
      const k = name + '\u0000' + a.key
      if (!chains.has(k)) chains.set(k, { character: name, key: a.key, changes: [] })
      const chain = chains.get(k)
      const last = chain.changes[chain.changes.length - 1]
      if (last && last.value === a.value) continue
      chain.changes.push({ chapter: a.chapter, value: a.value, from: last ? last.value : null })
    }
  }
  return [...chains.values()].filter((c) => c.changes.length > 0)
}

/** 交接卡/写作卡用：截至某章的每个角色一行，属性用「·」连接。 */
export function renderAsOf(view) {
  const chars = (view && Array.isArray(view.characters)) ? view.characters : []
  if (chars.length === 0) return ''
  const lines = ['## 角色状态（截至 ' + (view.asOf || '本章') + '）']
  for (const c of chars) {
    const attrText = c.attrs.map((a) => a.key + '：' + a.value + '（' + a.chapter + '）').join(' · ')
    lines.push('- ' + c.character + '：' + (attrText || '（这章之前没有属性记录）') + (c.note ? ' ｜ 处境：' + c.note : ''))
  }
  return lines.join('\n')
}
