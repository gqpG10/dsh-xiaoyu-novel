import test from 'node:test'
import assert from 'node:assert/strict'
import {
  countChars,
  estimateTokens,
  compressText,
  compressList,
  summarizeHistory,
  budgetBlocks,
  compressWritingCard,
} from '../lib/context-compress.mjs'

const P1 = '甲乙丙丁。'
const P2 = '戊己庚辛。'
const P3 = '壬癸子丑。'
const THREE = P1 + '\n\n' + P2 + '\n\n' + P3
const POEM = '春眠不觉晓。处处闻啼鸟。夜来风雨声。花落知多少。'

function para(n) {
  return ('段落' + n + '。').padEnd(10, '字')
}

// ── countChars / estimateTokens ─────────────────────────────────────────

test('countChars：去空白、非字符串为 0', () => {
  assert.equal(countChars(''), 0)
  assert.equal(countChars('  a b\n c '), 3)
  assert.equal(countChars('中 文\u3000字'), 3)
  assert.equal(countChars(null), 0)
  assert.equal(countChars(undefined), 0)
  assert.equal(countChars(123), 0)
})

test('estimateTokens：CJK × 0.7 + 其他 ÷ 4，向上取整', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens(null), 0)
  assert.equal(estimateTokens('中文'), 2)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('中文 abcd'), 3)
  assert.equal(estimateTokens('，。'), 2)
})

// ── compressText ─────────────────────────────────────────────────────────

test('compressText：非字符串 / 空串 / 预算非正 / 未超预算 → 原样', () => {
  assert.equal(compressText(null), '')
  assert.equal(compressText(42, { maxChars: 1 }), '')
  assert.equal(compressText('', { maxChars: 0 }), '')
  assert.equal(compressText('', { maxChars: -5 }), '')
  assert.equal(compressText(THREE, { maxChars: 0 }), THREE)
  assert.equal(compressText(THREE, { maxChars: -1, mode: 'keep-head' }), THREE)
  assert.equal(compressText(THREE, { maxChars: 15 }), THREE)
  assert.equal(compressText(THREE, { maxChars: 1000, mode: 'outline' }), THREE)
  assert.equal(compressText(THREE, { maxChars: NaN }), THREE)
  assert.equal(compressText(THREE, null), THREE)
  assert.equal(compressText(THREE, 'keep-head'), THREE)
})

test('compressText keep-head：按段落边界裁，不切半段', () => {
  const out = compressText(THREE, { maxChars: 5, mode: 'keep-head' })
  assert.equal(out, P1 + '\n\n…（后续省略 10 字）…')
  const out2 = compressText(THREE, { maxChars: 10, mode: 'keep-head' })
  assert.equal(out2, P1 + '\n\n' + P2 + '\n\n…（后续省略 5 字）…')
})

test('compressText keep-tail：保留结尾，前面省略', () => {
  const out = compressText(THREE, { maxChars: 5, mode: 'keep-tail' })
  assert.equal(out, '…（前面省略 10 字）…\n\n' + P3)
  const out2 = compressText(THREE, { maxChars: 11, mode: 'keep-tail' })
  // 预算 11：P2+P3 共 10 字，剩下的 1 字只够切出一个句号 → 宁可不切
  assert.equal(out2, '…（前面省略 5 字）…\n\n' + P2 + '\n\n' + P3)
})

test('compressText 单段超长：在句末标点后断开', () => {
  const head = compressText(POEM, { maxChars: 12, mode: 'keep-head' })
  assert.equal(head, '春眠不觉晓。处处闻啼鸟。\n\n…（后续省略 12 字）…')
  const tail = compressText(POEM, { maxChars: 12, mode: 'keep-tail' })
  assert.equal(tail, '…（前面省略 12 字）…\n\n夜来风雨声。花落知多少。')
  // 收尾引号跟着前半句走
  const quoted = compressText('他说：“你来了。”然后转身离开。风吹过院子。', { maxChars: 9, mode: 'keep-head' })
  assert.ok(quoted.startsWith('他说：“你来了。”\n\n…（后续省略'), quoted)
  // 英文句点 + 空白算句末
  const en = compressText('First sentence. Second one. Third.', { maxChars: 20, mode: 'keep-head' })
  assert.equal(en, 'First sentence.\n\n…（后续省略 16 字）…')
})

