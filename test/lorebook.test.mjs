import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  LORE_DEFAULT_BUDGET,
  LORE_TEXT_MAX,
  normalizeKey,
  keysOfCard,
  selectLore,
  loreEntries,
  relevantSetting,
} from '../lib/lorebook.mjs'

// ── 设定按需注入（Lorebook 式关键词触发）──────────────────────────────────
// 守四件事：打分排序只看「命中的不同触发词个数」；always 永远排最前；递归能把
// 「被已选条目正文带出来」的条目补上；预算截断要如实报 skipped，第一条不丢。

function entry(slug, keys, text, extra = {}) {
  return { slug, kind: 'world', name: slug, keys, text, ...extra }
}

// ── normalizeKey ───────────────────────────────────────────────────────────
test('normalizeKey：小写 + 去空白，非字符串安全', () => {
  assert.equal(normalizeKey('  Lin \n Qing '), 'linqing')
  assert.equal(normalizeKey('陈　磊'), '陈磊') // 全角空格也是空白
  assert.equal(normalizeKey('A\u200bB'), 'ab')
  assert.equal(normalizeKey(null), '')
  assert.equal(normalizeKey(undefined), '')
  assert.equal(normalizeKey(42), '42')
})

// ── keysOfCard ─────────────────────────────────────────────────────────────
test('keysOfCard：name + slug + 连字符分段（≥2）+ lore_keys + aliases，去重去空', () => {
  const keys = keysOfCard({ name: '林青', lore_keys: ['寒铁', '玄铁剑'], aliases: '小林、青儿' }, 'lin-qing-x')
  assert.deepEqual(keys, ['林青', 'lin-qing-x', 'lin', 'qing', '寒铁', '玄铁剑', '小林', '青儿'])
})

test('keysOfCard：lore_keys 字符串写法（顿号 / 流式列表 / 块列表折叠）与 aliases 数组', () => {
  assert.deepEqual(keysOfCard({ lore_keys: '寒铁、 玄铁 、' }, 'a'), ['a', '寒铁', '玄铁'])
  assert.deepEqual(keysOfCard({ lore_keys: '[寒铁, 玄铁; 赤铜]' }, 'a'), ['a', '寒铁', '玄铁', '赤铜'])
  assert.deepEqual(keysOfCard({ lore_keys: '- 寒铁 - 玄铁', aliases: ['青儿', '青儿'] }, 'a'), ['a', '寒铁', '玄铁', '青儿'])
})

test('keysOfCard：异常输入不抛，单字段段与空串丢弃', () => {
  assert.deepEqual(keysOfCard(null, 'a-bc'), ['a-bc', 'bc'])
  assert.deepEqual(keysOfCard([], 'x'), ['x'])
  assert.deepEqual(keysOfCard({ name: 3, lore_keys: 7, aliases: null }, 'x'), ['x'])
  assert.deepEqual(keysOfCard({ name: '   ' }, undefined), [])
  assert.deepEqual(keysOfCard(undefined, ''), [])
  assert.deepEqual(keysOfCard({ lore_keys: [[ 'a', 'b' ], 'c'] }, 's'), ['s', 'a', 'b', 'c'])
})

// ── selectLore：打分与排序 ─────────────────────────────────────────────────
test('selectLore：按命中的不同触发词个数打分，0 分不选，reason=keys', () => {
  const entries = [
    entry('iron', ['玄铁', '寒铁', '赤铜'], '甲'.repeat(10)),
    entry('sect', ['青云宗'], '乙'.repeat(10)),
    entry('none', ['没出现'], '丙'.repeat(10)),
  ]
  const r = selectLore(entries, ['林青带着玄铁与寒铁上了青云宗'])
  assert.deepEqual(r.picked.map((p) => p.slug), ['iron', 'sect'])
  assert.equal(r.picked[0].reason, 'keys')
  assert.equal(r.picked[0].chars, 10)
  assert.equal(r.picked[0].kind, 'world')
  assert.equal(r.usedChars, 20)
  assert.equal(r.budgetChars, LORE_DEFAULT_BUDGET)
  assert.equal(r.skipped, 0)
})

test('selectLore：同一触发词出现多次只算一分；触发词大小写与空白不敏感', () => {
  const r = selectLore([entry('a', ['Lin Qing'], 'x'), entry('b', ['刀'], 'y')], ['刀刀刀 linqing LIN  QING'])
  assert.deepEqual(r.picked.map((p) => p.slug), ['a', 'b'])
})

test('selectLore：同分看 priority，再看字数少，最后保持原序', () => {
  const entries = [
    entry('low', ['剑'], 'aaaaaaaaaaaa', { priority: 1 }),
    entry('long', ['剑'], 'aaaaaaaaaaaa', { priority: 5 }),
    entry('short', ['剑'], 'bbb', { priority: 5 }),
    entry('first', ['剑'], 'bbb', { priority: 5 }),
  ]
  const r = selectLore(entries, '一剑')
  assert.deepEqual(r.picked.map((p) => p.slug), ['short', 'first', 'long', 'low'])
})

