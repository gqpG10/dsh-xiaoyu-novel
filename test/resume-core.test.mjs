import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { DEFAULT_MIN_CHAPTER_CHARS, detectResumePoint, renderResume } from '../lib/resume-core.mjs'

const FULL = '字'.repeat(2000)

function chapter(stem, num, status, body, extra = '') {
  return `---\nvolume: v01\nnum: ${num}\ntitle: 第${num}章\nstatus: ${status}\n${extra}---\n${body}\n`
}

function ledgerEntry(ref) {
  return `- category: event\n  content: ${ref} 发生了事\n  source_chapter: ${ref}\n`
}

/** 六节拍齐全的蓝图。 */
const SIX_BEAT_BLUEPRINT = [
  '# 蓝图：v01-c007',
  'goal: "拿到钥匙"',
  'conflict: "他 vs 守卫，却被反锁"',
  'hook: "门后竟是谁？"',
  'cast: [林尘]',
  'beat_open: "雨夜破门"',
  'beat_progress: "逼问与交换"',
  'beat_payoff: "钥匙到手"',
  'beat_setup: "钥匙上的纹路"',
].join('\n') + '\n'

/** 全状态样书：每章一种断点。 */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-resume-'))
  const novel = path.join(root, 'novel')
  mkdirSync(path.join(novel, 'chapters'), { recursive: true })
  mkdirSync(path.join(novel, 'outlines'), { recursive: true })
  mkdirSync(path.join(novel, 'blueprints'), { recursive: true })
  writeFileSync(path.join(novel, 'project.yml'), 'title: 测试书\nphase: writing\nbeat_mode: six\n', 'utf8')
  const put = (stem, num, status, body) => writeFileSync(path.join(novel, 'chapters', stem + '.md'), chapter(stem, num, status, body), 'utf8')
  put('v01-c001', 1, 'accepted', FULL)
  put('v01-c002', 2, 'accepted', FULL) // 账本缺记录 → ledger
  put('v01-c003', 3, 'writing', '字'.repeat(300)) // draft
  put('v01-c004', 4, 'review', FULL) // review
  put('v01-c005', 5, 'pending', '（待写）') // 有章纲 → write
  put('v01-c006', 6, 'pending', '（待写）') // 无章纲 → outline
  put('v01-c007', 7, 'pending', '（待写）') // 六节拍蓝图 → write
  writeFileSync(path.join(novel, 'outlines', 'v01-c005.md'), '# 第五章\n林尘进城。\n', 'utf8')
  writeFileSync(path.join(novel, 'outlines', 'v01-c006.md'), '', 'utf8') // 空章纲不算
  writeFileSync(path.join(novel, 'blueprints', 'v01-c007.yml'), SIX_BEAT_BLUEPRINT, 'utf8')
  writeFileSync(path.join(novel, 'memories.yml'), ledgerEntry('v01-c001'), 'utf8')
  writeFileSync(path.join(novel, 'timeline.yml'), ledgerEntry('v01-c001'), 'utf8')
  writeFileSync(path.join(novel, 'clue-board.yml'), ledgerEntry('第1章'), 'utf8')
  writeFileSync(path.join(novel, 'foreshadows.yml'), [
    '- id: F1',
    '  title: 玉佩裂纹',
    '  status: planted',
    '  planted_chapter: v01-c001',
    '  expected_resolve: 3',
    '- id: F2',
    '  title: 黑衣人',
    '  status: progressing',
    '  planted_chapter: v01-c001',
    '  expected_resolve: v01-c002',
    '- id: F3',
    '  title: 远期',
    '  status: planted',
    '  planted_chapter: v01-c001',
    '  expected_resolve: 9',
    '- id: F4',
    '  title: 已回收',
    '  status: resolved',
    '  planted_chapter: v01-c001',
    '  expected_resolve: 1',
    '',
  ].join('\n'), 'utf8')
  return { root, novel }
}

function kinds(result) {
  return result.points.map((p) => p.kind)
}

