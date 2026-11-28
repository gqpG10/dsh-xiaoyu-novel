import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { DEFAULT_RECENT, catchphraseAudit, parseCatchphrase, summarizeCatchphrase } from '../lib/catchphrase.mjs'

/** 章节：frontmatter 的 summary 可单独指定（验证「梗概里出现不算」）。 */
function chapter(stem, body, summary = '') {
  return '---\nvolume: ' + stem.slice(0, 3) + '\nnum: ' + Number(stem.slice(5)) + '\ntitle: t\nstatus: accepted\nsummary: ' + summary + '\n---\n' + body + '\n'
}

function card(name, catchphraseLines) {
  return '---\nname: ' + name + '\n' + catchphraseLines + 'role: 角色\n---\n角色卡正文\n'
}

/** 六章 fixture：
 *  林尘（字符串口头禅「道友请留步；贫道来了」）六章全出场，只在第 1 章说了 → 最近 5 次全漏 → 报
 *  苏雪（缩进块列表「此言差矣 / 善哉」）六章全出场，第 2、6 章说了 → 不报
 *  老周（行内 [a, b]）出场 4 章没说 → 不够 5 次 → 不报
 *  无名（没写口头禅，也没写 name）六章全出场 → 不查不报
 */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-catchphrase-'))
  const novel = path.join(root, 'novel')
  mkdirSync(path.join(novel, 'chapters'), { recursive: true })
  mkdirSync(path.join(novel, 'characters'), { recursive: true })
  const all = '林尘 苏雪 老周 nameless'
  const noZhou = '林尘 苏雪 nameless'
  const bodies = [
    '林尘笑道：道友请留步。' + all,
    all + ' 苏雪淡淡道：此言差矣。',
    all,
    all,
    noZhou,
    noZhou + ' 苏雪双手合十：善哉。',
  ]
  bodies.forEach((body, i) => writeFileSync(path.join(novel, 'chapters', 'v01-c00' + (i + 1) + '.md'), chapter('v01-c00' + (i + 1), body), 'utf8'))
  writeFileSync(path.join(novel, 'characters', 'lin-chen.md'), card('林尘', 'catchphrase: 道友请留步；贫道来了\n'), 'utf8')
  writeFileSync(path.join(novel, 'characters', 'su-xue.md'), card('苏雪', 'catchphrase:\n  - 此言差矣\n  - "善哉"\n'), 'utf8')
  writeFileSync(path.join(novel, 'characters', 'lao-zhou.md'), card('老周', 'catchphrase: [年轻人, 火候不到]\n'), 'utf8')
  writeFileSync(path.join(novel, 'characters', 'nameless.md'), '---\nrole: 路人\n---\n没口头禅\n', 'utf8')
  return { root, novel }
}

test('parseCatchphrase：各种分隔符、行内列表、数组、去重去空', () => {
  assert.deepEqual(parseCatchphrase('道友请留步'), ['道友请留步'])
  assert.deepEqual(parseCatchphrase(' 道友请留步 、 此言差矣；善哉 / 贫道来了 | 告辞 , 完了，走吧 '), ['道友请留步', '此言差矣', '善哉', '贫道来了', '告辞', '完了', '走吧'])
  assert.deepEqual(parseCatchphrase('[哈哈, 嘿嘿]'), ['哈哈', '嘿嘿'])
  assert.deepEqual(parseCatchphrase('"引号项" | \'单引号\''), ['引号项', '单引号'])
  assert.deepEqual(parseCatchphrase('a、a、 b'), ['a', 'b'], '去重去空')
  assert.deepEqual(parseCatchphrase(['一', ' 二', '一', ['三', '']], 'three'), ['一', '二', '三'], '数组（可嵌一层）')
  assert.deepEqual(parseCatchphrase('- 哈哈\n- 嘿嘿'), ['哈哈', '嘿嘿'], '列表项前缀与换行')
  assert.deepEqual(parseCatchphrase('~ | null | -'), [], '占位值不算口头禅')
})

test('parseCatchphrase：异常输入一律 []', () => {
  for (const bad of [null, undefined, '', '   ', 42, true, {}, { a: 1 }, [[]], [null, 3, {}]]) {
    assert.deepEqual(parseCatchphrase(bad), [], String(bad))
  }
})

