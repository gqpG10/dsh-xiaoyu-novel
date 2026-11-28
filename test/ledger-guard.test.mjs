import test from 'node:test'
import assert from 'node:assert/strict'

// ── 台账防污染校验（纯逻辑）────────────────────────────────────────────────
// 六本账模型会直接改：幻觉章、幽灵角色、超长灌水、id 重复都是典型污染。这里
// 不读盘——章节/角色是否存在由上下文对象注入。守住：规则表齐全、每类 issue 的
// 正反例、onlyEntries 只查指定条目但 DUP_ID 全表判、变更下标、摘要截断。

const {
  LEDGER_FILES, CHAPTER_REF_RE, ISSUE_CODES,
  normalizeChapterRef, compareChapterRefs, collectChapterRefs, createLedgerContext,
  ledgerRules, validateLedgerEntry, validateLedger, stableStringify, changedEntryIndexes,
  summarizeIssues, parseLedgerText,
} = await import('../lib/ledger-guard.mjs')
const { parseFlatYamlArray } = await import('../lib/novel-parse.mjs')

const codes = (issues) => issues.map((i) => i.code)
const has = (issues, code, field) => issues.some((i) => i.code === code && (field === undefined || i.field === field))

/** 一本写到 v01-c008 的书：v01-c001…v01-c008、v02-c001…v02-c008 的章文件存在；角色 chen-lei / lin-qing 有卡。 */
function book({ max = 'v01-c008', chars = ['chen-lei', 'lin-qing'], names = ['陈磊', '林清'] } = {}) {
  const stems = new Set()
  for (let v = 1; v <= 2; v += 1) for (let c = 1; c <= 8; c += 1) stems.add('v' + String(v).padStart(2, '0') + '-c' + String(c).padStart(3, '0'))
  const chapterCalls = []
  const charCalls = []
  const ctx = createLedgerContext({
    chapterExists: (stem) => { chapterCalls.push(stem); return stems.has(stem) },
    maxWritten: max,
    characterExists: (n) => { charCalls.push(n); return chars.includes(n) || names.includes(n) },
  })
  return { ctx, chapterCalls, charCalls }
}

// ── 常量与规则表 ───────────────────────────────────────────────────────────

test('LEDGER_FILES 六本账每本都有规则，规则内容与模板字段说明一致', () => {
  assert.deepEqual(LEDGER_FILES, ['memories.yml', 'timeline.yml', 'foreshadows.yml', 'clue-board.yml', 'relations.yml', 'character-states.yml'])
  for (const file of LEDGER_FILES) assert.ok(ledgerRules(file) !== null, file + ' 缺规则')
  assert.equal(ledgerRules('volumes.yml'), null)
  assert.equal(ledgerRules('decisions.yml'), null)
  assert.equal(ledgerRules(''), null)
  assert.equal(ledgerRules(undefined), null)
  assert.equal(ledgerRules('memories.yml'), ledgerRules('memories.yml')) // 同一引用

  assert.deepEqual(ledgerRules('memories.yml'), {
    chapterFields: ['source_chapter'],
    required: ['category', 'content', 'source_chapter'],
    enums: { category: ['character', 'location', 'item', 'event', 'promise', 'appearance', 'arc', 'other'] },
    textLimits: { content: 200 },
  })
  assert.deepEqual(ledgerRules('timeline.yml'), {
    chapterFields: ['chapter'], required: ['year', 'title', 'chapter'], enums: {},
    ranges: { importance: [1, 5] }, textLimits: { title: 80, description: 300 },
  })
  const fs = ledgerRules('foreshadows.yml')
  assert.deepEqual(fs.chapterFields, ['planted_chapter', 'reader_known', 'expected_resolve', 'resolved_chapter'])
  assert.deepEqual(fs.required, ['id', 'title', 'status', 'planted_chapter'])
  assert.deepEqual(fs.enums, {
    status: ['planted', 'progressing', 'resolved', 'abandoned'],
    priority: ['high', 'normal', 'low'],
    source: ['plan', 'backfill'],
  })
  assert.deepEqual(fs.textLimits, { title: 100, notes: 300 })
  assert.equal(fs.idField, 'id')
  assert.equal(fs.idPattern.source, /^fs-\d{3,}$/.source)
  assert.deepEqual(ledgerRules('clue-board.yml'), {
    chapterFields: ['related_chapter'], required: ['kind', 'content', 'related_chapter'],
    enums: { kind: ['clue', 'red-herring', 'deduction', 'question'] },
    booleans: ['resolved'], textLimits: { content: 200 },
  })
  assert.deepEqual(ledgerRules('relations.yml'), {
    chapterFields: ['started', 'ended', 'stages[].chapter'], required: ['a', 'b', 'type'],
    characterFields: ['a', 'b'], ranges: { intensity: [1, 5] }, textLimits: { description: 300 },
  })
  assert.deepEqual(ledgerRules('character-states.yml'), {
    chapterFields: ['chapter'], required: ['chapter', 'character', 'note'],
    characterFields: ['character'], characterFieldSeverity: 'warn', textLimits: { note: 200 },
  })
})

test('CHAPTER_REF_RE：规范 stem 认，少位/多位/大小写', () => {
  assert.ok(CHAPTER_REF_RE.test('v01-c003'))
  assert.ok(CHAPTER_REF_RE.test('V02-C120'))
  assert.ok(CHAPTER_REF_RE.test('v001-c0002'))
  assert.ok(!CHAPTER_REF_RE.test('v1-c2'))
  assert.ok(!CHAPTER_REF_RE.test('v01-c03'))
  assert.ok(!CHAPTER_REF_RE.test('v01-c003.md'))
  assert.ok(!CHAPTER_REF_RE.test('3'))
})

// ── normalizeChapterRef / compareChapterRefs ──────────────────────────────

