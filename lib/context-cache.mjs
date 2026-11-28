/** 【OPTIMIZE】缓存 lib/context-cache.mjs —— 静态内容（预设 / 角色卡 / 设定 / 技能 / 面板）的多后端内容缓存
 *
 * 现场：一轮编排里，系统提示词、人物圣经、world/ 设定、SKILL.md、面板 HTML/CSS
 * 会被好几个帮手反复读取、反复拼进上下文。这些东西在一次会话里基本不变，
 * 每次都 readFileSync + 解析，纯属白干。
 *
 * 做法：一份「进程内 LRU 内存层」+ 一份「可替换的持久后端」。
 *   - 内存层：每个实例一个 Map（默认 200 条），命中零成本；
 *   - 持久后端：按优先级自动选——显式 backend → harness-cache（预留适配点，
 *     本机未安装）→ node:sqlite → JSON 文件 → 纯内存；
 *   - 每条都带绝对过期时间（expiresAt），由本模块统一判定，不依赖后端自身的 TTL；
 *   - fingerprintKey() 把「一组文件的 mtimeMs:size」压成 sha256 前 16 位当键，
 *     文件一改键就变，旧条目自然过期扫掉；cachedDoc() 是它的开箱即用版。
 *
 * 边界：
 *   - 任何后端故障（sqlite 报错、json 写失败、自定义 backend 抛错）都只算
 *     「本次未命中 / 未写入」，绝不向调用方抛错——缓存坏了顶多慢，不能挂；
 *   - 不打印任何日志，更不会把缓存值（提示词、设定正文）写进日志；
 *   - node:sqlite 只在运行时动态 import 并 try/catch，Node 18/20 下安静降级；
 *   - 自定义 / harness-cache 后端没有 namespace 概念：非 default 命名空间的键
 *     自动加「ns::」前缀，invalidateAll 只删本实例已知的键。
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 默认 TTL：1 小时。 */
export const DEFAULT_TTL_MS = 3600000

/** 持久后端最多留几条（JSON 文件 / 纯内存后端共用）。 */
const MAX_ENTRIES = 500
/** 持久后端总体积上限（按 JSON.stringify(value).length 估）。 */
const MAX_BYTES = 8 * 1024 * 1024
/** SQLite 清扫过期行的时间间隔。 */
const SWEEP_INTERVAL_MS = 60000
/** namespace 与 key 拼接用的分隔符（JSON 文件键名 = ns + SEP + key）。 */
const SEP = '\u0000'
const SQLITE_FILE = 'xiaoyu-context-cache.sqlite'
const JSON_FILE = 'xiaoyu-context-cache.json'

/** 后端 get 的两种非命中结果（冻结复用，避免每次分配）。 */
const R_MISS = Object.freeze({ status: 'miss' })
const R_STALE = Object.freeze({ status: 'stale' })

/** 各 sqlite 文件上一次清扫的时刻（跨实例共享，避免每个实例各扫一遍）。 */
const lastSweepAt = new Map()
/** 纯内存后端的进程内存储：ns + SEP + key → { value, createdAt, expiresAt }。 */
const memoryStore = new Map()

function nowMs() {
  return Date.now()
}

