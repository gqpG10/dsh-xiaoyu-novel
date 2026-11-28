/**
 * sixbeat-check.mjs —— 六节拍完整性体检（check 的代码检查点）。
 *
 * 背景：project.yml 写 beat_mode: six 后，六节拍只存在于面板的 six-beats / blueprint
 * 路由；CLI 与面板的 check 都不看它，章纲缺拍要等面板点开才发现。本模块把它并入
 * check：未定稿（非 accepted）的章必须有蓝图，且六个节拍字段齐全。
 * 只读、绝不抛错；未开启 six 模式时不报任何问题。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { checkSixBeats, readBlueprint } from './chapter-blueprint.mjs'
import { collectChapters } from './novel-parse.mjs'

export function beatModeOf(novelDir) {
  try {
    const m = /^\s*beat_mode\s*:\s*["']?([A-Za-z_-]+)["']?\s*(?:#.*)?$/m.exec(readFileSyncSafe(path.join(path.resolve(novelDir), 'project.yml')))
    return m === null ? '' : m[1].toLowerCase()
  } catch { return '' }
}
function readFileSyncSafe(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

/** 未定稿章节的六节拍问题清单：[{ level:'error', file, message }]。 */
export function sixBeatProblems(novelDir) {
  const out = []
  if (beatModeOf(novelDir) !== 'six') return out
  const chapters = collectChapters(path.resolve(String(novelDir ?? '')))
  if (chapters === null || !Array.isArray(chapters)) return out
  for (const c of chapters) {
    if (c.status === 'accepted') continue
    const bp = readBlueprint(novelDir, c.stem)
    if (bp === null) {
      out.push({ level: 'error', file: 'blueprints/' + c.stem + '.yml', message: 'beat_mode: six 下第 ' + c.stem + ' 章还没有六节拍章纲（blueprints/' + c.stem + '.yml）——先委派大纲师出章纲再写正文' })
      continue
    }
    const chk = checkSixBeats(bp, 'six')
    if (!chk.pass) out.push({ level: 'error', file: 'blueprints/' + c.stem + '.yml', message: '第 ' + c.stem + ' 章' + chk.message + '（六节拍章纲不齐，不得进入写作）' })
  }
  return out
}
