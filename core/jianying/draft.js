/**
 * 剪映草稿构造器（Windows 扁平布局）。
 *
 * 为什么自己写而不是照抄 easy-jianying：
 *   它的 writer 是 macOS 布局（draft_info.json + Timelines/<id>/ 三件套），
 *   本机 Windows 剪映 4.5.1 读的是**单个 draft_content.json**，
 *   目录里只有 draft_content / draft_meta_info / draft_agency_config / draft_cover。
 *   两边 schema 差得不多，但目录结构完全不同，硬套会得到一个剪映看不见的文件夹。
 *
 * 另一条硬约束：这份 schema 是对着**本机真实草稿**（E:\JianyingPro Drafts\202202191505）
 * 反推出来的，字段只写它真有的那些。videoeditor.dll 里查不到名字的键
 * （placeholder_infos / vocal_separations / enable_hsl / render_timerange /
 *  unique_id / segmentsourcenormal …）一律不写 —— 写了剪映会当未知字段丢掉，
 * 更糟的是可能让整段 material 反序列化失败。
 *
 * 时间单位全程微秒，且吸附到帧网格：剪映按帧对齐，浮点秒直接写进去会累积漂移。
 */

import { newId, us, hexToRgb } from './util.js'
import { STILL_DURATION_US } from './media.js'

export const DRAFT_FORMAT_VERSION = 360000

/**
 * 版本号写多少。
 *
 * videoeditor.dll 里有一条 downgrade_33_32 … downgrade_81_80 的链，
 * 说明它认识 32..81 这一段的格式。写 81.0.0 = 「我已经是最新能理解的版本」，
 * 剪映不会尝试升级/降级，直接按当前 schema 读。
 */
export const NEW_VERSION = '81.0.0'

export const PLATFORM = {
  app_id: 3704,
  app_version: '4.5.1',
  os: 'windows',
  os_version: '10.0.18363',
}

/** 轨道类型。剪映认这六种，别的会整条轨丢掉。 */
export const TRACK_TYPES = ['video', 'audio', 'text', 'effect', 'filter', 'sticker']

/**
 * 同类素材的 render_index 起点。
 *
 * 剪映按 render_index 决定叠放次序：数字小的在下面。
 * 视频 0、音频 0、特效/滤镜 11000、贴纸 12000、文字 14000 ——
 * 这样文字永远压在贴纸上面，贴纸压在特效上面，符合「字最上层」的直觉。
 */
const RENDER_BASE = { video: 0, audio: 0, effect: 11000, filter: 11000, sticker: 12000, text: 14000 }

export class Draft {
  constructor({ name = '', width = 1920, height = 1080, fps = 30 } = {}) {
    this.name = String(name || '')
    this.width = Number(width) || 1920
    this.height = Number(height) || 1080
    this.fps = Number(fps) || 30

    this.tracks = []
    this.materials = {
      audio_balances: [],
      audio_effects: [],
      audio_fades: [],
      audios: [],
      beats: [],
      canvases: [],
      chromas: [],
      color_curves: [],
      drafts: [],
      effects: [],
      hsl: [],
      images: [],
      masks: [],
      material_animations: [],
      placeholders: [],
      realtime_denoises: [],
      sound_channel_mappings: [],
      speeds: [],
      stickers: [],
      tail_leaders: [],
      text_templates: [],
      texts: [],
      transitions: [],
      video_effects: [],
      video_trackings: [],
      videos: [],
    }
  }

  // ---------------------------------------------------------------- 时间

  /** 吸附到帧网格。剪映按帧算，写半帧会在播放时抖一下。 */
  snap(startSec, durSec) {
    const f = this.fps
    const a = Math.round((Number(startSec) || 0) * f) / f
    const d = Math.max(1 / f, Math.round((Number(durSec) || 0) * f) / f)
    return [us(a), us(d)]
  }

  /** 转场时长取偶数帧：奇数帧在叠化时两头会差半帧，看得见。 */
  snapEvenFrames(durSec) {
    const frames = Math.max(2, Math.round((Number(durSec) || 0) * this.fps))
    const even = frames % 2 === 0 ? frames : frames + 1
    return us(even / this.fps)
  }

