/**
 * 漫剧 Agent —— 生成类工具（要跑模型，慢、要花钱）。
 *
 * 这些工具**不自己问用户**：Agent 的主循环看到 kind='gen' 就先把动作摆到界面上，
 * 等人点头才真正执行。所以这里只负责"干"，不负责"问"。
 *
 * 每个 run(ctx, args) 返回 { ok, summary, ... }：
 *   summary 给 Agent 看（一句话），其余字段是结构化产物。
 *   返回体要短 —— 它整段进模型上下文，塞一堆 base64 或全量镜头对象会直接把上下文撑爆。
 */
import {
  generateShotImage,
  generateImages,
  generateShotVideo,
  generateVideos,
  generateShotAudio,
  generateAudios,
  generateChapterAudiosMoss,
  generateCharacterImage,
  generateCharacterShowcases,
  generateShowcasePrompts,
  generateVoiceProfiles,
  regenerateCharacterProfile,
  regenerateCharacterProfiles,
} from '../project-flow.js'
import { exportDraft } from '../jianying/index.js'
import { regenChapterSubtitles } from '../subtitles.js'
import { readProject } from '../store.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

/** 把 Agent 的 onProgress 转给界面（界面上有进度条就动起来）。 */
const tick = (ctx) => (e) => { try { ctx?.onProgress?.(e) } catch { /* 界面不在也别炸 */ } }

/** 数一下这东西有没有出过。 */
const has = (card) => Boolean(card?.versions?.length)