test('出场 / 说了判定 + recent 阈值：只在最近 5 次出场全没说时报', () => {
  const { root, novel } = fixture()
  try {
    const audit = catchphraseAudit(novel)
    assert.equal(audit.ok, false)
    assert.deepEqual(audit.characters.map((c) => c.slug), ['lao-zhou', 'lin-chen', 'su-xue'], '按文件名 locale 序；没写口头禅的角色不列')
    const lin = audit.characters.find((c) => c.slug === 'lin-chen')
    assert.equal(lin.name, '林尘')
    assert.deepEqual(lin.catchphrase, ['道友请留步', '贫道来了'])
    assert.equal(lin.appearances, 6)
    assert.equal(lin.spoken, 1)
    assert.deepEqual(lin.missingRecent, ['v01-c002.md', 'v01-c003.md', 'v01-c004.md', 'v01-c005.md', 'v01-c006.md'])
    const su = audit.characters.find((c) => c.slug === 'su-xue')
    assert.deepEqual(su.catchphrase, ['此言差矣', '善哉'], '缩进块列表从围栏原文捞出来')
    assert.equal(su.appearances, 6)
    assert.equal(su.spoken, 2, '第 2 章「此言差矣」+ 第 6 章「善哉」')
    assert.deepEqual(su.missingRecent, ['v01-c003.md', 'v01-c004.md', 'v01-c005.md'], '最近 5 次里漏了 3 次，但不是全漏')
    const zhou = audit.characters.find((c) => c.slug === 'lao-zhou')
    assert.deepEqual(zhou.catchphrase, ['年轻人', '火候不到'], '行内 [a, b]')
    assert.equal(zhou.appearances, 4)
    assert.equal(zhou.spoken, 0)
    assert.equal(zhou.missingRecent.length, 4)
    assert.deepEqual(audit.problems, [{
      level: 'warn',
      file: 'characters/lin-chen.md',
      message: '角色「林尘」最近 5 次出场都没出现口头禅「道友请留步、贫道来了」',
    }])
    assert.equal(DEFAULT_RECENT, 5)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('recent 可调：窗口缩到 2 / 放大到 7 都按「出场 ≥ recent 且窗口全漏」判', () => {
  const { root, novel } = fixture()
  try {
    const two = catchphraseAudit(novel, { recent: 2 })
    assert.deepEqual(two.problems.map((p) => p.file), ['characters/lao-zhou.md', 'characters/lin-chen.md'])
    assert.match(two.problems[0].message, /最近 2 次出场都没出现口头禅「年轻人、火候不到」/)
    assert.deepEqual(two.characters.find((c) => c.slug === 'su-xue').missingRecent, ['v01-c005.md'])
    const seven = catchphraseAudit(novel, { recent: 7 })
    assert.equal(seven.ok, true, '没人出场满 7 次')
    // 窗口 7 > 出场 6：全部出场都在窗口里（苏雪第 1 章也没说）
    assert.deepEqual(seven.characters.map((c) => c.missingRecent.length), [4, 5, 4])
    assert.deepEqual(catchphraseAudit(novel, { recent: 0 }).problems.map((p) => p.file), ['characters/lin-chen.md'], 'recent 非法回落 5')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('不误报：梗概里出现不算出场也不算说了；slug 可判出场；正文任一口头禅出现即算说了', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-catchphrase-'))
  const novel = path.join(root, 'novel')
  try {
    mkdirSync(path.join(novel, 'chapters'), { recursive: true })
    mkdirSync(path.join(novel, 'characters'), { recursive: true })
    // 五章：梗概里有林尘 + 口头禅，正文没有 → 不算出场
    for (let i = 1; i <= 5; i++) writeFileSync(path.join(novel, 'chapters', 'v01-c00' + i + '.md'), chapter('v01-c00' + i, '路人甲走过。', '林尘说了道友请留步'), 'utf8')
    writeFileSync(path.join(novel, 'characters', 'lin-chen.md'), card('林尘', 'catchphrase: 道友请留步\n'), 'utf8')
    const a = catchphraseAudit(novel)
    assert.equal(a.ok, true)
    assert.deepEqual(a.problems, [])
    assert.equal(a.characters[0].appearances, 0)

    // 没有 name 的角色卡：slug 当 name 与出场键
    writeFileSync(path.join(novel, 'characters', 'mysterious-one.md'), '---\nrole: 路人\ncatchphrase: 善哉\n---\n', 'utf8')
    for (let i = 1; i <= 5; i++) writeFileSync(path.join(novel, 'chapters', 'v01-c00' + i + '.md'), chapter('v01-c00' + i, ' mysterious-one 路过。'), 'utf8')
    const b = catchphraseAudit(novel)
    assert.equal(b.ok, false)
    const mo = b.characters.find((c) => c.slug === 'mysterious-one')
    assert.equal(mo.name, 'mysterious-one')
    assert.equal(mo.appearances, 5)
    assert.equal(mo.problems, undefined)
    assert.deepEqual(b.problems.map((p) => p.file), ['characters/mysterious-one.md'])

    // 最近一章说了 → 窗口不全漏 → 不报
    writeFileSync(path.join(novel, 'chapters', 'v01-c005.md'), chapter('v01-c005', 'mysterious-one 双手合十：善哉。'), 'utf8')
    const c = catchphraseAudit(novel)
    assert.equal(c.ok, true)
    assert.equal(c.characters.find((x) => x.slug === 'mysterious-one').spoken, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('块标量写法与分隔符写法都认；口头禅里带 / 会被当分隔符拆开', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-catchphrase-'))
  const novel = path.join(root, 'novel')
  try {
    mkdirSync(path.join(novel, 'characters'), { recursive: true })
    writeFileSync(path.join(novel, 'characters', 'dao.md'), card('老道', 'catchphrase: |\n  贫道来了\n  善哉\n'), 'utf8')
    writeFileSync(path.join(novel, 'characters', 'xia.md'), card('小夏', 'catchphrase: "行吧/好吧" # 行尾注释\n'), 'utf8')
    writeFileSync(path.join(novel, 'characters', 'none.md'), card('空空', 'catchphrase:\n'), 'utf8')
    writeFileSync(path.join(novel, 'characters', 'broken.md'), '没有围栏的角色卡', 'utf8')
    const audit = catchphraseAudit(novel)
    assert.equal(audit.ok, true)
    assert.deepEqual(audit.characters.map((c) => [c.slug, c.catchphrase, c.appearances, c.spoken, c.missingRecent]), [
      ['dao', ['贫道来了', '善哉'], 0, 0, []],
      ['xia', ['行吧', '好吧'], 0, 0, []],
    ])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('目录缺失 / 路径不合法：全空且 ok，不抛', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-catchphrase-'))
  try {
    const novel = path.join(root, 'novel')
    mkdirSync(path.join(novel, 'characters'), { recursive: true })
    writeFileSync(path.join(novel, 'characters', 'a.md'), card('甲', 'catchphrase: 哈哈\n'), 'utf8')
    mkdirSync(path.join(root, 'novel2'), { recursive: true })
    const expected = { ok: true, characters: [], problems: [] }
    assert.deepEqual(catchphraseAudit(path.join(root, 'novel2')), expected, 'characters/ 不存在')
    assert.deepEqual(catchphraseAudit(path.join(root, 'nope')), expected, '小说目录不存在')
    assert.deepEqual(catchphraseAudit(novel), { ok: true, characters: [{ slug: 'a', name: '甲', catchphrase: ['哈哈'], appearances: 0, spoken: 0, missingRecent: [] }], problems: [] }, '有角色卡没章节')
    assert.deepEqual(catchphraseAudit(null), expected)
    assert.deepEqual(catchphraseAudit(undefined), expected)
    assert.deepEqual(catchphraseAudit(''), expected)
    assert.deepEqual(catchphraseAudit(42), expected)
    assert.deepEqual(catchphraseAudit(path.join(root, 'nope'), null), expected)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('summarizeCatchphrase：一句中文', () => {
  const { root, novel } = fixture()
  try {
    const audit = catchphraseAudit(novel)
    assert.equal(summarizeCatchphrase(audit), '口头禅落实：3 个角色里 1 个最近几次出场没说口头禅（林尘）')
    assert.equal(summarizeCatchphrase(catchphraseAudit(novel, { recent: 2 })), '口头禅落实：3 个角色里 2 个最近几次出场没说口头禅（老周、林尘）')
    assert.equal(summarizeCatchphrase({ ok: true, characters: [], problems: [] }), '口头禅落实：没有角色写口头禅，无需检查')
    assert.equal(summarizeCatchphrase({ ok: true, characters: [{ slug: 'a' }], problems: [] }), '口头禅落实：检查了 1 个角色的口头禅，没有告警')
    for (const bad of [null, undefined, 'x', 1]) assert.equal(typeof summarizeCatchphrase(bad), 'string')
    assert.match(summarizeCatchphrase(null), /^口头禅落实：/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