  // ---------------------------------------------------------------- 素材

  _push(bucket, obj) {
    if (!obj.id) obj.id = newId()
    this.materials[bucket].push(obj)
    return obj.id
  }

  // ---------------------------------------------------------------- 轨道

  track(type, { name = '' } = {}) {
    const t = TRACK_TYPES.includes(type) ? type : 'video'
    const tr = { attribute: 0, flag: 0, id: newId(), segments: [], type: t }
    if (name) {
      tr.is_default_name = false
      tr.name = String(name)
    }
    this.tracks.push(tr)
    return tr
  }

  _trackIndex(track) {
    return this.tracks.indexOf(track)
  }

  /**
   * 片段骨架。
   *
   * extra_material_refs 的**顺序**有讲究：剪映按位置认，
   * 第一个当 speed、第二个当 canvas、第三个当 denoise。
   * 所以下面每个 add* 都往同一个数组里按序 push，不能乱插。
   */
  _segment(track, startUs, durUs, { renderIndex = 0 } = {}) {
    const base = RENDER_BASE[track.type] ?? 0
    const seg = {
      id: newId(),
      material_id: '',
      target_timerange: { duration: durUs, start: startUs },
      source_timerange: null,
      extra_material_refs: [],
      render_index: base + renderIndex,
      track_render_index: this._trackIndex(track),
      visible: true,
      volume: 1,
      last_nonzero_volume: 1,
      reverse: false,
      cartoon: false,
      intensifies_audio: false,
      is_tone_modify: false,
      keyframe_refs: [],
      enable_adjust: false,
      enable_color_curves: false,
      enable_lut: false,
      group_id: '',
      // 剪映 4.5.1 的 SegmentVideo / SegmentText 都有这些字段，缺了它会自己补，
      // 但补出来的 common_keyframes 是 []、speed 是 1 —— 直接给上，省它改写一次。
      common_keyframes: [],
      speed: 1,
      is_placeholder: false,
      template_id: '',
      template_scene: 'default',
      track_attribute: 0,
      uniform_scale: { on: true, value: 1 },
      responsive_layout: {
        enable: false,
        horizontal_pos_layout: 0,
        size_layout: 0,
        target_follow: '',
        vertical_pos_layout: 0,
      },
      hdr_settings: null,
    }
    track.segments.push(seg)
    return seg
  }

  /** 变速 + 画布 + 降噪：视频/图片片段必备的三件套，缺一个剪映会按 0 处理。 */
  _attachBasics(seg, { speed = 1 } = {}) {
    seg.extra_material_refs.push(
      this._push('speeds', { curve_speed: null, mode: 0, speed: Number(speed) || 1, type: 'speed' }),
    )
    seg.extra_material_refs.push(
      this._push('canvases', {
        album_image: '',
        blur: 0,
        color: '',
        image: '',
        image_id: '',
        image_name: '',
        source_platform: 0,
        team_id: '',
        type: 'canvas_color',
      }),
    )
    seg.extra_material_refs.push(
      this._push('realtime_denoises', {
        denoise_mode: 1,
        denoise_rate: 1,
        is_denoise: false,
        path: '',
        sami_name: 'denoise_v2',
        sami_type: 0,
        sami_version: '1.0',
        type: 'realtime_denoise',
      }),
    )
    // 第 4 个 ref：声道映射。剪映自己会补，但补在末尾会让 extra_material_refs
    // 的顺序跟它内部预期不一致（实测它会插在第三位之后），直接按它的顺序写。
    seg.extra_material_refs.push(
      this._push('sound_channel_mappings', {
        audio_channel_mapping: 0,
        is_config_open: false,
        type: '',
      }),
    )
  }

  // ---------------------------------------------------------------- 画面

