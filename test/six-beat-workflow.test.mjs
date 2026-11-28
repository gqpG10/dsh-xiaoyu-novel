import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const v1 = readFileSync(path.join(root, 'presets/xiaoyu-novel/agent.cordis.yml'), 'utf8')
const v2 = readFileSync(path.join(root, 'presets/xiaoyu-novel/agent.cordis.v2.yml'), 'utf8')

// OPTIMIZE: keep six-beat authoring instructions present in both host preset shapes.
test('outline role writes six beats to the existing blueprint gate in both compositions', () => {
  for (const [name, source] of [['v1', v1], ['v2', v2]]) {
    assert.match(source, /beat_mode: six/, name + ' must explicitly enable the existing six-beat gate')
    assert.match(source, /blueprints\//, name + ' must target the existing blueprint files')
    for (const field of ['beat_open', 'conflict', 'beat_progress', 'beat_payoff', 'beat_setup', 'hook']) {
      assert.ok(source.includes(field), name + ' must name ' + field)
    }
    assert.match(source, /六节拍/, name + ' must describe the six-beat contract')
  }
})
