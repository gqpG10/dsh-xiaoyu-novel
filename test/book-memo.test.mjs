import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolveNovelRoot, rememberCurrentBook } from '../lib/panel-core.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ── 3.58.5 后端记住"当前书"，不再依赖前端 localStorage ───────

function twoBooks() {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-memo-'))
  for (const n of ['novel', 'novel2']) {
    mkdirSync(path.join(ws, n, 'chapters'), { recursive: true })
    writeFileSync(path.join(ws, n, 'project.yml'), 'title: ' + n + '\n', 'utf8')
  }
  return ws
}
const reg = (ws) => ({ list: () => [{ path: ws }] })

test('多本书 + 没记过 → 仍然 422（不替用户挑）', () => {
  const ws = twoBooks()
  assert.throws(() => resolveNovelRoot(ws, reg(ws), undefined), /必须先在「书库」选一本/)
})

test('rememberCurrentBook 后，不带 novel 也能定位到记住的那本', () => {
  const ws = twoBooks()
  assert.equal(rememberCurrentBook(path.join(ws, 'novel2'), ws), true)
  assert.equal(resolveNovelRoot(ws, reg(ws), undefined), path.join(ws, 'novel2'))
})

test('记住的书被删了 → 回退到 422，不乱指', () => {
  const ws = twoBooks()
  rememberCurrentBook(path.join(ws, 'novel2'), ws)
  writeFileSync(path.join(ws, '.xiaoyu-current-book'), path.join(ws, 'ghost') + '\n', 'utf8')
  assert.throws(() => resolveNovelRoot(ws, reg(ws), undefined), /必须先在「书库」选一本/)
})

test('带 novel 的请求优先级仍最高（显式 > 记忆）', () => {
  const ws = twoBooks()
  rememberCurrentBook(path.join(ws, 'novel2'), ws)
  assert.equal(resolveNovelRoot(ws, reg(ws), path.join(ws, 'novel')), path.join(ws, 'novel'))
})

test('单书工作区自动写入记忆文件', () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-one-'))
  mkdirSync(path.join(ws, 'only', 'chapters'), { recursive: true })
  resolveNovelRoot(ws, reg(ws), undefined)
  assert.match(readFileSync(path.join(ws, '.xiaoyu-current-book'), 'utf8'), /only/)
})

test('前端：state 返回后同步 S.novelDir（后端为真相）', () => {
  const panel = readFileSync(path.join(root, 'lib/standalone-panel.html'), 'utf8')
  assert.ok(panel.includes('if (d.novelDir && d.novelDir !== S.novelDir)'), '要用后端返回的 novelDir')
})

test('路由入口带 novel 时自动 rememberCurrentBook', () => {
  const idx = readFileSync(path.join(root, 'index.mjs'), 'utf8')
  assert.ok(idx.includes('rememberCurrentBook(_nv, _ws)'), '入口要记书')
})