  /**
   * 往视频轨放一段画面。
   *
   * @param {object} o
   * @param {'video'|'photo'} o.kind
   * @param {string} o.path        绝对路径（写进草稿时转正斜杠）
   * @param {number} o.start       时间线上的起点（秒）
   * @param {number} o.duration    占多长（秒）
   * @param {number} [o.sourceIn]  从素材第几秒开始取
   * @param {number} [o.speed]     倍速
   * @param {object} [o.info]      media.inspect 的结果
   */
  addVisual(track, o) {
    const [startUs, durUs] = this.snap(o.start, o.duration)
    const speed = Number(o.speed) > 0 ? Number(o.speed) : 1
    const info = o.info || {}
    const isPhoto = o.kind === 'photo' || o.kind === 'gif'
    const srcIn = Math.max(0, Math.round((Number(o.sourceIn) || 0) * 1e6))
    const srcDur = isPhoto ? STILL_DURATION_US : Math.round(durUs * speed)

    const mat = {
      ai_matting: 0,
      audio_fade: null,
      cartoon_path: '',
      category_id: '',
      category_name: '',
      check_flag: 511,
      crop: {
        lower_left_x: 0,
        lower_left_y: 1,
        lower_right_x: 1,
        lower_right_y: 1,
        upper_left_x: 0,
        upper_left_y: 0,
        upper_right_x: 1,
        upper_right_y: 0,
      },
      crop_ratio: 'free',
      crop_scale: 1,
      duration: isPhoto ? STILL_DURATION_US : Math.max(srcDur + srcIn, srcIn + 1),
      extra_type_option: 0,
      formula_id: '',
      gameplay: null,
      has_audio: Boolean(info.hasAudio),
      height: Number(info.height) || this.height,
      intensifies_audio_path: '',
      intensifies_path: '',
      material_id: '',
      material_name: String(o.name || o.path || '').split(/[\\/]/).pop(),
      material_url: '',
      path: String(o.path || '').replace(/\\/g, '/'),
      reverse_intensifies_path: '',
      reverse_path: '',
      source_platform: 0,
      stable: null,
      type: isPhoto ? 'photo' : 'video',
      width: Number(info.width) || this.width,
    }
    // 图片走 images 桶，视频走 videos 桶 —— 放错桶剪映会当它不存在。
    const mid = this._push(isPhoto ? 'images' : 'videos', mat)

    const seg = this._segment(track, startUs, durUs)
    seg.material_id = mid
    seg.source_timerange = { duration: srcDur, start: srcIn }
    seg.clip = {
      alpha: 1,
      flip: { horizontal: false, vertical: false },
      rotation: 0,
      scale: { x: 1, y: 1 },
      transform: { x: 0, y: 0 },
    }
    this._attachBasics(seg, { speed })
    return seg
  }

  // ---------------------------------------------------------------- 声音

  /** 往音频轨放一段声音（配音/BGM/环境音）。 */
  addAudio(track, o) {
    const [startUs, durUs] = this.snap(o.start, o.duration)
    const info = o.info || {}
    const srcIn = Math.max(0, Math.round((Number(o.sourceIn) || 0) * 1e6))
    const srcDur = Math.round(durUs * (Number(o.speed) || 1))

    const mat = {
      app_id: 0,
      category_id: '',
      category_name: 'local',
      check_flag: 1,
      duration: Math.max(srcDur + srcIn, srcIn + 1),
      effect_id: '',
      formula_id: '',
      intensifies_path: '',
      local_material_id: '',
      music_id: '',
      name: String(o.name || o.path || '').split(/[\\/]/).pop(),
      path: String(o.path || '').replace(/\\/g, '/'),
      request_id: '',
      resource_id: '',
      source_platform: 0,
      team_id: '',
      text_id: '',
      tone_category_id: '',
      tone_category_name: '',
      tone_effect_id: '',
      tone_effect_name: '',
      tone_platform: '',
      tone_second_category_id: '',
      tone_second_category_name: '',
      tone_speaker: '',
      tone_type: '',
      type: 'extract_music',
      video_id: '',
      wave_points: [],
    }
    const mid = this._push('audios', mat)

    const seg = this._segment(track, startUs, durUs)
    seg.material_id = mid
    seg.source_timerange = { duration: srcDur, start: srcIn }
    seg.volume = Number(o.volume) >= 0 ? Number(o.volume) : 1
    seg.last_nonzero_volume = seg.volume
    seg.extra_material_refs.push(
      this._push('speeds', { curve_speed: null, mode: 0, speed: Number(o.speed) || 1, type: 'speed' }),
    )
    return seg
  }

