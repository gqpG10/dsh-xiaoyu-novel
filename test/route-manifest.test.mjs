import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROUTE_MANIFEST, findRouteEntry } from '../lib/route-manifest.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('路由清单：形状合法、无重复', () => {
  assert.ok(ROUTE_MANIFEST.length >= 20)
  const seen = new Set()
  for (const e of ROUTE_MANIFEST) {
    assert.ok(['GET', 'POST'].includes(e.method), e.method)
    assert.match(e.route, /^[a-z-]+$/)
    assert.ok(e.description.length > 4, e.route + ' 缺描述')
    const key = e.method + ' ' + e.route
    assert.ok(!seen.has(key), key + ' 重复')
    seen.add(key)
    for (const p of e.params ?? []) assert.ok(p.name && p.type && p.description, key + ' 参数说明不全')
  }
  assert.equal(findRouteEntry('get', 'check').route, 'check')
  assert.equal(findRouteEntry('POST', 'nope'), null)
})

test('路由清单里声明的路由在 index.mjs 里都有实现（防清单漂移）', () => {
  const src = readFileSync(path.join(root, 'index.mjs'), 'utf8')
  const missing = ROUTE_MANIFEST.filter((e) => !src.includes("route === '" + e.route + "'")).map((e) => e.route)
  assert.deepEqual(missing, [], '清单里有、实现里没有：' + missing.join(', '))
})
