import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SPECS } from '../core/local-paths.js'
import { buildTelaImageArgs, buildTelaVideoArgs } from '../core/tela-h3.js'

const REF_LORA = 'pika_h3_flex_ref2va_v1_bf16.safetensors:1.0:branch'

test('Tela path spec distinguishes engine, H3 image Models, and H3 video Models', () => {
  const root = mkdtempSync(join(tmpdir(), 'manju-tela-spec-'))
  try {
    const engine = join(root, 'Tela')
    const imageModels = join(root, 'H3-图片', 'Models')
    const videoModels = join(root, 'H3-视频', 'Models')
    mkdirSync(join(engine, 'bin'), { recursive: true })
    for (const dir of ['diffusion_models', 'text_encoders', 'vae']) mkdirSync(join(imageModels, dir), { recursive: true })
    for (const dir of ['diffusion_models', 'text_encoders', 'vae', 'loras']) mkdirSync(join(videoModels, dir), { recursive: true })
    writeFileSync(join(engine, 'bin', 'tela.exe'), '')
    writeFileSync(join(imageModels, 'diffusion_models', 'minimax-h3-image-int4.safetensors'), '')
    writeFileSync(join(imageModels, 'text_encoders', 'qwen3vl_32b_minimax_h3_int4.safetensors'), '')
    writeFileSync(join(imageModels, 'vae', 'ostris_h3_image_vae_fp16.safetensors'), '')
    writeFileSync(join(videoModels, 'diffusion_models', 'minimax-h3-ref2va-int4.safetensors'), '')
    writeFileSync(join(videoModels, 'diffusion_models', 'minimax-h3-fl2va-int4.safetensors'), '')
    writeFileSync(join(videoModels, 'text_encoders', 'qwen3vl_32b_minimax_h3_int4.safetensors'), '')
    writeFileSync(join(videoModels, 'vae', 'minimax_h3_video_vae_int8_convrot.safetensors'), '')
    writeFileSync(join(videoModels, 'loras', 'pika_h3_flex_ref2va_v1_bf16.safetensors'), '')

    const spec = SPECS.tela
    assert.equal(spec.home.validate(engine), true)
    assert.equal(spec.models[0].validate(imageModels), true)
    assert.equal(spec.models[1].validate(videoModels), true)
    assert.equal(spec.models[1].validate(imageModels), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Tela image args keep local weights dynamic and pass reference images', () => {
  const args = buildTelaImageArgs(
    { model: 'minimax-h3-image-int4.safetensors', steps: 6 },
    {
      prompt: 'a paper lantern in a quiet street',
      negative: 'text, watermark',
      width: 768,
      height: 1360,
      seed: 42,
      refImages: ['C:/project/ref.png'],
      outputPath: 'C:/temp/out.png',
    },
  )
  assert.ok(args.includes('--checkpoint'))
  assert.ok(args.includes('minimax-h3-image-int4.safetensors'))
  assert.ok(args.includes('--ref'))
  assert.ok(args.includes('C:/project/ref.png'))
  assert.ok(args.includes('--offline'))
  assert.ok(args.includes('--preview'))
  assert.ok(args.includes('--prompt-neg'))
  assert.ok(args.includes('text, watermark'))
  assert.ok(args.includes('--steps'))
  assert.ok(!args.some((arg) => /^[A-Z]:\\/.test(arg) && /AI模型|AI短剧/.test(arg)))
})

test('Tela Ref2VA attaches the requested Pika LoRA and references the shot image', () => {
  const args = buildTelaVideoArgs(
    { kind: 'tela-h3-ref2va', model: 'minimax-h3-ref2va-int4.safetensors' },
    {
      prompt: 'a woman turns toward the window',
      imageFile: 'C:/project/shot.png',
      refImages: ['C:/project/character.png'],
      duration: 5,
      width: 768,
      height: 1360,
      seed: 7,
      outputPath: 'C:/project/out.mp4',
    },
  )
  assert.ok(args.includes('--ref'))
  assert.ok(args.includes('C:/project/shot.png'))
  assert.ok(args.includes('C:/project/character.png'))
  assert.ok(args.includes(REF_LORA))
  assert.ok(!args.includes('--first-frame'))
  assert.ok(!args.includes('--last-frame'))
})

test('Tela FL2VA sends distinct first and last frames and never attaches Ref2VA LoRA', () => {
  const args = buildTelaVideoArgs(
    { kind: 'tela-h3-fl2va', model: 'minimax-h3-fl2va-int4.safetensors' },
    {
      prompt: 'the door opens and sunlight fills the room',
      imageFile: 'C:/project/first.png',
      lastFrameFile: 'C:/project/last.png',
      duration: 5,
      width: 768,
      height: 1360,
      outputPath: 'C:/project/out.mp4',
    },
  )
  assert.ok(args.includes('--first-frame'))
  assert.ok(args.includes('C:/project/first.png'))
  assert.ok(args.includes('--last-frame'))
  assert.ok(args.includes('C:/project/last.png'))
  assert.ok(!args.includes(REF_LORA))
  assert.throws(() => buildTelaVideoArgs(
    { kind: 'tela-h3-fl2va', model: 'minimax-h3-fl2va-int4.safetensors' },
    { prompt: 'test', imageFile: 'first.png', outputPath: 'out.mp4' },
  ), /需要设置收尾帧/)
})