test('compressText 无句末标点：行尾断开，再不行才硬切', () => {
  const lines = '- 甲甲甲甲\n- 乙乙乙乙\n- 丙丙丙丙\n- 丁丁丁丁'
  // 每行「- 」+ 4 字 = 5 个非空白字符；预算 11 → 两行（10 字）
  const out = compressText(lines, { maxChars: 11, mode: 'keep-head' })
  assert.equal(out, '- 甲甲甲甲\n- 乙乙乙乙\n\n…（后续省略 10 字）…')
  const hard = compressText('甲'.repeat(50), { maxChars: 12, mode: 'keep-head' })
  assert.equal(hard, '甲'.repeat(12) + '\n\n…（后续省略 38 字）…')
  // 预算太小、又找不到断点：整段丢弃，只剩标记
  const tiny = compressText('甲'.repeat(50), { maxChars: 3, mode: 'keep-head' })
  assert.equal(tiny, '…（后续省略 50 字）…')
})

test('compressText balanced：头部 60% + 尾部 40%', () => {
  const paras = []
  for (let i = 1; i <= 8; i += 1) paras.push(para(i))
  const text = paras.join('\n\n')
  const out = compressText(text, { maxChars: 50, mode: 'balanced' })
  // 头 30 字 = 整 3 段，尾 20 字 = 整 2 段，中段 30 字省略
  const mark = '…（中间省略 30 字）…'
  assert.equal(out, paras[0] + '\n\n' + paras[1] + '\n\n' + paras[2] + '\n\n' + mark + '\n\n' + paras[6] + '\n\n' + paras[7])
  // 默认 mode 就是 balanced
  assert.equal(compressText(text, { maxChars: 50 }), out)
  // 单段：头取一句、尾取一句，接得上
  const single = compressText(POEM, { maxChars: 15 })
  assert.equal(single, '春眠不觉晓。\n\n…（中间省略 12 字）…\n\n花落知多少。')
})

test('compressText outline：保留标题行 + 每个标题下第一段非空行的前 80 字', () => {
  const long = '这是一个修真世界，灵气充沛，这里有五大门派，彼此争斗不休，已经持续了三千年之久，恩怨纠缠不清，谁也说不清楚到底是谁先动的手。'
  const text = [
    '# 设定集',
    '',
    '## 世界',
    '',
    long,
    '第二行不会被保留',
    '',
    '### 门派',
    '',
    '- 青云门',
    '- 天音宗',
    '',
    '## 主角',
    '',
    '林凡，出身寒微，却身怀异禀。',
    '',
  ].join('\n')
  const out = compressText(text, { maxChars: countChars(text) - 8, mode: 'outline' })
  const outline = ['# 设定集', '## 世界', long.slice(0, 80), '### 门派', '- 青云门', '## 主角', '林凡，出身寒微，却身怀异禀。'].join('\n')
  assert.equal(out, outline + '\n\n…（中间省略 ' + (countChars(text) - countChars(outline)) + ' 字）…')
  // 提纲本身也超预算：再按 keep-head 截
  const small = compressText(text, { maxChars: 30, mode: 'outline' })
  assert.ok(countChars(small.replace(/…（中间省略 \d+ 字）…/, '')) <= 30, small)
  assert.ok(small.endsWith('）…'))
})

// ── compressList ────────────────────────────────────────────────────────

