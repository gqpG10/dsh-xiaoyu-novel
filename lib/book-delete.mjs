/**
 * book-delete.mjs —— 整本书删除（3.59.0）：删掉某本书的全部数据。
 *
 * 默认不直删：整本书目录 rename 进工作区根的
 *   <工作区>/.xiaoyu-book-trash/<id>/<书目录名>/
 * 同卷 rename 是原子的，可整体恢复；彻底删除（purge）要求调用方二次确认
 * （confirm_name 必须等于书目录名）后才 rmSync。
 *
 * 围栏（任何一条不满足即拒绝，带 statusCode 的错误）：
 *   - 书目录必须严格落在给定工作区根之内——不能是工作区根本身、不能是它的
 *     上级或平级（否则一句手滑就是删掉整个工作区甚至更上层目录）；
 *   - 必须是真书（有 project.yml 或 chapters/）；
 *   - 不能是符号链接 / 联接（ junction ），不能落在回收站里。
 * 边界：回收站上限 5 本，超量自动清最旧（那时才真的删）；工作区根下的
 * .xiaoyu-current-book 备忘若正指向被删的书，顺手清掉，免得面板下次 404。
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const TRASH_DIRNAME = '.xiaoyu-book-trash'
export const MAX_TRASH_ITEMS = 5
const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/
const MAX_INSPECT_FILES = 50000

function fail(statusCode, code, message) {
  const err = new Error(message)
  err.status = statusCode
  err.statusCode = statusCode
  err.code = code
  throw err
}

function newId() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  let tail = ''
  for (let i = 0; i < 6; i += 1) tail += Math.floor(Math.random() * 16).toString(16)
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + tail
}

export function isBookDir(dir) {
  return existsSync(path.join(dir, 'project.yml')) || existsSync(path.join(dir, 'chapters'))
}

/** 递归统计文件数与字节数（封顶 MAX_INSPECT_FILES，防超大目录把同步扫描拖死）。 */
function measure(dir) {
  const out = { files: 0, bytes: 0, truncated: false }
  const walk = (abs) => {
    if (out.files >= MAX_INSPECT_FILES) { out.truncated = true; return }
    let names
    try { names = readdirSync(abs) } catch { return }
    for (const name of names) {
      const full = path.join(abs, name)
      let st
      try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { walk(full); continue }
      out.files += 1
      out.bytes += st.size
      if (out.files >= MAX_INSPECT_FILES) { out.truncated = true; return }
    }
  }
  walk(dir)
  return out
}

/** 目录名（书目录的 basename），作确认口令与恢复后的目录名。 */
export function bookName(novelDir) {
  return path.basename(path.resolve(novelDir))
}

