import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// 【OPTIMIZE】体验：CLI 位置参数支持 @ 开头（对话里 @ 引用出来的路径原样粘贴即可）。
test('CLI：@ 开头的目录参数与不带 @ 等价', () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'xiaoyu-at-'))
  const bin = path.resolve('bin/xiaoyu-novel.mjs')
  try {
    mkdirSync(path.join(ws, 'novel', 'chapters'), { recursive: true })
    writeFileSync(path.join(ws, 'novel', 'project.yml'), 'title: t\nphase: idea\n', 'utf8')
    const plain = spawnSync(process.execPath, [bin, 'stats', path.join(ws, 'novel')], { encoding: 'utf8' })
    const at = spawnSync(process.execPath, [bin, 'stats', '@' + path.join(ws, 'novel')], { encoding: 'utf8' })
    assert.equal(plain.status, 0, plain.stderr)
    assert.equal(at.status, 0, at.stderr)
    assert.equal(at.stdout, plain.stdout)
    // 不以 @ 开头的参数原样；--help 里说明了这个用法
    const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' })
    assert.match(help.stdout, /@ 开头/)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})
