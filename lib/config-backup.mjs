/**
 * 【OPTIMIZE】体验 lib/config-backup.mjs —— 插件全量配置的备份与还原。
 *
 * 现场：配置散在三处——DSH home（存量工作区表 xiaoyu-workspaces.json、写作进度、
 * 两层 cordis.patch.yml 里本插件的托管块）、各工作区根（当前书记忆）、各书目录
 * （project.yml / style.md / compliance.yml 词库 / xiaoyu.json 门禁线 / 五本账与
 * 卷纲）。重装、换机、手滑改坏任何一处都要靠记忆去补，面板上没有一键备份。
 *
 * 做法：
 *   - collectConfigBackup：按上面三处收文件，存成一份 JSON（text 原文 + sha256）；
 *   - planConfigRestore：还原前先算「哪些能写」——目标绝对路径必须落在【当前】
 *     DSH home 或【当前】已登记工作区之内，书目录必须仍然存在（不在别的机器/
 *     别的路径上凭空造目录）；JSON / YAML 文件先过格式校验，坏文件整份跳过；
 *   - applyConfigRestore：每个要写的目标先把现值挪成 .bak-config-<时间戳>，再
 *     原子落盘；patch 层只还原本插件的托管块（调用方注入 restoreManagedBlock，
 *     不注入就只备份不还原——那是 DSH 与其他插件的配置，不能整文件覆盖）。
 * 边界：
 *   - 绝不打包正文（chapters/）、不打包任何凭据（番茄 cookie、GitHub token、
 *     渠道 key——要整机搬迁走 CLI portable 的 --no-secrets 之外的专门通路）；
 *   - 单文件上限 2MB（配置不该这么大），超了记进 omitted；
 *   - 任何单个文件读写失败都只记 omitted/skipped，不让整次备份或还原失败。
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const BACKUP_FORMAT = 1
export const BACKUP_KIND = 'xiaoyu-config-backup'
/** DSH home 下的插件相关文件（相对 home）。 */
const HOME_FILES = ['xiaoyu-workspaces.json', 'xiaoyu-progress.json']
/** 工作区根下的记忆文件。 */
const WS_FILES = ['.xiaoyu-current-book']
/** 书目录下的配置、设定与账本（不含 chapters/）。 */
export const BOOK_FILES = ['project.yml', 'style.md', 'compliance.yml', 'xiaoyu.json', 'volumes.yml', 'relations.yml', 'foreshadows.yml', 'timeline.yml', 'memories.yml', 'clue-board.yml', 'decisions.yml']
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** 一行绝对路径的 workspace 列表（去空、去重、resolve）。 */
function normRoots(list) {
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const raw = typeof item === 'string' ? item : item?.path
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const abs = path.resolve(raw)
    if (abs === path.sep) continue
    if (!out.includes(abs)) out.push(abs)
  }
  return out
}

/** 工作区里的书目录：根、一级子目录、<子目录>/novel，含 project.yml 即算书。 */
export function findBookDirs(workspaceRoot) {
  const root = path.resolve(workspaceRoot)
  const candidates = [root]
  try {
    for (const name of readdirSync(root)) {
      const abs = path.join(root, name)
      let st
      try { st = statSync(abs) } catch { continue }
      if (!st.isDirectory()) continue
      candidates.push(abs, path.join(abs, 'novel'))
    }
  } catch { /* 工作区不存在：只看根 */ }
  const out = []
  for (const dir of candidates) {
    if (!existsSync(path.join(dir, 'project.yml'))) continue
    if (!out.includes(dir)) out.push(dir)
  }
  return out
}

function readOne(abs, kind, maxFileBytes) {
  let st
  try { st = statSync(abs) } catch { return null }
  if (!st.isFile()) return null
  if (st.size > maxFileBytes) return { omitted: { path: abs, reason: '超过单文件上限 ' + maxFileBytes + ' 字节' } }
  let text
  try { text = readFileSync(abs, 'utf8') } catch (err) { return { omitted: { path: abs, reason: String(err?.message ?? err) } } }
  return { file: { path: abs, kind, bytes: st.size, sha256: sha256(text), text } }
}

