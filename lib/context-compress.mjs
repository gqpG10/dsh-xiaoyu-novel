/**
 * 【OPTIMIZE】上下文压缩 lib/context-compress.mjs —— 长会话 / 大段历史 / 超长设定的纯函数摘要压缩，控制上下文长度、保留关键信息
 *
 * 为什么：写作卡、前章结尾、历史消息、设定集拼进提示词时动辄上万字，模型
 * 的注意力和费用都花在无关的中段；而「开头定调、结尾衔接」才是真正要用
 * 的部分。这里不调模型、不做语义摘要，只按结构（段落 / 句子 / 标题）做
 * 确定性的裁剪，保证零成本、可测试、每次结果一致。
 *
 * 做法：
 *   - 字数一律按「去空白字符数」计（countChars），预算 maxChars 也是这个口径；
 *   - 文本按空行切段，逐段装进预算；装不下的一段才切，切点优先落在句末标点
 *     （。！？!?…）之后，其次行尾，最后才硬切；被省略处插一行「…（…省略 N 字）…」；
 *   - balanced 先装头部 60%、再用剩余 40% 从尾部往回装，保证「接得上」；
 *   - outline 只留 markdown 标题行 + 每个标题下第一段非空行的前 80 字；
 *   - 列表 / 历史保留头尾、丢弃中段，并把中段前几项的名字列进摘要行；
 *   - budgetBlocks 按权重分预算，富余再分给超预算的块（最多 3 轮），
 *     预算够时每块至少 200 字；
 *   - compressWritingCard 按写作卡固定结构分节，各节用不同策略压。
 *
 * 边界：
 *   - compressText 的标记行不计入预算（结果可能比 maxChars 多出标记行的字数）；
 *     其余带预算的入口（summarizeHistory / budgetBlocks / 写作卡各节）用内部
 *     的 compressWithin，连标记一起压进预算；
 *   - 纯函数、不读写文件、不打印日志；任何非法输入都归一化后处理，不抛异常；
 *   - outline 模式把任何以 # 开头的行当标题（代码块里的 # 也会被当成标题）；
 *   - 无法在句末 / 行尾断开时：头部至少留 10 字才硬切，否则整段丢弃；
 *     尾部只要预算 ≥ 1 字就硬切（尾部要的是「接得上」）。
 */

const DEFAULT_MAX_CHARS = 2000
const BALANCED_HEAD_RATIO = 0.6
const OUTLINE_EXCERPT = 80
const HEAD_MIN_STUB = 10
const TAIL_MIN_STUB = 1
const SUMMARY_ITEMS = 5
const SUMMARY_ITEM_CHARS = 24
const DEFAULT_MAX_ITEMS = 20
const DEFAULT_HISTORY_ITEMS = 12
const DEFAULT_HISTORY_HEAD = 2
const DEFAULT_HISTORY_CHARS = 160
const DEFAULT_MAX_TOTAL = 6000
const MIN_BLOCK_BUDGET = 200
const REDISTRIBUTE_ROUNDS = 3
const LIST_ITEM_CHARS = 40