test('normalizeChapterRef：补零、小写、裸章号、认不出给 null', () => {
  assert.equal(normalizeChapterRef('v1-c2'), 'v01-c002')
  assert.equal(normalizeChapterRef(' V2-C12 '), 'v02-c012')
  assert.equal(normalizeChapterRef('v01-c003'), 'v01-c003')
  assert.equal(normalizeChapterRef('v001-c0002'), 'v001-c0002') // 多位不截断
  assert.deepEqual(normalizeChapterRef('3'), { kind: 'bare', num: 3 })
  assert.deepEqual(normalizeChapterRef(' 12 '), { kind: 'bare', num: 12 })
  assert.deepEqual(normalizeChapterRef(7), { kind: 'bare', num: 7 })
  assert.equal(normalizeChapterRef('chapter 3'), null)
  assert.equal(normalizeChapterRef('第三章'), null)
  assert.equal(normalizeChapterRef(''), null)
  assert.equal(normalizeChapterRef('   '), null)
  assert.equal(normalizeChapterRef('v01-c003.md'), null)
  assert.equal(normalizeChapterRef('-2'), null)
  assert.equal(normalizeChapterRef('3.5'), null)
  assert.equal(normalizeChapterRef(null), null)
  assert.equal(normalizeChapterRef(undefined), null)
  assert.equal(normalizeChapterRef({}), null)
  assert.equal(normalizeChapterRef(true), null)
  assert.equal(normalizeChapterRef(-1), null)
  assert.equal(normalizeChapterRef(2.5), null)
  assert.equal(normalizeChapterRef(NaN), null)
})

test('compareChapterRefs：先卷后章、裸章号取另一方卷、不可比为 0', () => {
  assert.equal(compareChapterRefs('v01-c002', 'v01-c010'), -1)
  assert.equal(compareChapterRefs('v01-c010', 'v01-c002'), 1)
  assert.equal(compareChapterRefs('v01-c003', 'v01-c003'), 0)
  assert.equal(compareChapterRefs('v01-c999', 'v02-c001'), -1)
  assert.equal(compareChapterRefs('v02-c001', 'v01-c999'), 1)
  assert.equal(compareChapterRefs('v1-c2', 'v01-c002'), 0) // 原始值先规范化
  assert.equal(compareChapterRefs({ kind: 'bare', num: 5 }, 'v01-c005'), 0)
  assert.equal(compareChapterRefs({ kind: 'bare', num: 9 }, 'v02-c005'), 1)
  assert.equal(compareChapterRefs('v01-c009', { kind: 'bare', num: 4 }), 1)
  assert.equal(compareChapterRefs({ kind: 'bare', num: 3 }, { kind: 'bare', num: 4 }), -1)
  assert.equal(compareChapterRefs('第三章', 'v01-c001'), 0)
  assert.equal(compareChapterRefs(null, 'v01-c001'), 0)
  assert.equal(compareChapterRefs(undefined, undefined), 0)
})

// ── collectChapterRefs ─────────────────────────────────────────────────────

test('collectChapterRefs：字符串 / 数字 / 数组 / stages[].chapter，空值跳过', () => {
  assert.deepEqual(collectChapterRefs({ chapter: 'v1-c2' }, ['chapter']), [{ field: 'chapter', raw: 'v1-c2', norm: 'v01-c002' }])
  assert.deepEqual(collectChapterRefs({ chapter: 3 }, ['chapter']), [{ field: 'chapter', raw: 3, norm: { kind: 'bare', num: 3 } }])
  assert.deepEqual(collectChapterRefs({ related_chapter: '第三章' }, ['related_chapter']), [{ field: 'related_chapter', raw: '第三章', norm: null }])
  const entry = {
    started: 'v01-c003', ended: '', stages: [
      { chapter: 'v01-c003', type: '雇佣' },
      { chapter: 'v01-c007' },
      { type: '无章号的阶段' },
    ],
  }
  assert.deepEqual(collectChapterRefs(entry, ['started', 'ended', 'stages[].chapter']), [
    { field: 'started', raw: 'v01-c003', norm: 'v01-c003' },
    { field: 'stages[].chapter', raw: 'v01-c003', norm: 'v01-c003' },
    { field: 'stages[].chapter', raw: 'v01-c007', norm: 'v01-c007' },
  ])
  assert.deepEqual(collectChapterRefs({ chapters: ['v01-c001', 2] }, ['chapters']), [
    { field: 'chapters[]', raw: 'v01-c001', norm: 'v01-c001' },
    { field: 'chapters[]', raw: 2, norm: { kind: 'bare', num: 2 } },
  ])
  assert.deepEqual(collectChapterRefs({ chapter: null, other: '   ' }, ['chapter', 'other']), [])
  assert.deepEqual(collectChapterRefs({ chapter: { deep: true } }, ['chapter']), [])
  assert.deepEqual(collectChapterRefs({ chapter: [] }, ['chapter']), [])
  assert.deepEqual(collectChapterRefs(null, ['chapter']), [])
  assert.deepEqual(collectChapterRefs('string', ['chapter']), [])
  assert.deepEqual(collectChapterRefs({ a: 1 }, 'not-array'), [])
})

// ── createLedgerContext ────────────────────────────────────────────────────