  /** 淡入淡出。挂在片段上，时长单位微秒。 */
  addFade(seg, { fadeIn = 0, fadeOut = 0 } = {}) {
    const fi = us(Math.max(0, Number(fadeIn) || 0))
    const fo = us(Math.max(0, Number(fadeOut) || 0))
    if (!fi && !fo) return null
    const id = this._push('audio_fades', {
      fade_in_duration: fi,
      fade_out_duration: fo,
      type: 'audio_fade',
    })
    seg.extra_material_refs.push(id)
    return id
  }

  // ---------------------------------------------------------------- 文字

  /**
   * 文字 / 字幕。
   *
   * 颜色不是 '#FFFFFF' 而是 [1,1,1] —— 这个必须换，否则字是黑的。
   * `content` 是一段 JSON 字符串（剪映的富文本描述），不是对象。
   */
  addText(track, o) {
    const [startUs, durUs] = this.snap(o.start, o.duration)
    const text = String(o.text ?? '')
    if (!text) throw new Error('文字片段不能是空文本')
    const size = Number(o.size) || 8
    const color = String(o.color || '#FFFFFF')

    // content 必须是纯文本：剪映只在 is_rich_text=true 时才把 content 当富文本
    // JSON 解析（`replace_style_rich_text` / `get_rich_text_style` 是那条路的入口）。
    // 早先这里塞 `{"styles":[...],"text":"…"}` 而 is_rich_text 没写，
    // 结果整串 JSON 被当普通文字渲到画面上。
    // 样式全部走下面的扁平字段（text_color / font_size / border_* / bold_width…）。
    const mat = {
      type: o.subtitle ? 'subtitle' : 'text',
      content: text,
      words: {},
      combo_info: { text_templates: [] },
      caption_template_info: {
        category_id: '',
        category_name: '',
        effect_id: '',
        resource_id: '',
        resource_name: '',
      },
      layer_weight: 1,
      line_spacing: Number(o.lineSpacing) >= 0 ? Number(o.lineSpacing) : 0.02,
      letter_spacing: Number(o.letterSpacing) || 0,
      text_color: color.toUpperCase(),
      font_size: size,
      alignment: Number.isInteger(o.align) ? o.align : 1,
      initial_scale: 1,
      check_flag: 15,
      force_apply_line_max_width: true,
      is_rich_text: false,
      bold_width: o.bold ? 0.08 : 0,
      italic_degree: o.italic ? 1 : 0,
      underline: false,
      has_shadow: false,
      background_color: '',
      background_alpha: 1,
      background_style: 0,
      background_round_radius: 0,
      border_alpha: 1,
      border_color: String(o.strokeColor || '#000000').toUpperCase(),
      border_width: o.strokeColor ? Number(o.strokeWidth) || 0.08 : 0,
    }
    if (o.background) {
      mat.background_color = String(o.background).toUpperCase()
      mat.background_style = 1
      mat.check_flag = 31
    }
    if (o.fontPath) {
      mat.font_path = String(o.fontPath)
      if (o.fontId) {
        mat.font_resource_id = String(o.fontId)
        mat.font_source_platform = 1
        mat.font_title = String(o.fontTitle || '')
        mat.fonts = [
          {
            id: newId(),
            resource_id: String(o.fontId),
            source_platform: 1,
            path: String(o.fontPath),
            effect_id: String(o.fontId),
            title: String(o.fontTitle || ''),
          },
        ]
      }
    }
    const mid = this._push('texts', mat)

    const seg = this._segment(track, startUs, durUs)
    seg.material_id = mid
    seg.clip = {
      alpha: 1,
      flip: { horizontal: false, vertical: false },
      rotation: 0,
      scale: { x: Number(o.scale) || 1, y: Number(o.scale) || 1 },
      transform: { x: Number(o.x) || 0, y: Number(o.y) || 0 },
    }
    return seg
  }