const SPACE_RE = /\s/
/** CJK：部首、假名、汉字（基本区 + 扩展 A）、谚文、兼容区、全角形。 */
const CJK_RE = /[\u2E80-\u2EFF\u3000-\u303F\u3040-\u30FF\u3100-\u312F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/
/** 句末标点（规格指定）。 */
const SENTENCE_PUNCT = new Set(['。', '！', '？', '！', '?', '!', '…', '．'])
/** 句末标点之后常跟的收尾符号，断句时一并留在前半句，避免引号落单。 */
const CLOSERS = new Set(['”', '’', '」', '』', '）', '】', '》', '〉', '"', "'", ')', ']'])
/** 句末标点 + 收尾符号：连续的一串算一个断点。 */
const STOP = new Set([...SENTENCE_PUNCT, ...CLOSERS])
/** 段落分隔：一个或多个空白行（行内只允许空格 / 制表符）。 */
const PARA_SEP = /(?:^[ \t]*\r?\n(?:[ \t]*\r?\n)*|\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*)/g
const HEADING_RE = /^#{1,6}(?=\s|$)/
const SECTION_TITLE_RE = /^## (?!#)/
const LIST_LINE_RE = /^-\s/
/** 硬切后头部不该以这些开头符号收尾（否则引号落单）。 */
const OPENERS = new Set(['「', '“', '『', '（', '《', '【', '‘', '(', '['])
/** 硬切后尾部不该以这些符号开头（否则一上来就是孤零零的句号 / 逗号）。 */
const LEAD_STRIP = new Set([...SENTENCE_PUNCT, '，', ',', '、', '；', ';', '：', ':'])

// ── 计数 ─────────────────────────────────────────────────────────────────

/**
 * 去空白后的字符数（按码点计，表情等增补平面字符算 1 个）。
 * @param {unknown} text
 * @returns {number} 非字符串返回 0
 */
export function countChars(text) {
  if (typeof text !== 'string') return 0
  let n = 0
  for (const ch of text) if (!SPACE_RE.test(ch)) n += 1
  return n
}

/**
 * 粗估 token：ceil(CJK 字符数 × 0.7 + 其他非空白字符数 ÷ 4)。
 * @param {unknown} text
 * @returns {number} 非字符串返回 0
 */
export function estimateTokens(text) {
  if (typeof text !== 'string') return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (SPACE_RE.test(ch)) continue
    if (CJK_RE.test(ch)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk * 0.7 + other / 4)
}

// ── 内部工具 ───────────────────────────────────────────────────────────────

/** 取前 n 个字符（按码点）。 */
function clip(str, n) {
  const s = typeof str === 'string' ? str : ''
  return Array.from(s).slice(0, Math.max(0, n)).join('')
}

/** 读正数选项：有限且 > 0 的数字才有效，否则默认值。 */
function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function nonNegativeInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

function marker(kind, n) {
  if (kind === 'head') return '…（后续省略 ' + n + ' 字）…'
  if (kind === 'tail') return '…（前面省略 ' + n + ' 字）…'
  return '…（中间省略 ' + n + ' 字）…'
}

/**
 * 分析一个段落：逐码点的去空白累计数 + 可断点。
 * 断点 = 一串（句末标点 + 收尾符号）之后；英文句点后接空白也算句末。
 */
function analyzeParagraph(text) {
  const chars = Array.from(text)
  const cum = new Array(chars.length + 1)
  const boundaries = []
  const lineEnds = []
  let n = 0
  let run = 0
  let runHasPunct = false
  for (let i = 0; i < chars.length; i += 1) {
    cum[i] = n
    const ch = chars[i]
    if (!SPACE_RE.test(ch)) n += 1
    if (STOP.has(ch)) {
      if (run === 0) runHasPunct = false
      run += 1
      if (SENTENCE_PUNCT.has(ch)) runHasPunct = true
    } else {
      if (run > 0 && runHasPunct) boundaries.push(i)
      run = 0
      runHasPunct = false
      if (ch === '.') {
        let j = i + 1
        while (j < chars.length && CLOSERS.has(chars[j])) j += 1
        if (j === chars.length || SPACE_RE.test(chars[j])) boundaries.push(j)
      }
    }
    if (ch === '\n') lineEnds.push(i + 1)
  }
  cum[chars.length] = n
  if (run > 0 && runHasPunct) boundaries.push(chars.length)
  return { text, chars, cum, boundaries, lineEnds, count: n, sep: '' }
}

/** 按空行切段；sep 是该段之后的空白行（原文）。 */
function splitParagraphs(text) {
  const out = []
  let last = 0
  PARA_SEP.lastIndex = 0
  let m
  while ((m = PARA_SEP.exec(text)) !== null) {
    if (m[0].length === 0) {
      PARA_SEP.lastIndex += 1
      continue
    }
    if (m.index > last) {
      const p = analyzeParagraph(text.slice(last, m.index))
      p.sep = m[0]
      out.push(p)
    }
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(analyzeParagraph(text.slice(last)))
  return out
}

/**
 * 从段首取 ≤ budget 字。优先在句末（其次行尾）断开；但若那样连一半预算都用不上，
 * 说明后面是一整行没有断点的长文本——改为硬切到预算（预算 ≥ HEAD_MIN_STUB），
 * 否则退回句末 / 行尾断点，再没有就整段丢弃。
 */
function headCut(para, budget) {
  if (para.count <= budget) return { text: para.text, kept: para.count, cut: para.chars.length }
  let soft = -1
  for (const b of para.boundaries) {
    if (para.cum[b] > budget) break
    if (para.cum[b] > 0) soft = b
  }
  if (soft < 0) {
    for (const b of para.lineEnds) {
      if (para.cum[b] > budget) break
      if (para.cum[b] > 0) soft = b
    }
  }
  if (soft < 0 || para.cum[soft] < budget * 0.5) {
    if (budget >= HEAD_MIN_STUB) {
      let hard = -1
      for (let i = 0; i < para.chars.length; i += 1) {
        if (para.cum[i] <= budget) hard = i
        else break
      }
      let text = hard < 0 ? '' : para.chars.slice(0, hard).join('').trimEnd()
      while (text !== '' && OPENERS.has(text[text.length - 1])) text = text.slice(0, -1).trimEnd()
      if (text !== '') return { text, kept: countChars(text), cut: Array.from(text).length }
    }
    if (soft < 0) return null
  }
  return { text: para.chars.slice(0, soft).join('').trimEnd(), kept: para.cum[soft], cut: soft }
}

/**
 * 从段尾取 ≤ budget 字。规则与 headCut 对称：句末（其次行尾）断点能用上一半预算就用它，
 * 否则硬切到预算（尾部预算 ≥ 1 字就切，因为尾部要的是「接得上」）。
 */
function tailCut(para, budget) {
  if (para.count <= budget) return { text: para.text, kept: para.count, cut: 0 }
  let soft = -1
  for (const b of para.boundaries) {
    if (b === 0 || b >= para.chars.length) continue
    if (para.count - para.cum[b] <= budget) {
      soft = b
      break
    }
  }
  if (soft < 0) {
    for (const b of para.lineEnds) {
      if (b === 0 || b >= para.chars.length) continue
      if (para.count - para.cum[b] <= budget) {
        soft = b
        break
      }
    }
  }
  if (soft < 0 || para.count - para.cum[soft] < budget * 0.5) {
    if (budget >= TAIL_MIN_STUB) {
      let hard = -1
      for (let i = 0; i < para.chars.length; i += 1) {
        if (para.count - para.cum[i] <= budget) {
          hard = i
          break
        }
      }
      let text = hard < 0 ? '' : para.chars.slice(hard).join('').trimStart()
      while (text !== '' && LEAD_STRIP.has(text[0])) text = text.slice(1).trimStart()
      if (text !== '') {
        const length = Array.from(text).length
        return { text, kept: countChars(text), cut: para.chars.length - length }
      }
    }
    if (soft < 0) return null
  }
  return { text: para.chars.slice(soft).join('').trimStart(), kept: para.count - para.cum[soft], cut: soft }
}

/** 从 paras[from..] 往后按预算装整段，装不下的一段尝试切前半。 */
function takeHead(paras, from, budget) {
  const full = []
  let used = 0
  let i = from
  while (i < paras.length && used + paras[i].count <= budget) {
    full.push(paras[i])
    used += paras[i].count
    i += 1
  }
  let partial = null
  let partialIndex = -1
  if (i < paras.length && used < budget) {
    const cut = headCut(paras[i], budget - used)
    if (cut !== null) {
      partial = cut
      partialIndex = i
      used += cut.kept
    }
  }
  return { full, partial, partialIndex, used, next: partial ? i + 1 : i }
}

/** 从 paras[..upto] 往前按预算装整段，装不下的一段尝试切后半。 */
function takeTail(paras, upto, budget) {
  const full = []
  let used = 0
  let i = upto - 1
  while (i >= 0 && used + paras[i].count <= budget) {
    full.unshift(paras[i])
    used += paras[i].count
    i -= 1
  }
  let partial = null
  let partialIndex = -1
  if (i >= 0 && used < budget) {
    const cut = tailCut(paras[i], budget - used)
    if (cut !== null) {
      partial = cut
      partialIndex = i
      used += cut.kept
    }
  }
  return { full, partial, partialIndex, used }
}

/** 把整段（含原分隔）+ 可选的半段拼成文本。 */
function renderHead(taken) {
  let out = ''
  taken.full.forEach((p, k) => {
    out += p.text
    if (k + 1 < taken.full.length) out += p.sep === '' ? '\n\n' : p.sep
  })
  if (taken.partial !== null) out += (out === '' ? '' : '\n\n') + taken.partial.text
  return out
}

function renderTail(taken) {
  let out = ''
  if (taken.partial !== null) out += taken.partial.text
  taken.full.forEach((p) => {
    out += (out === '' ? '' : '\n\n') + p.text
  })
  return out
}

/** 核心裁剪：返回头部文本、尾部文本与省略字数（不含标记）。 */
function compressCore(text, maxChars, mode) {
  const len = countChars(text)
  const paras = splitParagraphs(text)
  if (mode === 'keep-head') {
    const h = takeHead(paras, 0, maxChars)
    return { head: renderHead(h), tail: '', omitted: len - h.used }
  }
  if (mode === 'keep-tail') {
    const t = takeTail(paras, paras.length, maxChars)
    return { head: '', tail: renderTail(t), omitted: len - t.used }
  }
  const headBudget = Math.ceil(maxChars * BALANCED_HEAD_RATIO)
  const tailBudget = maxChars - headBudget
  const h = takeHead(paras, 0, headBudget)
  let tailParas = paras.slice(h.next)
  if (h.partial !== null) {
    // 被切过的那一段：剩余部分仍可被尾部取用
    const rest = paras[h.partialIndex].chars.slice(h.partial.cut).join('').trimStart()
    if (countChars(rest) > 0) tailParas = [analyzeParagraph(rest), ...tailParas]
  }
  const t = takeTail(tailParas, tailParas.length, tailBudget)
  return { head: renderHead(h), tail: renderTail(t), omitted: len - h.used - t.used }
}

/** markdown 提纲：标题行全留 + 每个标题下第一段非空行的前 80 字（首个标题前的正文同样处理）。 */
function buildOutline(text) {
  const out = []
  let hasExcerpt = false
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    if (HEADING_RE.test(line)) {
      out.push(line)
      hasExcerpt = false
    } else if (!hasExcerpt && line.trim() !== '') {
      out.push(clip(line.trimStart(), OUTLINE_EXCERPT))
      hasExcerpt = true
    }
  }
  return out.join('\n')
}

/**
 * 压到 maxChars 以内且「连标记行一起算」：compressText 的标记行不计预算，
 * 这里超了就把内容预算再收一点重压（最多 4 次）。
 */
function compressWithin(text, maxChars, mode) {
  let out = compressText(text, { maxChars, mode })
  for (let i = 0; i < 4 && countChars(out) > maxChars; i += 1) {
    const inner = maxChars - (countChars(out) - maxChars) - 1
    if (inner < 1) break
    out = compressText(text, { maxChars: inner, mode })
  }
  return out
}

// ── 导出：文本 ─────────────────────────────────────────────────────────────

/**
 * 压缩一段文本到 maxChars（去空白字符数）以内。
 * @param {unknown} text
 * @param {{ maxChars?: number, mode?: 'keep-head'|'keep-tail'|'balanced'|'outline' }} [options]
 * @returns {string} 非字符串返回 ''；maxChars ≤ 0 或原长不超预算时原样返回
 */
export function compressText(text, options = {}) {
  if (typeof text !== 'string') return ''
  const opts = options !== null && typeof options === 'object' ? options : {}
  const maxChars = typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars) ? opts.maxChars : DEFAULT_MAX_CHARS
  const mode = typeof opts.mode === 'string' && ['keep-head', 'keep-tail', 'balanced', 'outline'].includes(opts.mode) ? opts.mode : 'balanced'
  if (maxChars <= 0) return text
  const len = countChars(text)
  if (len <= maxChars) return text

  if (mode === 'outline') {
    const outline = buildOutline(text)
    let kept = outline
    if (countChars(outline) > maxChars) kept = renderHead(takeHead(splitParagraphs(outline), 0, maxChars))
    const omitted = len - countChars(kept)
    if (omitted <= 0) return kept
    return kept === '' ? marker('middle', omitted) : kept + '\n\n' + marker('middle', omitted)
  }

  const core = compressCore(text, maxChars, mode)
  const mark = marker(mode === 'keep-head' ? 'head' : mode === 'keep-tail' ? 'tail' : 'middle', core.omitted)
  if (mode === 'keep-head') return core.head === '' ? mark : core.head + '\n\n' + mark
  if (mode === 'keep-tail') return core.tail === '' ? mark : mark + '\n\n' + core.tail
  return [core.head, mark, core.tail].filter((s) => s !== '').join('\n\n')
}

