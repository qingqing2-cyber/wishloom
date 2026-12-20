/**
 * 情绪感知配音（借 DramaClaw「情绪感知语音」+「文字描述音色→存进角色槽」）。
 *
 * 软件已有 voiceProfile / promptLineEmotions 雏形，这里补一层**确定性**映射：
 * 一句台词 → 情绪标签 → edge-tts 可用的 rate / pitch / volume / 停顿 / 音频标签。
 * 只产参数，不合成音频、不调任何 TTS 服务（不动余额）。
 *
 * 纯本地、零模型、零网络。
 */
const s = (v) => (v == null ? '' : String(v))
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const arr = (v) => (Array.isArray(v) ? v : [])

/** 情绪档：rate/pitch/volume 是相对百分比，pause 是该句后的停顿秒数。 */
export const EMOTION_PRESETS = {
  平静:   { rate: '+0%',   pitch: '+0Hz',  volume: '+0%',   pause: 0.25, tag: '' },
  叙述:   { rate: '+0%',   pitch: '+0Hz',  volume: '+0%',   pause: 0.3,  tag: '' },
  开心:   { rate: '+8%',   pitch: '+12Hz', volume: '+4%',   pause: 0.2,  tag: '[cheerful]' },
  兴奋:   { rate: '+14%',  pitch: '+18Hz', volume: '+8%',   pause: 0.15, tag: '[excited]' },
  害羞:   { rate: '-4%',   pitch: '+8Hz',  volume: '-8%',   pause: 0.4,  tag: '[shy]' },
  温柔:   { rate: '-6%',   pitch: '+4Hz',  volume: '-4%',   pause: 0.45, tag: '[gently]' },
  悲伤:   { rate: '-12%',  pitch: '-10Hz', volume: '-8%',   pause: 0.6,  tag: '[sad]' },
  哭腔:   { rate: '-10%',  pitch: '-6Hz',  volume: '-6%',   pause: 0.7,  tag: '[crying]' },
  生气:   { rate: '+12%',  pitch: '-8Hz',  volume: '+12%',  pause: 0.2,  tag: '[angry]' },
  愤怒:   { rate: '+16%',  pitch: '-12Hz', volume: '+16%',  pause: 0.15, tag: '[angry]' },
  害怕:   { rate: '+6%',   pitch: '+14Hz', volume: '-6%',   pause: 0.5,  tag: '[fearful]' },
  惊讶:   { rate: '+10%',  pitch: '+20Hz', volume: '+6%',   pause: 0.35, tag: '[surprised]' },
  嘲讽:   { rate: '-2%',   pitch: '-4Hz',  volume: '+2%',   pause: 0.4,  tag: '[sarcastic]' },
  低语:   { rate: '-14%',  pitch: '-8Hz',  volume: '-16%',  pause: 0.5,  tag: '[whispering]' },
  坚定:   { rate: '+2%',   pitch: '-4Hz',  volume: '+4%',   pause: 0.3,  tag: '[determined]' },
  疲惫:   { rate: '-12%',  pitch: '-10Hz', volume: '-10%',  pause: 0.6,  tag: '[tired]' },
}

/** 从文本里认情绪：显式 [情绪] 标签优先，其次括号舞台提示，再关键词、标点。 */
export function parseLineEmotion(text) {
  const t = s(text)
  const bracket = t.match(/\[([\u4e00-\u9fa5]{1,6})\]/)
  if (bracket && EMOTION_PRESETS[bracket[1]]) return { emotion: bracket[1], source: 'tag', text: t.replace(bracket[0], '').trim() }
  const paren = t.match(/[（(]([\u4e00-\u9fa5]{1,8})[）)]/)
  if (paren && EMOTION_PRESETS[paren[1]]) return { emotion: paren[1], source: 'stage', text: t.replace(paren[0], '').trim() }

  const rules = [
    [/哭|泪|呜咽|抽泣/, '哭腔'], [/怒|混蛋|滚|住口|岂有此理/, '愤怒'],
    [/怕|别过来|救命|颤抖/, '害怕'], [/哈+|笑|太好了|万岁|开心/, '开心'],
    [/！{2,}|居然|竟然|什么\?|真的吗/, '惊讶'], [/哼|呵|讽刺|可笑/, '嘲讽'],
    [/对不起|伤心|难过|再也|走了/, '悲伤'], [/喜欢|羞|脸红|嗯…/, '害羞'],
    [/一定|绝不|必须|我保证/, '坚定'], [/累|困|算了|没力气/, '疲惫'],
    [/嘘|悄悄|小声|别告诉/, '低语'], [/乖|轻轻|抱|没事的/, '温柔'],
  ]
  for (const [re, emo] of rules) if (re.test(t)) return { emotion: emo, source: 'keyword', text: t }
  if (/!{2,}|！{2,}/.test(t)) return { emotion: '兴奋', source: 'punct', text: t }
  if (/…{2,}|\.{3,}/.test(t)) return { emotion: '低语', source: 'punct', text: t }
  return { emotion: '平静', source: 'default', text: t }
}

