import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = path.resolve('presets/xiaoyu-novel/guard.mjs')
const ROOT = process.cwd()

function harness(mod, call, args) {
  const hooks = {}
  const ctx = { on: (ev, fn) => { hooks[ev] = fn } }
  mod.apply(ctx, {})
  const agent = {}
  let stored
  const run = (r) => hooks['tools/post-execute']({ agent, name: call, arguments: args }, r === undefined ? stored : (stored = r), async () => ({ kind: 'accept', content: [] }))
  return { run }
}

async function loadCopy(withPointer) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xiaoyu-guard-'))
  if (withPointer) writeFileSync(path.join(dir, '.plugin-root'), ROOT + '\n', 'utf8')
  const file = path.join(dir, 'guard.mjs')
  writeFileSync(file, readFileSync(SRC, 'utf8'), 'utf8')
  return { dir, mod: await import(pathToFileURL(file).href) }
}

test('回放压缩：同参数第 2 次只回放开头 + 说明，不整份重发', async () => {
  const { dir, mod } = await loadCopy(false)
  try {
    const big = { content: [{ type: 'text', text: '第一段。\n\n' + '字'.repeat(4000) }] }
    const h = harness(mod, 'read', { path: 'novel/memories.yml' })
    await h.run(big)
    const second = await h.run()
    const text = second.content.map((b) => b.text).join('')
    assert.ok(text.length < 2000, '回放被压缩：' + text.length)
    assert.match(text, /同参数第 2 次调用：未重新执行/)
    assert.match(text, /完整内容已在更早的消息里/)
    const small = { content: [{ type: 'text', text: '短结果' }] }
    const h2 = harness(mod, 'grep', { pattern: 'x' })
    await h2.run(small)
    const s2 = await h2.run()
    assert.ok(s2.content.some((b) => b.text === '短结果'), '短结果原样回放')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('写账后校验：无指针静默跳过；有指针时幻觉引用回「台账校验」提示；非账本文件不触发', async () => {
  const novel = mkdtempSync(path.join(tmpdir(), 'xiaoyu-guard-novel-'))
  mkdirSync(path.join(novel, 'chapters'), { recursive: true })
  const ledger = path.join(novel, 'memories.yml')
  writeFileSync(ledger, '- category: event\n  content: x\n  source_chapter: v01-c009\n', 'utf8')
  const noPtr = await loadCopy(false)
  const withPtr = await loadCopy(true)
  try {
    const r0 = await harness(noPtr.mod, 'write', { path: ledger, content: 'x' }).run({ content: [] })
    assert.equal(r0.additionalContexts, undefined, '没有指针时不校验')
    const r1 = await harness(withPtr.mod, 'write', { path: ledger, content: 'x' }).run({ content: [] })
    assert.equal(r1.additionalContexts.length, 1)
    assert.match(r1.additionalContexts[0].content[0].text, /台账校验：你刚写入的 memories\.yml/)
    assert.match(r1.additionalContexts[0].content[0].text, /v01-c009/)
    const r2 = await harness(withPtr.mod, 'write', { path: path.join(novel, 'style.md'), content: 'x' }).run({ content: [] })
    assert.equal(r2.additionalContexts, undefined, '非账本文件不触发')
    const r3 = await harness(withPtr.mod, 'read', { path: ledger }).run({ content: [] })
    assert.equal(r3.additionalContexts, undefined, '只读不触发')
  } finally {
    rmSync(noPtr.dir, { recursive: true, force: true })
    rmSync(withPtr.dir, { recursive: true, force: true })
    rmSync(novel, { recursive: true, force: true })
  }
})