test('createLedgerContext：缺省全「未提供」，同参数只算一次，maxWritten 规范化', () => {
  const none = createLedgerContext()
  assert.equal(none.hasChapterCheck, false)
  assert.equal(none.hasCharacterCheck, false)
  assert.equal(none.maxWritten, null)
  assert.equal(none.chapterExists('v99-c999'), true)
  assert.equal(none.characterExists('nobody'), true)
  assert.equal(createLedgerContext(null).hasChapterCheck, false)
  assert.equal(createLedgerContext('junk').hasChapterCheck, false)

  let cCalls = 0
  let pCalls = 0
  const ctx = createLedgerContext({
    chapterExists: () => { cCalls += 1; return false },
    characterExists: () => { pCalls += 1; return true },
    maxWritten: 'v2-c5',
  })
  assert.equal(ctx.maxWritten, 'v02-c005')
  assert.equal(ctx.hasChapterCheck, true)
  assert.equal(ctx.hasCharacterCheck, true)
  assert.equal(ctx.chapterExists('v01-c001'), false)
  assert.equal(ctx.chapterExists('v01-c001'), false)
  assert.equal(ctx.chapterExists('V01-C001'), false)
  assert.equal(ctx.chapterExists('v01-c002'), false)
  assert.equal(cCalls, 3) // 两个不同参数各一次；大小写不同算不同键
  assert.equal(ctx.characterExists('a'), true)
  assert.equal(ctx.characterExists('a'), true)
  assert.equal(pCalls, 1)

  const bad = createLedgerContext({ maxWritten: '第三章' })
  assert.equal(bad.maxWritten, null)
  const bare = createLedgerContext({ maxWritten: 12 })
  assert.equal(bare.maxWritten, null)
})

test('createLedgerContext：注入函数抛错不外抛，按「查不出来」处理', () => {
  const ctx = createLedgerContext({
    chapterExists: () => { throw new Error('disk gone') },
    characterExists: () => { throw new Error('disk gone') },
  })
  assert.doesNotThrow(() => validateLedger('memories.yml', [{ category: 'other', content: 'x', source_chapter: 'v01-c001' }], ctx))
  assert.equal(validateLedger('memories.yml', [{ category: 'other', content: 'x', source_chapter: 'v01-c001' }], ctx).ok, true)
})

// ── validateLedgerEntry：每类 issue ────────────────────────────────────────

test('memories：合法条目零 issue；必填缺失 / 枚举越界 / 幻觉章 / 超长各有正反例', () => {
  const { ctx } = book()
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'character', content: '陈磊左手有旧疤', source_chapter: 'v01-c003' }, 0, ctx), [])

  const bad = validateLedgerEntry('memories.yml', { category: 'spell', source_chapter: 'v01-c009' }, 2, ctx)
  assert.equal(codes(bad).join(','), 'EMPTY_REQUIRED,BAD_ENUM,CHAPTER_NOT_FOUND')
  assert.ok(has(bad, 'EMPTY_REQUIRED', 'content'))
  assert.ok(bad.every((i) => i.index === 2 && i.severity === 'error'))
  const nf = bad.find((i) => i.code === 'CHAPTER_NOT_FOUND')
  assert.ok(nf.message.includes('chapters/v01-c009.md 不存在'), nf.message)

  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 'v01-c009' }, 0, createLedgerContext()), [])
  const soft = validateLedgerEntry('memories.yml', { category: 'other', content: '字'.repeat(100), source_chapter: 'v01-c001' }, 0, ctx)
  assert.equal(codes(soft).join(','), 'TOO_LONG_SOFT')
  assert.equal(soft[0].severity, 'warn')
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: '字'.repeat(99), source_chapter: 'v01-c001' }, 0, ctx), [])
  const hard = validateLedgerEntry('memories.yml', { category: 'other', content: '字'.repeat(201), source_chapter: 'v01-c001' }, 0, ctx)
  assert.equal(codes(hard).join(','), 'TOO_LONG')
  assert.equal(hard[0].severity, 'error')
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: '字'.repeat(200), source_chapter: 'v01-c001' }, 0, ctx), [{ index: 0, field: 'content', code: 'TOO_LONG_SOFT', severity: 'warn', message: soft[0].message.replace('100', '200') }])
  for (const c of ['character', 'location', 'item', 'event', 'promise', 'appearance', 'arc', 'other']) {
    assert.deepEqual(validateLedgerEntry('memories.yml', { category: c, content: 'x', source_chapter: 'v01-c001' }, 0, ctx), [], c)
  }
})

test('memories：坏章号——必填字段上 error，认不出的格式给 null 规范', () => {
  const { ctx } = book()
  const r = validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: '第三章' }, 0, ctx)
  assert.equal(codes(r).join(','), 'BAD_CHAPTER_REF')
  assert.equal(r[0].severity, 'error')
  const blank = validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: '  ' }, 0, ctx)
  assert.equal(codes(blank).join(','), 'EMPTY_REQUIRED')
})

test('timeline：范围、文本上限、可选描述', () => {
  const { ctx } = book()
  assert.deepEqual(validateLedgerEntry('timeline.yml', { year: '玄历1024年冬', title: '开业', chapter: 'v01-c002', importance: 5 }, 0, ctx), [])
  assert.deepEqual(validateLedgerEntry('timeline.yml', { year: 1024, title: '开业', chapter: 'v01-c002' }, 0, ctx), [])
  const r = validateLedgerEntry('timeline.yml', { year: '1024', title: '开业', chapter: 'v01-c002', importance: 9 }, 0, ctx)
  assert.equal(codes(r).join(','), 'OUT_OF_RANGE')
  assert.equal(has(validateLedgerEntry('timeline.yml', { year: '1024', title: '开业', chapter: 'v01-c002', importance: 'x' }, 0, ctx), 'OUT_OF_RANGE'), true)
  assert.equal(has(validateLedgerEntry('timeline.yml', { year: '1024', title: '开业', chapter: 'v01-c002', importance: 0 }, 0, ctx), 'OUT_OF_RANGE'), true)
  assert.equal(has(validateLedgerEntry('timeline.yml', { year: '1024', title: '字'.repeat(81), chapter: 'v01-c002' }, 0, ctx), 'TOO_LONG', 'title'), true)
  assert.equal(has(validateLedgerEntry('timeline.yml', { year: '1024', title: '开业', chapter: 'v01-c002', description: '字'.repeat(301) }, 0, ctx), 'TOO_LONG', 'description'), true)
  assert.equal(has(validateLedgerEntry('timeline.yml', { year: '1024', title: '开业', chapter: 'v01-c002', description: '字'.repeat(300) }, 0, ctx), 'TOO_LONG_SOFT', 'description'), true)
})

