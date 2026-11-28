import test from 'node:test'
import assert from 'node:assert/strict'
import { asOf, attributesOf, attrsFromNote, history, normalizeStates, ordOf, renderAsOf } from '../lib/character-state-time.mjs'

const S = [
  { chapter: 'v01-c001', character: '林尘', note: '进了城，身上带伤', attrs: { 伤势: '左臂轻伤', 位置: '城门口' } },
  { chapter: 'v01-c003', character: '林尘', note: '打完架', attrs: { 伤势: '已愈', 位置: '客栈', 持有: '断刀' } },
  { chapter: 'v01-c002', character: '苏晚', note: '相识' },
  { chapter: 'v01-c005', character: '林尘', note: '离城', attrs: { 位置: '城北驿道' } },
]

test('ordOf：章号 / 裸章号 / 非法', () => {
  assert.equal(ordOf('v01-c003'), 1000003)
  assert.equal(ordOf('v02-c001'), 2000001)
  assert.equal(ordOf('v01-c003.md'), 1000003)
  assert.equal(ordOf('7'), 7)
  assert.equal(ordOf('c-3'), null)
  assert.equal(ordOf(null), null)
})

test('attrsFromNote：只认键值对，不把整句当属性', () => {
  assert.deepEqual(attrsFromNote('进了城，身上带伤'), {})
  assert.deepEqual(attrsFromNote('伤势：左臂；位置=城北'), { 伤势: '左臂', 位置: '城北' })
})

test('attributesOf：attrs 优先，note 兜底；空值丢弃', () => {
  assert.deepEqual(attributesOf(S[0]).map((a) => a.key + '=' + a.value), ['伤势=左臂轻伤', '位置=城门口'])
  assert.deepEqual(attributesOf({ chapter: 'v01-c001', character: 'x', note: '伤势：已愈' }).map((a) => a.source ?? a.value), ['已愈'])
  assert.deepEqual(attributesOf({ chapter: 'v01-c001', character: 'x', attrs: { 位置: '' } }), [])
})

test('asOf：截至某章取最后一个值，晚于该章的不算；属性只增不误删', () => {
  const v = asOf(S, 'v01-c003')
  const lin = v.characters.find((c) => c.character === '林尘')
  const map = Object.fromEntries(lin.attrs.map((a) => [a.key, a.value + '@' + a.chapter]))
  assert.equal(map['伤势'], '已愈@v01-c003')
  assert.equal(map['位置'], '客栈@v01-c003')
  assert.equal(map['持有'], '断刀@v01-c003')
  assert.equal(lin.note, '打完架')
  const early = asOf(S, 'v01-c001').characters.find((c) => c.character === '林尘')
  assert.equal(Object.fromEntries(early.attrs.map((a) => [a.key, a.value]))['位置'], '城门口')
  assert.equal(asOf(S, 'v01-c002').characters.find((c) => c.character === '林尘').attrs.find((a) => a.key === '位置').value, '城门口')
})

test('asOf：旧条目（只有 note）也能出属性；没有章的条目排最后', () => {
  const v = asOf([{ chapter: 'v01-c001', character: '甲', note: '伤势：轻' }, { character: '乙', note: '无章号' }], 'v01-c009')
  assert.equal(v.characters.find((c) => c.character === '甲').attrs[0].value, '轻')
  assert.equal(v.characters.find((c) => c.character === '乙').attrs.length, 0)
})

test('history：值变化才记，重复值忽略，可按角色过滤', () => {
  const h = history(S, '林尘')
  const pos = h.find((c) => c.key === '位置')
  assert.deepEqual(pos.changes.map((x) => x.value + '@' + x.chapter), ['城门口@v01-c001', '客栈@v01-c003', '城北驿道@v01-c005'])
  assert.deepEqual(pos.changes[1].from, '城门口')
  assert.equal(history(S, '苏晚').length, 0, '苏晚没有属性')
  // 同值重复不算变化
  const same = history([{ chapter: 'v01-c001', character: 'a', attrs: { x: '1' } }, { chapter: 'v01-c002', character: 'a', attrs: { x: '1' } }])
  assert.equal(same[0].changes.length, 1)
})

test('normalizeStates：按章序稳定排序、丢非法条目', () => {
  const n = normalizeStates([S[2], S[3], null, { note: 'no character' }, S[0]])
  assert.deepEqual(n.map((x) => x.chapter), ['v01-c001', 'v01-c002', 'v01-c005'])
})

test('renderAsOf：给交接卡的多行文本', () => {
  const text = renderAsOf(asOf(S, 'v01-c003'))
  assert.match(text, /## 角色状态（截至 v01-c003）/)
  assert.match(text, /- 林尘：伤势：已愈（v01-c003） · 位置：客栈（v01-c003）/)
  assert.match(text, /处境：打完架/)
  assert.equal(renderAsOf({ characters: [] }), '')
})
