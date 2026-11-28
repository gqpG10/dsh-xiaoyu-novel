import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beatModeOf, sixBeatProblems } from '../lib/sixbeat-check.mjs'

function book(mode) {
  const novel = path.join(mkdtempSync(path.join(tmpdir(), 'xiaoyu-6b-')), 'novel')
  mkdirSync(path.join(novel, 'chapters'), { recursive: true })
  mkdirSync(path.join(novel, 'blueprints'), { recursive: true })
  writeFileSync(path.join(novel, 'project.yml'), 'title: t\nphase: writing\n' + (mode ? 'beat_mode: ' + mode + '\n' : ''), 'utf8')
  const ch = (stem, status) => writeFileSync(path.join(novel, 'chapters', stem + '.md'), '---\nvolume: v01\nnum: 1\ntitle: t\nstatus: ' + status + '\n---\n正文\n', 'utf8')
  ch('v01-c001', 'pending') // 无蓝图
  ch('v01-c002', 'writing') // 蓝图缺拍
  ch('v01-c003', 'review')  // 蓝图齐全
  ch('v01-c004', 'accepted') // 无蓝图但已定稿：不报
  writeFileSync(path.join(novel, 'blueprints', 'v01-c002.yml'), 'goal: g\nbeat_open: a\n', 'utf8')
  writeFileSync(path.join(novel, 'blueprints', 'v01-c003.yml'), ['beat_open', 'conflict', 'beat_progress', 'beat_payoff', 'beat_setup', 'hook'].map((k) => k + ': x').join('\n') + '\n', 'utf8')
  return novel
}

test('six 模式：未定稿章缺蓝图 / 缺拍报 error，已定稿与齐全的不报', () => {
  const novel = book('six')
  try {
    assert.equal(beatModeOf(novel), 'six')
    const p = sixBeatProblems(novel)
    assert.equal(p.length, 2)
    assert.ok(p.some((x) => x.file === 'blueprints/v01-c001.yml' && /还没有六节拍章纲/.test(x.message)))
    assert.ok(p.some((x) => x.file === 'blueprints/v01-c002.yml' && /六节拍缺/.test(x.message)))
  } finally { rmSync(path.dirname(novel), { recursive: true, force: true }) }
})

test('未开启 six：不报任何问题；目录不存在也不抛', () => {
  const novel = book('')
  try {
    assert.equal(sixBeatProblems(novel).length, 0)
    assert.equal(sixBeatProblems(path.join(novel, 'nope')).length, 0)
    assert.equal(beatModeOf(path.join(novel, 'nope')), '')
  } finally { rmSync(path.dirname(novel), { recursive: true, force: true }) }
})