// ── 导出：列表 / 历史 ──────────────────────────────────────────────────────

/**
 * 压缩一个列表：保留开头 keepHead 项 + 结尾其余预算项，中段压成一行摘要。
 * @param {unknown} items
 * @param {{ maxItems?: number, keepHead?: number, itemToText?: (x: any) => string, maxCharsPerItem?: number, summarizeMiddle?: boolean }} [options]
 * @returns {{ items: any[], dropped: number, summary: string, originalCount: number }}
 */
export function compressList(items, options = {}) {
  if (!Array.isArray(items)) return { items: [], dropped: 0, summary: '', originalCount: 0 }
  const opts = options !== null && typeof options === 'object' ? options : {}
  const maxItems = typeof opts.maxItems === 'number' && Number.isFinite(opts.maxItems) ? Math.floor(opts.maxItems) : DEFAULT_MAX_ITEMS
  const originalCount = items.length
  if (maxItems <= 0 || originalCount <= maxItems) {
    return { items: items.slice(), dropped: 0, summary: '', originalCount }
  }
  const keepHead = Math.min(maxItems, nonNegativeInt(opts.keepHead, Math.ceil(maxItems / 2)))
  const tailCount = maxItems - keepHead
  const head = items.slice(0, keepHead)
  const middle = items.slice(keepHead, originalCount - tailCount)
  const kept = tailCount > 0 ? head.concat(items.slice(originalCount - tailCount)) : head
  const dropped = middle.length
  let summary = ''
  if (dropped > 0 && opts.summarizeMiddle !== false) {
    const toText = typeof opts.itemToText === 'function' ? opts.itemToText : (x) => String(x)
    const perItem = positive(opts.maxCharsPerItem, SUMMARY_ITEM_CHARS)
    const limit = Math.min(SUMMARY_ITEM_CHARS, Math.floor(perItem))
    const parts = middle.slice(0, SUMMARY_ITEMS).map((x) => {
      let s
      try {
        const r = toText(x)
        s = typeof r === 'string' ? r : r === null || r === undefined ? '' : String(r)
      } catch {
        s = ''
      }
      s = clip(s.trim(), limit)
      return s === '' ? '（空）' : s
    })
    summary = '…（中间省略 ' + dropped + ' 条：' + parts.join('；') + (dropped > SUMMARY_ITEMS ? '…' : '') + '）…'
  }
  return { items: kept, dropped, summary, originalCount }
}

