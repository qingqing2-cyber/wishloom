/**
 * 生图通道「纯文字模式」（忽略参考图）测试（2026-12-23）。
 *
 * 配置形状 image.providers.<id>.ignoreRefs：
 *   true                            整个通道都忽略参考图
 *   { 'moss_image_sft_bf16.safetensors': true }   仅指定模型
 *   { moss: true, qwenEdit: true }  仅指定架构
 *   false / 空                      正常吃参考图
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ignoreRefsActive } from '../core/image.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('ignoreRefsActive：支持整个通道、指定模型名、指定架构', () => {
  assert.equal(ignoreRefsActive({ ignoreRefs: true }, 'moss_image_sft_bf16.safetensors'), true)
  assert.equal(ignoreRefsActive({ ignoreRefs: false }, 'moss_image_sft_bf16.safetensors'), false)
  assert.equal(ignoreRefsActive({}, 'moss_image_sft_bf16.safetensors'), false)
  assert.equal(ignoreRefsActive({ ignoreRefs: { 'moss_image_sft_bf16.safetensors': true } }, 'moss_image_sft_bf16.safetensors'), true)
  assert.equal(ignoreRefsActive({ ignoreRefs: { 'moss_image_sft_bf16.safetensors': true } }, 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors'), false)
  assert.equal(ignoreRefsActive({ ignoreRefs: { moss: true } }, 'moss_image_sft_bf16.safetensors'), true)
  assert.equal(ignoreRefsActive({ ignoreRefs: { moss: true } }, 'qwen-image-edit-2511-Q4_K_M.gguf'), false)
  assert.equal(ignoreRefsActive({ ignoreRefs: { moss: false } }, 'moss_image_sft_bf16.safetensors'), false)
})

test('generateImage 入口：纯文字模式清空 refImages / initImage 并给用户一条明确提示', () => {
  const img = read('core/image.js')
  assert.match(img, /if \(ignoreRefsActive\(p, p\.model\) &&/)
  assert.match(img, /refImages = \[\]/)
  assert.match(img, /initImage = null/)
  assert.match(img, /纯文字模式：已忽略/)
  assert.match(img, /const r = await run\(\)/)
})

test('设置页：生图通道边上就有纯文字模式开关与作用范围', () => {
  const html = read('renderer/index.html')
  assert.match(html, /id="cfg-image-provider"/)
  assert.match(html, /id="cfg-image-ignore-refs"/)
  assert.match(html, /id="cfg-image-ignore-scope"/)
  assert.match(html, /纯文字模式/)
  const app = read('renderer/app.js')
  assert.match(app, /#cfg-image-ignore-refs/)
  assert.match(app, /#cfg-image-ignore-scope/)
  assert.match(app, /ignoreRefs:/)
  const store = read('core/store.js')
  assert.match(store, /ignoreRefs: false/)
})
