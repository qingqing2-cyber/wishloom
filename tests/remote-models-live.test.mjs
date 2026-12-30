/**
 * 手机端「切换模型」清单要和电脑端一样全（2026-12-24 用户：手机端能选择的模型显示不全）。
 *
 * 根因：remote:models 只拼了「当前模型 + 配置里存的 models[] + 内置清单」，
 * 没有带探活拿到的实时清单（config.modelLive）。网关加了路由、服务商上了新模型，
 * 配置里的 models[] 还是上次保存时的旧快照（实测 qwen 165 vs 29、openrouter 446 vs 39、
 * magpie 57 vs 45），手机端看着就是少一大截。
 * 这里钉住：实时清单并进来、当前模型排最前、网关的显示名（labels）也一起带过去。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-remote-models-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const remote = await import('../core/main-remote.js')

const handlers = new Map()
remote.installRemoteHandlers({
  handle: (ch, fn) => handlers.set(ch, fn),
  callChannel: async () => null,
  getVersion: () => 'test',
})

test('remote:models 带上探活的实时清单与网关显示名，不只靠配置里的旧快照', async () => {
  store.patchConfig({
    llm: {
      active: 'gw',
      providers: {
        gw: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'group/a', kind: 'openai', label: '网关', models: ['group/a', 'old-snapshot'] },
      },
    },
    image: { active: 'im', providers: { im: { model: 'img-1', kind: 'openai-images', models: ['img-1'] } } },
    modelLive: {
      'llm:gw': {
        ids: ['group/a', 'group/b', 'fresh-model'],
        labels: { 'group/a': 'A 路由', 'group/b': 'B 路由' },
        at: Date.now(),
        ok: true,
      },
      'image:im': { ids: ['img-1', 'img-live-new'], at: Date.now(), ok: true },
    },
  })
  const r = await handlers.get('remote:models')()
  const gw = r.providers.find((p) => p.id === 'gw')
  assert.ok(gw, '要有这个文本通道')
  assert.equal(gw.models[0], 'group/a', '当前模型排最前')
  assert.ok(gw.models.includes('group/b'), '实时清单里的路由要在')
  assert.ok(gw.models.includes('fresh-model'), '实时清单里的新模型要在')
  assert.ok(gw.models.includes('old-snapshot'), '配置里手存的旧模型也不丢')
  assert.equal(gw.labels['group/b'], 'B 路由', '网关的显示名一起带过去')
  assert.equal(new Set(gw.models).size, gw.models.length, '不能重复')

  const im = r.channels.image.providers.find((p) => p.id === 'im')
  assert.ok(im.models.includes('img-live-new'), '生图通道同样要并进实时清单')

  // 手机端显示名：有网关标签就用标签
  const chat = fs.readFileSync(path.join(root, 'mobile/chat.js'), 'utf8')
  assert.match(chat, /const lab = p\?\.labels && typeof p\.labels === 'object'/)
  assert.match(chat, /return lab \|\| fallback/)
})

test('没有探活缓存时退回原行为（不报错、不少模型）', async () => {
  store.patchConfig({ modelLive: {}, llm: { active: 'plain', providers: { plain: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm1', kind: 'openai', models: ['m1', 'm2'] } } } })
  const r = await handlers.get('remote:models')()
  const p = r.providers.find((x) => x.id === 'plain')
  assert.deepEqual(p.models, ['m1', 'm2'])
})