/** 把任意值序列化成 JSON 文本；不可序列化返回 null。 */
function safeJson(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

/** 规范化 ttl：正有限数才认，否则用兜底值。 */
function normTtl(ttlMs, fallback) {
  return typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : fallback
}

/** 键必须是「非空、不含分隔符」的字符串；否则返回 null。 */
function normKey(key) {
  if (typeof key !== 'string' || key === '') return null
  if (key.includes('\u0000')) return null
  return key
}

// ---------------------------------------------------------------------------
// 后端统一接口（内部用，每个实例一份，闭包各自的 namespace）：每个方法都不抛错
//   get(key)    → { status: 'hit', value, createdAt, expiresAt } | { status: 'stale' } | { status: 'miss' }
//   set(key, value, createdAt, expiresAt) → boolean（是否写入成功）
//   delete(key) → boolean（是否删掉了东西）
//   clear()     → number（删掉的条数，尽力统计）
//   close()     → 关闭本模块打开的资源
// ---------------------------------------------------------------------------

/**
 * 包装调用方给的 / harness-cache 给的外部对象（需同时有 get 与 set）。
 * 存进去的 value 是信封 { v, exp, at }：v = 真值，exp = 绝对过期时间戳，
 * at = 写入时间。这样不管对方是否真按 ttlMs 过期，本模块都能自己判定。
 */
function wrapExternal(rawObj, kind, namespace) {
  const prefix = namespace === 'default' ? '' : namespace + '::'
  const known = new Set()

  function isEnvelope(r) {
    return !!r && typeof r === 'object' && typeof r.exp === 'number' && Object.prototype.hasOwnProperty.call(r, 'v')
  }

  async function del(key) {
    try {
      if (typeof rawObj.delete === 'function') {
        const r = await rawObj.delete(prefix + key)
        return r === true || r === undefined
      }
      // 没有 delete：用「已过期的信封」覆盖，读到时按未命中处理
      if (typeof rawObj.set === 'function') {
        await rawObj.set(prefix + key, { v: null, exp: 0, at: nowMs() }, { ttlMs: 0 })
        return true
      }
    } catch {
      // 外部后端故障：当作没删掉
    }
    return false
  }

  return {
    kind,
    raw: rawObj,
    async get(key) {
      try {
        const r = await rawObj.get(prefix + key)
        if (r === undefined || r === null) return R_MISS
        if (isEnvelope(r)) {
          if (r.exp === 0) return R_MISS
          if (r.exp <= nowMs()) {
            await del(key)
            return R_STALE
          }
          known.add(key)
          return { status: 'hit', value: r.v, createdAt: typeof r.at === 'number' ? r.at : nowMs(), expiresAt: r.exp }
        }
        // 不是本模块写的信封（别处放进去的原值）：当作永不过期的值
        known.add(key)
        return { status: 'hit', value: r, createdAt: nowMs(), expiresAt: null }
      } catch {
        return R_MISS
      }
    },
    async set(key, value, createdAt, expiresAt) {
      try {
        const ttlMs = expiresAt === null ? undefined : Math.max(0, expiresAt - createdAt)
        await rawObj.set(prefix + key, { v: value, exp: expiresAt, at: createdAt }, { ttlMs })
        known.add(key)
        return true
      } catch {
        return false
      }
    },
    delete: del,
    async clear() {
      let n = 0
      for (const key of Array.from(known)) {
        if (await del(key)) n += 1
      }
      known.clear()
      return n
    },
    close() {},
  }
}

/** SQLite 建表语句。 */
const CREATE_SQL =
  'CREATE TABLE IF NOT EXISTS context_cache (' +
  'namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, ' +
  'created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ' +
  'hits INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, ' +
  'PRIMARY KEY (namespace, key))'

/**
 * 只做 import 探测，不落任何文件。
 * @returns {Promise<{ ok: boolean, reason: string }>}
 */
export async function probeSqlite() {
  try {
    const mod = await import('node:sqlite')
    if (mod && typeof mod.DatabaseSync === 'function') {
      return { ok: true, reason: 'node:sqlite 可用（已导出 DatabaseSync）' }
    }
    return { ok: false, reason: 'node:sqlite 已加载但未导出 DatabaseSync' }
  } catch (err) {
    const code = err && err.code ? err.code : err && err.name ? err.name : 'unknown'
    return { ok: false, reason: '当前 Node 无 node:sqlite（需 22.5+）：' + code }
  }
}

/**
 * 打开 <dir>/xiaoyu-context-cache.sqlite 并建表。
 * 打开或建表失败直接抛给 resolveBackend，由它决定降级到 JSON。
 */
async function openSqlite(dir, namespace, holdOpen = true) {
  const mod = await import('node:sqlite')
  if (!mod || typeof mod.DatabaseSync !== 'function') throw new Error('DatabaseSync missing')
  const file = path.join(dir, SQLITE_FILE)
  // 【OPTIMIZE】架构：holdOpen=false 时每次操作「打开 → 读写 → 关闭」，不在进程里长期
  // 持有文件句柄——Windows 上被占用的文件会让目录删不掉、备份/自更新报 EBUSY，宿主
  // 热重载后旧实例的句柄也无从释放。路由层用这一档。首次仍真打开一次验证可用性
  //（失败抛给 resolveBackend 降级 JSON）。
  const connect = () => { const d = new mod.DatabaseSync(file); d.exec(CREATE_SQL); return d }
  const probe = connect()
  probe.close()
  const db = holdOpen ? connect() : null

  // 惰性 prepare：语句只在第一次用到时创建；任何一步失败都走 fallback
  let stmtGet, stmtSet, stmtDel, stmtHit, stmtSweep, stmtClear
  function guard(fn, fallback) {
    try {
      if (db !== null) return fn(db)
      // 非持有模式：每次操作现开现关
      const d = connect()
      try { return fn(d) } finally { try { d.close() } catch { /* 已关闭 */ } }
    } catch {
      return fallback
    }
  }
  function sweep(conn) {
    const last = lastSweepAt.get(file) || 0
    const now = nowMs()
    if (now - last < SWEEP_INTERVAL_MS) return
    if (stmtSweep === undefined) stmtSweep = conn.prepare('DELETE FROM context_cache WHERE expires_at < ?')
    stmtSweep.run(now)
    lastSweepAt.set(file, now)
  }

  return {
    kind: 'sqlite',
    async get(key) {
      return guard((conn) => {
        if (stmtGet === undefined) {
          stmtGet = conn.prepare('SELECT value, created_at, expires_at FROM context_cache WHERE namespace = ? AND key = ?')
        }
        const row = stmtGet.get(namespace, key)
        if (!row) return R_MISS
        if (Number(row.expires_at) <= nowMs()) {
          if (stmtDel === undefined) stmtDel = conn.prepare('DELETE FROM context_cache WHERE namespace = ? AND key = ?')
          stmtDel.run(namespace, key)
          return R_STALE
        }
        const value = JSON.parse(row.value)
        if (stmtHit === undefined) stmtHit = conn.prepare('UPDATE context_cache SET hits = hits + 1 WHERE namespace = ? AND key = ?')
        stmtHit.run(namespace, key)
        return { status: 'hit', value, createdAt: Number(row.created_at), expiresAt: Number(row.expires_at) }
      }, R_MISS)
    },
    async set(key, value, createdAt, expiresAt) {
      return guard((conn) => {
        const text = safeJson(value)
        if (text === null) return false
        sweep(conn)
        if (stmtSet === undefined) {
          stmtSet = conn.prepare('INSERT OR REPLACE INTO context_cache (namespace, key, value, created_at, expires_at, hits, bytes) VALUES (?, ?, ?, ?, ?, 0, ?)')
        }
        stmtSet.run(namespace, key, text, createdAt, expiresAt, text.length)
        return true
      }, false)
    },
    async delete(key) {
      return guard((conn) => {
        if (stmtDel === undefined) stmtDel = conn.prepare('DELETE FROM context_cache WHERE namespace = ? AND key = ?')
        return Number(stmtDel.run(namespace, key).changes) > 0
      }, false)
    },
    async clear() {
      return guard((conn) => {
        if (stmtClear === undefined) stmtClear = conn.prepare('DELETE FROM context_cache WHERE namespace = ?')
        return Number(stmtClear.run(namespace).changes)
      }, 0)
    },
    close() {
      try {
        if (db !== null) db.close()
      } catch {
        // 已关闭或已损坏：忽略
      }
    },
  }
}

/** 纯内存后端：进程内 Map，同样守 500 条上限。 */
function createMemoryBackend(namespace) {
  const prefix = namespace + SEP
  function prune() {
    const now = nowMs()
    for (const [k, e] of memoryStore) {
      if (e.expiresAt <= now) memoryStore.delete(k)
    }
    while (memoryStore.size > MAX_ENTRIES) {
      memoryStore.delete(memoryStore.keys().next().value)
    }
  }
  return {
    kind: 'memory',
    async get(key) {
      const k = prefix + key
      const e = memoryStore.get(k)
      if (!e) return R_MISS
      if (e.expiresAt <= nowMs()) {
        memoryStore.delete(k)
        return R_STALE
      }
      return { status: 'hit', value: e.value, createdAt: e.createdAt, expiresAt: e.expiresAt }
    },
    async set(key, value, createdAt, expiresAt) {
      prune()
      memoryStore.set(prefix + key, { value, createdAt, expiresAt })
      return true
    },
    async delete(key) {
      return memoryStore.delete(prefix + key)
    },
    async clear() {
      let n = 0
      for (const k of Array.from(memoryStore.keys())) {
        if (k.startsWith(prefix)) {
          memoryStore.delete(k)
          n += 1
        }
      }
      return n
    },
    close() {},
  }
}

/** JSON 文件后端：<dir>/xiaoyu-context-cache.json，原子写，守条数 / 体积上限。 */
function createJsonBackend(dir, namespace) {
  const file = path.join(dir, JSON_FILE)
  let data = null
  let stamp = null
  let seq = 0

  /** 读盘；mtime:size 没变就用内存副本。读失败：内存副本照用，没有则当空文件起步。 */
  function load() {
    try {
      const st = statSync(file)
      const cur = st.mtimeMs + ':' + st.size
      if (data !== null && cur === stamp) return true
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      data = { version: 1, entries: parsed && typeof parsed.entries === 'object' && parsed.entries !== null ? parsed.entries : {} }
      stamp = cur
      return true
    } catch {
      if (data === null) data = { version: 1, entries: {} }
      return false
    }
  }

  /** 先写 .tmp 再 rename；失败自吞并清掉临时文件。 */
  function persist() {
    try {
      prune()
      const text = JSON.stringify(data)
      const tmp = file + '.' + process.pid + '.' + (seq += 1) + '.tmp'
      try {
        writeFileSync(tmp, text, 'utf8')
        renameSync(tmp, file)
      } catch (err) {
        try {
          unlinkSync(tmp)
        } catch {
          // 临时文件本来就没写出来
        }
        throw err
      }
      try {
        const st = statSync(file)
        stamp = st.mtimeMs + ':' + st.size
      } catch {
        stamp = null
      }
      return true
    } catch {
      return false
    }
  }

  /** 扫过期 + 按上限淘汰。 */
  function prune() {
    const now = nowMs()
    const entries = data.entries
    for (const k in entries) {
      const e = entries[k]
      if (!e || typeof e !== 'object' || !(e.expiresAt > now)) delete entries[k]
    }
    let bytes = 0
    let count = 0
    for (const k in entries) {
      bytes += entries[k].bytes || 0
      count += 1
    }
    while (count > MAX_ENTRIES || bytes > MAX_BYTES) {
      // 最久未命中（lastHitAt ?? createdAt 最小）→ 最早过期 → 最早写入
      let victim = null
      let best = null
      for (const k in entries) {
        const e = entries[k]
        const rank = [e.lastHitAt ?? e.createdAt, e.expiresAt, e.createdAt]
        if (
          best === null ||
          rank[0] < best[0] ||
          (rank[0] === best[0] && (rank[1] < best[1] || (rank[1] === best[1] && rank[2] < best[2])))
        ) {
          best = rank
          victim = k
        }
      }
      if (victim === null) break
      bytes -= entries[victim].bytes || 0
      delete entries[victim]
      count -= 1
    }
  }

  return {
    kind: 'json',
    async get(key) {
      if (data === null && !load()) return R_MISS
      if (!load() && data === null) return R_MISS
      const full = namespace + SEP + key
      const entry = data.entries[full]
      if (!entry) return R_MISS
      if (!(entry.expiresAt > nowMs())) {
        delete data.entries[full]
        persist()
        return R_STALE
      }
      entry.hits = (entry.hits || 0) + 1
      entry.lastHitAt = nowMs()
      return { status: 'hit', value: entry.value, createdAt: entry.createdAt, expiresAt: entry.expiresAt }
    },
    async set(key, value, createdAt, expiresAt) {
      load()
      const text = safeJson(value)
      if (text === null) return false
      data.entries[namespace + SEP + key] = { value, createdAt, expiresAt, hits: 0, bytes: text.length, lastHitAt: createdAt }
      return persist()
    },
    async delete(key) {
      load()
      const full = namespace + SEP + key
      if (!Object.prototype.hasOwnProperty.call(data.entries, full)) return false
      delete data.entries[full]
      persist()
      return true
    },
    async clear() {
      load()
      const prefix = namespace + SEP
      let n = 0
      for (const k of Object.keys(data.entries)) {
        if (k.startsWith(prefix)) {
          delete data.entries[k]
          n += 1
        }
      }
      if (n > 0) persist()
      return n
    },
    close() {},
  }
}

/**
 * 按优先级选后端：显式 backend → harness-cache → sqlite → json → memory。
 * 永不抛错；拿不到持久层就静默降级，原因写进 reason。
 * @param {{ namespace?: string, dir?: string, backend?: object, ctx?: object }} options
 * @returns {Promise<{ kind: string, backend: object, reason: string }>}
 *   backend 是本模块的统一接口对象（get/set/delete/clear/close + kind；自定义后端另带 raw）。
 */
export async function resolveBackend(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const namespace = typeof opts.namespace === 'string' && opts.namespace !== '' ? opts.namespace.replace(/\u0000/g, '') : 'default'
  const ns = namespace === '' ? 'default' : namespace
  const dir = typeof opts.dir === 'string' && opts.dir !== '' ? opts.dir : null
  const memory = (reason) => ({ kind: 'memory', backend: createMemoryBackend(ns), reason })

  // 1. 调用方显式传入
  if (opts.backend && typeof opts.backend.get === 'function' && typeof opts.backend.set === 'function') {
    return { kind: 'custom', backend: wrapExternal(opts.backend, 'custom', ns), reason: '使用调用方显式传入的 backend' }
  }
  // 2. harness-cache 适配点：两个名字各探测一次，取不到 / 抛错都算没有
  const ctx = opts.ctx
  if (ctx && typeof ctx === 'object' && typeof ctx.get === 'function') {
    for (const name of ['harnessCache', 'harness-cache']) {
      let obj
      try {
        obj = await ctx.get(name)
      } catch {
        obj = undefined
      }
      if (obj && typeof obj.get === 'function' && typeof obj.set === 'function') {
        return { kind: 'harness-cache', backend: wrapExternal(obj, 'harness-cache', ns), reason: '通过 ctx 取到 harness-cache（' + name + '）' }
      }
    }
  }
  // 3. SQLite
  if (dir !== null) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      return memory('dir 不可用（无法创建），使用进程内内存后端')
    }
    let sqliteReason = ''
    try {
      const backend = await openSqlite(dir, ns, options.holdOpen !== false)
      return { kind: 'sqlite', backend, reason: 'node:sqlite 可用，落盘到 ' + path.join(dir, SQLITE_FILE) }
    } catch (err) {
      const code = err && err.code ? err.code : err && err.message ? '打开失败' : '未知错误'
      sqliteReason = 'sqlite 不可用（' + code + '）'
    }
    // 4. JSON 文件
    return { kind: 'json', backend: createJsonBackend(dir, ns), reason: sqliteReason + '，使用 JSON 文件 ' + path.join(dir, JSON_FILE) }
  }
  return memory('未指定 dir，使用进程内内存后端')
}

