/**
 * ai-rewrite-core.mjs —— 体检每一项问题「让 AI 重写」（3.59.x）。
 *
 * 现场：面板「静态体检」列出一长串问题（缺 frontmatter 键、枚举越界、台账引用不存在的
 * 章、合规硬禁词、六节拍缺拍…），用户点了「交给小鱼处理」只能把整张清单复制到对话里，
 * 让 agent 自己找位置、自己改。本模块把「一项问题 → 一次可执行的改写」做成结构化动作：
 *
 *   1) locate(problem)：按问题条目里的位置（file 字段 + message 里的行号 / 引文 /
 *      条目下标）在书里找回目标文件与位置，给出隔离出的原文片段；
 *   2) buildRewritePrompt(problem, target)：生成给 agent 的定点重写指令——只改这一段、
 *      只解决这一条问题、保持格式、不许自行扩大范围；
 *   3) applyRewrite(...)：agent 拿到改写稿后回写时走的闸——原文指纹必须仍是读取时那一份
 *      （否则 409），新文本长度上限（超长视为跑题），成功后返回新旧指纹与逐字 diff 摘要。
 *
 * 目标文件白名单：chapters/ blueprints/ outlines/ characters/ world/ science/ research/
 * 与根目录的账本 yml 及 style.md；其他路径一律拒绝（防把问题清单指向任意文件）。
 * 只读 + 纯函数，不落盘（落盘由路由用 writeAtomic / moveToTrash 完成）。
 */
import path from 'node:path'
import { countCjk, parseChapterFile, splitFrontmatter } from './novel-parse.mjs'

export const REWRITE_FILE_RE = /^(chapters\/[^/]+\.md|blueprints\/[^/]+\.(yml|yaml)|outlines\/[^/]+\.md|characters\/[^/]+\.md|(world|science|research)\/[^/]+\.md|(memories|timeline|foreshadows|clue-board|relations|character-states|project|volumes)\.yml|style\.md)$/
/** 单次重写长度上限（正文）：原文 3 倍且不少于 8000 字——超了基本是跑题或整章重写。 */
export const MAX_REWRITE_CHARS = 8000

export function isRewriteTarget(rel) {
  return typeof rel === 'string' && REWRITE_FILE_RE.test(rel)
}

/** 从消息里找位置线索：行号（第 N 行 / 行 N）、引文（「…」"…"）、条目号（第 N 条）。 */
export function locateHints(message) {
  const text = String(message ?? '')
  const line = [/第\s*(\d+)\s*行/, /行\s*(\d+)/, /line\s*(\d+)/i].reduce((acc, re) => acc ?? (re.exec(text) ? Number(re.exec(text)[1]) : null), null)
  const quoteMatch = /[「“"]((?:[^」”"]|[^」”"]{0,40}){1,200})[」”"]/.exec(text)
  const quote = quoteMatch ? quoteMatch[1].trim() : ''
  const indexMatch = /第\s*(\d+)\s*条/.exec(text)
  return { line: Number.isInteger(line) && line > 0 ? line : null, quote: quote.length >= 2 ? quote : '', index: indexMatch ? Number(indexMatch[1]) : null }
}

/**
 * 在文件文本里隔离出问题所在片段。
 * @returns {{ start: number, end: number, snippet: string, kind: 'line'|'quote'|'entry'|'chapter'|'whole' }}
 */
export function isolate(text, hints) {
  const src = String(text ?? '')
  const lineStarts = [0]
  for (let i = 0; i < src.length; i += 1) if (src[i] === '\n') lineStarts.push(i + 1)
  const at = (h) => (h.line !== null && lineStarts[h.line - 1] !== undefined ? { start: lineStarts[h.line - 1], end: h.line < lineStarts.length ? lineStarts[h.line] : src.length, kind: 'line' } : null)
  if (hints.line !== null) { const r = at(hints); if (r) return { ...r, snippet: src.slice(r.start, r.end) } }
  if (hints.quote !== '') {
    const i = src.indexOf(hints.quote)
    if (i !== -1) {
      // 片段上下文：找到所在段。段落 = 两侧都是空行（或文件首尾）之间的连续行；
      // 找不到段落边界时（比如引文落在 frontmatter 里）退一步只取该行，绝不整文件兜底。
      const prevBlank = src.lastIndexOf('\n\n', i)
      const nextBlank = src.indexOf('\n\n', i)
      const lineStart = src.lastIndexOf('\n', i) + 1
      let lineEnd = src.indexOf('\n', i)
      if (lineEnd === -1) lineEnd = src.length
      let paraStart = prevBlank === -1 ? null : prevBlank + 2
      let paraEnd = nextBlank === -1 ? null : nextBlank
      // 段落边界必须真的把引文夹在中间：start ≤ lineStart 且 lineEnd ≤ end
      const startsOk = paraStart === null ? lineStart === 0 : paraStart <= lineStart
      const endsOk = paraEnd === null ? lineEnd >= src.length : lineEnd <= paraEnd
      if (!startsOk || !endsOk) { paraStart = lineStart; paraEnd = lineEnd }
      return { start: paraStart, end: paraEnd, snippet: src.slice(paraStart, paraEnd), kind: 'quote' }
    }
  }
  if (hints.index !== null && hints.index > 0) {
    const entry = isolateYamlEntry(src, hints.index - 1)
    if (entry) return { ...entry, snippet: src.slice(entry.start, entry.end) }
  }
  return { start: 0, end: src.length, snippet: src, kind: 'whole' }
}