/** 历史条目归一化：{ role, text|content } 或纯字符串 → { role, text }。 */
function normalizeEntry(entry) {
  if (typeof entry === 'string') return { role: 'unknown', text: entry }
  if (entry === null || typeof entry !== 'object') return null
  let role = typeof entry.role === 'string' && entry.role !== '' ? entry.role : 'unknown'
  let text = ''
  if (typeof entry.text === 'string') text = entry.text
  else if (typeof entry.content === 'string') text = entry.content
  else if (Array.isArray(entry.content)) {
    text = entry.content
      .map((part) => (typeof part === 'string' ? part : part !== null && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
      .join('')
  } else if (entry.content !== undefined && entry.content !== null) text = String(entry.content)
  else if (entry.text !== undefined && entry.text !== null) text = String(entry.text)
  return { role, text }
}

/**
 * 压缩对话历史：开头 keepHead 条 + 结尾其余预算条原样保留，中段压成一行摘要。
 * @param {unknown} entries  [{ role, text }] / [{ role, content }] / string[]
 * @param {{ maxItems?: number, keepHead?: number, maxCharsPerItem?: number }} [options]
 * @returns {{ entries: { role: string, text: string, compressed: boolean }[], summary: string, originalCount: number, keptCount: number, droppedCount: number }}
 */
export function summarizeHistory(entries, options = {}) {
  const empty = { entries: [], summary: '', originalCount: 0, keptCount: 0, droppedCount: 0 }
  if (!Array.isArray(entries)) return empty
  const opts = options !== null && typeof options === 'object' ? options : {}
  const maxItems = typeof opts.maxItems === 'number' && Number.isFinite(opts.maxItems) ? Math.floor(opts.maxItems) : DEFAULT_HISTORY_ITEMS
  const maxCharsPerItem = positive(opts.maxCharsPerItem, DEFAULT_HISTORY_CHARS)
  const normalized = []
  for (const e of entries) {
    const n = normalizeEntry(e)
    if (n !== null) normalized.push(n)
  }
  const originalCount = normalized.length
  let kept = normalized
  let summary = ''
  if (maxItems > 0 && originalCount > maxItems) {
    const keepHead = Math.min(maxItems, nonNegativeInt(opts.keepHead, DEFAULT_HISTORY_HEAD))
    const res = compressList(normalized, {
      maxItems,
      keepHead,
      maxCharsPerItem: SUMMARY_ITEM_CHARS,
      itemToText: (x) => x.role + '：' + x.text.replace(/\s+/g, ' ').trim(),
    })
    kept = res.items
    summary = res.summary
  }
  const out = kept.map((e) => {
    if (countChars(e.text) > maxCharsPerItem) {
      return { role: e.role, text: compressWithin(e.text, maxCharsPerItem, 'keep-head'), compressed: true }
    }
    return { role: e.role, text: e.text, compressed: false }
  })
  return { entries: out, summary, originalCount, keptCount: out.length, droppedCount: originalCount - out.length }
}

// ── 导出：按权重分预算 ─────────────────────────────────────────────────────

/**
 * 给一组文本块分配总预算并各自压缩。
 * @param {unknown} blocks [{ name, text, weight, mode }]
 * @param {{ maxTotalChars?: number }} [options]
 * @returns {{ blocks: { name: string, text: string, originalChars: number, compressedChars: number, compressed: boolean }[], originalChars: number, compressedChars: number, ratio: number, tokensBefore: number, tokensAfter: number }}
 */
export function budgetBlocks(blocks, options = {}) {
  const result = { blocks: [], originalChars: 0, compressedChars: 0, ratio: 1, tokensBefore: 0, tokensAfter: 0 }
  if (!Array.isArray(blocks)) return result
  const opts = options !== null && typeof options === 'object' ? options : {}
  const maxTotalChars = typeof opts.maxTotalChars === 'number' && Number.isFinite(opts.maxTotalChars) ? opts.maxTotalChars : DEFAULT_MAX_TOTAL
  const items = []
  for (const b of blocks) {
    const src = typeof b === 'string' ? { text: b } : b !== null && typeof b === 'object' ? b : null
    if (src === null) continue
    const rawText = src.text !== undefined && src.text !== null ? src.text : src.content
    const text = typeof rawText === 'string' ? rawText : rawText === undefined || rawText === null ? '' : String(rawText)
    const weight = typeof src.weight === 'number' && Number.isFinite(src.weight) && src.weight > 0 ? src.weight : 1
    const name = typeof src.name === 'string' ? src.name : src.name === undefined || src.name === null ? '' : String(src.name)
    items.push({ name, text, weight, mode: typeof src.mode === 'string' ? src.mode : 'keep-head', len: countChars(text) })
  }
  if (items.length === 0) return result

  const total = items.reduce((s, it) => s + it.len, 0)
  result.originalChars = total
  result.tokensBefore = items.reduce((s, it) => s + estimateTokens(it.text), 0)
  const finish = (compressedFlags) => {
    result.blocks = items.map((it, k) => ({
      name: it.name,
      text: it.text,
      originalChars: it.len,
      compressedChars: countChars(it.text),
      compressed: compressedFlags[k],
    }))
    result.compressedChars = items.reduce((s, it) => s + countChars(it.text), 0)
    result.tokensAfter = items.reduce((s, it) => s + estimateTokens(it.text), 0)
    result.ratio = total === 0 ? 1 : Number((result.compressedChars / total).toFixed(2))
    return result
  }

  if (maxTotalChars <= 0 || total <= maxTotalChars) return finish(items.map(() => false))

  // 1. 按权重分：各块 share = maxTotal × w / Σw；不超预算的块只占自己原长
  const sumW = items.reduce((s, it) => s + it.weight, 0)
  const budget = items.map((it) => Math.max(1, (maxTotalChars * it.weight) / sumW))
  const over = []
  let pool = 0
  items.forEach((it, k) => {
    if (it.len <= budget[k]) {
      pool += budget[k] - it.len
      budget[k] = it.len
    } else {
      over.push(k)
    }
  })
  // 2. 富余按权重再分给超预算的块；某块被喂饱后让出的部分继续再分，最多 3 轮
  for (let round = 0; round < REDISTRIBUTE_ROUNDS && pool > 0 && over.length > 0; round += 1) {
    const w = over.reduce((s, k) => s + items[k].weight, 0)
    let give = pool
    pool = 0
    for (let j = over.length - 1; j >= 0; j -= 1) {
      const k = over[j]
      budget[k] += (give * items[k].weight) / w
      if (budget[k] >= items[k].len) {
        pool += budget[k] - items[k].len
        budget[k] = items[k].len
        over.splice(j, 1)
      }
    }
  }
  // 3. 还剩富余（3 轮没分完）：一次性的按权重塞给仍超预算的块，不再回收
  if (pool > 0 && over.length > 0) {
    const w = over.reduce((s, k) => s + items[k].weight, 0)
    for (const k of over) budget[k] += (pool * items[k].weight) / w
    pool = 0
  }
  // 4. 最低预算：预算够（maxTotalChars ≥ 200 × 块数）时每块至少 200 字，从其他超预算块的多余部分按比例扣
  const minBudget = maxTotalChars >= MIN_BLOCK_BUDGET * items.length ? MIN_BLOCK_BUDGET : Math.floor(maxTotalChars / items.length)
  const overSet = new Set(over)
  const starved = items.map((it, k) => (overSet.has(k) && budget[k] < minBudget ? minBudget - budget[k] : 0))
  const need = starved.reduce((s, x) => s + x, 0)
  if (need > 0) {
    // 捐赠者只从「仍超预算」的块里出，不压本来就不超预算的块；不够时按比例部分满足
    const donors = items.map((it, k) => (starved[k] === 0 && overSet.has(k) && budget[k] > minBudget ? budget[k] - minBudget : 0))
    const giveable = donors.reduce((s, x) => s + x, 0)
    if (giveable > 0) {
      const scale = Math.min(1, giveable / need)
      items.forEach((it, k) => {
        budget[k] += starved[k] * scale - (need * scale * donors[k]) / giveable
      })
    }
  }
  // 5. 逐块压缩
  const flags = items.map((it, k) => it.len > budget[k])
  items.forEach((it, k) => {
    if (flags[k]) it.text = compressWithin(it.text, Math.max(1, Math.floor(budget[k])), it.mode)
    else it.text = it.len > 0 ? it.text : ''
  })
  return finish(flags)
}

// ── 导出：写作卡 ───────────────────────────────────────────────────────────

const DEFAULT_CARD_LIMITS = { maxOutline: 1500, maxPrevTail: 1500, maxCardsTotal: 2500, maxForeshadowsTotal: 1200, maxCards: 8, maxForeshadows: 12 }
const SECTION_KEYS = [
  ['本章章纲', 'outline'],
  ['前章结尾', 'prevTail'],
  ['出场角色卡', 'cards'],
  ['活跃伏笔', 'foreshadows'],
]

/** 把一节正文按空行切块；splitAtList 时顶层（不缩进的）'- ' 行也另起一块。每块记起止行号。 */
function groupLines(body, splitAtList) {
  const lines = body.split('\n')
  const groups = []
  let cur = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') {
      if (cur !== null) {
        cur.text = lines.slice(cur.start, i).join('\n')
        cur = null
      }
      continue
    }
    const starts = cur === null || (splitAtList && LIST_LINE_RE.test(line))
    if (starts) {
      // gapBefore：与上一块之间的空白行（原文行号区间），重排时沿用
      const prevEnd = groups.length > 0 ? groups[groups.length - 1].end : 0
      cur = { start: i, end: i + 1, text: '', gapBefore: [prevEnd, i] }
      groups.push(cur)
    }
    cur.end = i + 1
  }
  if (cur !== null) cur.text = lines.slice(cur.start, cur.end).join('\n')
  return { lines, groups }
}