test('compressList：保留头尾，中间摘要格式', () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  const r = compressList(items, { maxItems: 4 })
  assert.deepEqual(r, { items: [1, 2, 9, 10], dropped: 6, summary: '…（中间省略 6 条：3；4；5；6；7…）…', originalCount: 10 })
  const r2 = compressList(items.slice(0, 9), { maxItems: 4 })
  assert.equal(r2.summary, '…（中间省略 5 条：3；4；5；6；7）…')
  assert.equal(r2.dropped, 5)
})

test('compressList：不超预算 / maxItems ≤ 0 / 非数组', () => {
  const items = ['a', 'b']
  const r = compressList(items, { maxItems: 5 })
  assert.deepEqual(r, { items: ['a', 'b'], dropped: 0, summary: '', originalCount: 2 })
  assert.notEqual(r.items, items)
  assert.deepEqual(compressList(items, { maxItems: 0 }).items, ['a', 'b'])
  assert.deepEqual(compressList(items, { maxItems: -3 }), { items: ['a', 'b'], dropped: 0, summary: '', originalCount: 2 })
  assert.deepEqual(compressList(null), { items: [], dropped: 0, summary: '', originalCount: 0 })
  assert.deepEqual(compressList('abc'), { items: [], dropped: 0, summary: '', originalCount: 0 })
})

test('compressList：keepHead 夹在 0..maxItems，itemToText 与截 24 字', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ name: '角色' + i + '名'.repeat(30) }))
  const r = compressList(items, { maxItems: 4, keepHead: 100, itemToText: (x) => x.name })
  assert.deepEqual(r.items, items.slice(0, 4))
  assert.equal(r.dropped, 6)
  // keepHead 0：丢的是开头 6 条
  const r2 = compressList(items, { maxItems: 4, keepHead: 0, itemToText: (x) => x.name })
  assert.deepEqual(r2.items, items.slice(6))
  const name = (i) => '角色' + i + '名'.repeat(21)
  assert.equal(r2.summary, '…（中间省略 6 条：' + name(0) + '；' + name(1) + '；' + name(2) + '；' + name(3) + '；' + name(4) + '…）…')
  // maxCharsPerItem 更小时按它截
  const r3 = compressList(items, { maxItems: 4, maxCharsPerItem: 5, itemToText: (x) => x.name })
  assert.equal(r3.summary, '…（中间省略 6 条：角色2名名；角色3名名；角色4名名；角色5名名；角色6名名…）…')
  // 不摘要 / itemToText 抛错
  assert.equal(compressList(items, { maxItems: 4, summarizeMiddle: false }).summary, '')
  const r4 = compressList([1, 2, 3, 4], { maxItems: 2, keepHead: 0, itemToText: () => { throw new Error('x') } })
  assert.equal(r4.summary, '…（中间省略 2 条：（空）；（空））…')
})

// ── summarizeHistory ────────────────────────────────────────────────────

test('summarizeHistory：头 2 条 + 尾部预算，中间摘要', () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: '消息' + i }))
  const r = summarizeHistory(entries, { maxItems: 6, keepHead: 2 })
  assert.deepEqual(r.entries, [
    { role: 'user', text: '消息0', compressed: false },
    { role: 'assistant', text: '消息1', compressed: false },
    { role: 'user', text: '消息16', compressed: false },
    { role: 'assistant', text: '消息17', compressed: false },
    { role: 'user', text: '消息18', compressed: false },
    { role: 'assistant', text: '消息19', compressed: false },
  ])
  assert.equal(r.summary, '…（中间省略 14 条：user：消息2；assistant：消息3；user：消息4；assistant：消息5；user：消息6…）…')
  assert.equal(r.originalCount, 20)
  assert.equal(r.keptCount, 6)
  assert.equal(r.droppedCount, 14)
})