/** 顶层数组 yml 按第 n 个「- key:」块切；找不到返回 null。 */
export function isolateYamlEntry(text, n) {
  const src = String(text ?? '')
  const starts = []
  const re = /^-\s/gm
  let m
  while ((m = re.exec(src)) !== null) starts.push(m.index)
  if (starts.length === 0) return null
  const picked = n < 0 ? null : starts[n]
  if (picked === undefined || picked === null) return null
  const next = starts[n + 1] === undefined ? src.length : starts[n + 1]
  return { start: picked, end: next }
}

/** 生成给 agent 的定点重写指令（一条问题、一段文本、格式不许变）。 */
export function buildRewritePrompt(problem, target) {
  const level = problem?.level === 'error' ? '错误' : '提醒'
  const file = String(target?.rel ?? problem?.file ?? '')
  const snippet = String(target?.snippet ?? '')
  const lines = [
    '【体检定点重写】只解决下面这一条问题，不要顺手改别的段落，不要改情节、人名、对话语义。',
    '',
    '问题（' + level + '）：' + String(problem?.message ?? ''),
    '文件：' + file + (target?.line ? '（第 ' + target.line + ' 行附近）' : ''),
    '',
    '原文片段（只允许改这一段）：',
    '<<<',
    snippet.length > 4000 ? snippet.slice(0, 4000) + '\n…（片段过长已截断，请只就可见部分给改写）' : snippet,
    '>>>',
    '',
    '要求：',
    '1. 保留文件既有格式与写法约定（frontmatter 围栏、两空格缩进、数组「- key:」一行一字段、键名键序不动）；',
    '2. 只处理这条问题指向的症状；改完这段必须比原文更符合规范，而不是更长；',
    '3. 输出格式：先一行「改写：」，随后是改写后的整段；如果这条问题不该靠改正文解决（例如它是账本条目引用了不存在的章），就只回复「建议：」加一句怎么处理；',
    '4. 改完贴上片段的新原文，交给主编调用体检页的「应用改写」按钮回写（原文读出来之后被改过会拒绝回写）。',
  ]
  return lines.join('\n')
}

/** 长度护栏：新文本不得超过原文的 3 倍，且正文类文件绝对不超过 MAX_REWRITE_CHARS（原标题/条目下同理按 3 倍算）。 */
export function checkRewriteSize(before, after) {
  const a = String(before ?? '').length
  const b = String(after ?? '').length
  if (b === 0) return { ok: false, reason: '改写稿是空的' }
  if (a > 0 && b > a * 3 && b > 400) return { ok: false, reason: '改写稿长度是原文的 ' + Math.round(b / a) + ' 倍（上限 3 倍）——多半跑题了' }
  if (b > MAX_REWRITE_CHARS) return { ok: false, reason: '改写稿 ' + b + ' 字超过单次上限 ' + MAX_REWRITE_CHARS + ' 字——请缩到只覆盖问题片段' }
  return { ok: true, reason: '' }
}

/**
 * 把改写片段拼回全文：snippet 必须在 original 的 start 位置逐字一致（防位置漂移）。
 * @returns {{ ok: boolean, text?: string, reason?: string }}
 */
export function spliceRewrite(original, start, snippet, rewritten) {
  const src = String(original ?? '')
  if (!Number.isInteger(start) || start < 0 || start > src.length) return { ok: false, reason: '位置非法' }
  if (src.slice(start, start + snippet.length) !== snippet) return { ok: false, reason: '原文在该位置已与读取时不一致（文件被改过）' }
  return { ok: true, text: src.slice(0, start) + String(rewritten ?? '') + src.slice(start + snippet.length) }
}

/** 逐字 diff 摘要：改动处数与首尾锚点（给面板显示、给审计留痕）。 */
export function diffSummary(before, after) {
  const a = String(before ?? '')
  const b = String(after ?? '')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  const removed = a.slice(head, a.length - tail)
  const added = b.slice(head, b.length - tail)
  const changes = removed.length + added.length
  return {
    changed: changes > 0,
    charsBefore: a.length,
    charsAfter: b.length,
    cjkBefore: countCjk(a),
    cjkAfter: countCjk(b),
    contextBefore: a.slice(Math.max(0, head - 20), head),
    removed: removed.length > 200 ? removed.slice(0, 200) + '…' : removed,
    added: added.length > 200 ? added.slice(0, 200) + '…' : added,
  }
}

/** 章节正文的目标形状（frontmatter 是否完好），给路由层做改写后的健全性检查。 */
export function chapterShapeOk(text) {
  const fence = splitFrontmatter(String(text ?? ''))
  // 片段通常只是正文里的一段（本身不含围栏）：此处只要求改写后的整份文件仍有围栏，
  // 不是要求片段自己带围栏。
  if (fence.raw === null) return { ok: false, reason: '改写后 frontmatter 围栏丢了' }
  return { ok: true, reason: '' }
}

/** 相对路径 → 绝对路径（带白名单校验）。 */
export function resolveTarget(novelDir, rel) {
  if (!isRewriteTarget(rel)) return null
  const dir = path.resolve(String(novelDir ?? ''))
  const abs = path.join(dir, ...String(rel).split('/'))
  const within = path.relative(dir, abs)
  if (within === '' || within.startsWith('..') || path.isAbsolute(within)) return null
  return abs
}
