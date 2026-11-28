/**
 * 【OPTIMIZE】安全 lib/update-verify.mjs —— 自更新完整性校验。
 *
 * 现场（审计 A-2，高危）：自更新的源码包来自 gh api / REST / codeload / 4 个公共
 * 镜像 + gitee 多条通路竞速，原先落盘后只校验包名与版本号——镜像可以同时伪造
 * 「有新版」和包内容。源码包是 GitHub 按提交即时打包的，各通路产物字节不同，
 * 没有一个可预先公布的 sha256 可比，所以换成「比内容」：
 *
 * 做法：解包之后、覆盖现网之前，向 GitHub 官方 API 要该 tag 对应提交的 git
 * tree（recursive=1），对解包目录里的每个文件算 git blob 哈希
 * （sha1("blob <字节数>\0" + 内容)），逐个与官方 tree 比对：
 *   - 全部一致 → verified；
 *   - 有内容不一致、或官方 tree 里没有的文件 → mismatch，拒绝安装；
 *   - API 打不通 / 仓库或 tag 不存在 / 离线安装包 → skipped，照旧安装，并在
 *     结果里如实报告「未经官方校验」。
 * 边界：
 *   - 只要求「包里的文件 ⊆ 官方 tree 且内容一致」；tree 里有、包里没有的
 *     （.gitattributes export-ignore 排除掉的）不算错；
 *   - 官方 tree 里必须有锚点文件（默认 package.json），防空表把一切判通过；
 *   - 任何失败都不抛错，返回结构化结果；凭据只发白名单主机（复用
 *     github-token 的 isAllowedTokenTarget）；
 *   - 本模块不 import github-update（后者依赖本模块，避免循环）。
 */

import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { isAllowedTokenTarget } from './github-token.mjs'

/** git blob 对象哈希：sha1("blob <size>\0" + 内容)。 */
export function gitBlobSha(data) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8')
  return createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + body.length + '\0', 'utf8'), body])).digest('hex')
}

/** 官方 tree 接口（GET /repos/{slug}/git/trees/{sha}?recursive=1）的响应 → Map(path → { sha, size })。 */
export function parseOfficialTree(treeJson) {
  const map = new Map()
  for (const item of Array.isArray(treeJson?.tree) ? treeJson.tree : []) {
    if (item === null || typeof item !== 'object') continue
    if (item.type !== 'blob' || typeof item.path !== 'string' || typeof item.sha !== 'string') continue
    map.set(item.path, { sha: item.sha.toLowerCase(), size: Number(item.size) || 0 })
  }
  return map
}

/** tag 引用（GET /repos/{slug}/git/ref/tags/{tag}）→ 提交 sha；附注标签要多取一层。 */
export function resolveTagCommit(refJson, tagJson = null) {
  const obj = refJson?.object
  if (obj === null || obj === undefined || typeof obj !== 'object') return ''
  if (obj.type === 'commit') return typeof obj.sha === 'string' ? obj.sha : ''
  if (obj.type === 'tag' && tagJson?.object?.sha) return String(tagJson.object.sha)
  return ''
}

/** 递归列出目录下的普通文件（相对路径，POSIX 分隔符）；符号链接只记不跟。 */
export function listFilesRecursive(dir) {
  const files = []
  const skipped = []
  const walk = (abs, rel) => {
    let names
    try { names = readdirSync(abs) } catch { return }
    for (const name of names.slice().sort()) {
      const full = path.join(abs, name)
      const relPath = rel === '' ? name : rel + '/' + name
      let st
      try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) { skipped.push(relPath); continue }
      if (st.isDirectory()) walk(full, relPath)
      else if (st.isFile()) files.push(relPath)
    }
  }
  walk(dir, '')
  return { files, skipped }
}

/**
 * 解包目录逐文件对照官方 tree。
 * @returns {{ ok: boolean, checked: number, matched: number, mismatched: object[], extra: string[], skipped: string[], missingAnchors: string[] }}
 */