/** 书的基本信息：书名、章数、文件数、体积、是否建过 git。只读。 */
export function inspectBook(novelDir) {
  const dir = path.resolve(String(novelDir ?? ''))
  if (dir === '' || !existsSync(dir)) fail(404, 'BOOK_NOT_FOUND', '书目录不存在：' + dir)
  let title = bookName(dir)
  try {
    const m = /^\s*title\s*:\s*(.+)$/m.exec(readFileSync(path.join(dir, 'project.yml'), 'utf8'))
    if (m) title = m[1].trim().replace(/^["']|["']$/g, '')
  } catch { /* 没有 project.yml 或读不动：用目录名 */ }
  let chapters = 0
  try { chapters = readdirSync(path.join(dir, 'chapters')).filter((f) => /\.md$/i.test(f)).length } catch { /* 没有章节目录 */ }
  const size = measure(dir)
  return { dir, name: bookName(dir), title, chapters, files: size.files, bytes: size.bytes, truncated: size.truncated, hasGit: existsSync(path.join(dir, '.git')) }
}

/** 围栏：书目录合法、可删。返回 { dir, wsRoot }。 */
function guardDeletable(novelDir, workspaceRoot) {
  const ws = path.resolve(String(workspaceRoot ?? ''))
  const dir = path.resolve(String(novelDir ?? ''))
  if (ws === '' || ws === path.sep || novelDir === undefined || novelDir === null || String(novelDir).trim() === '') fail(422, 'BAD_PATH', '缺少书目录或工作区根目录')
  const rel = path.relative(ws, dir)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) fail(403, 'OUTSIDE_WORKSPACE', '书目录必须是已登记工作区内的子目录，已拒绝：' + dir)
  const parts = rel.split(path.sep)
  if (parts[0] === TRASH_DIRNAME) fail(422, 'IN_TRASH', '这本书已经在回收站里')
  if (!isBookDir(dir)) fail(422, 'NOT_A_BOOK', '不是书目录（没有 project.yml 也没有 chapters/）：' + dir)
  let st
  try { st = lstatSync(dir) } catch { fail(404, 'BOOK_NOT_FOUND', '书目录不存在：' + dir) }
  if (st.isSymbolicLink()) fail(403, 'SYMLINK_REFUSED', '书目录是符号链接 / 联接，拒绝操作：' + dir)
  if (!st.isDirectory()) fail(422, 'NOT_A_BOOK', '书路径不是目录：' + dir)
  return { dir, ws }
}

export function bookTrashRoot(workspaceRoot) {
  return path.join(path.resolve(String(workspaceRoot ?? '')), TRASH_DIRNAME)
}

function readMeta(itemDir) {
  try {
    const meta = JSON.parse(readFileSync(path.join(itemDir, 'meta.json'), 'utf8'))
    return meta !== null && typeof meta === 'object' && typeof meta.novelDir === 'string' ? meta : null
  } catch { return null }
}

function prune(wsRoot) {
  const items = listBookTrash(wsRoot).filter((it) => it.id !== '')
  for (const it of items.slice(MAX_TRASH_ITEMS)) {
    try { rmSync(path.join(bookTrashRoot(wsRoot), it.id), { recursive: true, force: true }) } catch { /* 清不掉下次再说 */ }
  }
  return Math.max(0, items.length - MAX_TRASH_ITEMS)
}

function clearCurrentBookMemo(wsRoot, dir) {
  try {
    const memoPath = path.join(wsRoot, '.xiaoyu-current-book')
    if (readFileSync(memoPath, 'utf8').trim() === dir) unlinkSync(memoPath)
  } catch { /* 没有备忘或读不动 */ }
}

/**
 * 整本书移入回收站。返回 { ok, id, trashDir, name, bytes, files, pruned }。
 */
export function moveBookToTrash({ novelDir, workspaceRoot } = {}) {
  const { dir, ws } = guardDeletable(novelDir, workspaceRoot)
  const size = measure(dir)
  const root = bookTrashRoot(ws)
  const id = newId()
  const itemDir = path.join(root, id)
  mkdirSync(itemDir, { recursive: true })
  // 先写 meta 再搬：中途崩了最多留个空条目，不会出现「书进了回收站却没人知道它原来在哪」。
  writeFileSync(path.join(itemDir, 'meta.json'), JSON.stringify({ novelDir: dir, name: bookName(dir), at: new Date().toISOString(), bytes: size.bytes, files: size.files }, null, 2) + '\n', 'utf8')
  const dest = path.join(itemDir, bookName(dir))
  try {
    renameSync(dir, dest)
  } catch (err) {
    try { rmSync(itemDir, { recursive: true, force: true }) } catch { /* 留个空条目无害 */ }
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES' || err.code === 'ENOTEMPTY')) {
      fail(423, 'BOOK_LOCKED', '书目录被占用（有文件正被别的程序打开），关闭后重试：' + dir)
    }
    fail(500, 'MOVE_FAILED', '移入回收站失败：' + String(err?.message ?? err))
  }
  clearCurrentBookMemo(ws, dir)
  const pruned = prune(ws)
  return { ok: true, id, trashDir: dest, name: bookName(dir), bytes: size.bytes, files: size.files, pruned }
}