test('selectLore：多条文本拼成扫描文本，边界不互相借字', () => {
  const r = selectLore([entry('a', ['林青'], 'x')], ['林', '青'])
  assert.deepEqual(r.picked, [])
  assert.equal(selectLore([entry('a', ['林青'], 'x')], ['林', ' ', '青']).picked.length, 0)
  assert.equal(selectLore([entry('a', ['林青'], 'x')], '林青出剑').picked.length, 1)
})

// ── selectLore：always ─────────────────────────────────────────────────────
test('selectLore：entry.always 与 options.always 零分也选、排最前，reason=always', () => {
  const entries = [
    entry('hit', ['剑'], '一', { priority: 99 }),
    entry('flag', ['没出现'], '二二', { always: true }),
    entry('opt', ['没出现'], '三'),
  ]
  const r = selectLore(entries, '一剑', { always: ['opt'] })
  // 两条 always 同为零分同 priority：字数少的 opt 在前
  assert.deepEqual(r.picked.map((p) => [p.slug, p.reason]), [['opt', 'always'], ['flag', 'always'], ['hit', 'keys']])
  // always 条目同时命中触发词，reason 仍是 always
  const r2 = selectLore([entry('both', ['剑'], '一', { always: 'yes' })], '一剑')
  assert.deepEqual(r2.picked.map((p) => [p.slug, p.reason]), [['both', 'keys']])
})

// ── selectLore：递归 ───────────────────────────────────────────────────────
test('selectLore：已选条目正文带出的触发词让未选条目以 recursive 入选', () => {
  const entries = [
    entry('hero', ['林青'], '林青握着玄铁剑，师父赤眉真人留下的。'),
    entry('sword', ['玄铁剑'], '剑谱。'),
    entry('master', ['赤眉真人'], '师父的旧事。'),
    entry('far', ['千里之外'], '正文前 500 字之外才出现的词'.repeat(80).slice(0, 500) + '千里之外'),
  ]
  const r = selectLore(entries, '林青上山')
  assert.deepEqual(r.picked.map((p) => [p.slug, p.reason]), [
    ['sword', 'recursive'],
    ['master', 'recursive'],
    ['hero', 'keys'],
  ])
  // 三条同分（各命中 1 个触发词）、同 priority：字数少者在前
  // recursive=false 时只看原扫描文本
  const r2 = selectLore(entries, '林青上山', { recursive: false })
  assert.deepEqual(r2.picked.map((p) => p.slug), ['hero'])
  // 递归只补一轮：靠 recursive 条目正文才带得出来的不再追
  const r3 = selectLore([entry('a', ['甲'], '乙'), entry('b', ['乙'], '丙'), entry('c', ['丙'], '丁')], '甲')
  assert.deepEqual(r3.picked.map((p) => [p.slug, p.reason]), [['a', 'keys'], ['b', 'recursive']])
})

// ── selectLore：预算 ───────────────────────────────────────────────────────
test('selectLore：按 budgetChars 截断并报 skipped；第一条超预算也带上', () => {
  const entries = [
    entry('a', ['剑'], 'a'.repeat(30)),
    entry('b', ['剑'], 'b'.repeat(30)),
    entry('c', ['剑'], 'c'.repeat(5)),
    entry('d', ['剑'], 'd'.repeat(30)),
  ]
  // 同分同 priority：短条目 c 排最前，再按原序 a；b、d 放不下
  const r = selectLore(entries, '一剑', { budgetChars: 50 })
  assert.deepEqual(r.picked.map((p) => p.slug), ['c', 'a'])
  assert.equal(r.usedChars, 35)
  assert.equal(r.budgetChars, 50)
  assert.equal(r.skipped, 2)
  // 预算 0：第一条 c（5 字）超预算也带上，其余全挤掉
  const r2 = selectLore(entries, '一剑', { budgetChars: 0 })
  assert.deepEqual(r2.picked.map((p) => p.slug), ['c'])
  assert.equal(r2.usedChars, 5)
  assert.equal(r2.skipped, 3)
  // 非法预算回落到默认
  assert.equal(selectLore(entries, '一剑', { budgetChars: -1 }).budgetChars, LORE_DEFAULT_BUDGET)
  assert.equal(selectLore(entries, '一剑', { budgetChars: 'x' }).budgetChars, LORE_DEFAULT_BUDGET)
})

