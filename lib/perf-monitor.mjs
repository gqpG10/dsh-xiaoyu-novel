/**
 * 【OPTIMIZE】架构 lib/perf-monitor.mjs —— 插件运行状态监控。
 *
 * 做法：路由层每个请求 begin → end/fail，按「方法 + 路由」累计调用数、成败、耗时
 * 样本（环形数组，有界）、输出字节与缓存命中；report() 出一份性能报告（总体
 * 分位数、路由排行、最近慢请求、最近错误、进程内存），给面板「性能报告」与排查
 * 用——哪个路由慢、哪个路由常失败一眼可见。
 * 边界：
 *   - 内存有界：每路由最多 maxSamples 个耗时样本、全局一个环形样本、慢表与错误表
 *     都是定长环形；路由数超过 maxRoutes 淘汰最少调用的；
 *   - token：本插件不直接调用模型（创作由 DSH agent 完成），所以默认 applicable:
 *     false 并写明原因；预留 recordTokens 供宿主暴露用量后接入；
 *   - 纯逻辑、零 IO、绝不抛错（clock 异常按 0ms 记）。
 */

/** 分位数（线性插值，p ∈ 0..100）；空数组或全非数值返回 0。 */
export function percentile(values, p) {
  const nums = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (nums.length === 0) return 0
  const rank = (Math.min(100, Math.max(0, Number(p) || 0)) / 100) * (nums.length - 1)
  const lo = Math.floor(rank)
  const hi = Math.ceil(rank)
  const r1 = (n) => Math.round(n * 10) / 10
  return lo === hi ? r1(nums[lo]) : r1(nums[lo] + (nums[hi] - nums[lo]) * (rank - lo))
}

/** 定长环形缓冲。 */
function ring(capacity) {
  const size = Math.max(1, capacity | 0)
  const buf = new Array(size)
  let index = 0
  let count = 0
  return {
    push(value) { buf[index] = value; index = (index + 1) % size; count = Math.min(count + 1, size) },
    values() { if (count < size) return buf.slice(0, count); return buf.slice(index).concat(buf.slice(0, index)) },
    get length() { return count },
    clear() { buf.length = 0; index = 0; count = 0 },
  }
}

const TOKENS_INACTIVE = { applicable: false, reason: '本插件不直接调用模型，token 由 DSH agent 侧消耗', input: 0, output: 0, calls: 0 }

/**
 * 创建监控器。
 * @param {{ maxRoutes?: number, maxSamples?: number, slowMs?: number, maxSlow?: number, maxErrors?: number, now?: Function, clock?: Function }} options
 */