test('foreshadows：id 规范、枚举、resolved 必须带回收章、expected_resolve 允许未来章', () => {
  const { ctx } = book()
  const ok = { id: 'fs-001', title: '黑玉佩', status: 'planted', priority: 'high', source: 'plan', planted_chapter: 'v01-c002', expected_resolve: 'v03-c010', reader_known: 'v01-c002' }
  assert.deepEqual(validateLedgerEntry('foreshadows.yml', ok, 0, ctx), [])
  assert.deepEqual(validateLedgerEntry('foreshadows.yml', { id: 'fs-1234', title: 'x', status: 'abandoned', planted_chapter: 'v01-c001' }, 0, ctx), [])

  assert.equal(has(validateLedgerEntry('foreshadows.yml', { ...ok, id: 'F-1' }, 0, ctx), 'BAD_ID'), true)
  assert.equal(has(validateLedgerEntry('foreshadows.yml', { ...ok, id: 'fs-1' }, 0, ctx), 'BAD_ID'), true)
  assert.equal(has(validateLedgerEntry('foreshadows.yml', { ...ok, id: 'fs-abc' }, 0, ctx), 'BAD_ID'), true)
  const st = validateLedgerEntry('foreshadows.yml', { ...ok, status: 'done', priority: 'urgent', source: 'guess' }, 0, ctx)
  assert.equal(codes(st).join(','), 'BAD_ENUM,BAD_ENUM,BAD_ENUM')

  const resolved = validateLedgerEntry('foreshadows.yml', { ...ok, status: 'resolved' }, 0, ctx)
  assert.equal(codes(resolved).join(','), 'RESOLVED_WITHOUT_CHAPTER')
  assert.equal(resolved[0].field, 'resolved_chapter')
  assert.deepEqual(validateLedgerEntry('foreshadows.yml', { ...ok, status: 'resolved', resolved_chapter: 'v01-c005' }, 0, ctx), [])
  const ghost = validateLedgerEntry('foreshadows.yml', { ...ok, status: 'resolved', resolved_chapter: 'v01-c009' }, 0, ctx)
  assert.equal(codes(ghost).join(','), 'CHAPTER_NOT_FOUND')
  assert.deepEqual(validateLedgerEntry('foreshadows.yml', { ...ok, reader_known: '', expected_resolve: '' }, 0, ctx), [])
  const badOptional = validateLedgerEntry('foreshadows.yml', { ...ok, reader_known: '第二卷' }, 0, ctx)
  assert.equal(codes(badOptional).join(','), 'BAD_CHAPTER_REF')
  assert.equal(badOptional[0].severity, 'warn')
  assert.equal(has(validateLedgerEntry('foreshadows.yml', { ...ok, notes: '字'.repeat(301) }, 0, ctx), 'TOO_LONG', 'notes'), true)
  assert.equal(has(validateLedgerEntry('foreshadows.yml', { ...ok, title: '字'.repeat(101) }, 0, ctx), 'TOO_LONG', 'title'), true)
})

test('clue-board：枚举、布尔、章号、内容上限', () => {
  const { ctx } = book()
  assert.deepEqual(validateLedgerEntry('clue-board.yml', { kind: 'clue', content: '血迹向左', related_chapter: 'v01-c002', resolved: true }, 0, ctx), [])
  assert.deepEqual(validateLedgerEntry('clue-board.yml', { kind: 'question', content: '血迹向左', related_chapter: 'v01-c002', resolved: 'false' }, 0, ctx), [])
  assert.deepEqual(validateLedgerEntry('clue-board.yml', { kind: 'deduction', content: '血迹向左', related_chapter: 'v01-c002' }, 0, ctx), [])
  const r = validateLedgerEntry('clue-board.yml', { kind: 'hint', content: '血迹向左', related_chapter: 'v01-c002', resolved: 'maybe' }, 0, ctx)
  assert.equal(codes(r).join(','), 'BAD_ENUM,NOT_BOOLEAN')
  assert.equal(has(validateLedgerEntry('clue-board.yml', { kind: 'clue', content: '血迹向左', related_chapter: 'v01-c002', resolved: 'true' }, 0, ctx), 'NOT_BOOLEAN'), false)
  assert.equal(has(validateLedgerEntry('clue-board.yml', { kind: 'clue', content: '血迹向左' }, 0, ctx), 'EMPTY_REQUIRED', 'related_chapter'), true)
})

test('relations：a/b 查角色卡、强度范围、ended 空串不算错、stages 章号也查', () => {
  const { ctx, charCalls } = book()
  assert.deepEqual(validateLedgerEntry('relations.yml', { a: 'chen-lei', b: 'lin-qing', type: '师徒', intensity: 3, started: 'v01-c003', ended: '', description: '' }, 0, ctx), [])
  assert.ok(charCalls.includes('chen-lei') && charCalls.includes('lin-qing'))
  const ghost = validateLedgerEntry('relations.yml', { a: 'chen-lei', b: 'nobody', type: '宿敌', intensity: 'x' }, 1, ctx)
  assert.equal(codes(ghost).join(','), 'OUT_OF_RANGE,UNKNOWN_CHARACTER')
  const uc = ghost.find((i) => i.code === 'UNKNOWN_CHARACTER')
  assert.equal(uc.field, 'b')
  assert.equal(uc.severity, 'error')
  assert.equal(uc.index, 1)
  assert.equal(has(validateLedgerEntry('relations.yml', { a: '', b: 'lin-qing', type: '宿敌' }, 0, ctx), 'EMPTY_REQUIRED', 'a'), true)
  const stages = validateLedgerEntry('relations.yml', {
    a: 'chen-lei', b: 'lin-qing', type: '雇佣',
    stages: [{ chapter: 'v01-c003', type: '雇佣' }, { chapter: 'v01-c009', type: '决裂' }],
  }, 0, ctx)
  assert.equal(codes(stages).join(','), 'CHAPTER_NOT_FOUND')
  assert.equal(stages[0].field, 'stages[].chapter')
})