test('summarizeHistory：content / 字符串数组 / 单条超长', () => {
  const r = summarizeHistory(['第一句', { role: 'assistant', content: '回复' }, { role: 'user', content: [{ type: 'text', text: '多段' }, '拼接'] }], { maxItems: 5 })
  assert.deepEqual(r.entries, [
    { role: 'unknown', text: '第一句', compressed: false },
    { role: 'assistant', text: '回复', compressed: false },
    { role: 'user', text: '多段拼接', compressed: false },
  ])
  assert.equal(r.summary, '')
  const long = '字'.repeat(300)
  const r2 = summarizeHistory([{ role: 'user', text: long }], { maxCharsPerItem: 100 })
  assert.equal(r2.entries[0].compressed, true)
  assert.ok(countChars(r2.entries[0].text) <= 100)
  assert.ok(r2.entries[0].text.includes('…（后续省略'))
})

test('summarizeHistory：不限制 / 非数组', () => {
  const entries = Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: 'x' + i }))
  const r = summarizeHistory(entries, { maxItems: 0 })
  assert.equal(r.keptCount, 30)
  assert.equal(r.droppedCount, 0)
  assert.deepEqual(summarizeHistory(undefined), { entries: [], summary: '', originalCount: 0, keptCount: 0, droppedCount: 0 })
  assert.deepEqual(summarizeHistory('nope'), { entries: [], summary: '', originalCount: 0, keptCount: 0, droppedCount: 0 })
})

// ── budgetBlocks ────────────────────────────────────────────────────────

test('budgetBlocks：总长未超预算 → 原样返回', () => {
  const blocks = [{ name: 'a', text: '甲'.repeat(10), weight: 3 }, { name: 'b', text: '乙'.repeat(5) }]
  const r = budgetBlocks(blocks, { maxTotalChars: 100 })
  assert.deepEqual(r.blocks, [
    { name: 'a', text: '甲'.repeat(10), originalChars: 10, compressedChars: 10, compressed: false },
    { name: 'b', text: '乙'.repeat(5), originalChars: 5, compressedChars: 5, compressed: false },
  ])
  assert.equal(r.originalChars, 15)
  assert.equal(r.compressedChars, 15)
  assert.equal(r.ratio, 1)
  assert.equal(r.tokensBefore, 11)
  assert.equal(r.tokensAfter, 11)
  assert.deepEqual(budgetBlocks(blocks, { maxTotalChars: 0 }).blocks.map((b) => b.compressed), [false, false])
})

test('budgetBlocks：按权重分配，富余再分给超预算的块', () => {
  const blocks = [
    { name: '设定', text: '甲'.repeat(1000), weight: 1 },
    { name: '状态', text: '乙'.repeat(100), weight: 1 },
    { name: '历史', text: '丙'.repeat(3000), weight: 2 },
  ]
  const r = budgetBlocks(blocks, { maxTotalChars: 2000 })
  assert.deepEqual(r.blocks.map((b) => b.compressed), [true, false, true])
  // 预算 633.33 / 100 / 1266.67；标记行也算进预算
  assert.deepEqual(r.blocks.map((b) => b.compressedChars), [632, 100, 1265])
  assert.equal(r.blocks[0].text, '甲'.repeat(620) + '\n\n…（后续省略 380 字）…')
  assert.equal(r.originalChars, 4100)
  assert.equal(r.compressedChars, 1997)
  assert.equal(r.ratio, 0.49)
  assert.equal(r.tokensBefore, 2870)
  // 标记行里的全角括号等也算 token
  assert.equal(r.tokensAfter, 1394)
})

test('budgetBlocks：富余多轮再分配（喂饱的块让出多余）', () => {
  const blocks = [
    { name: 'a', text: '甲'.repeat(10) },
    { name: 'b', text: '乙'.repeat(340) },
    { name: 'c', text: '丙'.repeat(3000) },
  ]
  const r = budgetBlocks(blocks, { maxTotalChars: 1000 })
  assert.deepEqual(r.blocks.map((b) => b.compressed), [false, false, true])
  assert.equal(r.blocks[1].compressedChars, 340)
  assert.equal(r.blocks[2].compressedChars, 649)
  assert.ok(r.compressedChars <= 1000)
  assert.ok(r.blocks[2].text.includes('…（后续省略 2364 字）…'))
})

