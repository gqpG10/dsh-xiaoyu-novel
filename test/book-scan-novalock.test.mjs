import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const idx = readFileSync(path.join(root, 'index.mjs'), 'utf8')

// ── 3.58.3 扫书库不能要求先选书（否则死锁）────────────────

test('book-scan 不再经过 resolveNovelRoot（选书之前的动作）', () => {
  const at = idx.indexOf("route === 'book-scan'")
  const block = idx.slice(at, at + 1400)
  assert.ok(!block.includes('resolveNovelRoot('), 'book-scan 不该要求已选书')
  assert.ok(block.includes('allowedWs.has'), '只校验是已注册工作区')
})

test('其它读书接口仍要求 novel（多本不选就 422）', () => {
  const core = readFileSync(path.join(root, 'lib/panel-core.mjs'), 'utf8')
  assert.ok(core.includes('这个工作区有'), '多本仍要 422')
})