test('character-states：未知角色只 warn，未知章 error，note 上限 200', () => {
  const { ctx } = book()
  assert.deepEqual(validateLedgerEntry('character-states.yml', { chapter: 'v01-c003', character: '陈磊', note: '左手受伤包扎' }, 0, ctx), [])
  const warn = validateLedgerEntry('character-states.yml', { chapter: 'v01-c003', character: '路人甲', note: '路过' }, 0, ctx)
  assert.equal(codes(warn).join(','), 'UNKNOWN_CHARACTER')
  assert.equal(warn[0].severity, 'warn')
  const err = validateLedgerEntry('character-states.yml', { chapter: 'v01-c009', character: '路人甲', note: '路过' }, 0, ctx)
  assert.equal(codes(err).join(','), 'CHAPTER_NOT_FOUND,UNKNOWN_CHARACTER')
  assert.equal(err[0].severity, 'error')
  assert.equal(err[1].severity, 'warn')
  assert.equal(has(validateLedgerEntry('character-states.yml', { chapter: 'v01-c001', character: '陈磊', note: '字'.repeat(201) }, 0, ctx), 'TOO_LONG', 'note'), true)
  assert.equal(has(validateLedgerEntry('character-states.yml', { chapter: 'v01-c001', note: 'x' }, 0, ctx), 'EMPTY_REQUIRED', 'character'), true)
})

test('未提供 chapterExists / characterExists / maxWritten 时相应检查跳过', () => {
  const noChapter = createLedgerContext({ characterExists: () => false })
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 'v99-c999' }, 0, noChapter), [])
  const noChar = createLedgerContext({ chapterExists: () => true })
  assert.deepEqual(validateLedgerEntry('relations.yml', { a: 'ghost', b: 'ghost2', type: 'x' }, 0, noChar), [])
  const noMax = createLedgerContext({ chapterExists: () => true })
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 'v09-c999' }, 0, noMax), [])
  // 直接传入参对象（未经过 createLedgerContext）也行
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 'v99-c999' }), [])
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 'v99-c999' }, 0, undefined), [])
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 'v99-c999' }, 0, null), [])
})

test('maxWritten 挡未来章：章文件存在但尚未写到 → CHAPTER_NOT_WRITTEN；写到与之前的不报', () => {
  // 场景：章纲/空壳文件已落盘 9 章，但正文只写到第 8 章
  const ctx = createLedgerContext({ chapterExists: () => true, maxWritten: 'v1-c8' })
  assert.equal(ctx.maxWritten, 'v01-c008')
  const future = validateLedgerEntry('timeline.yml', { year: '1024', title: 'x', chapter: 'V01-C09' }, 4, ctx)
  assert.equal(codes(future).join(','), 'CHAPTER_NOT_WRITTEN')
  assert.equal(future[0].index, 4)
  assert.ok(future[0].message.includes('尚未写到的章，不能记为已发生事实'), future[0].message)
  assert.ok(future[0].message.includes('v01-c009'))
  assert.deepEqual(validateLedgerEntry('timeline.yml', { year: '1024', title: 'x', chapter: 'v01-c008' }, 0, ctx), [])
  assert.deepEqual(validateLedgerEntry('timeline.yml', { year: '1024', title: 'x', chapter: 'v01-c007' }, 0, ctx), [])
  // 不存在的章优先报 NOT_FOUND（而不是 NOT_WRITTEN）
  const both = createLedgerContext({ chapterExists: () => false, maxWritten: 'v01-c008' })
  assert.equal(codes(validateLedgerEntry('timeline.yml', { year: '1024', title: 'x', chapter: 'v01-c009' }, 0, both)).join(','), 'CHAPTER_NOT_FOUND')
  // 跨卷：v02 的第 1 章在 v01-c008 之后
  assert.equal(has(validateLedgerEntry('timeline.yml', { year: '1024', title: 'x', chapter: 'v02-c001' }, 0, ctx), 'CHAPTER_NOT_WRITTEN'), true)
  // 裸章号：按章号与 maxWritten 比
  const bare = validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 9 }, 0, ctx)
  assert.equal(codes(bare).join(','), 'CHAPTER_NOT_WRITTEN')
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 8 }, 0, ctx), [])
  // 裸章号的存在性：给不出 stem 就不查；给了 findChapterStem 就按它查
  const withStem = createLedgerContext({ chapterExists: (s) => s === 'v01-c008', maxWritten: 'v01-c008', findChapterStem: (n) => 'v01-c' + String(n).padStart(3, '0') })
  assert.deepEqual(validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 8 }, 0, withStem), [])
  const bareGhost = validateLedgerEntry('memories.yml', { category: 'other', content: 'x', source_chapter: 5 }, 0, withStem)
  assert.equal(codes(bareGhost).join(','), 'CHAPTER_NOT_FOUND')
  assert.ok(bareGhost[0].message.includes('chapters/v01-c005.md 不存在'))
})

