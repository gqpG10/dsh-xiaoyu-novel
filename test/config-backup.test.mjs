import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { applyConfigRestore, collectConfigBackup, extractManagedBlock, findBookDirs, planConfigRestore, validateBackup } from '../lib/config-backup.mjs'

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-cb-'))
  const home = path.join(root, 'home')
  const ws = path.join(root, 'ws')
  const book = path.join(ws, 'novel')
  mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true })
  mkdirSync(path.join(book, 'chapters'), { recursive: true })
  writeFileSync(path.join(home, 'xiaoyu-workspaces.json'), '[]\n', 'utf8')
  writeFileSync(path.join(home, 'cordis.patch.yml'), '# 用户自己的行\n# --- dsh-xiaoyu-novel preset managed (auto-generated; do not edit) ---\n- id: xiaoyu\n# --- end dsh-xiaoyu-novel preset managed ---\n', 'utf8')
  writeFileSync(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), '# web 层\n', 'utf8')
  writeFileSync(path.join(ws, '.xiaoyu-current-book'), book + '\n', 'utf8')
  writeFileSync(path.join(book, 'project.yml'), 'title: 测试书\nphase: writing\n', 'utf8')
  writeFileSync(path.join(book, 'style.md'), '# 风格\n大白话\n', 'utf8')
  writeFileSync(path.join(book, 'chapters', 'v01-c001.md'), '正文不该进备份\n', 'utf8')
  return { root, home, ws, book }
}

test('备份：三处配置都收进来，正文不收', () => {
  const { root, home, ws, book } = fixture()
  try {
    const b = collectConfigBackup({ dshHome: home, workspaces: [ws], pluginVersion: '3.58.5' })
    assert.equal(b.kind, 'xiaoyu-config-backup')
    const names = b.files.map((f) => f.path)
    assert.ok(names.includes(path.join(home, 'xiaoyu-workspaces.json')))
    assert.ok(names.includes(path.join(home, 'cordis.patch.yml')))
    assert.ok(names.includes(path.join(home, 'profiles', 'web', 'cordis.patch.yml')))
    assert.ok(names.includes(path.join(ws, '.xiaoyu-current-book')))
    assert.ok(names.includes(path.join(book, 'project.yml')))
    assert.ok(names.includes(path.join(book, 'style.md')))
    assert.ok(!names.some((n) => n.includes('chapters')), '正文不进备份')
    assert.equal(b.summary.total, b.files.length)
    assert.equal(validateBackup(b).ok, true)
    assert.equal(validateBackup({ ...b, kind: 'x' }).ok, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('findBookDirs：根 / 一级子目录 / <子>/novel 三种摆法都认', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xiaoyu-cb-b-'))
  try {
    const ws = path.join(root, 'ws')
    mkdirSync(path.join(ws, 'novel'), { recursive: true })
    mkdirSync(path.join(root, 'book2'), { recursive: true })
    writeFileSync(path.join(ws, 'novel', 'project.yml'), 'a: 1\n', 'utf8')
    writeFileSync(path.join(root, 'book2', 'project.yml'), 'a: 1\n', 'utf8')
    assert.deepEqual(findBookDirs(ws), [path.join(ws, 'novel')])
    assert.deepEqual(findBookDirs(root).length, 2) // ws 在 root 之下：ws/novel 与 book2
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('还原：配置回滚且留 .bak；坏 JSON 跳过；越界路径跳过；patch 只走托管块', () => {
  const { root, home, ws, book } = fixture()
  try {
    const b = collectConfigBackup({ dshHome: home, workspaces: [ws] })
    // 改坏配置
    writeFileSync(path.join(book, 'project.yml'), 'title: 被改坏\n', 'utf8')
    // 备份包里塞一条坏 JSON 与一条越界路径
    b.files.push({ path: path.join(home, 'xiaoyu-workspaces.json'), kind: 'home', bytes: 3, sha256: 'x', text: '{bad' })
    b.files.push({ path: path.join(root, 'elsewhere', 'x.yml'), kind: 'book', bytes: 1, sha256: 'y', text: 'a: 1' })
    let managed = []
    const plan = planConfigRestore(b, { dshHome: home, workspaces: [ws], restoreManagedBlock: (h, text, p) => { managed = extractManagedBlock(text, '# --- dsh-xiaoyu-novel preset managed (auto-generated; do not edit) ---', '# --- end dsh-xiaoyu-novel preset managed ---'); return p } })
    assert.equal(plan.ok, true)
    const bad = plan.plan.filter((p) => p.action === 'skip')
    assert.ok(bad.some((p) => /指纹不符/.test(p.reason)), '指纹不符要跳过')
    assert.ok(bad.some((p) => /已登记的工作区/.test(p.reason)), '越界路径要跳过')
    const out = applyConfigRestore(b, plan, { stamp: '20260101-000000', dshHome: home, restoreManagedBlock: (h, text, p) => { managed = managed.concat(extractManagedBlock(text, '# --- dsh-xiaoyu-novel preset managed (auto-generated; do not edit) ---', '# --- end dsh-xiaoyu-novel preset managed ---')); return p } })
    assert.equal(readFileSync(path.join(book, 'project.yml'), 'utf8'), 'title: 测试书\nphase: writing\n')
    assert.ok(existsSync(path.join(book, 'project.yml') + '.bak-config-20260101-000000'), '还原前留备份')
    assert.ok(managed.some((m) => /- id: xiaoyu/.test(m)), 'home 层托管块被取出')
    assert.ok(out.written.some((w) => w.action === 'managed-block'))
    assert.equal(out.skipped.length, 2)
    // 没有托管块还原器 → patch 层跳过
    const plan2 = planConfigRestore(collectConfigBackup({ dshHome: home, workspaces: [ws] }), { dshHome: home, workspaces: [ws] })
    assert.ok(plan2.plan.filter((p) => p.file.kind === 'patch').every((p) => p.action === 'skip'))
    // 坏包
    assert.equal(planConfigRestore({ kind: 'nope' }, { dshHome: home, workspaces: [ws] }).ok, false)
    assert.equal(applyConfigRestore(null, { ok: false, error: 'x' }).ok, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