/**
 * 收集全量配置。绝不抛错。
 * @param {{ dshHome: string, workspaces: Array, pluginVersion?: string, now?: Date, maxFileBytes?: number }} options
 */
export function collectConfigBackup({ dshHome, workspaces, pluginVersion = '', now = new Date(), maxFileBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const files = []
  const omitted = []
  const push = (r) => { if (r === null) return; if (r.omitted) omitted.push(r.omitted); else files.push(r.file) }
  const home = typeof dshHome === 'string' && dshHome !== '' ? path.resolve(dshHome) : ''
  if (home !== '') {
    for (const rel of HOME_FILES) push(readOne(path.join(home, rel), 'home', maxFileBytes))
    push(readOne(path.join(home, 'cordis.patch.yml'), 'patch', maxFileBytes))
    try {
      // profile 层：<home>/profiles/<name>/cordis.patch.yml（也兼容直接挂在 home 下的一级目录）
      const dirs = [home]
      for (const base of [path.join(home, 'profiles'), home]) {
        try { for (const name of readdirSync(base)) dirs.push(path.join(base, name)) } catch { /* 没有这层 */ }
      }
      for (const dir of dirs) {
        const p = path.join(dir, 'cordis.patch.yml')
        if (dir !== home && existsSync(p)) push(readOne(p, 'patch', maxFileBytes))
      }
    } catch { /* home 读不到：patch 层只看 home 层 */ }
  }
  for (const ws of normRoots(workspaces)) {
    for (const rel of WS_FILES) push(readOne(path.join(ws, rel), 'workspace', maxFileBytes))
    for (const book of findBookDirs(ws)) {
      for (const rel of BOOK_FILES) push(readOne(path.join(book, rel), 'book', maxFileBytes))
    }
  }
  return {
    format: BACKUP_FORMAT,
    kind: BACKUP_KIND,
    createdAt: now instanceof Date ? now.toISOString() : String(now),
    pluginVersion: String(pluginVersion ?? ''),
    files,
    omitted,
    summary: { total: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), omitted: omitted.length },
  }
}

/** 备份包形状校验。 */
export function validateBackup(backup) {
  if (backup === null || typeof backup !== 'object' || Array.isArray(backup)) return { ok: false, error: '备份包不是对象' }
  if (backup.kind !== BACKUP_KIND) return { ok: false, error: '不是小鱼创作台配置备份包（kind 不符）' }
  if (backup.format !== BACKUP_FORMAT) return { ok: false, error: '备份包格式版本不支持：' + String(backup.format) }
  if (!Array.isArray(backup.files)) return { ok: false, error: '备份包缺少 files' }
  return { ok: true }
}

/** 从 patch 层全文里取出本插件托管块（起止标记成对才认），取不到返回 ''。 */
export function extractManagedBlock(text, begin, end) {
  const s = String(text ?? '')
  if (typeof begin !== 'string' || typeof end !== 'string') return ''
  const a = s.indexOf(begin)
  if (a === -1) return ''
  const b = s.indexOf(end, a)
  if (b === -1) return ''
  return s.slice(a, b + end.length) + '\n'
}

/** 内容校验：JSON / YAML 格式坏了就不写（md 与一行备忘不校验）。 */
function contentProblem(file, yamlParse) {
  const name = path.basename(file.path)
  if (/\.json$/i.test(name)) {
    try { JSON.parse(file.text); return '' } catch (err) { return 'JSON 解析失败：' + String(err?.message ?? err) }
  }
  if (/\.ya?ml$/i.test(name) && typeof yamlParse === 'function') {
    try { yamlParse(file.text); return '' } catch (err) { return 'YAML 解析失败：' + String(err?.message ?? err) }
  }
  return ''
}

/**
 * 还原计划：逐文件判定 write / managed-block / skip 及原因。绝不抛错。
 * @param {object} backup collectConfigBackup 的产物
 * @param {{ dshHome: string, workspaces: Array, restoreManagedBlock?: Function }} options
 */
