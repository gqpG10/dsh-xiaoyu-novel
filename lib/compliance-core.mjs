/**
 * compliance-core.mjs —— 3.24.0 合规体检（sumeru 三级敏感词范式，纯本地零依赖）。
 *
 * 三级词库（词库文件可放 novelDir/compliance.yml 自定义，缺省用内置最小集）：
 *   拒绝级 reject  ：平台硬禁词，命中即建议删改（发布必拦）
 *   风险级 risk    ：擦边词，需人工确认（发布前过目）
 *   提示级 notice  ：可能限流降权的常见雷词（提示即可）
 *
 * 逐章扫描：命中词 + 上下文（前后 12 字）+ 等级；报告 = problems[] 同构
 * audit.problems，门禁/体检页合流展示。内置词库刻意从最小集开始
 * （真实大词库体积大且需维护，先跑通管线，用户可用自定义文件扩充）。
 */

import os from 'node:os'
import path from 'node:path'
import { readTextCached, listDirCached } from './read-cache.mjs'

const BUILTIN = {
  reject: [
    // 政治类硬禁词（平台一律拦截）
    '习近平', '毛泽东', '六四', '天安门事件', '法轮功', '藏独', '疆独',
    // 3.59.x F7 扩充：违法犯罪教程与未成年人相关硬禁内容
    '制毒教程', '毒品制作方法', '炸药制作方法', '枪支改造教程', '儿童色情', '未成年色情', '嫖宿幼女',
  ],
  risk: [
    '自杀', '自残', '毒品', '海洛因', '赌博', '赌场', '色情', '性行为', '强暴', '枪支', '手雷', '恐怖袭击', '爆炸物',
    // 3.59.x F7 扩充：现实高危行为与社会敏感事件
    '自杀方法', '冰毒', '可卡因', '大麻', '吸毒', '赌债', '高利贷', '校园霸凌', '拐卖', '人口贩运', '虐童', '酷刑', '活摘',
  ],
  notice: [
    '鲜血淋漓', '脑浆', '开膛', '分尸', '内脏横飞', '捅死', '割喉', '虐杀',
    // 3.59.x F7 扩充：血腥重口描写（提示级，只提醒不拦）
    '开膛破肚', '断手断脚', '血肉横飞', '凌迟', '五马分尸', '焚尸', '生吞活剥',
  ],
}

const LEVELS = { reject: 'error', risk: 'warn', notice: 'info' }

/** 读自定义词库（yml 简易解析：reject:/risk:/notice: 三段列表），与内置合并。 */
function loadLexicon(novelDir) {
  // 3.59.x F7：两级自定义——全书通用的 <DSH home>/xiaoyu-compliance.yml 与每本书的
  // novel/compliance.yml 叠加在内置词库上；写 disable_builtin: true 可关掉内置词库。
  const custom = { reject: [], risk: [], notice: [] }
  let disableBuiltin = false
  for (const file of [globalLexiconFile(), path.join(path.resolve(novelDir), 'compliance.yml')]) {
    const raw = readTextCached(file)
    if (raw === null) continue
    parseLexiconInto(raw, custom)
    if (/^\s*disable_builtin\s*:\s*true\s*$/m.test(raw)) disableBuiltin = true
  }
  if (!custom.used) return { ...BUILTIN, custom: false, disableBuiltin }
  return {
    reject: Array.from(new Set((disableBuiltin ? [] : BUILTIN.reject).concat(custom.reject))),
    risk: Array.from(new Set((disableBuiltin ? [] : BUILTIN.risk).concat(custom.risk))),
    notice: Array.from(new Set((disableBuiltin ? [] : BUILTIN.notice).concat(custom.notice))),
    custom: true,
    disableBuiltin,
  }
}

/** 全局词库文件：<DSH home>/xiaoyu-compliance.yml（DSH_HOME 未设则 ~/.dsh）。 */
export function globalLexiconFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'xiaoyu-compliance.yml')
}

/** 解析一份词库文本（reject:/risk:/notice: 三段列表）进 custom；有任一条记 custom.used。 */
function parseLexiconInto(raw, custom) {
  let cur = null
  for (const line of String(raw).split(/\r?\n/)) {
    const sec = /^\s*(reject|risk|notice)\s*:\s*$/.exec(line)
    if (sec !== null) { cur = sec[1]; continue }
    const item = /^\s+-\s*(.+)$/.exec(line)
    if (item !== null && cur !== null) { custom[cur].push(item[1].trim().replace(/^["']|["']$/g, '')); custom.used = true }
  }
}

/** 扫一章：返回命中列表（词/等级/上下文）。 */
export function scanChapterText(text, lexicon) {
  const hits = []
  const body = String(text ?? '')
  for (const level of ['reject', 'risk', 'notice']) {
    for (const word of lexicon[level] || []) {
      if (!word) continue
      let from = 0
      for (let guard = 0; guard < 20; guard++) {
        const at = body.indexOf(word, from)
        if (at === -1) break
        hits.push({
          level: LEVELS[level],
          word,
          context: body.slice(Math.max(0, at - 12), Math.min(body.length, at + word.length + 12)),
        })
        from = at + word.length
        if (hits.length > 200) break
      }
    }
  }
  return hits
}

/**
 * 【OPTIMIZE】合规：只扫一章（定稿门禁用）。返回 { ok, file, hits, reject, risk, notice }
 * ——reject 为硬禁词命中数（error 级），>0 时章节不得置 accepted。
 */
export function complianceScanChapter(novelDir, file) {
  const lexicon = loadLexicon(novelDir)
  const name = path.basename(String(file ?? ''))
  const raw = readTextCached(path.join(path.resolve(novelDir), 'chapters', name))
  if (raw === null) return { ok: false, file: name, hits: [], reject: 0, risk: 0, notice: 0 }
  const hits = scanChapterText(raw, lexicon)
  const count = (level) => hits.filter((h) => h.level === level).length
  return { ok: true, file: name, hits: hits.slice(0, 20), reject: count('error'), risk: count('warn'), notice: count('info') }
}

/** 全书合规体检。 */
export function complianceScan(novelDir) {
  const lexicon = loadLexicon(novelDir)
  const dir = path.join(path.resolve(novelDir), 'chapters')
  const files = (listDirCached(dir) || []).filter((f) => /\.md$/.test(f)).sort()
  const chapters = []
  let total = 0
  for (const f of files) {
    const raw = readTextCached(path.join(dir, f))
    if (raw === null) continue
    const hits = scanChapterText(raw, lexicon)
    if (hits.length) {
      total += hits.length
      chapters.push({ file: f, hits: hits.slice(0, 20), hitCount: hits.length })
    }
  }
  return {
    ok: true,
    lexicon: { custom: lexicon.custom, reject: lexicon.reject.length, risk: lexicon.risk.length, notice: lexicon.notice.length },
    totals: { chapters: files.length, flagged: chapters.length, hits: total },
    chapters,
  }
}
