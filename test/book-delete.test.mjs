import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TRASH_DIRNAME, deleteBookForever, inspectBook, listBookTrash, moveBookToTrash, purgeBookTrashItem, restoreBook } from '../lib/book-delete.mjs'

function makeBook(root, name, chapters = 2) {
  const dir = path.join(root, name)
  mkdirSync(path.join(dir, 'chapters'), { recursive: true })
  writeFileSync(path.join(dir, 'project.yml'), 'title: 书-' + name + '\nphase: writing\n', 'utf8')
  for (let i = 1; i <= chapters; i++) writeFileSync(path.join(dir, 'chapters', 'v01-c00' + i + '.md'), '---\nstatus: accepted\n---\n正文\n', 'utf8')
  return dir
}
const statusOf = (fn) => { try { fn(); return null } catch (e) { return { status: e.statusCode, code: e.code, message: e.message } } }

test('围栏：工作区根 / 平级 / 非书目录 / 回收站内 / 符号链接 一律拒绝', () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-bd-'))
  try {
    const book = makeBook(ws, 'novel')
    makeBook(path.dirname(ws), 'peer-' + path.basename(ws))
    mkdirSync(path.join(ws, 'empty'))
    assert.equal(statusOf(() => moveBookToTrash({ novelDir: ws, workspaceRoot: ws })).code, 'OUTSIDE_WORKSPACE')
    assert.equal(statusOf(() => moveBookToTrash({ novelDir: path.join(path.dirname(ws), 'peer-' + path.basename(ws)), workspaceRoot: ws })).code, 'OUTSIDE_WORKSPACE')
    assert.equal(statusOf(() => moveBookToTrash({ novelDir: path.join(ws, 'empty'), workspaceRoot: ws })).code, 'NOT_A_BOOK')
    assert.equal(statusOf(() => moveBookToTrash({ novelDir: path.join(ws, TRASH_DIRNAME, 'x'), workspaceRoot: ws })).code, 'IN_TRASH')
    assert.equal(statusOf(() => moveBookToTrash({ novelDir: undefined, workspaceRoot: ws })).code, 'BAD_PATH')
    assert.ok(existsSync(book), '任何一次拒绝都不得动磁盘')
    assert.equal(statusOf(() => deleteBookForever({ novelDir: book, workspaceRoot: book, confirmName: 'novel' })).code, 'OUTSIDE_WORKSPACE', '书目录就是工作区根本身时拒绝（要删请手动）')
  } finally { rmSync(path.join(path.dirname(ws), 'peer-' + path.basename(ws)), { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }) }
})