/** 按块重排：保留 keep 中的块（可替换文本），块之间的空行沿用原文。 */
function regroup(parsed, groups, keep, summary) {
  const { lines } = parsed
  if (groups.length === 0 || keep.length === 0) return ''
  let out = lines.slice(0, groups[0].start).map((l) => l + '\n').join('')
  keep.forEach((item, k) => {
    if (k > 0) {
      const [gapStart, gapEnd] = item.g.gapBefore
      out += gapEnd > gapStart ? '\n' + lines.slice(gapStart, gapEnd).map((l) => l + '\n').join('') : '\n'
    }
    out += item.text
  })
  const lastEnd = keep[keep.length - 1].g.end
  out += lastEnd < lines.length ? '\n' + lines.slice(lastEnd).join('\n') : ''
  if (summary !== '') out = out.replace(/\n*$/, '\n') + summary
  return out
}

/** 压缩「出场角色卡」/「活跃伏笔」：按块用 compressList，被丢弃的角色卡只留一行名字。 */
function compressGroupedSection(body, { maxItems, maxTotal, splitAtList, nameOnlyWhenDropped }) {
  const parsed = groupLines(body, splitAtList)
  const groups = parsed.groups
  const total = countChars(body)
  if (groups.length <= maxItems && total <= maxTotal) return null
  const itemText = (i) => groups[i].text.replace(/\s+/g, ' ').trim()
  const picked = compressList(
    groups.map((_, i) => i),
    { maxItems, keepHead: Math.ceil(maxItems / 2), itemToText: itemText },
  )
  const keptIdx = new Set(picked.items)
  const perItem = Math.max(1, Math.floor(maxTotal / maxItems))
  const capItems = total > maxTotal
  const keep = []
  groups.forEach((g, i) => {
    if (keptIdx.has(i)) {
      keep.push({ g, text: capItems && countChars(g.text) > perItem ? compressWithin(g.text, perItem, 'keep-head') : g.text })
    } else if (nameOnlyWhenDropped) {
      // 被丢弃的角色卡：只留一行名字（该块第一行非空文本的前 40 字）
      const first = g.text.split('\n').find((l) => l.trim() !== '')
      keep.push({ g, text: clip((first ?? '').trim(), LIST_ITEM_CHARS) })
    }
  })
  const out = regroup(parsed, groups, keep, nameOnlyWhenDropped ? '' : picked.summary)
  return out === body ? null : out
}

