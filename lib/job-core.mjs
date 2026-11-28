/**
 * 【OPTIMIZE】功能 lib/job-core.mjs —— 长任务的进度、分段、暂停/恢复/取消。
 *
 * 现场：全书替换、批量重建索引、清账这类任务要逐章处理几十上百个文件，原先在
 * 一个请求里同步跑完：面板转圈看不到进度，中途想停停不下来，事件循环被占住
 * 时其他请求也跟着卡。
 *
 * 做法：任务登记成 job（running / paused / done / failed / cancelled），逐段处理：
 *   - 每段处理完更新进度（done/total/message）并让出事件循环（setImmediate）；
 *   - 段间调用 store.shouldYield(id)：任务被暂停就挂起，恢复后继续，取消则抛
 *     JobCancelledError 中止；
 *   - 单项失败不拖垮整体（记入 results），失败过多才中止。
 * 边界：纯内存、不落盘（进程重启任务即丢，调用方要持久化自己做）；已结束任务
 * 按 ttlMs 过期回收，上限 maxJobs；running/paused 的任务不淘汰。
 */

export const JOB_STATUSES = ['running', 'paused', 'done', 'failed', 'cancelled']

export class JobCancelledError extends Error {
  constructor(message = '任务已取消') {
    super(message)
    this.name = 'JobCancelledError'
    this.code = 'JOB_CANCELLED'
  }
}

/** 创建任务仓。 */
export function createJobStore(options = {}) {
  const maxJobs = Math.max(1, Number(options.maxJobs) || 50)
  const ttlMs = Number(options.ttlMs) || 3600000
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const jobs = new Map()

  const newId = () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const id = 'job-' + Math.random().toString(16).slice(2, 12).padEnd(10, '0')
      if (!jobs.has(id)) return id
    }
    return 'job-' + now() + '-' + Math.floor(Math.random() * 1e6)
  }
  const copy = (j) => { const { _waiters, ...rest } = j; return { ...rest } }
  const terminal = (status) => status === 'done' || status === 'failed' || status === 'cancelled'

  function expiredSweep() {
    let swept = 0
    for (const [id, j] of jobs) {
      if (terminal(j.status) && j.finishedAt !== null && now() - j.finishedAt > ttlMs) { jobs.delete(id); swept += 1 }
    }
    return swept
  }

  function create(meta = {}) {
    expiredSweep()
    while (jobs.size >= maxJobs) {
      let victim = null
      for (const [id, j] of jobs) if (terminal(j.status) && (victim === null || j.finishedAt < jobs.get(victim).finishedAt)) victim = id
      if (victim === null) break
      jobs.delete(victim)
    }
    const at = now()
    const job = { id: newId(), kind: String(meta.kind ?? 'task'), label: String(meta.label ?? ''), status: 'running', done: 0, total: Math.max(0, Number(meta.total) || 0), message: '', result: null, error: null, createdAt: at, updatedAt: at, startedAt: at, finishedAt: null, _waiters: new Set() }
    jobs.set(job.id, job)
    return copy(job)
  }
  const find = (id) => (typeof id === 'string' ? jobs.get(id) : undefined)
  function notify(j, rejected) {
    for (const w of j._waiters) { if (rejected) w.reject(new JobCancelledError()); else w.resolve('resumed') }
    j._waiters.clear()
  }

  return {
    create,
    get(id) { const j = find(id); return j === undefined ? null : copy(j) },
    list({ limit = 20 } = {}) {
      return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.max(0, limit | 0)).map(copy)
    },
    setProgress(id, { done, total, message } = {}) {
      const j = find(id)
      if (j === undefined) return false
      if (Number.isInteger(done) && done >= 0) j.done = done
      if (Number.isInteger(total) && total >= 0) j.total = total
      if (typeof message === 'string') j.message = message.slice(0, 200)
      j.updatedAt = now()
      return true
    },
    pause(id) { const j = find(id); if (j === undefined || j.status !== 'running') return false; j.status = 'paused'; j.updatedAt = now(); return true },
    resume(id) { const j = find(id); if (j === undefined || j.status !== 'paused') return false; j.status = 'running'; j.updatedAt = now(); notify(j, false); return true },
    cancel(id) {
      const j = find(id)
      if (j === undefined || (j.status !== 'running' && j.status !== 'paused')) return false
      j.status = 'cancelled'; j.finishedAt = now(); j.updatedAt = j.finishedAt
      notify(j, true)
      return true
    },
    finish(id, result) { const j = find(id); if (j === undefined || terminal(j.status)) return false; j.status = 'done'; j.result = result ?? null; j.finishedAt = now(); j.updatedAt = j.finishedAt; return true },
    fail(id, err) { const j = find(id); if (j === undefined || terminal(j.status)) return false; j.status = 'failed'; j.error = String(err?.message ?? err).slice(0, 300); j.finishedAt = now(); j.updatedAt = j.finishedAt; notify(j, true); return true },
    expiredSweep,
    async shouldYield(id) {
      const j = find(id)
      if (j === undefined || terminal(j.status)) throw new JobCancelledError()
      if (j.status === 'paused') return await new Promise((resolve, reject) => { j._waiters.add({ resolve, reject }) })
      return 'continue'
    },
  }
}

/** 进度百分比（0..100 整数）。 */
export function jobProgress(job) {
  const total = Number(job?.total) || 0
  const done = Math.max(0, Number(job?.done) || 0)
  return { percent: total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0, done, total }
}

/**
 * 分段跑长任务：每处理 segmentSize 项更新进度、让出事件循环、响应暂停/取消。
 * 单项失败只记录不中断；失败过多（>3 或 >一半，取较小者且至少 1）才中止。
 */
export async function runSegmented(items, options = {}) {
  const { store, job, onItem, segmentSize = 8, yieldToEventLoop = true, onSegment } = options
  const list = Array.isArray(items) ? items : []
  const total = list.length
  if (total === 0) {
    const empty = { total: 0, succeeded: 0, failed: 0, results: [] }
    store.finish(job.id, empty)
    return empty
  }
  const seg = Math.max(1, Number(segmentSize) || 1)
  const limit = Math.max(1, Math.min(3, Math.floor(total / 2)))
  const results = []
  let succeeded = 0
  let failed = 0
  let done = 0
  for (const item of list) {
    const index = done
    try {
      const value = await onItem(item, index)
      results.push({ index, ok: true, value })
      succeeded += 1
    } catch (err) {
      if (err instanceof JobCancelledError) throw err
      results.push({ index, ok: false, error: String(err?.message ?? err) })
      failed += 1
    }
    done += 1
    if (done % seg === 0 || done === total) {
      store.setProgress(job.id, { done, total, message: '已处理 ' + done + '/' + total })
      if (typeof onSegment === 'function') { try { onSegment({ done, total }) } catch { /* 进度回调失败不影响任务 */ } }
      if (failed > limit) break
      if (done === total) break
      try { await store.shouldYield(job.id) } catch (err) {
        if (job.status !== 'cancelled' && store.get(job.id)?.status !== 'cancelled') store.cancel(job.id)
        return { cancelled: true, done, total }
      }
      if (yieldToEventLoop) await new Promise((resolve) => setImmediate(resolve))
    }
  }
  if (failed > limit) {
    const msg = '失败过多：' + failed + '/' + total
    store.fail(job.id, msg)
    return { total, succeeded, failed, results, aborted: true, error: msg }
  }
  const result = { total, succeeded, failed, results }
  store.finish(job.id, result)
  return result
}