test('budgetBlocks：预算够时每块至少 200 字', () => {
  const blocks = [
    { name: 'a', text: '甲'.repeat(900), weight: 1 },
    { name: 'b', text: '乙'.repeat(900), weight: 1 },
    { name: 'c', text: '丙'.repeat(900), weight: 8 },
  ]
  const r = budgetBlocks(blocks, { maxTotalChars: 1000 })
  assert.deepEqual(r.blocks.map((b) => b.compressedChars), [199, 199, 599])
  assert.ok(r.compressedChars <= 1000)
  // 预算不够 200 × 块数：按均摊兜底
  const r2 = budgetBlocks(blocks, { maxTotalChars: 300 })
  assert.deepEqual(r2.blocks.map((b) => b.compressedChars), [99, 99, 99])
})

test('budgetBlocks：mode 逐块生效 / 非法输入归一', () => {
  const r = budgetBlocks([{ name: 't', text: THREE, mode: 'keep-tail', weight: 0 }, '丙'.repeat(50), null, { text: 42 }], { maxTotalChars: 10 })
  assert.equal(r.blocks.length, 3)
  assert.ok(r.blocks[0].text.startsWith('…（前面省略') && r.blocks[0].compressed)
  assert.equal(r.blocks[1].name, '')
  assert.equal(r.blocks[2].text, '42')
  assert.deepEqual(budgetBlocks(null), { blocks: [], originalChars: 0, compressedChars: 0, ratio: 1, tokensBefore: 0, tokensAfter: 0 })
  assert.equal(budgetBlocks([]).ratio, 1)
})

// ── compressWritingCard ─────────────────────────────────────────────────

function shortCard() {
  return [
    '# 写作卡 · 第一卷 第2章 试探',
    '',
    '## 本章章纲',
    '',
    '主角进入秘境，遇到守门人。',
    '',
    '## 前章结尾',
    '',
    '> 接上一章 v01-c001《雨夜》结尾（约 10 字，整段截取）：',
    '陈默推开门，苏晚站在雨里。',
    '',
    '## 出场角色卡',
    '',
    '### 陈默（chen-mo）',
    '- 姓名：陈默',
    '- 角色定位：主角',
    '',
    '### 苏晚（su-wan）',
    '- 姓名：苏晚',
    '- 角色定位：女主',
    '',
    '## 活跃伏笔',
    '',
    '- F01 断刀',
    '  优先级：高',
    '  埋设章：v01-c001',
    '  预期回收章：v01-c005',
    '  备注：刀身有裂纹',
    '',
    '## 本章状态',
    '',
    '- 状态：draft',
    '- 写手：ai',
    '- 模式：ai-draft',
    '',
  ].join('\n')
}
const OLD_PREV = '> 接上一章 v01-c001《雨夜》结尾（约 10 字，整段截取）：\n陈默推开门，苏晚站在雨里。'
const OLD_CARDS = '### 陈默（chen-mo）\n- 姓名：陈默\n- 角色定位：主角\n\n### 苏晚（su-wan）\n- 姓名：苏晚\n- 角色定位：女主'
const OLD_FS = '- F01 断刀\n  优先级：高\n  埋设章：v01-c001\n  预期回收章：v01-c005\n  备注：刀身有裂纹'

/** 取某一节的正文（含节标题行、含压缩标记行、含原空行），到下一节标题为止。 */
function sectionOf(card, title) {
  const start = card.indexOf('\n## ' + title + '\n')
  assert.ok(start >= 0, '缺少节：' + title)
  let body = card.slice(start + 1)
  const next = body.indexOf('\n## ', 1)
  if (next >= 0) body = body.slice(0, next)
  return body
}