/** 保留原文结尾的换行（写作卡末尾有换行），避免压缩后丢掉。 */
function preserveTail(oldBody, newBody) {
  return oldBody.endsWith('\n') && !newBody.endsWith('\n') ? newBody + '\n' : newBody
}

/** 分节压缩一节正文；未压缩返回 null。 */
function compressSectionBody(key, body, limits) {
  if (key === 'outline') {
    return countChars(body) > limits.maxOutline ? compressWithin(body, limits.maxOutline, 'keep-head') : null
  }
  if (key === 'prevTail') {
    if (countChars(body) <= limits.maxPrevTail) return null
    // 首行若是「> 接上一章…」提示行，保留它，只压后面的正文
    const lead = body.startsWith('\n') ? '\n' : ''
    const core = body.slice(lead.length)
    const nl = core.indexOf('\n')
    const first = nl === -1 ? core : core.slice(0, nl)
    if (first.startsWith('>') && countChars(core) > limits.maxPrevTail) {
      const rest = nl === -1 ? '' : core.slice(nl + 1)
      return lead + first + '\n' + compressWithin(rest, limits.maxPrevTail, 'keep-tail')
    }
    return compressWithin(body, limits.maxPrevTail, 'keep-tail')
  }
  if (key === 'cards') {
    return compressGroupedSection(body, { maxItems: limits.maxCards, maxTotal: limits.maxCardsTotal, splitAtList: false, nameOnlyWhenDropped: true })
  }
  if (key === 'foreshadows') {
    return compressGroupedSection(body, { maxItems: limits.maxForeshadows, maxTotal: limits.maxForeshadowsTotal, splitAtList: true, nameOnlyWhenDropped: false })
  }
  return null
}