// ── selectLore：exclude ────────────────────────────────────────────────────
test('selectLore：exclude 的条目不选（命中也不选，always 让位，也不参与递归）', () => {
  const entries = [
    entry('hero', ['林青'], '林青握着玄铁剑。'),
    entry('sword', ['玄铁剑'], '剑谱。'),
    entry('flag', ['没出现'], '一', { always: true }),
  ]
  const r = selectLore(entries, '林青上山', { exclude: ['hero', 'flag'] })
  assert.deepEqual(r.picked, [])
  assert.equal(r.skipped, 0)
  const r2 = selectLore(entries, '林青上山', { exclude: ['sword'], always: ['flag'] })
  assert.deepEqual(r2.picked.map((p) => [p.slug, p.reason]), [['flag', 'always'], ['hero', 'keys']])
})

test('selectLore：异常输入不抛', () => {
  assert.deepEqual(selectLore(null, null), { picked: [], usedChars: 0, budgetChars: LORE_DEFAULT_BUDGET, skipped: 0 })
  assert.deepEqual(selectLore([null, 3, 'x', { keys: ['a'] }, { slug: 'ok', keys: null, text: null }], 'zzz a'), {
    picked: [], // 没触发词也没 always 的条目不选
    usedChars: 0, budgetChars: LORE_DEFAULT_BUDGET, skipped: 0,
  })
  const bare = selectLore([{ slug: 'ok', text: 12345 }], '', { always: ['ok'] }) // text 非字符串转串；always 非数组按空处理（见上）
  assert.deepEqual(bare.picked, [{ slug: 'ok', kind: '', name: '', reason: 'always', chars: 5 }])
  const r = selectLore([entry('a', ['剑'], 'x'), { ...entry('a', ['刀'], 'yy', { kind: 'world', name: 'dup' }) }], '一剑一刀', 'not-an-object')
  assert.deepEqual(r.picked.map((p) => p.slug), ['a'])
  assert.equal(r.picked[0].chars, 1) // 同 slug 只认第一条
  assert.deepEqual(selectLore([], []), { picked: [], usedChars: 0, budgetChars: LORE_DEFAULT_BUDGET, skipped: 0 })
})

// ── loreEntries：磁盘加载 ──────────────────────────────────────────────────
function makeNovel() {
  const dir = mkdtempSync(path.join(tmpdir(), 'xiaoyu-lore-'))
  mkdirSync(path.join(dir, 'characters'))
  mkdirSync(path.join(dir, 'world'))
  return dir
}

test('loreEntries：加载四类目录、缺目录跳过、字段映射正确', (t) => {
  const dir = makeNovel()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'characters', 'lin-qing.md'), [
    '---',
    'name: 林青',
    'lore_keys: 玄铁剑、青云宗',
    'aliases: [青儿, 小林]',
    'lore_always: true',
    'lore_priority: 3',
    '---',
    '',
    '青云宗弟子，佩玄铁剑。',
    '第二段。',
  ].join('\n'), 'utf8')
  writeFileSync(path.join(dir, 'characters', 'no-name.md'), '---\nrole: villain\n---\n无名卡正文。\n', 'utf8')
  writeFileSync(path.join(dir, 'world', 'qingyun-zong.md'), '青云宗坐落于青云山上。\n', 'utf8')
  writeFileSync(path.join(dir, 'world', 'notes.txt'), '不是 md，忽略\n', 'utf8')
  writeFileSync(path.join(dir, 'world', 'z.MD'), '大写扩展名也收。\n', 'utf8')

  const r = loreEntries(dir)
  assert.equal(r.ok, true)
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.entries.map((e) => [e.kind, e.slug]), [
    ['character', 'lin-qing'], ['character', 'no-name'], ['world', 'qingyun-zong'], ['world', 'z'],
  ])
  const lin = r.entries[0]
  assert.equal(lin.name, '林青')
  assert.equal(lin.kind, 'character')
  assert.equal(lin.text, '青云宗弟子，佩玄铁剑。\n第二段。') // parseChapterFile 的 body，不增删
  assert.deepEqual(lin.keys, ['林青', 'lin-qing', 'lin', 'qing', '玄铁剑', '青云宗', '青儿', '小林'])
  assert.equal(lin.always, true)
  assert.equal(lin.priority, 3)
  const noName = r.entries[1]
  assert.equal(noName.name, 'no-name')
  assert.equal(noName.always, false)
  assert.equal(noName.priority, 0)
  assert.deepEqual(noName.keys, ['no-name', 'no', 'name'])
  // 单 kind 过滤；块列表写法的 lore_keys 也认
  writeFileSync(path.join(dir, 'world', 'block.md'), '---\nname: 坑\nlore_keys:\n  - 甲\n  - 乙\n---\n正文', 'utf8')
  const only = loreEntries(dir, ['world'])
  assert.deepEqual(only.entries.map((e) => e.slug), ['block', 'qingyun-zong', 'z'])
  assert.deepEqual(only.entries[0].keys, ['坑', 'block', '甲', '乙'])
})