/** 回收站列表（新→旧）。读不到 meta 的条目跳过。 */
export function listBookTrash(workspaceRoot) {
  const root = bookTrashRoot(workspaceRoot)
  let names = []
  try { names = readdirSync(root) } catch { return [] }
  const out = []
  for (const id of names.sort()) {
    if (!ID_RE.test(id)) continue
    const meta = readMeta(path.join(root, id))
    if (meta === null) continue
    out.push({
      id,
      novelDir: meta.novelDir,
      name: String(meta.name ?? path.basename(meta.novelDir)),
      at: String(meta.at ?? ''),
      bytes: Number(meta.bytes) || 0,
      files: Number(meta.files) || 0,
      present: existsSync(path.join(root, id, String(meta.name ?? path.basename(meta.novelDir)))),
      restorable: !existsSync(meta.novelDir),
    })
  }
  // 新→旧：按 meta.at（毫秒）排，同毫秒再按 id；id 的时间戳只有秒级，同一秒删多本时
  // 随机尾码不保证新旧，「超量清最旧」必须按真实先后。
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1))
  return out
}

function trashItemDir(workspaceRoot, id) {
  const s = String(id ?? '')
  if (!ID_RE.test(s)) fail(400, 'BAD_TRASH_ID', '回收站条目 id 不合法：' + s)
  return path.join(bookTrashRoot(workspaceRoot), s)
}

/** 从回收站恢复到原位置；原位置已有同名目录 → 409（不覆盖）。 */
export function restoreBook({ workspaceRoot, id } = {}) {
  const itemDir = trashItemDir(workspaceRoot, id)
  const meta = readMeta(itemDir)
  if (meta === null) fail(404, 'TRASH_ITEM_NOT_FOUND', '回收站条目不存在或已损坏')
  const ws = path.resolve(String(workspaceRoot ?? ''))
  const target = path.resolve(meta.novelDir)
  const rel = path.relative(ws, target)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) fail(403, 'OUTSIDE_WORKSPACE', '原位置不在当前工作区内，无法自动恢复：' + target)
  if (existsSync(target)) fail(409, 'RESTORE_CONFLICT', '原位置已有同名目录，不覆盖：' + target)
  const src = path.join(itemDir, String(meta.name ?? path.basename(meta.novelDir)))
  if (!existsSync(src)) fail(404, 'TRASH_ITEM_NOT_FOUND', '回收站里没有这本书的目录')
  try {
    renameSync(src, target)
  } catch (err) {
    fail(423, 'BOOK_LOCKED', '恢复失败（目录被占用或跨磁盘）：' + String(err?.message ?? err))
  }
  try { rmSync(itemDir, { recursive: true, force: true }) } catch { /* 空条目无害 */ }
  return { ok: true, novelDir: target }
}

/** 彻底删除回收站里的一本。 */
export function purgeBookTrashItem({ workspaceRoot, id } = {}) {
  const itemDir = trashItemDir(workspaceRoot, id)
  if (!existsSync(itemDir)) fail(404, 'TRASH_ITEM_NOT_FOUND', '回收站条目不存在')
  rmSync(itemDir, { recursive: true, force: true })
  return { ok: true, id }
}

/**
 * 彻底删除一本书（不进回收站）。confirm_name 必须等于书目录名（二次确认口令）。
 */
export function deleteBookForever({ novelDir, workspaceRoot, confirmName } = {}) {
  const { dir } = guardDeletable(novelDir, workspaceRoot)
  const name = bookName(dir)
  if (typeof confirmName !== 'string' || confirmName.trim() !== name) {
    fail(422, 'CONFIRM_REQUIRED', '彻底删除不可恢复：confirm_name 必须是书目录名「' + name + '」')
  }
  const size = measure(dir)
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    fail(423, 'BOOK_LOCKED', '删除失败（有文件被占用）：' + String(err?.message ?? err))
  }
  if (existsSync(dir)) fail(423, 'BOOK_LOCKED', '删除未完成（部分文件被占用），请关闭占用程序后重试：' + dir)
  clearCurrentBookMemo(path.resolve(String(workspaceRoot)), dir)
  return { ok: true, name, bytes: size.bytes, files: size.files }
}