  // ---------------------------------------------------------------- 转场

  /**
   * 转场。挂在**前一段**上（剪映的语义：这段和下一段之间的过渡）。
   *
   * 时长不能超过相邻两段较短那段的一半，否则剪映算不出重叠区间，
   * 会把这个转场静默丢掉 —— 所以这里主动夹一下。
   */
  addTransition(seg, nextSeg, template, durationSec = 0.4) {
    if (!seg || !nextSeg || !template) return null
    const cur = Number(seg.target_timerange?.duration) || 0
    const nxt = Number(nextSeg.target_timerange?.duration) || 0
    const cap = Math.floor(Math.min(cur, nxt) / 2)
    if (cap < 2) return null
    let dur = this.snapEvenFrames(durationSec)
    if (dur > cap) dur = cap % 2 === 0 ? cap : cap - 1
    if (dur < 2) return null

    const m = JSON.parse(JSON.stringify(template))
    m.type = 'transition'
    m.duration = dur
    m.is_overlap = true
    const id = this._push('transitions', m)
    seg.extra_material_refs.push(id)
    return id
  }

  // ---------------------------------------------------------------- 动效

  /** 入场/出场/循环动画。同一个 slot 只能有一个，重复挂剪映只认最后一个。 */
  addAnimation(seg, template, slot = 'in', durationSec = 0.5) {
    if (!seg || !template) return null
    const dur = us(Math.max(0.1, Number(durationSec) || 0.5))
    const anim = JSON.parse(JSON.stringify(template))
    anim.type = String(slot)
    anim.duration = dur
    const mid = this._push('material_animations', {
      animations: [anim],
      type: 'sticker_animation',
    })
    seg.extra_material_refs.unshift(mid)
    return mid
  }

  // ---------------------------------------------------------------- 关键帧

  /**
   * 关键帧。
   *
   * points = [{ t: 秒（片段内相对时间）, v: 数值 }]，必须递增且不超过片段长度。
   * scale 要写两份（ScaleX + ScaleY），只写一份在剪映里会变成单轴拉伸。
   */
  addKeyframes(seg, prop, points = []) {
    const map = {
      x: 'KFTypePositionX',
      y: 'KFTypePositionY',
      scale: 'KFTypeScaleX',
      rotation: 'KFTypeRotation',
      opacity: 'KFTypeAlpha',
      volume: 'KFTypeVolume',
    }
    const type = map[String(prop)]
    if (!type) throw new Error(`不认识的关键帧属性：${prop}`)
    const dur = Number(seg.target_timerange?.duration) || 0
    const list = []
    let last = -1
    for (const p of points) {
      const t = Math.round((Number(p?.t) || 0) * 1e6)
      if (t < last) throw new Error(`关键帧时间必须递增（${prop} 在 ${t / 1e6}s 处回退了）`)
      if (dur > 0 && t > dur) throw new Error(`关键帧 ${t / 1e6}s 超出片段长度 ${(dur / 1e6).toFixed(2)}s`)
      last = t
      list.push({
        id: newId(),
        time_offset: t,
        left_control: { x: 0, y: 0 },
        right_control: { x: 0, y: 0 },
        values: [Number(p?.v) || 0],
        curveType: 'Line',
        graphID: '',
      })
    }
    if (!list.length) return []
    if (!Array.isArray(seg.common_keyframes)) seg.common_keyframes = []
    const made = []
    const one = (pt) => {
      const id = newId()
      // material_id 写所属素材 id（剪映分组定位用，别留空）；X/Y 两组各自生成新的 keyframe id（避免 id 冲突）
      const listCopy = list.map((k) => ({ ...k, id: newId(), left_control: { ...k.left_control }, right_control: { ...k.right_control }, values: [...k.values] }))
      seg.common_keyframes.push({ id, material_id: seg.material_id || '', property_type: pt, keyframe_list: listCopy })
      made.push(id)
    }
    one(type)
    if (type === 'KFTypeScaleX') one('KFTypeScaleY')
    return made
  }

