/**
 * 音乐通道接线测试（2026-12-21）。
 * 钉住：本地服务面板认三家、路径槽位不写死、IPC 已登记、手机白名单与通道清单有音乐、
 * Agent 工具表里有 music_*（且小说模式看不到）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { SPECS, slotsFor } from '../core/local-paths.js'
import { serviceIds } from '../core/local-services.js'
import { planLocalService } from '../core/local-service-plan.js'
import { IPC_RISK } from '../scripts/ipc-manifest.mjs'
import { REMOTE_CHANNELS } from '../core/remote/allowlist.js'
import { TOOLS, toolsForMode } from '../core/agent/tools.js'
import { DEFAULT_CONFIG } from '../core/store.js'

const ROOT = path.resolve(import.meta.dirname, '..')

test('[1] local-paths：三家音乐服务的路径槽位齐全，安装目录可自动验明正身', () => {
  for (const id of ['ace-step', 'yue2', 'musicgen']) {
    assert.ok(SPECS[id], `SPECS 少了 ${id}`)
    const slots = slotsFor(id)
    assert.ok(slots.some((s) => s.key === 'home'), `${id} 没有 home 槽位`)
    assert.ok(slots.some((s) => s.key === 'models'), `${id} 没有 models 槽位`)
  }
  // 验明正身：拿本机真实安装目录（存在才算）—— 不存在就跳过，不把本机路径写进断言
  const real = 'E:/AI模型/ACE-Step-1.5-XL'
  if (fs.existsSync(real)) assert.equal(SPECS['ace-step'].home.validate(real), true)
})

test('[2] 本地服务面板：三家都在服务清单里，音乐生成走自动启停计划', () => {
  const ids = serviceIds()
  for (const id of ['ace-step', 'yue2', 'musicgen']) assert.ok(ids.includes(id), `本地服务少了 ${id}`)
  for (const pid of ['ace-step', 'yue2', 'musicgen']) {
    const cfg = structuredClone(DEFAULT_CONFIG)
    cfg.music.active = pid
    const plan = planLocalService('music', cfg)
    assert.ok(plan, `${pid} 没生成自动启停计划`)
    assert.equal(plan.kind, 'music')
    assert.equal(plan.providerId, pid)
    assert.equal(plan.key, `music:${pid}`)
  }
})

test('[3] IPC 清单与 main.js：music:* 全部登记且真有 handler', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  for (const ch of ['music:providers', 'music:models', 'music:generate', 'music:list', 'music:remove']) {
    assert.ok(IPC_RISK[ch], `ipc-manifest 少了 ${ch}`)
    assert.ok(src.includes(`handle('${ch}'`), `main.js 少了 ${ch} 的 handler`)
  }
})

test('[4] 手机白名单与模型通道：音乐已接入且只放行必要接口', () => {
  assert.equal(REMOTE_CHANNELS['music:list'], 'read')
  assert.equal(REMOTE_CHANNELS['music:generate'], 'net')
  const remote = fs.readFileSync(path.join(ROOT, 'core', 'main-remote.js'), 'utf8')
  assert.ok(/music:\s*\{\s*kind:\s*'music'/.test(remote), 'remote:models 没返回音乐通道')
  assert.ok(remote.includes("'music'].includes(k)"), 'remote:setChannelModel 没放行 music')
  const preload = fs.readFileSync(path.join(ROOT, 'preload.cjs'), 'utf8')
  for (const fn of ['musicProviders', 'musicModels', 'musicGenerate', 'musicList', 'musicRemove']) {
    assert.ok(preload.includes(`${fn}:`), `preload.cjs 没暴露 ${fn}`)
  }
  const preloadMjs = fs.readFileSync(path.join(ROOT, 'preload.mjs'), 'utf8')
  assert.ok(preloadMjs.includes('musicGenerate:'), 'preload.mjs 没暴露 musicGenerate')
})

test('[5] Agent 工具：music_generate 归 gen，music_models / music_list 归 read，小说模式看不到', () => {
  const by = new Map(TOOLS.map((t) => [t.name, t]))
  assert.equal(by.get('music_generate')?.kind, 'gen')
  assert.equal(by.get('music_models')?.kind, 'read')
  assert.equal(by.get('music_list')?.kind, 'read')
  const drama = toolsForMode('drama').map((t) => t.name)
  assert.ok(drama.includes('music_generate'))
  const novel = toolsForMode('novel').map((t) => t.name)
  assert.ok(!novel.includes('music_generate'), '小说模式不该出现 music_generate')
})

test('[6] 界面：左栏有音乐标签，设置里有音乐通道，音乐页能播放与生成', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8')
  assert.ok(html.includes('data-tab="music"'), '左栏没有音乐标签')
  assert.ok(html.includes('id="cfg-music-provider"'), '设置里没有音乐通道')
  const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8')
  assert.ok(app.includes("state.tab === 'music'"), 'renderCards 没处理音乐页')
  assert.ok(app.includes('musicGeneratorPanel'), '没有生成面板')
  assert.ok(app.includes("api.musicGenerate("), '没有调用 music:generate')
  assert.ok(app.includes("audio.controls = true"), '音乐卡没有播放器')
  assert.ok(app.includes("renderMusicSection(c)"), 'renderSettings 没渲染音乐通道')
})