export function createPerfMonitor(options = {}) {
  const maxRoutes = Math.max(1, Number(options.maxRoutes) || 300)
  const maxSamples = Math.max(1, Number(options.maxSamples) || 300)
  const slowMs = Number(options.slowMs) || 1000
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const clock = typeof options.clock === 'function' ? options.clock : () => performance.now()
  const startedAt = now()
  const routes = new Map()
  const globalMs = ring(maxSamples)
  const slow = ring(Math.max(1, Number(options.maxSlow) || 50))
  const errors = ring(Math.max(1, Number(options.maxErrors) || 50))
  const totals = { calls: 0, ok: 0, failed: 0, bytesOut: 0, cacheHits: 0, ms: 0 }
  const tokens = { ...TOKENS_INACTIVE }

  const rate = (ok, calls) => (calls > 0 ? Math.round((ok / calls) * 100) / 100 : null)
  const r1 = (n) => Math.round(n * 10) / 10

  function entryOf(route) {
    let e = routes.get(route)
    if (e === undefined) {
      if (routes.size >= maxRoutes) {
        let victim = null
        for (const [name, cur] of routes) if (victim === null || cur.calls < routes.get(victim).calls) victim = name
        if (victim !== null) routes.delete(victim)
      }
      e = { calls: 0, ok: 0, failed: 0, ms: ring(maxSamples), bytesOut: 0, cacheHits: 0, lastAt: null }
      routes.set(route, e)
    }
    return e
  }

  /** 直接记录一次调用（给非 HTTP 的「工具」路径用）。 */
  function record(route, ms, ok, extra = {}) {
    const name = String(route ?? '')
    const msNum = Number.isFinite(ms) ? Math.max(0, ms) : 0
    const e = entryOf(name)
    e.calls += 1
    totals.calls += 1
    if (ok) { e.ok += 1; totals.ok += 1 } else { e.failed += 1; totals.failed += 1 }
    e.ms.push(msNum)
    globalMs.push(msNum)
    totals.ms += msNum
    e.lastAt = now()
    const bytes = Number(extra.bytesOut)
    if (Number.isFinite(bytes) && bytes > 0) { e.bytesOut += bytes; totals.bytesOut += bytes }
    if (extra.cacheHit === true) { e.cacheHits += 1; totals.cacheHits += 1 }
    if (msNum >= slowMs) slow.push({ route: name, ms: r1(msNum), at: e.lastAt, status: extra.status ?? null })
    return { ms: r1(msNum) }
  }

  return {
    begin(route) {
      let t0 = 0
      try { t0 = clock() } catch { t0 = 0 }
      return { route: String(route ?? ''), startedAt: now(), t0 }
    },
    end(handle, status, extra = {}) {
      if (handle === null || typeof handle !== 'object') return { ms: 0 }
      let ms = 0
      try { ms = clock() - handle.t0 } catch { ms = 0 }
      const code = Number.isInteger(status) ? status : 500
      return record(handle.route, ms, code >= 200 && code < 400, { ...extra, status: code })
    },
    fail(handle, err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500
      const out = this.end(handle, code)
      errors.push({ route: String(handle?.route ?? ''), status: code, message: String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 200), at: now() })
      return out
    },
    /** 只把错误记进错误表（响应已由 res 的 finish 事件计时，避免重复计数）。 */
    noteError(route, status, err) {
      errors.push({ route: String(route ?? ''), status: Number.isInteger(status) ? status : 500, message: String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 200), at: now() })
    },
    record,
    recordTokens(route, { input = 0, output = 0 } = {}) {
      tokens.applicable = true
      delete tokens.reason
      tokens.input += Number(input) || 0
      tokens.output += Number(output) || 0
      tokens.calls += 1
    },
    snapshot() {
      return { calls: totals.calls, ok: totals.ok, failed: totals.failed, successRate: rate(totals.ok, totals.calls), avgMs: totals.calls > 0 ? r1(totals.ms / totals.calls) : null, slowCount: slow.length, errorCount: errors.length }
    },
    report() {
      const sample = globalMs.values()
      let mem = { rss: null, heapUsed: null, heapTotal: null, external: null }
      try { mem = process.memoryUsage() } catch { /* 取不到按 null */ }
      const list = [...routes.entries()].map(([route, e]) => {
        const s = e.ms.values()
        return {
          route, calls: e.calls, ok: e.ok, failed: e.failed, successRate: rate(e.ok, e.calls),
          avgMs: s.length > 0 ? r1(s.reduce((a, b) => a + b, 0) / s.length) : 0,
          p50Ms: percentile(s, 50), p95Ms: percentile(s, 95), maxMs: s.length > 0 ? r1(Math.max(...s)) : 0,
          bytesOut: e.bytesOut, cacheHits: e.cacheHits, lastAt: e.lastAt,
        }
      }).sort((a, b) => b.calls - a.calls).slice(0, 100)
      return {
        generatedAt: now(),
        uptimeMs: now() - startedAt,
        totals: { calls: totals.calls, ok: totals.ok, failed: totals.failed, successRate: rate(totals.ok, totals.calls), avgMs: totals.calls > 0 ? r1(totals.ms / totals.calls) : 0, p50Ms: percentile(sample, 50), p95Ms: percentile(sample, 95), maxMs: sample.length > 0 ? r1(Math.max(...sample)) : 0, bytesOut: totals.bytesOut, cacheHits: totals.cacheHits },
        routes: list,
        slow: slow.values().sort((a, b) => b.ms - a.ms).slice(0, 10),
        errors: errors.values().slice(-20),
        tokens: { ...tokens },
        process: { rss: mem.rss ?? null, heapUsed: mem.heapUsed ?? null, heapTotal: mem.heapTotal ?? null, external: mem.external ?? null },
        memory: { routes: routes.size, samples: sample.length },
      }
    },
    reset() {
      routes.clear()
      globalMs.clear()
      slow.clear()
      errors.clear()
      totals.calls = totals.ok = totals.failed = totals.bytesOut = totals.cacheHits = totals.ms = 0
    },
  }
}
