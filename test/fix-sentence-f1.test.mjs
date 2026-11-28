import test from 'node:test'
import assert from 'node:assert/strict'
import { fixSentence } from '../lib/gate-core.mjs'

// 3.59.x FIX F1：自动修不再改坏正文
test('fixSentence：不删「做了一道题」的量词，删「露出一丝笑意」的量词', () => {
  assert.equal(fixSentence('他做了一道题，又做了一道菜。').text, '他做了一道题，又做了一道菜。')
  assert.equal(fixSentence('她露出一丝笑意。').text, '她露出笑意。')
  assert.equal(fixSentence('刮着一阵风。').text, '刮着一阵风。')
})

test('fixSentence：长句在最靠近中点的逗号拆，不在第一个逗号硬拆；顿号不再改成逗号', () => {
  const appositive = '老李，那个从来不多话也从不 Late 守门的老人，今晚却破例开了口，说出的话让院子里所有人都愣住了半晌才回过神来。'
  const out = fixSentence(appositive)
  assert.ok(!out.text.startsWith('老李。'), out.text)
  assert.ok(out.ops.includes('长句拆分'), '足够长仍要拆')
  const halves = out.text.split('。')
  assert.ok(halves[0].length >= 10 && halves[1].length >= 10, out.text)
  const list = '桌上有苹果、香蕉、橘子、梨子，都是刚买的。'
  assert.equal(fixSentence(list).text, list)
  assert.equal(fixSentence('短句不改。').text, '短句不改。')
})