/**
 * 建一个内容缓存实例。
 * @param {{ namespace?: string, dir?: string, ttlMs?: number, backend?: object, ctx?: object, maxMemoryEntries?: number }} options
 * @returns {Promise<object>} 缓存对象（get/set/wrap/invalidate/invalidateAll/stats/close/getSync）
 */
export async function createContextCache(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const namespace = typeof opts.namespace === 'string' && opts.namespace !== '' ? opts.namespace.replace(/\u0000/g, '') : 'default'
  const ns = namespace === '' ? 'default' : namespace
  const ttlMs = normTtl(opts.ttlMs, DEFAULT_TTL_MS)
  const maxMemoryEntries =
    typeof opts.maxMemoryEntries === 'number' && Number.isFinite(opts.maxMemoryEntries) && opts.maxMemoryEntries > 0
      ? Math.floor(opts.maxMemoryEntries)
      : 200

  let resolved
  try {
    resolved = await resolveBackend({ ...opts, namespace: ns })
  } catch {
    resolved = { kind: 'memory', backend: createMemoryBackend(ns), reason: '后端解析异常，降级进程内内存后端' }
  }
  const backend = resolved.backend
  const kind = resolved.kind

  /** 内存层：key → { value, createdAt, expiresAt }（Map 插入序即 LRU 序）。 */
  const memory = new Map()
  let hits = 0
  let misses = 0
  let closed = false

  function pruneMemory() {
    const now = nowMs()
    for (const [k, e] of memory) {
      if (e.expiresAt <= now) memory.delete(k)
    }
    while (memory.size > maxMemoryEntries) {
      memory.delete(memory.keys().next().value)
    }
  }

  function miss(stale, source) {
    misses += 1
    return { value: null, hit: false, stale, ageMs: null, source }
  }

  function hitFrom(entry, source) {
    hits += 1
    const ageMs = Math.max(0, nowMs() - entry.createdAt)
    return { value: entry.value, hit: true, stale: false, ageMs, source }
  }

  return {
    /** 本实例的命名空间与后端种类（只读 convenience）。 */
    namespace: ns,
    backend: kind,
    ttlMs,

    /**
     * 取值。先查内存层，未命中查后端并回填内存层。
     * @returns {Promise<{ value: any, hit: boolean, stale: boolean, ageMs: number|null, source: string }>}
     */
    async get(key) {
      const k = normKey(key)
      if (k === null || closed) return miss(false, kind)
      const now = nowMs()
      const m = memory.get(k)
      if (m) {
        if (m.expiresAt > now) {
          memory.delete(k)
          memory.set(k, m)
          return hitFrom(m, 'memory')
        }
        memory.delete(k)
      }
      let r
      try {
        r = await backend.get(k)
      } catch {
        r = R_MISS
      }
      if (r && r.status === 'hit') {
        memory.set(k, { value: r.value, createdAt: r.createdAt, expiresAt: r.expiresAt === null ? now + ttlMs : r.expiresAt })
        pruneMemory()
        return hitFrom(r, kind)
      }
      return miss(r && r.status === 'stale', kind)
    },

    /**
     * 存值：值必须 JSON 可序列化；同时写内存层与后端。
     * @returns {Promise<boolean>} true = 至少写进了内存层
     */
    async set(key, value, options = {}) {
      const k = normKey(key)
      if (k === null || closed) return false
      if (safeJson(value) === null) return false
      const now = nowMs()
      const entryTtl = normTtl(options && options.ttlMs, ttlMs)
      const createdAt = now
      const expiresAt = now + entryTtl
      memory.set(k, { value, createdAt, expiresAt })
      pruneMemory()
      try {
        await backend.set(k, value, createdAt, expiresAt)
      } catch {
        // 后端故障：内存层已写入，本次算「未写入持久层」
      }
      return true
    },

    /**
     * 有则直接返回，无则调 compute（同步或 async）并存入。
     * compute 抛错原样抛出且不写缓存。
     * @returns {Promise<{ value: any, hit: boolean }>}
     */
    async wrap(key, compute, options = {}) {
      if (typeof compute !== 'function') return { value: null, hit: false }
      const r = await this.get(key)
      if (r.hit) return { value: r.value, hit: true }
      const value = await compute()
      const ok = await this.set(key, value, options)
      return { value, hit: false, stored: ok }
    },

    /** 删单键（内存层 + 后端）。@returns {Promise<boolean>} 是否删掉了东西 */
    async invalidate(key) {
      const k = normKey(key)
      if (k === null) return false
      let removed = memory.delete(k)
      try {
        if (await backend.delete(k)) removed = true
      } catch {
        // 后端故障：忽略
      }
      return removed
    },

    /** 清本命名空间全部。@returns {Promise<number>} 删掉的条数（尽力统计） */
    async invalidateAll() {
      const n = memory.size
      memory.clear()
      let count = n
      try {
        const c = await backend.clear()
        if (typeof c === 'number') count = Math.max(n, c)
      } catch {
        // 后端故障：忽略
      }
      return count
    },

    /**
     * 统计。@returns {{ backend: string, namespace: string, entries: number, hits: number, misses: number, hitRate: number|null, ttlMs: number, reason: string, closed: boolean }}
     */
    stats() {
      const total = hits + misses
      return {
        backend: kind,
        namespace: ns,
        entries: memory.size,
        hits,
        misses,
        hitRate: total === 0 ? null : Math.round((hits / total) * 100) / 100,
        ttlMs,
        reason: resolved.reason,
        closed,
      }
    },

    /** 关闭本模块打开的资源；重复调用安全。 */
    close() {
      if (closed) return
      closed = true
      memory.clear()
      try {
        backend.close()
      } catch {
        // 忽略
      }
    },

    /**
     * 只查内存层（同步）。@returns {{ value: any, hit: boolean, source: string }}
     */
    getSync(key) {
      const k = normKey(key)
      if (k === null || closed) {
        misses += 1
        return { value: null, hit: false, source: 'memory' }
      }
      const m = memory.get(k)
      if (m && m.expiresAt > nowMs()) {
        hits += 1
        return { value: m.value, hit: true, source: 'memory' }
      }
      if (m) memory.delete(k)
      misses += 1
      return { value: null, hit: false, source: 'memory' }
    },
  }
}

