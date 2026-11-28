import test from 'node:test'
import assert from 'node:assert/strict'
import { createPerfMonitor, percentile } from '../lib/perf-monitor.mjs'

test('percentile：线性插值、空数组、边界', () => {
  assert.equal(percentile([], 50), 0)
  assert.equal(percentile([10], 50), 10)
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5)
  assert.equal(percentile([1, 2, 3, 4], 100), 4)
  assert.equal(percentile([1, 2, 3, 4], 0), 1)
  assert.equal(percentile(['a', null], 50), 0)
})

test('监控：成功/失败计数、成功率、分位数、慢表、错误表、报告字段', () => {
  let t = 0
  const clock = () => t
  const stamps = [1000, 2000, 3000, 4000, 5000]
  let k = 0
  const now = () => stamps[k++] ?? 9999
  const m = createPerfMonitor({ now, clock, slowMs: 100, maxSlow: 2, maxErrors: 2, maxRoutes: 3 })
  const h1 = m.begin('GET /a')
  t = 10
  m.end(h1, 200, { bytesOut: 100, cacheHit: true })
  const h2 = m.begin('GET /b')
  t = 500
  m.end(h2, 200)
  const h3 = m.begin('GET /c')
  m.fail(h3, new Error('x'))
  const h4 = m.begin('GET /a')
  m.end(h4, 500)
  const snap = m.snapshot()
  assert.equal(snap.calls, 4)
  assert.equal(snap.ok, 2)
  assert.equal(snap.failed, 2)
  assert.equal(snap.generatedAt === undefined, true)
  const r = m.report()
  assert.equal(r.tokens.applicable, false)
  assert.match(r.tokens.reason, /不直接调用模型/)
  const a = r.routes.find((x) => x.route === 'GET /a')
  assert.equal(a.calls, 2)
  assert.equal(a.successRate, 0.5)
  assert.equal(a.bytesOut, 100)
  assert.equal(a.cacheHits, 1)
  assert.equal(a.p95Ms, 9.5)
  assert.equal(a.maxMs, 10)
  assert.equal(r.routes.length, 3)
  assert.equal(r.memory.routes, 3)
  assert.deepEqual(Object.keys(r.process).sort(), ['external', 'heapTotal', 'heapUsed', 'rss'])
  const slow = r.slow.map((s) => s.route)
  assert.deepEqual(slow, ['GET /b'])
  assert.equal(r.errors.length, 1)
  assert.equal(r.errors[0].message, 'x')
  // maxRoutes=2 → 淘汰最少调用的
  const h5 = m.begin('GET /d')
  m.end(h5, 200)
  assert.equal(m.report().memory.routes, 3)
  assert.equal(m.report().routes.some((x) => x.route === 'GET /b'), false)
  assert.equal(m.end(null, 200).ms, 0)
  m.recordTokens('x', { input: 10, output: 5 })
  assert.equal(m.report().tokens.applicable, true)
  assert.equal(m.report().tokens.calls, 1)
  // 重置
  m.record('r', 5, true)
  m.record('r', 5, false)
  m.calls
  m.reset()
  assert.equal(m.snapshot().calls, 0)
  m.reset()
  const fresh = createPerfMonitor({ now: () => 0, clock: () => 0 })
  assert.equal(fresh.snapshot().successRate, null)
  assert.deepEqual(fresh.report().slow, [])
})