test('条目不是平键对象 / 未知账本 / 异常条目：结构性与防御性 issue', () => {
  const { ctx } = book()
  for (const bad of [null, undefined, 'x', 3, true, [], {}, [1, 2]]) {
    const r = validateLedgerEntry('memories.yml', bad, 3, ctx)
    assert.equal(r.length, 1, String(JSON.stringify(bad)))
    assert.equal(r[0].code, 'NOT_OBJECT')
    assert.equal(r[0].severity, 'error')
    assert.equal(r[0].index, 3)
    assert.equal(r[0].field, '')
    assert.ok(typeof r[0].message === 'string' && r[0].message !== '')
  }
  const unknown = validateLedgerEntry('volumes.yml', { a: 1 }, 0, ctx)
  assert.equal(unknown[0].code, 'UNKNOWN_LEDGER')
  assert.equal(unknown[0].severity, 'error')
  // getter 抛错：降级成 VALIDATE_FAILED，不外抛
  const bomb = { category: 'other', content: 'x', get source_chapter() { throw new Error('boom') } }
  const failed = validateLedgerEntry('memories.yml', bomb, 0, ctx)
  assert.equal(codes(failed).join(','), 'VALIDATE_FAILED')
  assert.equal(failed[0].severity, 'error')
  // 所有 issue 的 code 都在 ISSUE_CODES 里，形状固定
  const r = validateLedger('foreshadows.yml', [{ id: 'bad', status: 'resolved', expected_resolve: 'x' }, 'scalar'], ctx)
  for (const it of r.issues) {
    assert.ok(ISSUE_CODES.includes(it.code), it.code)
    assert.deepEqual(Object.keys(it).sort(), ['code', 'field', 'index', 'message', 'severity'])
    assert.ok(it.severity === 'error' || it.severity === 'warn')
  }
})

// ── validateLedger ─────────────────────────────────────────────────────────

test('validateLedger：非数组 → NOT_ARRAY；未知账本 → UNKNOWN_LEDGER', () => {
  for (const bad of [null, undefined, {}, 'x', 42, { length: 2 }]) {
    const r = validateLedger('memories.yml', bad)
    assert.equal(r.ok, false)
    assert.equal(r.errors.length, 1)
    assert.equal(r.errors[0].code, 'NOT_ARRAY')
    assert.equal(r.errors[0].index, -1)
    assert.equal(r.errors[0].field, '')
    assert.equal(r.errors[0].severity, 'error')
    assert.deepEqual(r.warnings, [])
    assert.deepEqual(r.issues, r.errors)
  }
  assert.equal(validateLedger('volumes.yml', [{ a: 1 }]).errors[0].code, 'UNKNOWN_LEDGER')
  assert.equal(validateLedger('volumes.yml', { a: 1 }).errors[0].code, 'NOT_ARRAY')
})

test('validateLedger：errors / warnings / issues 三视图与 ok', () => {
  const { ctx } = book()
  const entries = [
    { category: 'other', content: 'x', source_chapter: 'v01-c001' },                 // 干净
    { category: 'other', content: '字'.repeat(150), source_chapter: 'v01-c001' },  // warn
    { category: 'other', content: 'x', source_chapter: 'v01-c009' },                // error
    { category: 'other', content: '字'.repeat(150), source_chapter: 'v01-c009' },  // warn + error
  ]
  const r = validateLedger('memories.yml', entries, ctx)
  assert.equal(r.ok, false)
  assert.equal(r.file, 'memories.yml')
  assert.deepEqual(r.errors.map((i) => [i.index, i.code]), [[2, 'CHAPTER_NOT_FOUND'], [3, 'CHAPTER_NOT_FOUND']])
  assert.deepEqual(r.warnings.map((i) => [i.index, i.code]), [[1, 'TOO_LONG_SOFT'], [3, 'TOO_LONG_SOFT']])
  assert.equal(r.issues.length, 4)
  assert.deepEqual([...r.issues].sort((a, b) => a.code.localeCompare(b.code)), [...r.errors, ...r.warnings].sort((a, b) => a.code.localeCompare(b.code)))
  assert.equal(r.issues.map((i) => i.index).join(','), '1,2,3,3') // 按下标排
  assert.deepEqual(validateLedger('memories.yml', [], ctx), { ok: true, file: 'memories.yml', errors: [], warnings: [], issues: [] })
  const warnOnly = validateLedger('memories.yml', [entries[1]], ctx)
  assert.equal(warnOnly.ok, true)
  assert.equal(warnOnly.warnings.length, 1)
})

test('validateLedger：onlyEntries 只查指定条目，DUP_ID 仍对全表判', () => {
  const { ctx } = book()
  const entries = [
    { id: 'fs-001', title: 'a', status: 'planted', planted_chapter: 'v01-c001' },
    { id: 'fs-002', title: 'b', status: 'bogus', planted_chapter: 'v01-c001' }, // 旧条目有问题
    { id: 'fs-002', title: 'c', status: 'planted', planted_chapter: 'v01-c001', priority: 'low' }, // 新条目与旧条目撞 id
    { id: 'fs-004', title: 'd', status: 'planted', planted_chapter: 'v01-c001' },
    { id: 'fs-005', title: 'e', status: 'planted', planted_chapter: 'v01-c001' },
  ]
  const all = validateLedger('foreshadows.yml', entries, ctx)
  assert.equal(all.ok, false)
  assert.deepEqual(all.errors.map((i) => [i.index, i.code]), [[1, 'BAD_ENUM'], [2, 'DUP_ID']])
  assert.ok(all.errors[1].message.includes('fs-002') && all.errors[1].message.includes('第 2 条'), all.errors[1].message)

  const only = validateLedger('foreshadows.yml', entries, ctx, { onlyEntries: [2] })
  assert.deepEqual(only.errors.map((i) => [i.index, i.code]), [[2, 'DUP_ID']]) // 旧条目的 BAD_ENUM 不报，撞 id 报
  const onlyClean = validateLedger('foreshadows.yml', entries, ctx, { onlyEntries: [0, 3, 4] })
  assert.deepEqual(onlyClean, { ok: true, file: 'foreshadows.yml', errors: [], warnings: [], issues: [] })
  // 被查的是首次出现的那条、撞的是旧条目 → 也报在被查的下标上
  const reversed = validateLedger('foreshadows.yml', entries, ctx, { onlyEntries: [1] })
  assert.deepEqual(reversed.errors.map((i) => [i.index, i.code]), [[1, 'BAD_ENUM'], [1, 'DUP_ID']])
  // onlyEntries 里的新条目自身的错照报
  const self = validateLedger('foreshadows.yml', entries, ctx, { onlyEntries: [2, 3] })
  assert.deepEqual(self.errors.map((i) => [i.index, i.code]), [[2, 'DUP_ID']])
  // 越界/非整数下标忽略；空数组＝什么都不查
  assert.equal(validateLedger('foreshadows.yml', entries, ctx, { onlyEntries: [99, -1, 'x', 1.5] }).ok, true)
  assert.deepEqual(validateLedger('foreshadows.yml', entries, ctx, { onlyEntries: [] }).issues, [])
  assert.deepEqual(validateLedger('foreshadows.yml', entries, ctx, { onlyEntries: 'nope' }).issues, [])
  assert.deepEqual(validateLedger('foreshadows.yml', entries, ctx, null).errors, all.errors)
})