/**
 * 给一组文件算「内容指纹键」：每项 statSync 取 mtimeMs:size，不存在记 missing，
 * 排序后拼接做 sha256，返回 prefix + ':' + 前 16 位；files 为空返回 prefix + ':empty'。
 * @param {string} prefix
 * @param {string[]} files
 * @returns {string}
 */
export function fingerprintKey(prefix, files) {
  const p = typeof prefix === 'string' ? prefix : ''
  const parts = []
  for (const abs of Array.isArray(files) ? files : []) {
    if (typeof abs !== 'string' || abs === '') continue
    try {
      const st = statSync(abs)
      parts.push(abs + ':' + st.mtimeMs + ':' + st.size)
    } catch {
      parts.push(abs + ':missing')
    }
  }
  if (parts.length === 0) return p + ':empty'
  parts.sort()
  const hash = createHash('sha256').update(parts.join('|'), 'utf8').digest('hex').slice(0, 16)
  return p + ':' + hash
}

/**
 * 便捷函数：读文本文件并缓存。键为 fingerprintKey('doc', [absPath])，
 * 文件一改键就变、旧条目自然失效。文件不存在（或读失败）返回 null。
 * @param {string} absPath
 * @param {object} cache createContextCache() 返回的缓存对象
 * @param {{ ttlMs?: number }} options
 * @returns {Promise<string|null>}
 */
export async function cachedDoc(absPath, cache, options = {}) {
  if (typeof absPath !== 'string' || absPath === '' || !cache || typeof cache.get !== 'function') return null
  const key = fingerprintKey('doc', [absPath])
  try {
    const r = await cache.get(key)
    if (r && r.hit && typeof r.value === 'string') return r.value
  } catch {
    // 读缓存失败：走磁盘
  }
  let text
  try {
    text = readFileSync(absPath, 'utf8')
  } catch {
    return null
  }
  try {
    const opts = options && typeof options === 'object' ? { ttlMs: options.ttlMs } : {}
    if (typeof cache.set === 'function') await cache.set(key, text, opts)
  } catch {
    // 写缓存失败：不影响返回
  }
  return text
}