test('移入回收站 → 列表 → 恢复；原位置被占 → 409；彻底删除需口令', () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-bd-2-'))
  try {
    const book = makeBook(ws, 'novel')
    writeFileSync(path.join(ws, '.xiaoyu-current-book'), book + '\n', 'utf8')
    const info = inspectBook(book)
    assert.equal(info.title, '书-novel')
    assert.equal(info.chapters, 2)
    assert.equal(info.files, 3)
    const moved = moveBookToTrash({ novelDir: book, workspaceRoot: ws })
    assert.equal(moved.ok, true)
    assert.equal(existsSync(book), false)
    assert.equal(existsSync(path.join(ws, '.xiaoyu-current-book')), false, '当前书备忘指向被删的书 → 清掉')
    const list = listBookTrash(ws)
    assert.equal(list.length, 1)
    assert.equal(list[0].id, moved.id)
    assert.equal(list[0].restorable, true)
    // 原位置被占 → 409
    mkdirSync(book, { recursive: true })
    assert.equal(statusOf(() => restoreBook({ workspaceRoot: ws, id: moved.id })).status, 409)
    rmSync(book, { recursive: true, force: true })
    const back = restoreBook({ workspaceRoot: ws, id: moved.id })
    assert.equal(back.novelDir, book)
    assert.equal(readFileSync(path.join(book, 'chapters', 'v01-c001.md'), 'utf8').includes('正文'), true)
    assert.equal(listBookTrash(ws).length, 0)
    // 彻底删除：口令不对 422，对了才删
    assert.equal(statusOf(() => deleteBookForever({ novelDir: book, workspaceRoot: ws, confirmName: ' Novel ' })).code, 'CONFIRM_REQUIRED')
    assert.ok(existsSync(book))
    const gone = deleteBookForever({ novelDir: book, workspaceRoot: ws, confirmName: 'novel' })
    assert.equal(gone.ok, true)
    assert.equal(existsSync(book), false)
    assert.equal(statusOf(() => inspectBook(book)).status, 404)
    assert.equal(statusOf(() => restoreBook({ workspaceRoot: ws, id: 'nope' })).status, 400)
    assert.equal(statusOf(() => purgeBookTrashItem({ workspaceRoot: ws, id: '20260101-000000-abcdef' })).status, 404)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('回收站：彻底清掉一条；超过 5 本自动清最旧', () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-bd-3-'))
  try {
    const ids = []
    for (let i = 0; i < 7; i++) {
      const dir = makeBook(ws, 'b' + i, 1)
      ids.push(moveBookToTrash({ novelDir: dir, workspaceRoot: ws }).id)
    }
    const list = listBookTrash(ws)
    assert.equal(list.length, 5, '只留 5 本')
    assert.ok(!list.some((it) => it.id === ids[0]), '最旧的被清掉')
    const first = list[list.length - 1]
    const gone = purgeBookTrashItem({ workspaceRoot: ws, id: first.id })
    assert.equal(gone.ok, true)
    assert.equal(listBookTrash(ws).length, 4)
    assert.equal(listBookTrash(path.join(ws, 'nope')).length, 0)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

// ── 路由级端到端：查信息 → 删除（进回收站）→ 面板请求 404 → 回收站列表 → 恢复 → 彻底清掉
import { Readable } from 'node:stream'
import { registerCreatorRoutes } from '../index.mjs'

function fakeReq(method, url) {
  const req = new Readable({ read() {} })
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:15172' }
  return req
}
async function capture(ws) {
  let route = null
  const ctx = { webServer: { register: async (r) => { route = r; return () => {} } }, workspaceRegistry: { list: () => [{ path: ws }] }, logger: { info() {}, warn() {}, error() {}, debug() {} } }
  await registerCreatorRoutes(ctx)
  return async (method, url, body) => {
    const req = fakeReq(method, url)
    const out = { status: null, body: null }
    let done
    const fin = new Promise((r) => { done = r })
    const res = { writeHead(s) { out.status = s }, end(t) { out.body = typeof t === 'string' ? t : ''; done() } }
    const p = route.handler(req, res)
    if (body !== undefined) { req.push(JSON.stringify(body)); req.push(null) }
    await Promise.race([p, fin])
    let json = null
    try { json = JSON.parse(out.body) } catch { /* 非 JSON */ }
    return { status: out.status, json, text: out.body }
  }
}

test('路由：删掉某本书的全部数据（进回收站可恢复 / 彻底删除需口令 / 围栏）', async () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-bd-route-'))
  const enc = encodeURIComponent
  try {
    const book = makeBook(ws, 'novel')
    const book2 = makeBook(ws, 'novel2')
    const call = await capture(ws)
    const base = (r) => '/api/xiaoyu-novel/' + r + '?path=' + enc(ws) + '&novel=' + enc(book)
    const info = await call('GET', base('book-info'))
    assert.equal(info.status, 200, info.text)
    assert.equal(info.json.book.chapters, 2)
    // 彻底删除口令不对 → 422，书还在
    const bad = await call('POST', base('book-delete'), { path: ws, novel: book, mode: 'purge', confirm_name: 'nope' })
    assert.equal(bad.status, 422)
    assert.equal(bad.json.code, 'CONFIRM_REQUIRED')
    assert.ok(existsSync(book))
    // 默认进回收站
    const del = await call('POST', base('book-delete'), { path: ws, novel: book, mode: 'trash' })
    assert.equal(del.status, 200, del.text)
    assert.equal(existsSync(book), false)
    // 再按这本书请求 → 404（指定的书目录不存在）
    const gone = await call('GET', base('chapter-context&chapter=v01-c001'.split('&')[0]) + '&chapter=v01-c001')
    assert.equal(gone.status, 404, gone.text)
    // 回收站列表 / 未确认不能彻底清 / 恢复
    const trashUrl = '/api/xiaoyu-novel/book-trash?path=' + enc(ws)
    const list = await call('GET', trashUrl)
    assert.equal(list.status, 200, list.text)
    assert.equal(list.json.items.length, 1)
    const id = list.json.items[0].id
    const noConfirm = await call('POST', '/api/xiaoyu-novel/book-trash-purge', { path: ws, id })
    assert.equal(noConfirm.status, 422)
    const back = await call('POST', '/api/xiaoyu-novel/book-restore', { path: ws, id })
    assert.equal(back.status, 200, back.text)
    assert.ok(existsSync(path.join(book, 'chapters', 'v01-c001.md')))
    // 彻底删除（口令正确）
    const purge = await call('POST', base('book-delete'), { path: ws, novel: book, mode: 'purge', confirm_name: 'novel' })
    assert.equal(purge.status, 200, purge.text)
    assert.equal(existsSync(book), false)
    assert.ok(existsSync(book2), '别的书不受影响')
    // 工作区根本身（如果它是书）不可删；未登记工作区 403
    const badWs = await call('GET', '/api/xiaoyu-novel/book-trash?path=' + enc(path.dirname(ws)))
    assert.equal(badWs.status, 403)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})