export function verifyUnpackedAgainstOfficial(unpackedDir, treeMap, { anchors = ['package.json'] } = {}) {
  const { files, skipped } = listFilesRecursive(unpackedDir)
  const mismatched = []
  const extra = []
  let matched = 0
  for (const rel of files) {
    const official = treeMap instanceof Map ? treeMap.get(rel) : undefined
    let sha = ''
    try { sha = gitBlobSha(readFileSync(path.join(unpackedDir, ...rel.split('/')))) } catch { sha = '' }
    if (sha === '') { mismatched.push({ path: rel, expected: String(official?.sha ?? '').slice(0, 12), actual: '读取失败' }); continue }
    if (official === undefined) { extra.push(rel); continue }
    if (official.sha !== sha) { mismatched.push({ path: rel, expected: official.sha.slice(0, 12), actual: sha.slice(0, 12) }); continue }
    matched += 1
  }
  const missingAnchors = anchors.filter((p) => !treeMap.has(p))
  const ok = files.length > 0 && mismatched.length === 0 && extra.length === 0 && missingAnchors.length === 0
  return { ok, checked: files.length, matched, mismatched, extra, skipped, missingAnchors }
}

/** 把比对结果压成一句给面板看的说明（最多 5 处）。 */
export function describeMismatch(result) {
  const parts = []
  for (const m of (result?.mismatched ?? []).slice(0, 5)) {
    parts.push(typeof m === 'string' ? m : m.path + '（官方 ' + m.expected + ' ≠ 包内 ' + m.actual + '）')
  }
  for (const p of (result?.extra ?? []).slice(0, 5)) parts.push(p + '（官方没有这个文件）')
  for (const p of (result?.missingAnchors ?? []).slice(0, 5)) parts.push('官方 tree 缺 ' + p)
  const total = (result?.mismatched?.length ?? 0) + (result?.extra?.length ?? 0) + (result?.missingAnchors?.length ?? 0)
  return parts.join('；') + (total > parts.length ? ' 等共 ' + total + ' 处' : '')
}

/** GitHub API GET：非 2xx 抛带 status 的错误；凭据只在白名单主机时附带。 */
async function apiGet(url, { token, fetchImpl, timeoutMs }) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('fetch 不可用')
  const headers = { 'user-agent': 'dsh-xiaoyu-novel', accept: 'application/vnd.github+json' }
  if (token !== '' && isAllowedTokenTarget(url)) headers.authorization = 'Bearer ' + token
  const init = { headers }
  if (typeof AbortSignal?.timeout === 'function') init.signal = AbortSignal.timeout(timeoutMs)
  const res = await doFetch(url, init)
  if (res === null || res === undefined || !res.ok) {
    const err = new Error('HTTP ' + (res ? res.status : 0))
    err.status = res ? res.status : 0
    throw err
  }
  return await res.json()
}

/**
 * 对一次更新的解包目录做完整性校验。绝不抛错。
 * @returns {Promise<{ status: 'verified'|'mismatch'|'skipped', reason?: string, commit?: string }>}
 */
export async function verifyUpdateIntegrity({ repo, tag, unpackedDir, token = '', fetchImpl, timeoutMs = 8000, anchors } = {}) {
  const cleaned = String(repo ?? '').replace(/\.git\/?$/, '')
  const m = /([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(cleaned)
  const slug = m === null ? '' : m[1] + '/' + m[2]
  if (slug === '' || typeof tag !== 'string' || tag === '') return { status: 'skipped', reason: '仓库或 tag 不合法' }
  const opts = { token, fetchImpl, timeoutMs }
  const base = 'https://api.github.com/repos/' + slug
  const fullTag = tag.startsWith('v') ? tag : 'v' + tag
  try {
    let ref
    try {
      ref = await apiGet(base + '/git/ref/tags/' + fullTag, opts)
    } catch (err) {
      // 不带 v 的 tag 再试一次；其余错误原样上抛进 skipped
      if (err?.status === 404 && fullTag !== tag) ref = await apiGet(base + '/git/ref/tags/' + tag, opts)
      else throw err
    }
    let commit = resolveTagCommit(ref)
    if (commit === '' && ref?.object?.type === 'tag') {
      commit = resolveTagCommit(ref, await apiGet(base + '/git/tags/' + ref.object.sha, opts))
    }
    if (commit === '') return { status: 'skipped', reason: '拿不到 tag 对应的提交' }
    const treeMap = parseOfficialTree(await apiGet(base + '/git/trees/' + commit + '?recursive=1', opts))
    if (treeMap.size === 0) return { status: 'skipped', reason: '官方 tree 为空', commit }
    const detail = verifyUnpackedAgainstOfficial(unpackedDir, treeMap, { anchors })
    return { status: detail.ok ? 'verified' : 'mismatch', commit, ...detail }
  } catch (err) {
    return { status: 'skipped', reason: String(err?.message ?? err) }
  }
}
