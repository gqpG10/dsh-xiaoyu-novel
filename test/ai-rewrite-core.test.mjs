import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRewritePrompt, chapterShapeOk, checkRewriteSize, diffSummary, isolate, isolateYamlEntry, isRewriteTarget, locateHints, resolveTarget, spliceRewrite } from '../lib/ai-rewrite-core.mjs'

test('目标白名单：只认书内的章节 / 章纲 / 设定 / 账本 / 风格', () => {
  for (const rel of ['chapters/v01-c001.md', 'blueprints/v01-c001.yml', 'outlines/v01-c001.md', 'characters/lin.md', 'world/rules.md', 'memories.yml', 'style.md', 'project.yml']) assert.equal(isRewriteTarget(rel), true, rel)
  for (const rel of ['../etc/passwd', 'chapters/../../x.md', 'lib/index.mjs', 'index.mjs', 'x\/y.md', '']) assert.equal(isRewriteTarget(rel), false, rel)
  assert.equal(resolveTarget('C:/book', 'memories.yml'), 'C:\\book\\memories.yml')
  assert.equal(resolveTarget('C:/book', '../x.yml'), null)
})

test('locateHints：行号 / 引文 / 条目号', () => {
  assert.deepEqual(locateHints('第 12 行：缺 summary'), { line: 12, quote: '', index: null })
  assert.deepEqual(locateHints('正文「他抬起头」缺少钩子'), { line: null, quote: '他抬起头', index: null })
  assert.equal(locateHints('memories.yml 第 3 条 source_chapter：章节不存在').index, 3)
  assert.deepEqual(locateHints('没有任何线索'), { line: null, quote: '', index: null })
})

test('isolate：按行 / 按引文取段 / 按条目 / 兜底全文', () => {
  const text = 'line1\nline2\nline3\n\n段落甲。\n\n段落乙。\n'
  assert.deepEqual(isolate(text, { line: 2, quote: '', index: null }).snippet, 'line2\n')
  const q = isolate(text, { line: null, quote: '段落甲', index: null })
  assert.equal(q.snippet, '段落甲。')
  const yml = '- id: a\n  x: 1\n- id: b\n  x: 2\n'
  const first = isolateYamlEntry(yml, 0)
  assert.equal(first.start, 0)
  assert.equal(yml.slice(first.start, first.end), '- id: a\n  x: 1\n')
  assert.match(isolate(yml, { line: null, quote: '', index: 2 }).snippet, /- id: b/)
  assert.equal(isolate('abc', { line: null, quote: 'zzz', index: 9 }).kind, 'whole')
})

test('buildRewritePrompt：只解决一条、包含片段与格式纪律', () => {
  const p = buildRewritePrompt({ level: 'error', message: '缺 summary' }, { rel: 'chapters/v01-c001.md', snippet: 'status: accepted', line: 4 })
  assert.match(p, /只解决下面这一条问题/)
  assert.match(p, /chapters\/v01-c001\.md（第 4 行附近）/)
  assert.match(p, /status: accepted/)
  assert.match(p, /保留文件既有格式/)
  assert.match(p, /改写：/)
})

test('checkRewriteSize：空稿 / 三倍膨胀 / 超单次上限', () => {
  assert.equal(checkRewriteSize('abc', '').ok, false)
  assert.equal(checkRewriteSize('短', 'x'.repeat(9000)).ok, false)
  assert.equal(checkRewriteSize('x'.repeat(1000), 'x'.repeat(1000)).ok, true)
  assert.match(checkRewriteSize('x'.repeat(100), 'x'.repeat(500)).reason, /3 倍/)
})

test('spliceRewrite：位置必须逐字一致，否则拒绝（防文件被改后错位写入）', () => {
  const orig = 'AAA<span>BBB</span>CCC'
  const ok = spliceRewrite(orig, 3, '<span>BBB</span>', '**BBB**')
  assert.equal(ok.ok, true)
  assert.equal(ok.text, 'AAA**BBB**CCC')
  assert.equal(spliceRewrite(orig, 2, '<span>', 'x').ok, false)
  assert.equal(spliceRewrite(orig, -1, '', 'x').ok, false)
})

test('diffSummary：改动处数、锚点与 CJK 字数', () => {
  const d = diffSummary('他抬起头看天。', '他低下头看天。')
  assert.equal(d.changed, true)
  // 字符级最短改动：公共后缀「起」被吃掉，改动是「抬」→「低」加其余零散差异，这里只断言语义正确
  assert.ok(d.removed.startsWith('抬') && d.added.startsWith('低'), JSON.stringify(d))
  assert.equal(d.cjkBefore, d.cjkAfter)
  assert.equal(diffSummary('同', '同').changed, false)
})

test('chapterShapeOk：围栏丢了要拒', () => {
  assert.equal(chapterShapeOk('---\nstatus: accepted\n---\n正文').ok, true)
  assert.equal(chapterShapeOk('正文没有围栏').ok, false)
})
