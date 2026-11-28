import test from 'node:test'
import assert from 'node:assert/strict'
import { JobCancelledError, createJobStore, jobProgress, runSegmented } from '../lib/job-core.mjs'

test('任务仓：状态机每个合法/非法迁移', () => {
  const store = createJobStore({ now: () => 1 })
  const j = store.create({ kind: 'replace', label: '全书替换', total: 5 })
  assert.match(j.id, /^job-[0-9a-f]{10}$/)
  assert.equal(j.status, 'running')
  assert.equal(store.pause(j.id), true)
  assert.equal(store.pause(j.id), false, 'paused 不能再 pause')
  assert.equal(store.resume(j.id), true)
  assert.equal(store.resume(j.id), false)
  assert.equal(store.setProgress(j.id, { done: 3, total: 5, message: 'x'.repeat(500) }).valueOf(), true)
  assert.equal(store.get(j.id).message.length, 200)
  assert.equal(store.finish(j.id, { a: 1 }), true)
  assert.equal(store.get(j.id).status, 'done')
  assert.equal(store.finish(j.id, {}), false, '已结束不能改')
  assert.equal(store.cancel('nope'), false)
  assert.equal(store.get('nope'), null)
  const k = store.create({})
  assert.equal(store.cancel(k.id), true)
  assert.equal(store.get(k.id).status, 'cancelled')
  assert.equal(store.get(k.id).finishedAt, 1)
  assert.equal(store.fail(k.id, new Error('late')), false)
  assert.equal(store.list().length, 2)
  assert.equal(store.setProgress('nope', {}), false)
  assert.equal(jobProgress(store.get(k.id)).percent, 0)
  assert.equal(jobProgress({ done: 5, total: 10 }).percent, 50)
})

test('shouldYield：running 立即继续；paused 挂起直到 resume；cancel 后 reject', async () => {
  const store = createJobStore()
  const j = store.create({ total: 3 })
  assert.equal(await store.shouldYield(j.id), 'continue')
  store.pause(j.id)
  let settled = null
  const p = store.shouldYield(j.id).then((v) => { settled = v }, (e) => { settled = e })
  await new Promise((r) => setImmediate(r))
  assert.equal(settled, null, '暂停时应挂起')
  store.resume(j.id)
  await p
  assert.equal(settled, 'resumed')
  store.pause(j.id)
  const q = store.shouldYield(j.id)
  store.cancel(j.id)
  await assert.rejects(q, JobCancelledError)
  await assert.rejects(store.shouldYield(j.id), JobCancelledError)
  await assert.rejects(store.shouldYield('nope'), JobCancelledError)
})

test('上限淘汰与过期回收', () => {
  let t = 10
  const store = createJobStore({ maxJobs: 2, ttlMs: 50, now: () => t })
  const a = store.create({ label: 'a' })
  store.finish(a.id, null)
  t = 20
  const b = store.create({ label: 'b' })
  const c = store.create({ label: 'c' })
  assert.equal(store.list().length, 2, '超上限时只淘汰已结束的（a 被淘汰，b/c 是 running）')
  assert.equal(store.get(a.id), null)
  store.finish(b.id, null)
  store.finish(c.id, null)
  t = 20 + 60
  assert.equal(store.expiredSweep(), 2, '过期的已结束任务被回收')
  assert.equal(store.list().length, 0)
})

test('runSegmented：进度更新、单项失败不中断、取消、空列表', async () => {
  const store = createJobStore()
  const j = store.create({ total: 6 })
  const seen = []
  let ticks = 0
  const setImmediate0 = globalThis.setImmediate
  globalThis.setImmediate = (fn) => { ticks += 1; return setImmediate0(fn) }
  const out = await runSegmented([1, 2, 3, 4, 5, 6], {
    store, job: j, segmentSize: 2,
    onItem: async (x, i) => { if (x === 3) throw new Error('坏章'); return x * 10 },
    onSegment: (p) => seen.push(p.done),
  })
  globalThis.setImmediate = setImmediate0
  assert.equal(out.succeeded, 5)
  assert.equal(out.failed, 1)
  assert.equal(out.results[2].ok, false)
  assert.equal(store.get(j.id).status, 'done')
  assert.deepEqual(seen, [2, 4, 6])
  assert.equal(ticks, 2, '段间让出事件循环（最后一段不 yield）')
  try {
    store.cancel(j.id)
    assert.equal(store.get(j.id).status, 'done', '已完成任务不能取消')
  } finally { /* noop */ }
  const j2 = store.create({ total: 4 })
  const r2 = await runSegmented([1, 2, 3, 4], { store, job: j2, segmentSize: 1, yieldToEventLoop: false, onItem: async () => { store.cancel(j2.id) } })
  assert.equal(r2.cancelled, true)
  assert.equal(store.get(j2.id).status, 'cancelled')
  const j3 = store.create({ total: 3 })
  const r3 = await runSegmented([1, 2, 3], { store, job: j3, segmentSize: 1, yieldToEventLoop: false, onItem: async (x) => { throw new Error('全坏') } })
  assert.equal(r3.aborted, true)
  assert.equal(store.get(j3.id).status, 'failed')
  const j4 = store.create({ total: 0 })
  const r4 = await runSegmented([], { store, job: j4, onItem: async () => 1 })
  assert.deepEqual(r4, { total: 0, succeeded: 0, failed: 0, results: [] })
})