test('DUP_ID：只对带 idField 的账本判；大小写/空白视为同一 id；无 id 字段不报', () => {
  const { ctx } = book()
  const dup = [
    { id: 'fs-001', title: 'a', status: 'planted', planted_chapter: 'v01-c001' },
    { id: 'fs-001', title: 'b', status: 'planted', planted_chapter: 'v01-c001' },
    { id: ' fs-001 ', title: 'c', status: 'planted', planted_chapter: 'v01-c001' },
    { id: 'fs-002', title: 'd', status: 'planted', planted_chapter: 'v01-c001' },
  ]
  const r = validateLedger('foreshadows.yml', dup, ctx)
  assert.equal(r.errors.length, 2)
  assert.deepEqual(r.errors.map((i) => i.index), [1, 2])
  assert.ok(r.errors.every((i) => i.code === 'DUP_ID' && i.field === 'id' && i.severity === 'error'))
  const ok = validateLedger('foreshadows.yml', [dup[0], dup[3]], ctx)
  assert.equal(ok.ok, true)
  // 两条都没 id（必填缺失各报 EMPTY_REQUIRED，但不算重复）
  const noid = validateLedger('foreshadows.yml', [{ title: 'a', status: 'planted', planted_chapter: 'v01-c001' }, { title: 'b', status: 'planted', planted_chapter: 'v01-c001' }], ctx)
  assert.equal(has(noid.issues, 'DUP_ID'), false)
  // 非 idField 账本：同字段重复不报 DUP_ID
  const mem = validateLedger('memories.yml', [{ id: 'fs-001', category: 'other', content: 'x', source_chapter: 'v01-c001' }, { id: 'fs-001', category: 'other', content: 'x', source_chapter: 'v01-c001' }], ctx)
  assert.equal(mem.ok, true)
})

// ── stableStringify / changedEntryIndexes ──────────────────────────────────

test('stableStringify：键排序；循环 / BigInt / 函数不抛并回落字符串', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 'x', c: true }] }), '{"a":[2,{"c":true,"d":"x"}],"b":1}')
  assert.equal(stableStringify({ a: 1, b: 2 }), stableStringify({ b: 2, a: 1 }))
  assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }))
  assert.equal(stableStringify('s"q'), JSON.stringify('s"q'))
  assert.equal(stableStringify(null), 'null')
  assert.equal(stableStringify(5), '5')
  const circ = { a: 1 }
  circ.self = circ
  assert.doesNotThrow(() => stableStringify(circ))
  assert.equal(typeof stableStringify(circ), 'string')
  assert.equal(stableStringify({ a: 1n }), '{"a":' + String(1n) + '}') // BigInt 回落 String(value)
  assert.equal(stableStringify({ a: () => 1 }), '{"a":' + String(() => 1) + '}') // 函数按源码文本回落
  assert.equal(stableStringify({ a: undefined, b: null }), '{"a":undefined,"b":null}') // 字符串/数字/布尔走 JSON 形；其余类型回落 String(value)
  assert.equal(stableStringify(NaN), 'null')
  assert.equal(stableStringify(undefined), 'undefined')
  assert.equal(typeof stableStringify(Symbol && Symbol('x')), 'string')
})

test('changedEntryIndexes：新增 / 修改算变化，删除与顺序变化不算，重复串只抵消一次', () => {
  const a = { a: 1 }
  const b = { b: 2 }
  const c = { c: 3 }
  assert.deepEqual(changedEntryIndexes([], []), [])
  assert.deepEqual(changedEntryIndexes([], [a]), [0])
  assert.deepEqual(changedEntryIndexes([a, b], [a, b]), [])
  assert.deepEqual(changedEntryIndexes([a, b], [b, a, c]), [2]) // 顺序变化不算
  assert.deepEqual(changedEntryIndexes([a, b, c], [a, b]), []) // 删除不算
  assert.deepEqual(changedEntryIndexes([a], [{ a: 1 }]), []) // 键序/新对象但内容同
  assert.deepEqual(changedEntryIndexes([a], [{ a: 1, extra: true }]), [0]) // 修改
  assert.deepEqual(changedEntryIndexes([a, a], [a]), []) // 同串抵消一次
  assert.deepEqual(changedEntryIndexes([a], [a, a]), [1]) // 多出的那个算新增
  assert.deepEqual(changedEntryIndexes([a, b], [a, { ...b }, c, { z: 9 }]), [2, 3])
  assert.deepEqual(changedEntryIndexes(null, [a]), [0])
  assert.deepEqual(changedEntryIndexes([a], null), [])
  assert.deepEqual(changedEntryIndexes(undefined, undefined), [])
  assert.deepEqual(changedEntryIndexes('x', 'y'), [])
  const circ = {}
  circ.me = circ
  assert.deepEqual(changedEntryIndexes([circ], [circ]), [])
})

// ── summarizeIssues ─────────────────────────────────────────────────────────