  // ---------------------------------------------------------------- 特效 / 滤镜 / 贴纸

  /** 挂在片段上的画面特效（作用于这一段，不是整轨）。 */
  addEffectOn(seg, template) {
    if (!seg || !template) return null
    const m = JSON.parse(JSON.stringify(template))
    m.type = 'video_effect'
    m.value = 1
    m.apply_target_type = 0
    const id = this._push('video_effects', m)
    seg.extra_material_refs.push(id)
    return id
  }

  /** 整轨特效/滤镜：自己占一段，作用范围是它的时间区间。 */
  addTrackEffect(track, template, startSec, durSec) {
    const [startUs, durUs] = this.snap(startSec, durSec)
    const m = JSON.parse(JSON.stringify(template))
    let bucket
    if (track.type === 'filter') {
      m.type = 'filter'
      m.value = 1
      bucket = 'effects'
    } else {
      m.type = 'video_effect'
      m.value = 1
      m.apply_target_type = 2
      bucket = 'video_effects'
    }
    const mid = this._push(bucket, m)
    const seg = this._segment(track, startUs, durUs)
    seg.material_id = mid
    return seg
  }

  /** 贴纸。 */
  addSticker(track, template, o = {}) {
    const [startUs, durUs] = this.snap(o.start, o.duration)
    const m = JSON.parse(JSON.stringify(template))
    const mid = this._push('stickers', m)
    const seg = this._segment(track, startUs, durUs)
    seg.material_id = mid
    seg.clip = {
      alpha: 1,
      flip: { horizontal: false, vertical: false },
      rotation: 0,
      scale: { x: Number(o.scale) || 1, y: Number(o.scale) || 1 },
      transform: { x: Number(o.x) || 0, y: Number(o.y) || 0 },
    }
    return seg
  }

  // ---------------------------------------------------------------- 输出

  /** 整条时间线多长（微秒）。取所有轨道最右端。 */
  durationUs() {
    let end = 0
    for (const t of this.tracks) {
      for (const s of t.segments) {
        const e = (Number(s?.target_timerange?.start) || 0) + (Number(s?.target_timerange?.duration) || 0)
        if (e > end) end = e
      }
    }
    return end
  }

  /** 生成 draft_content.json 的内容（对象，不是字符串）。 */
  toContent() {
    return {
      canvas_config: { height: this.height, ratio: 'original', width: this.width },
      color_space: 0,
      config: {
        adjust_max_index: 1,
        extract_audio_last_index: 1,
        lyrics_recognition_id: '',
        lyrics_sync: true,
        lyrics_taskinfo: [],
        material_save_mode: 0,
        original_sound_last_index: 1,
        record_audio_last_index: 1,
        sticker_max_index: 1,
        subtitle_recognition_id: '',
        subtitle_sync: true,
        subtitle_taskinfo: [],
        video_mute: false,
        attachment_info: [],
        combination_max_index: 1,
        export_range: null,
        maintrack_adsorb: true,
        system_font_list: [],
        zoom_info_params: null,
      },
      cover: null,
      create_time: 0,
      duration: this.durationUs(),
      extra_info: null,
      fps: this.fps,
      group_container: null,
      id: newId(),
      keyframes: { adjusts: [], audios: [], effects: [], filters: [], handwrites: [], stickers: [], texts: [], videos: [] },
      last_modified_platform: { ...PLATFORM },
      materials: this.materials,
      mutable_config: null,
      name: '',
      new_version: NEW_VERSION,
      platform: { ...PLATFORM },
      relationships: [],
      tracks: this.tracks,
      update_time: 0,
      version: DRAFT_FORMAT_VERSION,
      // 下面几个是剪映 4.5.1 打开草稿时自己补的，直接写上省一次改写
      free_render_index_mode_on: false,
      keyframe_graph_list: [],
      render_index_track_mode_on: false,
      retouch_cover: null,
      source: 'default',
      static_cover_image_path: '',
    }
  }
}