test('loreEntries：目录全缺 / 路径不存在 / 参数异常 → 空；单文件读失败记 errors 不抛', (t) => {
  const dir = makeNovel()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual(loreEntries(dir, ['science', 'research']), { ok: true, entries: [], errors: [] })
  assert.deepEqual(loreEntries(path.join(dir, 'nope')), { ok: true, entries: [], errors: [] })
  assert.deepEqual(loreEntries(undefined), { ok: true, entries: [], errors: [] })
  assert.deepEqual(loreEntries(''), { ok: true, entries: [], errors: [] })
  assert.deepEqual(loreEntries(dir, '../../'), { ok: true, entries: [], errors: [] })
  assert.deepEqual(loreEntries(dir, null), { ok: true, entries: [], errors: [] })

  // 名为 x.md 的目录：读它会 EISDIR
  mkdirSync(path.join(dir, 'world', 'broken.md'))
  writeFileSync(path.join(dir, 'world', 'good.md'), '好的。', 'utf8')
  const r = loreEntries(dir, ['world'])
  assert.equal(r.ok, false)
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0].slug, 'good')
  assert.equal(r.errors.length, 1)
  assert.equal(r.errors[0].file, 'world/broken.md')
  assert.equal(r.errors[0].message, 'EISDIR')
  assert.ok(!JSON.stringify(r.errors).includes('好的'))
})

// ── relevantSetting：端到端 ────────────────────────────────────────────────
test('relevantSetting：角色卡 lore_keys + 世界条目 + 章纲文本命中关键词', (t) => {
  const dir = makeNovel()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'characters', 'chen-lei.md'), [
    '---', 'name: 陈磊', 'lore_keys: 赤眉真人、青芒', 'aliases: 老陈', 'lore_priority: 2', '---', '',
    '赤眉真人的关门弟子，惯用青芒剑。',
  ].join('\n'), 'utf8')
  writeFileSync(path.join(dir, 'characters', 'passer.md'), '---\nname: 路人甲\n---\n路过的贩夫走卒。\n', 'utf8')
  writeFileSync(path.join(dir, 'world', 'qingyun-zong.md'), '---\nname: 青云宗\n---\n赤眉真人执掌的山门。\n', 'utf8')
  const outline = '本章：陈磊（老陈）回青云宗，赤眉真人现身。'

  const r = relevantSetting(dir, { texts: outline, budgetChars: 4000 })
  assert.equal(r.ok, true)
  assert.equal(r.budgetChars, 4000)
  assert.deepEqual(r.picked.map((p) => [p.slug, p.kind, p.name, p.reason]), [
    ['chen-lei', 'character', '陈磊', 'keys'],
    ['qingyun-zong', 'world', '青云宗', 'keys'],
  ])
  assert.ok(r.picked[0].text.startsWith('赤眉真人的关门弟子'))
  assert.equal(r.usedChars, r.picked.reduce((s, p) => s + p.chars, 0))
  assert.ok(r.usedChars > 0)

  // 没有章纲命中：空；exclude 把已带上的角色卡挤掉；kinds 只看角色
  assert.deepEqual(relevantSetting(dir, { texts: '无关紧要的一章' }).picked, [])
  const ex = relevantSetting(dir, { texts: outline, exclude: ['chen-lei'], kinds: ['character'] })
  assert.deepEqual(ex.picked.map((p) => p.slug), [])
  assert.equal(ex.budgetChars, LORE_DEFAULT_BUDGET)
  // 预算生效：陈磊卡 16 字放得下，世界条目（10 字）放不下，只带第一条
  const small = relevantSetting(dir, { texts: outline, budgetChars: 20 })
  assert.deepEqual(small.picked.map((p) => p.slug), ['chen-lei'])
  assert.equal(small.usedChars, 16)
  // 预算 30 时两条都放得下
  assert.deepEqual(relevantSetting(dir, { texts: outline, budgetChars: 30 }).picked.map((p) => p.slug), ['chen-lei', 'qingyun-zong'])
})

test('relevantSetting：text 截到 1200 字；异常参数不抛', (t) => {
  const dir = makeNovel()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'world', 'long.md'), '设定'.repeat(3000), 'utf8')
  const r = relevantSetting(dir, { texts: 'long 一章' })
  assert.equal(r.picked.length, 1)
  assert.equal(r.picked[0].text.length, LORE_TEXT_MAX)
  assert.equal(r.picked[0].chars, 6000) // chars 按全文计，截断只作用于 text
  assert.deepEqual(relevantSetting(undefined, undefined), { ok: true, picked: [], usedChars: 0, budgetChars: LORE_DEFAULT_BUDGET, errors: [] })
  assert.equal(relevantSetting(null, { texts: null, budgetChars: 'x', exclude: 'x', kinds: 3 }).picked.length, 0)
})