test('summarizeIssues：中文一句话、最多 max 条、多余写「等共 N 处」、无 error 给空串', () => {
  const { ctx } = book()
  const r = validateLedger('memories.yml', [
    { category: 'other', content: 'x', source_chapter: 'v01-c009' },
    { category: 'spell', content: 'x', source_chapter: 'v01-c001' },
    { category: 'other', content: '字'.repeat(150), source_chapter: 'v01-c001' },
  ], ctx)
  const s = summarizeIssues(r)
  assert.equal(s, 'memories.yml 第 1 条 source_chapter：章节不存在（chapters/v01-c009.md 不存在）；memories.yml 第 2 条 category：枚举越界：「spell」，只认 character|location|item|event|promise|appearance|arc|other')
  assert.equal(summarizeIssues(r, { max: 1 }), 'memories.yml 第 1 条 source_chapter：章节不存在（chapters/v01-c009.md 不存在）；等共 2 处')
  assert.equal(summarizeIssues(r, { max: 0 }), s) // 非法 max 回落 5
  assert.equal(summarizeIssues(r, { max: 2 }).includes('等共'), false)
  // 直接传 issues 数组：只取 error，file 从 options 来
  assert.equal(summarizeIssues(r.issues, { file: 'memories.yml' }), s)
  assert.equal(summarizeIssues(r.warnings, { file: 'memories.yml' }), '')
  assert.equal(summarizeIssues([{ index: -1, field: '', code: 'NOT_ARRAY', severity: 'error', message: '顶层不是数组' }], { file: 'x.yml' }), 'x.yml：顶层不是数组')
  assert.equal(summarizeIssues([{ index: 0, field: '', code: 'X', severity: 'error' }]), '账本 第 1 条：X')
  assert.equal(summarizeIssues([]), '')
  assert.equal(summarizeIssues(null), '')
  assert.equal(summarizeIssues(undefined), '')
  assert.equal(summarizeIssues({ ok: true, errors: [] }), '')
  assert.equal(summarizeIssues({ ok: true }), '')
  assert.equal(summarizeIssues('junk'), '')
  assert.equal(summarizeIssues(r, null), s)
})

test('summarizeIssues：示例形态与规格一致', () => {
  const { ctx } = book()
  const r = validateLedger('memories.yml', [
    { category: 'other', content: 'a', source_chapter: 'v01-c001' },
    { category: 'other', content: 'b', source_chapter: 'v01-c001' },
    { category: 'other', content: 'c', source_chapter: 'v01-c009' },
  ], ctx)
  assert.equal(summarizeIssues(r), 'memories.yml 第 3 条 source_chapter：章节不存在（chapters/v01-c009.md 不存在）')
})

// ── parseLedgerText ────────────────────────────────────────────────────────

test('parseLedgerText：数组原样返回；抛错 / 非数组 / 入参不合法 → null', () => {
  const arr = [{ a: 1 }]
  assert.equal(parseLedgerText('text', () => arr), arr)
  assert.deepEqual(parseLedgerText('- a: 1', parseFlatYamlArray), [{ a: 1 }])
  assert.deepEqual(parseLedgerText('[]', parseFlatYamlArray), [])
  assert.equal(parseLedgerText('', parseFlatYamlArray), null)
  assert.equal(parseLedgerText('# 只有注释', parseFlatYamlArray), null)
  assert.equal(parseLedgerText('a: 1', parseFlatYamlArray), null) // 平键映射不是数组
  assert.equal(parseLedgerText('x', () => ({ })), null)
  assert.equal(parseLedgerText('x', () => null), null)
  assert.equal(parseLedgerText('x', () => undefined), null)
  assert.equal(parseLedgerText('x', () => { throw new Error('bad yaml') }), null)
  assert.equal(parseLedgerText('x', null), null)
  assert.equal(parseLedgerText('x', undefined), null)
  assert.equal(parseLedgerText(null, parseFlatYamlArray), null)
  assert.equal(parseLedgerText(42, parseFlatYamlArray), null)
  assert.equal(parseLedgerText(undefined, () => arr), null)
})

test('端到端：parseFlatYamlArray 解析真账本文本 → validateLedger', () => {
  const { ctx } = book()
  const text = [
    '# foreshadows.yml',
    '- id: fs-001',
    '  title: 黑玉佩的来历',
    '  status: resolved',
    '  planted_chapter: v01-c002',
    '- id: fs-001',
    '  title: 门后的笑声',
    '  status: planted',
    '  planted_chapter: v01-c009',
  ].join('\n')
  const entries = parseLedgerText(text, parseFlatYamlArray)
  assert.equal(entries.length, 2)
  const r = validateLedger('foreshadows.yml', entries, ctx)
  assert.equal(r.ok, false)
  assert.deepEqual(r.issues.map((i) => [i.index, i.code]).sort(), [[0, 'RESOLVED_WITHOUT_CHAPTER'], [1, 'CHAPTER_NOT_FOUND'], [1, 'DUP_ID']])
  assert.equal(
    summarizeIssues(r, { max: 2 }),
    'foreshadows.yml 第 1 条 resolved_chapter：status 已 resolved 但 resolved_chapter 为空——回收章必填；foreshadows.yml 第 2 条 planted_chapter：章节不存在（chapters/v01-c009.md 不存在）；等共 3 处',
  )
  const relText = [
    '- a: chen-lei',
    '  b: nobody',
    '  type: 雇佣',
    '  stages:',
    '    - chapter: v01-c003',
    '      type: 雇佣',
    '    - chapter: v01-c009',
    '      type: 决裂',
    '  ended: ""',
  ].join('\n')
  const rel = validateLedger('relations.yml', parseLedgerText(relText, parseFlatYamlArray), ctx)
  assert.deepEqual(rel.issues.map((i) => [i.index, i.field, i.code]), [[0, 'stages[].chapter', 'CHAPTER_NOT_FOUND'], [0, 'b', 'UNKNOWN_CHARACTER']])
})