/**
 * 针对写作卡（# 标题 + ## 各节）按节压缩；非该结构原样返回。
 * 章纲 → keep-head(maxOutline)；前章结尾 → keep-tail(maxPrevTail，首行「> 接上一章」提示行保留)；
 * 出场角色卡 → 按空行分卡，超过 maxCards 张时只留头尾各一半、被丢弃的卡只留一行名字，
 *   总字数超 maxCardsTotal 时保留的卡再逐张压到均摊预算；
 * 活跃伏笔 → 按「- 」条目，超过 maxForeshadows 条时丢中段并追加一行摘要，总字数超 maxForeshadowsTotal 时逐条压到均摊预算；
 * 本章状态及未识别的节不动。
 * @param {unknown} text
 * @param {{ maxOutline?: number, maxPrevTail?: number, maxCardsTotal?: number, maxForeshadowsTotal?: number, maxCards?: number, maxForeshadows?: number }} [options]
 * @returns {string} 非字符串返回 ''
 */
export function compressWritingCard(text, options = {}) {
  if (typeof text !== 'string') return ''
  const opts = options !== null && typeof options === 'object' ? options : {}
  const limits = {
    maxOutline: positive(opts.maxOutline, DEFAULT_CARD_LIMITS.maxOutline),
    maxPrevTail: positive(opts.maxPrevTail, DEFAULT_CARD_LIMITS.maxPrevTail),
    maxCardsTotal: positive(opts.maxCardsTotal, DEFAULT_CARD_LIMITS.maxCardsTotal),
    maxForeshadowsTotal: positive(opts.maxForeshadowsTotal, DEFAULT_CARD_LIMITS.maxForeshadowsTotal),
    maxCards: Math.max(1, nonNegativeInt(opts.maxCards, DEFAULT_CARD_LIMITS.maxCards)),
    maxForeshadows: Math.max(1, nonNegativeInt(opts.maxForeshadows, DEFAULT_CARD_LIMITS.maxForeshadows)),
  }
  const lines = text.split('\n')
  const starts = []
  for (let i = 0; i < lines.length; i += 1) if (SECTION_TITLE_RE.test(lines[i])) starts.push(i)
  if (starts.length === 0) return text

  let out = starts[0] === 0 ? '' : lines.slice(0, starts[0]).join('\n') + '\n'
  starts.forEach((s, k) => {
    const end = k + 1 < starts.length ? starts[k + 1] : lines.length
    const title = lines[s]
    const body = lines.slice(s + 1, end).join('\n')
    out += title + '\n'
    const key = SECTION_KEYS.find(([name]) => title.includes(name))
    let newBody = key ? compressSectionBody(key[1], body, limits) : null
    if (newBody !== null) {
      newBody = preserveTail(body, newBody)
      const mark = '> 【上下文压缩】本节原 ' + countChars(body) + ' 字，压缩为 ' + countChars(newBody) + ' 字'
      out += mark + '\n' + (newBody.startsWith('\n') ? '' : '\n')
    }
    out += newBody === null ? body : newBody
    if (k + 1 < starts.length) out += '\n'
  })
  return out
}