test('每种 kind 各出一处，顺序按章序 + 章内优先级', () => {
  const { root, novel } = fixture()
  try {
    const r = detectResumePoint(novel)
    assert.equal(r.ok, true)
    assert.equal(r.book, '测试书')
    assert.equal(r.written, 'v01-c004')
    assert.deepEqual(kinds(r), ['ledger', 'foreshadow', 'draft', 'foreshadow', 'review', 'write', 'outline', 'write'])
    const by = Object.fromEntries(r.points.map((p) => [p.kind + ':' + p.chapter, p]))
    assert.equal(by['ledger:v01-c002'].action, '补定稿维护')
    assert.match(by['ledger:v01-c002'].detail, /memories\.yml/)
    assert.equal(by['ledger:v01-c002'].file, 'chapters/v01-c002.md')
    assert.equal(by['ledger:v01-c002'].status, 'accepted')
    const draft = by['draft:v01-c003']
    assert.equal(draft.action, '续写本章正文')
    assert.equal(draft.words, 300)
    assert.equal(draft.status, 'writing')
    assert.match(draft.detail, /300 字/)
    assert.equal(draft.detail.includes('字'.repeat(200)), true, 'detail 带正文结尾 200 字')
    assert.equal(draft.detail.includes('\n'), false, '结尾摘要去换行')
    assert.equal(by['review:v01-c004'].action, '委派审校')
    assert.equal(by['write:v01-c005'].action, '按章纲写正文')
    assert.equal(by['outline:v01-c006'].action, '先出章纲')
    assert.equal(by['write:v01-c007'].kind, 'write', '六节拍蓝图算章纲')
    const f1 = r.points[3]
    assert.equal(f1.kind, 'foreshadow')
    assert.equal(f1.action, '回收或改期')
    assert.match(f1.detail, /F1/)
    assert.match(f1.detail, /玉佩裂纹/)
    assert.equal(f1.chapter, 'v01-c003')
    assert.equal(r.next, r.points[0])
    assert.equal(r.points.some((p) => /F3|F4/.test(p.detail)), false, '未到期与已回收的不算')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('draft 排在 review 前；短正文 review 章两处都报', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-resume-'))
  const novel = path.join(root, 'novel')
  try {
    mkdirSync(path.join(novel, 'chapters'), { recursive: true })
    writeFileSync(path.join(novel, 'chapters', 'v01-c001.md'), chapter('v01-c001', 1, 'review', '字'.repeat(400)), 'utf8')
    const r = detectResumePoint(novel)
    assert.deepEqual(kinds(r), ['draft', 'review'])
    assert.equal(r.points[0].action, '续写本章正文')
    assert.equal(r.points[1].action, '委派审校')
    assert.equal(r.written, 'v01-c001')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('accepted 章正文短不算 draft；pending 章写了一半算 draft；minChapterChars 可调', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-resume-'))
  const novel = path.join(root, 'novel')
  try {
    mkdirSync(path.join(novel, 'chapters'), { recursive: true })
    mkdirSync(path.join(novel, 'outlines'), { recursive: true })
    writeFileSync(path.join(novel, 'chapters', 'v01-c001.md'), chapter('v01-c001', 1, 'accepted', '短'), 'utf8')
    writeFileSync(path.join(novel, 'chapters', 'v01-c002.md'), chapter('v01-c002', 2, 'pending', '字'.repeat(300)), 'utf8')
    writeFileSync(path.join(novel, 'outlines', 'v01-c002.md'), '# 纲\n有纲\n', 'utf8')
    const r = detectResumePoint(novel)
    assert.deepEqual(kinds(r), ['ledger', 'draft'])
    assert.match(r.points[0].detail, /缺记录/)
    assert.match(r.points[1].detail, /300 字/)
    assert.equal(detectResumePoint(novel, { minChapterChars: 100 }).points.some((p) => p.kind === 'draft'), false)
    assert.equal(DEFAULT_MIN_CHAPTER_CHARS, 1500)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('current 指定只扫到该章；写成 .md 也认', () => {
  const { root, novel } = fixture()
  try {
    const r = detectResumePoint(novel, { current: 'v01-c002' })
    assert.equal(r.ok, true)
    assert.equal(r.written, 'v01-c002')
    assert.deepEqual(kinds(r), ['ledger', 'foreshadow'])
    assert.equal(r.points[0].chapter, 'v01-c002')
    assert.equal(detectResumePoint(novel, { current: 'v01-c002.md' }).points.length, r.points.length)
    const bad = detectResumePoint(novel, { current: 'v01-c099' })
    assert.equal(bad.ok, false)
    assert.match(bad.reason, /v01-c099/)
    assert.deepEqual(bad.points, [])
    assert.equal(bad.next, null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('没有 chapters/ 目录 → ok:false；空目录 → 先出前三章章纲', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-resume-'))
  try {
    const novel = path.join(root, 'novel')
    mkdirSync(novel, { recursive: true })
    writeFileSync(path.join(novel, 'project.yml'), 'title: 空书\n', 'utf8')
    const none = detectResumePoint(novel)
    assert.equal(none.ok, false)
    assert.match(none.reason, /chapters/)
    assert.equal(none.book, '空书')
    assert.equal(none.next, null)
    mkdirSync(path.join(novel, 'chapters'), { recursive: true })
    const empty = detectResumePoint(novel)
    assert.equal(empty.ok, true)
    assert.equal(empty.written, null)
    assert.equal(empty.points.length, 1)
    assert.equal(empty.points[0].kind, 'outline')
    assert.equal(empty.points[0].action, '还没有章节：先让大纲师出前三章章纲')
    assert.equal(empty.next, empty.points[0])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('全部定稿且账本齐全 → 没有断点', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-resume-'))
  const novel = path.join(root, 'novel')
  try {
    mkdirSync(path.join(novel, 'chapters'), { recursive: true })
    writeFileSync(path.join(novel, 'chapters', 'v01-c001.md'), chapter('v01-c001', 1, 'accepted', FULL), 'utf8')
    for (const f of ['memories.yml', 'timeline.yml', 'clue-board.yml']) writeFileSync(path.join(novel, f), ledgerEntry('v01-c001'), 'utf8')
    writeFileSync(path.join(novel, 'foreshadows.yml'), '[]\n', 'utf8')
    const r = detectResumePoint(novel)
    assert.equal(r.ok, true)
    assert.deepEqual(r.points, [])
    assert.equal(r.next, null)
    assert.equal(renderResume(r), '没有待续的工作：全部章节已定稿。')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('renderResume：首行「断点：」+ 每条「· [kind] 第 N 章：action（detail）」', () => {
  const { root, novel } = fixture()
  try {
    const text = renderResume(detectResumePoint(novel, { current: 'v01-c004' }))
    const lines = text.split('\n')
    assert.match(lines[0], /^断点：《测试书》写到 v01-c004，共 5 处待续$/)
    assert.equal(lines[1], '· [ledger] 第 2 章：补定稿维护（账本缺记录：memories.yml、timeline.yml、clue-board.yml）')
    assert.equal(lines[2], '· [foreshadow] 第 2 章：回收或改期（伏笔 F2「黑衣人」（progressing）排期 v01-c002 已到期）')
    assert.equal(lines[3], '· [draft] 第 3 章：续写本章正文（状态写作中，已 300 字；结尾：' + '字'.repeat(200) + '）')
    assert.equal(lines[4], '· [foreshadow] 第 3 章：回收或改期（伏笔 F1「玉佩裂纹」（planted）排期 v01-c003 已到期）')
    assert.equal(lines[5], '· [review] 第 4 章：委派审校（2000 字待审）')
    assert.equal(lines[5], '· [review] 第 4 章：委派审校（2000 字待审）')
    assert.equal(lines.length, 6)
    const emptyBook = renderResume(detectResumePoint(path.join(root, 'nope-novel')))
    assert.equal(emptyBook, '断点：无法检测——nope-novel/ 下没有 chapters/ 目录')
    assert.equal(renderResume(null), '断点：无法检测（没有检测结果）')
    assert.equal(renderResume({ ok: true, points: [] }), '没有待续的工作：全部章节已定稿。')
    assert.equal(renderResume({ ok: false }), '断点：无法检测——未知原因')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('异常输入不抛错', () => {
  assert.equal(detectResumePoint(null).ok, false)
  assert.equal(detectResumePoint('').ok, false)
  assert.equal(detectResumePoint(42).ok, false)
  assert.equal(detectResumePoint(path.join(tmpdir(), 'xiaoyu-resume-not-exist-' + Date.now())).ok, false)
  assert.equal(detectResumePoint(null, null).ok, false)
  assert.equal(typeof renderResume(undefined), 'string')
  assert.equal(typeof renderResume('x'), 'string')
})