export function planConfigRestore(backup, { dshHome, workspaces, restoreManagedBlock = null } = {}) {
  const check = validateBackup(backup)
  if (!check.ok) return { ok: false, error: check.error, plan: [] }
  const home = typeof dshHome === 'string' && dshHome !== '' ? path.resolve(dshHome) : ''
  const roots = normRoots(workspaces)
  const inside = (abs, root) => abs === root || abs.startsWith(root + path.sep)
  const plan = []
  for (const file of backup.files) {
    if (file === null || typeof file !== 'object' || typeof file.path !== 'string' || typeof file.text !== 'string') {
      plan.push({ file, action: 'skip', reason: '条目形状不对' })
      continue
    }
    const abs = path.resolve(file.path)
    if (abs.includes(path.sep + '..' + path.sep) || file.path.includes('..')) { plan.push({ file, action: 'skip', reason: '路径含 ..，已拒绝' }); continue }
    if (file.kind === 'home' || file.kind === 'patch') {
      if (home === '' || !inside(abs, home)) { plan.push({ file, action: 'skip', reason: '不在当前 DSH home 内' }); continue }
    } else {
      const root = roots.find((r) => inside(abs, r))
      if (root === undefined) { plan.push({ file, action: 'skip', reason: '不在当前已登记的工作区内（先把工作区放到原路径并登记）' }); continue }
      if (file.kind === 'book' && !existsSync(path.join(path.dirname(abs), 'project.yml'))) {
        plan.push({ file, action: 'skip', reason: '书目录已不存在，不凭空造目录' })
        continue
      }
    }
    if (file.sha256 !== sha256(file.text)) { plan.push({ file, action: 'skip', reason: '内容与备份时的指纹不符（包被改坏）' }); continue }
    if (file.kind === 'patch') {
      if (typeof restoreManagedBlock !== 'function') { plan.push({ file, action: 'skip', reason: '未提供托管块还原器，patch 层只备份不还原' }); continue }
      plan.push({ file, target: abs, action: 'managed-block' })
      continue
    }
    const problem = contentProblem(file, null)
    if (problem !== '') { plan.push({ file, action: 'skip', reason: problem }); continue }
    plan.push({ file, target: abs, action: 'write' })
  }
  return { ok: true, plan }
}

/**
 * 执行还原：write 类目标先把现值挪成 .bak-config-<stamp> 再原子写；managed-block
 * 交给注入的还原器。绝不抛错。
 */
export function applyConfigRestore(backup, planResult, { stamp = String(Date.now()), yamlParse = null, restoreManagedBlock = null, dshHome = '' } = {}) {
  if (planResult === null || typeof planResult !== 'object' || planResult.ok !== true) {
    return { ok: false, error: planResult?.error ?? '还原计划不可用', written: [], skipped: [], backups: [] }
  }
  const written = []
  const skipped = []
  const backups = []
  for (const item of planResult.plan) {
    const file = item.file ?? {}
    const label = typeof file.path === 'string' ? file.path : '(无路径)'
    if (item.action === 'skip') { skipped.push({ path: label, reason: item.reason ?? '' }); continue }
    if (item.action === 'managed-block') {
      try {
        const r = restoreManagedBlock(dshHome, file.text, file.path)
        written.push({ path: label, action: 'managed-block', detail: r ?? null })
      } catch (err) {
        skipped.push({ path: label, reason: '托管块还原失败：' + String(err?.message ?? err) })
      }
      continue
    }
    try {
      const problem = contentProblem(file, yamlParse)
      if (problem !== '') { skipped.push({ path: label, reason: problem }); continue }
      mkdirSync(path.dirname(item.target), { recursive: true })
      if (existsSync(item.target)) {
        const bak = item.target + '.bak-config-' + stamp
        copyFileSync(item.target, bak)
        backups.push(bak)
      }
      const tmp = item.target + '.tmp-restore'
      writeFileSync(tmp, file.text, 'utf8')
      renameSync(tmp, item.target)
      written.push({ path: label, action: 'write', bytes: Buffer.byteLength(file.text) })
    } catch (err) {
      skipped.push({ path: label, reason: String(err?.message ?? err) })
    }
  }
  return { ok: skipped.length === 0, written, skipped, backups }
}