export const GEN_TOOLS = [
  // ---------------------------------------------------------------- 角色图
  {
    name: 'gen_character_image',
    kind: 'gen',
    label: '出角色图',
    desc: '给角色出生图（头像 / 全身 / 三视图）。角色卡上「生成图片」那一排按钮就是这个。description 为空时用的是角色卡里已写好的描述 —— 所以先用 gen_character_profile 写好描述再来出图，效果差很多。',
    params: {
      character: '角色名',
      view: 'full（全身，默认）/ showcase（展示图）/ head（头像特写）',
      count: '要不要连带把这个角色的其它形态一起出（1 = 只出这一个，默认）',
    },
    run: async (ctx, a) => {
      const r = await generateCharacterImage(ctx.projectId, a.character, {
        providerId: a.providerId || ctx.providerId,
        view: a.view || 'full',
        onProgress: tick(ctx),
      })
      return ok(`已出「${a.character}」的图`, { file: r?.file || r?.path || '' })
    },
  },
  {
    name: 'gen_character_showcases',
    kind: 'gen',
    label: '批量出角色展示图',
    desc: '一次把多个角色的展示图出完。用 roles 传角色名数组，例如 ["沈月","老张"]。',
    params: {
      characters: '角色名数组',
    },
    run: async (ctx, a) => {
      const ids = (a.characters || []).map(String).filter(Boolean)
      if (!ids.length) return bad('没给角色名')
      const r = await generateCharacterShowcases(ctx.projectId, ids, {
        providerId: a.providerId || ctx.providerId,
        onProgress: tick(ctx),
      })
      return ok(`展示图批量跑完，共 ${ids.length} 个角色`, { result: r })
    },
  },

  // ---------------------------------------------------------------- 分镜图
  {
    name: 'gen_shot_image',
    kind: 'gen',
    label: '出一镜的图',
    desc: '给一个镜头出图。分镜列表里每格下面那个「生成图片」就是这个。视觉描述 visualEn 是出图真正的输入 —— 要改画面先改 visualEn（用 write_shot）。',
    params: {
      shotId: '镜号，例如 C01-S24e',
      seed: '可选，固定随机种子（同一个 seed + 同一段描述 = 同一张图）',
      batch: '一次出几张，默认 1',
      noRef: 'true = 不吃角色参考图（画风更稳但脸不够像）；不传就用软件里的默认设置',
    },
    run: async (ctx, a) => {
      const r = await generateShotImage(ctx.projectId, a.shotId, {
        providerId: a.providerId || ctx.providerId,
        seed: a.seed,
        batch: a.batch || 1,
        noRef: typeof a.noRef === 'boolean' ? a.noRef : undefined,
        onProgress: tick(ctx),
      })
      return ok(`已出 ${a.shotId} 的图`, { file: r?.file || r?.path || '', version: r?.version })
    },
  },
  {
    name: 'gen_shot_images',
    kind: 'gen',
    label: '批量出图',
    desc: '一次给多个镜头出图（跨镜头跑，慢）。shotIds 传镜号数组。要一章全出，先用 list_shots 拿到这一章缺图的镜号。',
    params: {
      shotIds: '镜号数组，例如 ["C01-S24a","C01-S24b"]',
    },
    run: async (ctx, a) => {
      const ids = (a.shotIds || []).map(String).filter(Boolean)
      if (!ids.length) return bad('没给镜号')
      const r = await generateImages(ctx.projectId, ids, {
        providerId: a.providerId || ctx.providerId,
        onProgress: tick(ctx),
      })
      const done = Array.isArray(r) ? r.filter((x) => x?.ok !== false).length : ids.length
      return ok(`批量出图跑完：${done}/${ids.length} 张`, { result: r })
    },
  },

  // ---------------------------------------------------------------- 分镜视频
  {
    name: 'gen_shot_video',
    kind: 'gen',
    label: '出一镜的视频',
    desc: '把一个镜头的图推成一段视频。默认使用设置里选中的通道；Tela H3 Ref2VA 使用镜头图与角色参考图，FL2VA 使用镜头图作首帧并读取已保存的收尾帧。可用 lastFrameFile 临时指定收尾帧路径。',
    params: {
      shotId: '镜号',
      providerId: '可选，临时换视频通道（默认用设置里选中的那条）',
      lastFrameFile: '可选，FL2VA 收尾帧图片绝对路径；镜头已保存收尾帧时可省略',
    },
    run: async (ctx, a) => {
      const r = await generateShotVideo(ctx.projectId, a.shotId, {
        providerId: a.providerId || undefined,
        lastFrameFile: a.lastFrameFile || '',
        onProgress: tick(ctx),
      })
      return ok(`已出 ${a.shotId} 的视频`, { file: r?.file || r?.path || '' })
    },
  },
  {
    name: 'gen_shot_videos',
    kind: 'gen',
    label: '批量出视频',
    desc: '一次把多个镜头的视频跑出来。这是**最慢最贵**的一步：跑之前一定跟用户确认要跑哪些、大概多久。',
    params: {
      shotIds: '镜号数组',
    },
    run: async (ctx, a) => {
      const ids = (a.shotIds || []).map(String).filter(Boolean)
      if (!ids.length) return bad('没给镜号')
      const r = await generateVideos(ctx.projectId, ids, {
        providerId: a.providerId || undefined,
        onProgress: tick(ctx),
      })
      const done = Array.isArray(r) ? r.filter((x) => x?.ok !== false).length : ids.length
      return ok(`批量出视频跑完：${done}/${ids.length}`, { result: r })
    },
  },

  // ---------------------------------------------------------------- 配音
  {
    name: 'gen_shot_audio',
    kind: 'gen',
    label: '给一镜配音',
    desc: '把一个镜头的台词合成语音。没有台词的镜头会直接跳过（不是错误）。角色音色取自角色卡的音色配置 —— 音色没配的角色会走默认声音，所以先用 gen_voice_profiles 配好。',
    params: { shotId: '镜号' },
    run: async (ctx, a) => {
      const r = await generateShotAudio(ctx.projectId, a.shotId, {
        providerId: a.providerId || undefined,
        onProgress: tick(ctx),
      })
      return r ? ok(`已给 ${a.shotId} 配音`, { file: r.file || r }) : ok(`${a.shotId} 没有台词，跳过`)
    },
  },
  {
    name: 'gen_chapter_audios',
    kind: 'gen',
    label: '整章配音',
    desc: '把一整章所有有台词的镜头一次配完。比逐个镜头快，推荐整章用它。',
    params: { chapter: '章节 id 或名字，缺省第一章' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pick(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const r = await generateChapterAudiosMoss(ctx.projectId, ch.id, {
        providerId: a.providerId || undefined,
        onProgress: tick(ctx),
      })
      return ok(`「${ch.name}」整章配音跑完`, { result: r })
    },
  },
  {
    name: 'gen_voice_profiles',
    kind: 'gen',
    label: '设计角色音色',
    desc: '按角色设定生成音色描述（写进角色卡的 voiceProfile，配音时按它挑声音）。角色卡「生成音色」那个按钮。',
    params: {
      characters: '角色名数组；不传 = 全部还没配音色的角色',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ids = (a.characters || [])
        .map((n) => (p.characters || []).find((c) => c.name === n)?.id)
        .filter(Boolean)
      const r = await generateVoiceProfiles(ctx.projectId, {
        providerId: a.providerId || undefined,
        characterIds: ids,
        onProgress: tick(ctx),
      })
      return ok(`音色设计跑完${ids.length ? `（${a.characters.join('、')}）` : '（全部缺音色的角色）'}`, { result: r })
    },
  },

  // ---------------------------------------------------------------- 角色文字（也归这里，因为要跑模型）
  {
    name: 'gen_character_profile',
    kind: 'gen',
    label: '生成角色外貌描述',
    desc: '让模型按角色卡信息写/重写这个角色的外貌描述（脸、体型、发型、服装），写进角色的 face/frame/identity 等字段。出图前必须做这一步。note 可以写补充要求，例如「他是五十多岁的中年男人，不是青年」。',
    params: {
      character: '角色名',
      note: '可选，补充要求 / 纠正',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const c = (p.characters || []).find((x) => x.name === a.character || x.id === a.character)
      if (!c) return bad(`没有这个角色：${a.character}`)
      const r = await regenerateCharacterProfile(ctx.projectId, c.id, a.note || '', {
        onProgress: tick(ctx),
      })
      return ok(`已重写「${c.name}」的外貌描述`, { result: r })
    },
  },
  {
    name: 'gen_character_profiles',
    kind: 'gen',
    label: '批量生成角色外貌描述',
    desc: '一次重写多个角色的外貌描述。',
    params: {
      characters: '角色名数组；不传 = 全部角色',
      note: '可选，统一补充要求',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ids = a.characters?.length
        ? a.characters.map((n) => (p.characters || []).find((c) => c.name === n || c.id === n)?.id).filter(Boolean)
        : []
      const r = await regenerateCharacterProfiles(ctx.projectId, ids, a.note || '', {
        onProgress: tick(ctx),
      })
      return ok(`外貌描述批量重写跑完`, { result: r })
    },
  },
  {
    name: 'gen_showcase_prompts',
    kind: 'gen',
    label: '生成展示图描述',
    desc: '给角色生成"展示图"用的中文+英文描述（角色卡里 showcaseZh / showcaseEn）。展示图是给角色卡用的好看立绘，跟分镜出图不是一回事。',
    params: {
      characters: '角色名数组；不传 = 全部角色',
      force: 'true = 已经有描述也重写',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ids = a.characters?.length
        ? a.characters.map((n) => (p.characters || []).find((c) => c.name === n || c.id === n)?.id).filter(Boolean)
        : (p.characters || []).map((c) => c.id)
      const r = await generateShowcasePrompts(ctx.projectId, ids, {
        force: Boolean(a.force),
        onProgress: tick(ctx),
      })
      return ok('展示图描述跑完', { result: r })
    },
  },

  // ---------------------------------------------------------------- 字幕 / 成片
  {
    name: 'regen_subtitles',
    kind: 'gen',
    label: '重算字幕',
    desc: '按镜头台词重新生成这一章的字幕文件（每个镜头一个 srt + 整章字幕）。改过台词之后要跑一次。',
    params: { chapter: '章节 id 或名字，缺省第一章' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pick(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const r = await regenChapterSubtitles(ctx.projectId, ch.id, { onProgress: tick(ctx) })
      return ok(`「${ch.name}」字幕重算完`, { result: r })
    },
  },
  {
    name: 'render_chapter',
    kind: 'gen',
    label: '剪辑成片',
    desc: '把这一章所有镜头拼成一条片子。**默认导剪映草稿**：得到的是能继续改的工程（转场/动画/特效/滤镜/贴纸都在里面），不是压死的 mp4 —— 用户在剪映里打开就能接着剪、调、导出。**前提是这一章的镜头视频都出好了**，缺视频的镜头会被跳过。这是整条链的最后一步。',
    params: {
      chapter: '章节 id 或名字，缺省第一章',
      transition: '转场，如 叠化/推近/闪黑/滑动/翻页；不传=叠化，传「硬切」=不加转场',
      inAnim: '入场动画，如 向上弹入/放大/渐显；不传=不加',
      effect: '画面特效，如 模糊/老照片/聚光灯；不传=不加',
      filter: '滤镜（目前只有「复古-3」）；不传=不加',
      sticker: '贴纸，如 狗头大作战/手绘箭头；不传=不加',
      withSubtitles: '要不要字幕，默认 true',
      withVoice: '要不要混配音，默认 true',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pick(p, a.chapter)
      if (!ch) return bad('找不到这一章')

      const extras = {}
      for (const k of ['transition', 'inAnim', 'effect', 'filter', 'sticker']) {
        const v = String(a[k] || '').trim()
        if (v && v !== '不设置' && v !== '硬切') extras[k] = v
      }
      if (String(a.transition || '').trim() === '硬切') extras.transition = ''

      const r = await exportDraft(ctx.projectId, ch.id, {
        withSubtitles: a.withSubtitles !== false,
        withVoice: a.withVoice !== false,
        extras,
        onProgress: tick(ctx),
      })
      if (!r?.ok) return bad(r?.error || '导草稿失败：检查设置 → 开发者 → 本地服务 里的剪映目录')
      const warn = (r.warned || []).length ? `\n注意：${r.warned.join('；')}` : ''
      return ok(`「${ch.name}」剪映草稿写好了：${r.name}（${Math.round(r.seconds)}s·${r.placed} 镜）。打开剪映在「草稿」里双击它就能接着剪。${warn}`, {
        dir: r.dir, name: r.name, seconds: r.seconds, placed: r.placed, warned: r.warned || [],
      })
    },
  },
]

/** 章节按 id 或名字找。 */
function pick(p, key) {
  const chs = p?.chapters ?? []
  if (!key) return chs[0]
  const k = String(key)
  return chs.find((c) => c.id === k || c.name === k || c.name?.includes(k)) || null
}

export { has }
