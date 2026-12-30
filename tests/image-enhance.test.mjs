/**
 * 生图增强链 + 参数模板（2026-12-23）。
 *
 * 覆盖：
 *   · 每个 checkpoint 的参数模板（steps / CFG / sampler / clipSkip），默认值写进图里
 *   · 增强链：放大模型 → 修脸 → 修手（Impact Pack FaceDetailer + Ultralytics 检测器）
 *   · IPAdapter（SDXL 参考图锁身份）
 *   · Ultimate SD Upscale（分块重绘放大）
 *   · 增强链对不支持的架构（FLUX.2 等自定义采样器）只做放大，不硬塞 FaceDetailer
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildImageGraph,
  checkpointTuning,
  isAnimeFamily,
  postSupport,
  defaultUpscaleModel,
} from '../core/image-graph.js'

const byType = (g, type) => Object.entries(g).filter(([, n]) => n.class_type === type)
const one = (g, type) => {
  const l = byType(g, type)
  assert.equal(l.length, 1, `应恰好有 1 个 ${type}，实际 ${l.length}`)
  return l[0][1]
}
const nodeAt = (g, ref) => g[String(ref[0])]

const SDXL = { arch: 'sdxl', prompt: 'a woman in a rainy harbor', width: 1024, height: 1024, seed: 42 }

test('checkpoint 参数模板：各家 SDXL 默认参数不再一刀切', () => {
  const nobody = checkpointTuning('NoobAI-XL-v1.1.safetensors')
  assert.ok(nobody, 'NoobAI 应有模板')
  assert.equal(nobody.clipSkip, 2)
  assert.equal(nobody.steps, 28)

  const jugg = checkpointTuning('Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors')
  assert.ok(jugg, 'Juggernaut 应有模板')
  assert.equal(jugg.sampler, 'dpmpp_2m')
  assert.equal(jugg.scheduler, 'karras')
  assert.ok(jugg.steps >= 25 && jugg.steps <= 35)
  assert.equal(checkpointTuning('sd3.5_medium_incl_clips_t5xxlfp8scaled.safetensors'), null)
})

test('NoobAI 图：走模板参数并插入 CLIPSetLastLayer(-2)', () => {
  const g = buildImageGraph({ ...SDXL, modelFile: 'NoobAI-XL-v1.1.safetensors' })
  const ks = one(g, 'KSampler')
  assert.equal(ks.inputs.steps, 28)
  assert.equal(ks.inputs.cfg, 6)
  assert.equal(ks.inputs.sampler_name, 'euler_ancestral')
  assert.equal(ks.inputs.scheduler, 'normal')
  const cs = one(g, 'CLIPSetLastLayer')
  assert.equal(cs.inputs.stop_at_clip_layer, -2)
  // 文本编码用的 CLIP 必须接在 CLIPSetLastLayer 之后（不是直接接 Checkpoint 的输出）
  const enc = byType(g, 'CLIPTextEncode')[0][1]
  assert.equal(String(enc.inputs.clip[0]), Object.entries(g).find(([, n]) => n.class_type === 'CLIPSetLastLayer')[0])
})

test('Juggernaut 图：DPM++ 2M Karras、30 步、不插 CLIPSetLastLayer', () => {
  const g = buildImageGraph({ ...SDXL, modelFile: 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors' })
  const ks = one(g, 'KSampler')
  assert.equal(ks.inputs.sampler_name, 'dpmpp_2m')
  assert.equal(ks.inputs.scheduler, 'karras')
  assert.equal(ks.inputs.steps, 30)
  assert.equal(ks.inputs.cfg, 5)
  assert.equal(byType(g, 'CLIPSetLastLayer').length, 0)
})

test('显式传入 steps/cfg 时优先于模板（手动调参不被覆盖）', () => {
  const g = buildImageGraph({ ...SDXL, modelFile: 'NoobAI-XL-v1.1.safetensors', steps: 12, cfg: 3 })
  const ks = one(g, 'KSampler')
  assert.equal(ks.inputs.steps, 12)
  assert.equal(ks.inputs.cfg, 3)
})

test('增强链：放大模型 → 修脸 → 修手，唯一 SaveImage 接在最后一环', () => {
  const g = buildImageGraph({
    ...SDXL,
    modelFile: 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors',
    enhance: { upscale: true, upscaleBy: 2, face: true, hand: true },
  })
  const loader = one(g, 'UpscaleModelLoader')
  assert.equal(loader.inputs.model_name, '4x-UltraSharp.pth')
  const up = one(g, 'ImageUpscaleWithModel')
  assert.ok(nodeAt(g, up.inputs.upscale_model).class_type === 'UpscaleModelLoader')
  // 4x 模型之后再缩回 2x 目标
  const scale = one(g, 'ImageScale')
  assert.equal(scale.inputs.width, 2048)
  assert.equal(scale.inputs.height, 2048)

  const detailers = byType(g, 'FaceDetailer')
  assert.equal(detailers.length, 2, '修脸 + 修手各一个 FaceDetailer')
  const dets = Object.entries(g).filter(([, n]) => n.class_type === 'FaceDetailer')
  const face = dets[0][1]
  const hand = dets[1][1]
  // 检测器指向对应权重
  const faceDet = nodeAt(g, face.inputs.bbox_detector)
  const handDet = nodeAt(g, hand.inputs.bbox_detector)
  assert.equal(faceDet.class_type, 'UltralyticsDetectorProvider')
  assert.equal(faceDet.inputs.model_name, 'bbox/face_yolov8m.pt')
  assert.equal(handDet.inputs.model_name, 'bbox/hand_yolov8s.pt')
  // 参数
  assert.equal(face.inputs.denoise, 0.4)
  assert.equal(hand.inputs.denoise, 0.55)
  assert.equal(face.inputs.guide_size, 1024)
  assert.equal(face.inputs.bbox_crop_factor, 3)
  assert.equal(face.inputs.cfg, 5)
  // 串联：修手的输入图来自修脸输出
  assert.equal(String(hand.inputs.image[0]), dets[0][0])
  // 唯一的 SaveImage 接在修手之后
  const saves = byType(g, 'SaveImage')
  assert.equal(saves.length, 1)
  assert.equal(String(saves[0][1].inputs.images[0]), dets[1][0])
  assert.equal(saves[0][1].inputs.images[1], 0)
})

test('动漫家族自动选 RealESRGAN anime 放大模型；写实选 UltraSharp', () => {
  assert.equal(isAnimeFamily('sdxl', 'NoobAI-XL-v1.1.safetensors'), true)
  assert.equal(isAnimeFamily('sdxl', 'animagine-xl-4.0-opt.safetensors'), true)
  assert.equal(isAnimeFamily('sdxl', 'ponyDiffusionV6XL_v6.safetensors'), true)
  assert.equal(isAnimeFamily('sdxl', 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors'), false)
  assert.equal(isAnimeFamily('anima', 'anima-aesthetic-v1.1.safetensors'), true)
  assert.equal(isAnimeFamily('newbie', 'NewBie-Image-Exp0.1-bf16.safetensors'), true)
  assert.equal(defaultUpscaleModel('sdxl', 'NoobAI-XL-v1.1.safetensors'), 'RealESRGAN_x4plus_anime_6B.pth')
  assert.equal(defaultUpscaleModel('sdxl', 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors'), '4x-UltraSharp.pth')

  const g = buildImageGraph({
    ...SDXL,
    modelFile: 'NoobAI-XL-v1.1.safetensors',
    enhance: { upscale: true, upscaleBy: 2 },
  })
  assert.equal(one(g, 'UpscaleModelLoader').inputs.model_name, 'RealESRGAN_x4plus_anime_6B.pth')
  assert.equal(byType(g, 'FaceDetailer').length, 0, '没勾修脸修手就不该出现 Detailer')
})

test('IPAdapter：参考图作为身份锚挂到 SDXL 模型上，再接 KSampler', () => {
  const g = buildImageGraph({
    ...SDXL,
    modelFile: 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors',
    ipAdapter: { imageName: 'manju_in_ref.png', weight: 0.8 },
  })
  const uni = one(g, 'IPAdapterUnifiedLoader')
  assert.equal(uni.inputs.preset, 'PLUS (high strength)')
  const adv = one(g, 'IPAdapterAdvanced')
  assert.equal(adv.inputs.weight, 0.8)
  assert.equal(adv.inputs.weight_type, 'linear')
  assert.equal(String(adv.inputs.model[0]), Object.entries(g).find(([, n]) => n.class_type === 'IPAdapterUnifiedLoader')[0])
  assert.equal(nodeAt(g, adv.inputs.image).class_type, 'LoadImage')
  assert.equal(nodeAt(g, adv.inputs.image).inputs.image, 'manju_in_ref.png')
  const cv = one(g, 'CLIPVisionLoader')
  assert.equal(cv.inputs.clip_name, 'CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors')
  // KSampler 用的 model 必须是 IPAdapter 打过补丁的那根线
  const ks = one(g, 'KSampler')
  assert.equal(String(ks.inputs.model[0]), Object.entries(g).find(([, n]) => n.class_type === 'IPAdapterAdvanced')[0])
})

test('Ultimate SD Upscale：分块重绘放大，SaveImage 接 USDU 输出', () => {
  const g = buildImageGraph({
    ...SDXL,
    modelFile: 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors',
    enhance: { usdu: true, upscaleBy: 2, usduDenoise: 0.3 },
  })
  const u = one(g, 'UltimateSDUpscale')
  assert.equal(u.inputs.upscale_by, 2)
  assert.equal(u.inputs.denoise, 0.3)
  assert.equal(u.inputs.tile_width, 1024)
  assert.equal(u.inputs.tile_height, 1024)
  assert.equal(u.inputs.mode_type, 'Linear')
  assert.equal(u.inputs.seam_fix_mode, 'None')
  assert.equal(nodeAt(g, u.inputs.upscale_model).class_type, 'UpscaleModelLoader')
  const saves = byType(g, 'SaveImage')
  assert.equal(saves.length, 1)
  assert.equal(String(saves[0][1].inputs.images[0]), Object.entries(g).find(([, n]) => n.class_type === 'UltimateSDUpscale')[0])
  assert.equal(byType(g, 'FaceDetailer').length, 0)
})

test('不支持的架构：FLUX.2 只允许放大，不硬塞 FaceDetailer / IPAdapter / USDU', () => {
  assert.equal(postSupport('flux2').face, false)
  assert.equal(postSupport('flux2').usdu, false)
  assert.equal(postSupport('flux2').ipAdapter, false)
  assert.equal(postSupport('sdxl').face, true)
  assert.equal(postSupport('sdxl').usdu, true)
  assert.equal(postSupport('sdxl').ipAdapter, true)
  assert.equal(postSupport('anima').face, true)
  assert.equal(postSupport('newbie').face, true)
  assert.equal(postSupport('sd35').face, true)

  const g = buildImageGraph({
    arch: 'flux2',
    modelFile: 'flux-2-klein-4b.safetensors',
    prompt: 'a cat',
    width: 1024,
    height: 1024,
    seed: 1,
    ipAdapter: { imageName: 'ref.png', weight: 0.8 },
    enhance: { upscale: true, upscaleBy: 2, face: true, hand: true, usdu: true },
  })
  assert.equal(byType(g, 'FaceDetailer').length, 0)
  assert.equal(byType(g, 'UltimateSDUpscale').length, 0)
  assert.equal(byType(g, 'IPAdapterAdvanced').length, 0)
  assert.equal(byType(g, 'UpscaleModelLoader').length, 1, '放大模型对所有架构通用')
})