/** 一句 → 完整 TTS 参数。voiceId 从角色槽透传，不在这里选音色。 */
export function voiceParamsFor(line, { voiceId = '', emotion = null, overrides = {} } = {}) {
  const detected = parseLineEmotion(line)
  const parsed = emotion ? { ...detected, emotion: s(emotion), source: 'explicit' } : detected
  const base = EMOTION_PRESETS[parsed.emotion] || EMOTION_PRESETS['平静']
  const o = obj(overrides)
  return {
    voiceId: s(voiceId || o.voiceId),
    emotion: parsed.emotion,
    source: parsed.source,
    text: parsed.text,
    rate: s(o.rate || base.rate),
    pitch: s(o.pitch || base.pitch),
    volume: s(o.volume || base.volume),
    pauseAfter: typeof o.pauseAfter === 'number' ? o.pauseAfter : base.pause,
    audioTag: base.tag,
    ssmlHint: `${base.tag}${parsed.text}`.trim(),
  }
}

/**
 * buildEmotionTrack(shots, {voiceMap}) —— 一章/一集的配音轨。
 * voiceMap: {角色名: voiceId}；每条带 shotId / at（按镜时长累加）/ params。
 * 只算时间轴，不合成。
 */
export function buildEmotionTrack(shots, { voiceMap = {}, defaultVoice = '' } = {}) {
  const map = obj(voiceMap)
  let at = 0
  const cues = []
  arr(shots).forEach((raw, i) => {
    const sh = obj(raw)
    const dur = typeof sh.duration === 'number' && Number.isFinite(sh.duration) ? Math.max(0, sh.duration) : 3
    const entries = Array.isArray(sh.lines) && sh.lines.length ? sh.lines : [{ text: sh.line ?? sh.dialogue ?? sh.narration ?? sh.旁白 ?? sh.台词, who: sh.speaker ?? sh.character ?? sh.who }]
    const weight = entries.reduce((total, entry) => total + s(entry?.text).trim().length, 0)
    let offset = 0
    entries.forEach((entry, lineIndex) => {
      const line = s(entry?.text)
      const who = s(entry?.who ?? entry?.speaker ?? '')
      if (!line.trim()) return
      const duration = weight ? dur * line.trim().length / weight : 0
      const voiceId = entry.voice || map[who] || defaultVoice
      cues.push({
        shotId: s(sh.id ?? sh.shotId ?? `S${String(i + 1).padStart(2, '0')}`),
        lineIndex,
        at: Math.round((at + offset) * 100) / 100,
        duration: Math.round(duration * 100) / 100,
        speaker: who,
        line: line.trim(),
        ...voiceParamsFor(line, { voiceId, emotion: entry.emotion || null, overrides: entry.voiceParams || {} }),
      })
      offset += duration
    })
    at += dur
  })
  return { totalSeconds: Math.round(at * 100) / 100, cues }
}

export function speechParamsFor(line, { baseRate = '' } = {}) {
  const entry = obj(line)
  if (!entry.voiceParams && !entry.emotion) return { text: s(entry.text), rate: baseRate, emotion: '' }
  const params = voiceParamsFor(entry.text, { emotion: entry.emotion || entry.voiceParams?.emotion, overrides: entry.voiceParams })
  const speed = (value) => typeof value === 'number' ? value : 1 + (Number.parseFloat(value) || 0) / 100
  const percent = Math.round((speed(baseRate) * speed(params.rate) - 1) * 100)
  return { ...params, rate: (percent >= 0 ? '+' : '') + percent + '%' }
}

/** 摘要：情绪分布 / 用了哪些音色 / 总停顿。 */
export function trackSummary(track) {
  const cues = arr(obj(track).cues)
  const byEmotion = {}, voices = new Set()
  let pause = 0
  for (const c of cues) {
    byEmotion[c.emotion] = (byEmotion[c.emotion] || 0) + 1
    if (c.voiceId) voices.add(c.voiceId)
    pause += typeof c.pauseAfter === 'number' ? c.pauseAfter : 0
  }
  return {
    cues: cues.length,
    totalSeconds: obj(track).totalSeconds ?? 0,
    byEmotion,
    voices: [...voices],
    pauseSeconds: Math.round(pause * 100) / 100,
    needsVoiceMap: cues.some((c) => !c.voiceId),
  }
}
