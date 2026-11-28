import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { characterNames, ledgerContextOf, ledgerGuardProblems, maxWrittenChapter, parseLedger } from '../lib/ledger-check.mjs'

const BODY = '字'.repeat(260)
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-lc-'))
  const novel = path.join(root, 'novel')
  mkdirSync(path.join(novel, 'chapters'), { recursive: true })
  mkdirSync(path.join(novel, 'characters'), { recursive: true })
  for (const stem of ['v01-c001', 'v01-c002']) writeFileSync(path.join(novel, 'chapters', stem + '.md'), '---\nvolume: v01\nnum: 1\ntitle: t\nstatus: accepted\n---\n' + BODY + '\n', 'utf8')
  writeFileSync(path.join(novel, 'chapters', 'v01-c003.md'), '---\nvolume: v01\nnum: 3\ntitle: t\nstatus: pending\n---\n（待写）\n', 'utf8')
  writeFileSync(path.join(novel, 'characters', 'lin-chen.md'), '---\nname: 林尘\nrole: 主角\n---\n卡\n', 'utf8')
  writeFileSync(path.join(novel, 'memories.yml'), '- category: event\n  content: 林尘进城\n  source_chapter: v01-c002\n- category: event\n  content: 幻觉事件\n  source_chapter: v01-c009\n', 'utf8')
  writeFileSync(path.join(novel, 'relations.yml'), '- a: lin-chen\n  b: nobody\n  type: 宿敌\n', 'utf8')
  return { root, novel }
}

test('已写到的最末章：空占位章不算', () => {
  const { root, novel } = fixture()
  try {
    assert.equal(maxWrittenChapter(novel), 'v01-c002')
    assert.deepEqual([...characterNames(novel)].sort(), ['lin-chen', '林尘'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('ledgerContextOf + 全书体检：幻觉类 error、格式类 warn', () => {
  const { root, novel } = fixture()
  try {
    const ctx = ledgerContextOf(novel)
    assert.equal(ctx.chapterExists('v01-c002'), true)
    assert.equal(ctx.chapterExists('v01-c003'), true)
    assert.equal(ctx.characterExists('林尘'), true)
    assert.equal(ctx.characterExists('nobody'), false)
    const problems = ledgerGuardProblems(novel)
    assert.ok(problems.some((p) => p.level === 'error' && /v01-c009/.test(p.message)), '引用不存在的章是 error')
    assert.ok(problems.some((p) => p.level === 'error' && /relations\.yml/.test(p.file)), '关系引用不存在的角色是 error')
    assert.ok(problems.every((p) => ['memories.yml', 'relations.yml'].includes(p.file)))
    assert.equal(ledgerGuardProblems(path.join(root, 'nope')).length, 0)
    assert.deepEqual(parseLedger(path.join(root, 'nope'), 'memories.yml'), [])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
