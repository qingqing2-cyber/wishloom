/**
 * Wan2.2 5B FastWan 加速 LoRA 接线测试（2026-12-23）。
 * 图：UnetLoaderGGUF → LoraLoaderModelOnly → ModelSamplingSD3 → KSampler。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildWanGraph } from '../core/comfyui-video.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const baseC = {
  unet: 'Wan2.2-TI2V-5B-Q4_K_M.gguf',
  clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  vae: 'wan2.2_vae.safetensors',
  shift: 8,
  fps: 16,
  sampler: 'euler',
  scheduler: 'simple',
  steps: 20,
  cfg: 5,
  fastOn: false,
  fastLora: '',
}
const size = { width: 576, height: 1024 }

test('不开 FastWan：图里没有 LoRA 节点，参数按原样', () => {
  const g = buildWanGraph({ prompt: 'p', negative: 'n', size, frames: 49, seed: 7, c: baseC })
  assert.equal(Object.values(g).filter((n) => n.class_type === 'LoraLoaderModelOnly').length, 0)
  assert.deepEqual(g[6].inputs.model, ['1', 0])
  assert.equal(g[10].inputs.steps, 20)
  assert.equal(g[10].inputs.cfg, 5)
  assert.equal(g[10].inputs.seed, 7)
})

test('开 FastWan：LoRA 插在 UNET 与 ModelSampling 之间，10 步 CFG1', () => {
  const c = { ...baseC, fastOn: true, fastLora: 'wan5b/Wan2_2_5B_FastWanFullAttn_lora_rank_128_bf16.safetensors', steps: 10, cfg: 1 }
  const g = buildWanGraph({ prompt: 'p', negative: 'n', imageName: 'first.png', size, frames: 49, seed: 7, c })
  const lora = Object.values(g).find((n) => n.class_type === 'LoraLoaderModelOnly')
  assert.ok(lora, '应有 LoraLoaderModelOnly')
  assert.equal(lora.inputs.lora_name, 'wan5b/Wan2_2_5B_FastWanFullAttn_lora_rank_128_bf16.safetensors')
  assert.equal(lora.inputs.strength_model, 0.7)
  assert.deepEqual(lora.inputs.model, ['1', 0])
  // ModelSampling 吃 LoRA 之后的模型
  assert.equal(g[6].inputs.model[0], Object.entries(g).find(([, n]) => n.class_type === 'LoraLoaderModelOnly')[0])
  assert.equal(g[10].inputs.steps, 10)
  assert.equal(g[10].inputs.cfg, 1)
  assert.equal(g[10].inputs.model[0], '6')
  assert.equal(g[8].class_type, 'LoadImage')
})

test('接线：conf 读取 fastLora，开启时自动切 10 步 CFG1；store 有默认字段', () => {
  const src = read('core/comfyui-video.js')
  assert.match(src, /const fastLora = String\(p\.fastLora \|\| ''\)\.trim\(\)/)
  assert.match(src, /steps: fastOn \? Number\(p\.fastSteps \?\? 10\) : Number\(p\.steps \?\? 20\)/)
  assert.match(src, /cfg: fastOn \? Number\(p\.fastCfg \?\? 1\) : Number\(p\.cfg \?\? 5\)/)
  const store = read('core/store.js')
  assert.match(store, /fastLora: ''/)
})

test('接线：image.js 把增强链与 checkpoint 模板传进构图；设置页有增强开关', () => {
  const img = read('core/image.js')
  assert.match(img, /checkpointTuning, postSupport/)
  assert.match(img, /const ckTune = arch === 'sdxl' \? checkpointTuning\(p\.model\) : null/)
  assert.match(img, /enhance: enhanceOpt/)
  assert.match(img, /ipAdapter: ipSpec/)
  assert.match(img, /postOpt\.ipAdapter !== false/)
  assert.match(img, /参考图走 IPAdapter 身份锚/)
  assert.match(img, /const budgetMin = \(BUDGET_MIN\[arch\] \?\? 10\) \+ \(wantPost \? 12 : 0\)/)
  const html = read('renderer/index.html')
  assert.match(html, /id="cfg-image-post-row"/)
  assert.match(html, /id="cfg-post-upscale"/)
  assert.match(html, /id="cfg-post-face"/)
  assert.match(html, /id="cfg-post-hand"/)
  assert.match(html, /id="cfg-post-usdu"/)
  assert.match(html, /id="cfg-post-ipadapter"/)
  const app = read('renderer/app.js')
  assert.match(app, /const postRow = \$\('#cfg-image-post-row'\)/)
  assert.match(app, /bindPost\('#cfg-post-face', 'face'\)/)
  const store = read('core/store.js')
  assert.match(store, /ipAdapter: true/)
  assert.match(store, /usduDenoise: 0\.3/)
})