/** 某节标题后紧跟的压缩标记里的「原 N 字，压缩为 M 字」；没有标记返回 null。 */
function markerOf(card, title) {
  const m = new RegExp('## ' + title + '\\n> 【上下文压缩】本节原 (\\d+) 字，压缩为 (\\d+) 字\\n').exec(card)
  return m === null ? null : { before: Number(m[1]), after: Number(m[2]) }
}

test('compressWritingCard：短卡原样返回（含末尾换行）', () => {
  const card = shortCard()
  assert.equal(compressWritingCard(card), card)
  assert.equal(compressWritingCard(card, { maxOutline: 1 }), compressWritingCard(card, { maxOutline: 1 }))
})

test('compressWritingCard：非字符串 / 非该结构', () => {
  assert.equal(compressWritingCard(null), '')
  assert.equal(compressWritingCard(123), '')
  assert.equal(compressWritingCard('', {}), '')
  const plain = '# 只有标题\n\n正文。\n\n### 三级不算节\n'
  assert.equal(compressWritingCard(plain), plain)
})

test('compressWritingCard：章纲 keep-head + 标记行，其他节不动', () => {
  const card = shortCard().replace('主角进入秘境，遇到守门人。', '纲'.repeat(3000))
  const out = compressWritingCard(card)
  const m = markerOf(out, '本章章纲')
  assert.deepEqual(m, { before: 3000, after: 1499 })
  const body = sectionOf(out, '本章章纲')
  assert.ok(body.startsWith('## 本章章纲\n> 【上下文压缩】本节原 3000 字，压缩为 1499 字\n\n纲'))
  const core = body.replace(/^## 本章章纲\n> 【上下文压缩】[^\n]*\n/, '').trim()
  assert.ok(/^纲+\n\n…（后续省略 \d+ 字）…$/.test(core), core.slice(-60))
  // 标记里的 M = 本节去掉标题行与标记行后的字数
  assert.equal(countChars(core), 1499)
  assert.equal(markerOf(out, '前章结尾'), null)
  assert.equal(markerOf(out, '出场角色卡'), null)
  assert.equal(markerOf(out, '活跃伏笔'), null)
  for (const title of ['前章结尾', '本章状态']) assert.equal(sectionOf(out, title), sectionOf(card, title))
  assert.ok(out.endsWith('- 模式：ai-draft\n'))
  assert.ok(out.startsWith('# 写作卡 · 第一卷 第2章 试探\n\n## 本章章纲\n>'))
})

test('compressWritingCard：前章结尾 keep-tail，保留「> 接上一章」提示行', () => {
  const paras = []
  for (let i = 0; i < 10; i += 1) paras.push(para(i))
  const header = '> 接上一章 v01-c001《雨夜》结尾（约 100 字，整段截取）：'
  const card = shortCard().replace(OLD_PREV, header + '\n' + paras.join('\n\n'))
  const out = compressWritingCard(card, { maxPrevTail: 25 })
  const body = sectionOf(out, '前章结尾')
  const headChars = countChars(header)
  // 标记：N = 提示行 + 10 段；M ≤ N 且压进「提示行 + 25 字」
  const m = markerOf(out, '前章结尾')
  assert.equal(m.before, headChars + 100)
  assert.ok(m.after <= headChars + 25 && m.after > headChars, JSON.stringify(m))
  assert.equal(body, '## 前章结尾\n> 【上下文压缩】本节原 ' + m.before + ' 字，压缩为 ' + m.after + ' 字\n\n' + header + '\n…（前面省略 87 字）…\n\n字字字\n\n' + paras[9] + '\n')
  assert.ok(body.endsWith('\n\n' + paras[9] + '\n'), body)
  assert.ok(!body.includes('段落0'))
  assert.equal(markerOf(out, '本章章纲'), null)
})

test('compressWritingCard：角色卡按卡压缩，被丢弃的卡只留一行名字', () => {
  const cards = []
  for (let i = 0; i < 12; i += 1) cards.push('### 角色' + i + '（slug-' + i + '）\n- 姓名：角色' + i + '\n- 角色定位：主角')
  const card = shortCard().replace(OLD_CARDS, cards.join('\n\n'))
  const out = compressWritingCard(card)
  const body = sectionOf(out, '出场角色卡')
  const old = sectionOf(card, '出场角色卡')
  const m = markerOf(out, '出场角色卡')
  assert.equal(m.before, countChars(old) - countChars('## 出场角色卡'))
  assert.ok(m.after < m.before)
  assert.equal(countChars(body.replace(/^## 出场角色卡\n> 【上下文压缩】[^\n]*\n/, '')), m.after)
  // 头 4 张 + 尾 4 张保留，中间 4 张只留名字行，空行沿用原文
  assert.equal(
    body,
    '## 出场角色卡\n> 【上下文压缩】本节原 ' + m.before + ' 字，压缩为 ' + m.after + ' 字\n\n' +
      cards.slice(0, 4).join('\n\n') + '\n\n### 角色4（slug-4）\n\n### 角色5（slug-5）\n\n### 角色6（slug-6）\n\n### 角色7（slug-7）\n\n' +
      cards.slice(8).join('\n\n') + '\n',
  )
  // 卡数不超但总字数超：保留的卡逐张压到均摊预算（maxCardsTotal / maxCards ≈ 200）
  const fat = '### 角色0\n- 备注：' + '长'.repeat(400)
  const card2 = shortCard().replace(OLD_CARDS, fat + '\n\n' + fat)
  const out2 = compressWritingCard(card2, { maxCardsTotal: 400 })
  const m2 = markerOf(out2, '出场角色卡')
  assert.ok(m2 !== null && m2.before === 820 && m2.after <= 400, JSON.stringify(m2))
  const fat2 = sectionOf(out2, '出场角色卡').replace(/^## 出场角色卡\n> 【上下文压缩】[^\n]*\n/, '')
  assert.equal((fat2.match(/### 角色0\n- 备注：/g) ?? []).length, 2)
  assert.equal((fat2.match(/…（后续省略 \d+ 字）…/g) ?? []).length, 2)
})

test('compressWritingCard：活跃伏笔按条压缩，摘要列前几条', () => {
  const items = []
  for (let i = 1; i <= 16; i += 1) items.push('- F' + i + ' 伏笔' + i + '\n  优先级：高')
  const card = shortCard().replace(OLD_FS, items.join('\n\n'))
  const out = compressWritingCard(card)
  const body = sectionOf(out, '活跃伏笔')
  const m = markerOf(out, '活跃伏笔')
  assert.ok(m !== null && m.before === countChars(items.join('')), JSON.stringify(m))
  assert.equal(
    body,
    '## 活跃伏笔\n> 【上下文压缩】本节原 ' + m.before + ' 字，压缩为 ' + m.after + ' 字\n\n' +
      items.slice(0, 6).join('\n\n') + '\n\n' + items.slice(10).join('\n\n') + '\n…（中间省略 4 条：- F7 伏笔7 优先级：高；- F8 伏笔8 优先级：高；- F9 伏笔9 优先级：高；- F10 伏笔10 优先级：高）…\n',
  )
  assert.equal(m.after, countChars(items.join('\n\n')) - countChars(items.slice(6, 10).join('\n\n')) + countChars('…（中间省略 4 条：- F7 伏笔7 优先级：高；- F8 伏笔8 优先级：高；- F9 伏笔9 优先级：高；- F10 伏笔10 优先级：高）…'))
  // 其他节不动，结构仍完整
  for (const title of ['本章章纲', '前章结尾', '出场角色卡', '本章状态']) assert.equal(sectionOf(out, title), sectionOf(card, title))
  assert.ok(out.endsWith('- 模式：ai-draft\n'))
  for (const title of ['本章章纲', '前章结尾', '出场角色卡', '活跃伏笔', '本章状态']) assert.ok(out.includes('\n## ' + title + '\n'))
})
