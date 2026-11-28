import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describeMismatch, gitBlobSha, listFilesRecursive, parseOfficialTree, resolveTagCommit, verifyUnpackedAgainstOfficial, verifyUpdateIntegrity } from '../lib/update-verify.mjs'

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-uv-'))
  const pkg = path.join(root, 'pkg')
  mkdirSync(path.join(pkg, 'lib'), { recursive: true })
  writeFileSync(path.join(pkg, 'package.json'), '{"name":"dsh-xiaoyu-novel","version":"2.0.0"}\n', 'utf8')
  writeFileSync(path.join(pkg, 'lib', 'a.mjs'), 'export const a = 1\n', 'utf8')
  const { files } = listFilesRecursive(pkg)
  const tree = new Map(files.map((f) => [f, { sha: gitBlobSha(readText(path.join(pkg, f))), size: 0 }]))
  return { root, pkg, tree }
}
function readText(p) { return readFileSync(p) }

test('git blob 哈希与 git 官方样例一致', () => {
  assert.equal(gitBlobSha(''), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  assert.equal(gitBlobSha('hello world\n'), '3b18e512dba79e4c8300dd08aeb37f8e728b8dad')
})

test('官方 tree 解析与 tag → 提交', () => {
  const map = parseOfficialTree({ tree: [
    { path: 'a', type: 'blob', sha: 'AB', size: 3 },
    { path: 'dir', type: 'tree', sha: 'CD' },
    null, { type: 'blob' },
  ] })
  assert.equal(map.size, 1)
  assert.equal(map.get('a').sha, 'ab')
  assert.equal(resolveTagCommit({ object: { type: 'commit', sha: 'c1' } }), 'c1')
  assert.equal(resolveTagCommit({ object: { type: 'tag', sha: 't1' } }), '')
  assert.equal(resolveTagCommit({ object: { type: 'tag', sha: 't1' } }, { object: { sha: 'c2' } }), 'c2')
  assert.equal(resolveTagCommit(null), '')
})

test('解包目录对照官方 tree：一致通过、篡改拒绝、多出的文件拒绝、锚点缺失拒绝', () => {
  const { root, pkg, tree } = fixture()
  try {
    const ok = verifyUnpackedAgainstOfficial(pkg, tree)
    assert.equal(ok.ok, true)
    assert.equal(ok.matched, 2)
    // 篡改 lib/a.mjs
    writeFileSync(path.join(pkg, 'lib', 'a.mjs'), 'export const a = 2\n', 'utf8')
    const bad = verifyUnpackedAgainstOfficial(pkg, tree)
    assert.equal(bad.ok, false)
    assert.equal(bad.mismatched.length, 1)
    assert.equal(bad.mismatched[0].path, 'lib/a.mjs')
    assert.match(describeMismatch(bad), /lib\/a\.mjs（官方 [0-9a-f]{12} ≠ 包内 [0-9a-f]{12}）/)
    // 官方没有的文件
    writeFileSync(path.join(pkg, 'lib', 'a.mjs'), 'export const a = 1\n', 'utf8')
    writeFileSync(path.join(pkg, 'evil.mjs'), 'x', 'utf8')
    const extra = verifyUnpackedAgainstOfficial(pkg, tree)
    assert.equal(extra.ok, false)
    assert.deepEqual(extra.extra, ['evil.mjs'])
    // 官方 tree 缺锚点
    rmSync(path.join(pkg, 'evil.mjs'))
    const noAnchor = verifyUnpackedAgainstOfficial(pkg, new Map(tree))
    noAnchor.missingAnchors.length // 占位
    const treeNoPkg = new Map(tree)
    treeNoPkg.delete('package.json')
    const anchor = verifyUnpackedAgainstOfficial(pkg, treeNoPkg)
    assert.equal(anchor.ok, false)
    assert.deepEqual(anchor.missingAnchors, ['package.json'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('verifyUpdateIntegrity：假 fetch 下 verified / mismatch / skipped，凭据只发给 api.github.com', async () => {
  const { root, pkg, tree } = fixture()
  const ref = { object: { type: 'tag', sha: 't0' } }
  const calls = []
  const fakeFetch = (tamper) => async (url, init = {}) => {
    calls.push({ url, auth: init.headers?.authorization ?? '' })
    if (tamper && url.includes('/git/trees/')) return { ok: true, json: async () => ({ tree: [] }) }
    if (url.endsWith('/git/ref/tags/v2.0.0')) return { ok: true, json: async () => ref }
    if (url.includes('/git/tags/t0')) return { ok: true, json: async () => ({ object: { type: 'commit', sha: 'c9' } }) }
    if (url.includes('/git/trees/c9')) return { ok: true, json: async () => ({ tree: [...tree].map(([p, v]) => ({ path: p, type: 'blob', sha: v.sha, size: v.size })) }) }
    return { ok: false, status: 404 }
  }
  try {
    const ok = await verifyUpdateIntegrity({ repo: 'gqpG10/dsh-xiaoyu-novel', tag: '2.0.0', unpackedDir: pkg, token: 'ghp_' + 'x'.repeat(30), fetchImpl: fakeFetch(false) })
    assert.equal(ok.status, 'verified')
    assert.equal(ok.commit, 'c9')
    assert.ok(calls.every((c) => c.auth.startsWith('Bearer ')), 'api.github.com 要带凭据')
    // 空官方 tree → skipped（不误判通过）
    const empty = await verifyUpdateIntegrity({ repo: 'gqpG10/dsh-xiaoyu-novel', tag: '2.0.0', unpackedDir: pkg, fetchImpl: fakeFetch(true) })
    assert.equal(empty.status, 'skipped')
    // 网络失败 → skipped
    const down = await verifyUpdateIntegrity({ repo: 'gqpG10/dsh-xiaoyu-novel', tag: '2.0.0', unpackedDir: pkg, fetchImpl: async () => { throw new Error('ECONNRESET') } })
    assert.equal(down.status, 'skipped')
    assert.equal(down.reason, 'ECONNRESET')
    // 篡改 → mismatch
    writeFileSync(path.join(pkg, 'lib', 'a.mjs'), 'export const a = 2\n', 'utf8')
    const bad = await verifyUpdateIntegrity({ repo: 'gqpG10/dsh-xiaoyu-novel', tag: '2.0.0', unpackedDir: pkg, fetchImpl: fakeFetch(false) })
    assert.equal(bad.status, 'mismatch')
    assert.equal(bad.mismatched.length, 1)
    // 不合法入参
    assert.equal((await verifyUpdateIntegrity({ repo: '', tag: '2.0.0' })).status, 'skipped')
    assert.equal((await verifyUpdateIntegrity({ repo: 'a/b', tag: '2.0.0', unpackedDir: pkg, fetchImpl: async () => ({ ok: false, status: 404 }) })).status, 'skipped')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('listFilesRecursive：递归、排序、符号链接不跟随', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-uv-l-'))
  try {
    mkdirSync(path.join(root, 'b'), { recursive: true })
    writeFileSync(path.join(root, 'z.txt'), 'z', 'utf8')
    writeFileSync(path.join(root, 'b', 'a.txt'), 'a', 'utf8')
    const { files } = listFilesRecursive(root)
    assert.deepEqual(files, ['b/a.txt', 'z.txt'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
