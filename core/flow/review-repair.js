/**
 * 剧本 / 分镜的 review-and-repair 闭环 —— 把剪辑师那套搬到前期。
 *
 * 剪辑师已经有：write_edl → preview_edl（校验挡回）→ render → 审片 → 不合格回改。
 * 前期（剧本、镜头表）以前是「模型吐完就写进项目，人眼才发现漏镜/台词超时/角色穿帮」。
 * 这里做**确定性**的 lint：不调模型、不花钱，先把能机器判的问题挡下来，
 * 给出结构化 repair 补丁；repairShotTable 只改数据不重新生成，绝不碰余额。
 *
 * 为什么放在这：用户「一镜一镜看了没问题再生成下一镜」—— 生成图之前
 * 先过这张表，表里不合格的镜就别送去出图。
 *
 * 纯本地、零模型、零网络。
 */
export const CHARS_PER_SECOND = 4.8 // 中文旁白/台词经验语速，跟 core/flow 其它地方一致
const MIN_SHOT_SECONDS = 0.8
const MAX_SHOT_SECONDS = 12
const MAX_LINE_CHARS = 120

const s = (v) => (v == null ? '' : String(v))
const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const has = (v) => s(v).trim().length > 0

/** 取一个镜的标准化视图，兼容 shots / storyboard / 镜头表几种字段命名。 */
export function normShot(raw, i = 0) {
  const o = raw && typeof raw === 'object' ? raw : {}
  const dur = n(o.duration ?? o.seconds ?? o.sec ?? o.durationSec)
  const line = Array.isArray(o.lines) ? o.lines.map((entry) => s(entry?.text)).filter(Boolean).join(' ') : s(o.line ?? o.dialogue ?? o.narration ?? o.voice ?? o.台词 ?? o.旁白)
  const visual = s(o.visual ?? o.visualEn ?? o.visualZh ?? o.frameEn ?? o.description ?? o.desc ?? o.画面 ?? o.prompt)
  return {
    id: s(o.id ?? o.shotId ?? o.镜号 ?? `S${String(i + 1).padStart(2, '0')}`),
    duration: dur,
    line,
    visual,
    shot: s(o.shot ?? o.shotSize ?? o.size ?? o.景别),
    transition: s(o.transition ?? o.转场),
    characters: (Array.isArray(o.characters) ? o.characters : Array.isArray(o.refCharacters) ? o.refCharacters : []).map(s),
    chapterId: s(o.chapterId ?? o.chapter ?? ''),
    index: i,
  }
}

/**
 * lintShotTable(shots) —— 逐镜体检。返回 {ok, issues[], stats}。
 * 每条 issue 带 shotId + field + level + message + fix（可直接喂 repair）。
 */
export function lintShotTable(shots, { charsPerSecond = CHARS_PER_SECOND } = {}) {
  const list = Array.isArray(shots) ? shots.map((x, i) => normShot(x, i)) : []
  const issues = []
  const add = (shot, field, level, message, fix) =>
    issues.push({ shotId: shot.id, index: shot.index, field, level, message, fix })

  if (!list.length) return { ok: false, issues: [{ shotId: '', index: -1, field: 'shots', level: 'error', message: '镜头表是空的', fix: '先生成镜头表' }], stats: { shots: 0, errors: 1, warnings: 0, totalSeconds: 0 } }

  // 镜号重复
  const ids = new Set()
  for (const sh of list) {
    if (ids.has(sh.id)) add(sh, 'id', 'error', `镜号 ${sh.id} 重复`, { op: 'renumber', shotId: sh.id })
    ids.add(sh.id)
  }

  let totalSeconds = 0
  for (const sh of list) {
    // 画面描述
    if (!has(sh.visual)) add(sh, 'visual', 'error', '没有画面描述，出图会靠模型瞎猜', { op: 'set', shotId: sh.id, field: 'visual', value: null })
    else if (sh.visual.trim().length < 12) add(sh, 'visual', 'warn', '画面描述偏薄（frameEn 薄是已知问题），建议补主体/动作/环境/光线', { op: 'expand', shotId: sh.id, field: 'visual' })

    // 时长
    if (sh.duration == null) add(sh, 'duration', 'error', '没写时长', { op: 'set', shotId: sh.id, field: 'duration', value: null })
    else if (sh.duration < MIN_SHOT_SECONDS) add(sh, 'duration', 'error', `时长 ${sh.duration}s 短于 ${MIN_SHOT_SECONDS}s`, { op: 'set', shotId: sh.id, field: 'duration', value: MIN_SHOT_SECONDS })
    else if (sh.duration > MAX_SHOT_SECONDS) add(sh, 'duration', 'warn', `时长 ${sh.duration}s 偏长，建议拆镜`, { op: 'split', shotId: sh.id })
    if (sh.duration != null) totalSeconds += sh.duration

    // 台词与时长是否对得上（只提醒，不硬改台词）
    if (has(sh.line)) {
      const need = sh.line.replace(/\s+/g, '').length / charsPerSecond
      if (sh.line.length > MAX_LINE_CHARS) add(sh, 'line', 'warn', `台词 ${sh.line.length} 字过长`, { op: 'shorten', shotId: sh.id, field: 'line' })
      if (sh.duration != null && need > sh.duration + 0.3) {
        add(sh, 'duration', 'warn', `台词约需 ${need.toFixed(1)}s，本镜只有 ${sh.duration}s`, {
          op: 'set', shotId: sh.id, field: 'duration', value: Math.ceil(need * 10) / 10,
        })
      }
    }
    if (!has(sh.shot)) add(sh, 'shot', 'warn', '没写景别', { op: 'set', shotId: sh.id, field: 'shot', value: null })
  }

  const errors = issues.filter((x) => x.level === 'error').length
  const warnings = issues.filter((x) => x.level === 'warn').length
  return {
    ok: errors === 0,
    issues,
    stats: { shots: list.length, errors, warnings, totalSeconds: Math.round(totalSeconds * 100) / 100 },
  }
}

/**
 * repairShotTable(shots, {issues, autoFix:'safe'|'none'})
 * 只做**安全**的确定性修补（补时长下限、按台词估时长、镜号重编），
 * 不写画面文案、不调模型、不生成任何图片 —— 补不了的列进 unfixed 交回模型/人。
 * 返回 {shots, applied[], unfixed[]}，不改入参。
 */
export function repairShotTable(shots, { issues, autoFix = 'safe' } = {}) {
  const out = (Array.isArray(shots) ? shots : []).map((x) => ({ ...(x && typeof x === 'object' ? x : {}) }))
  const list = issues || lintShotTable(out).issues
  const applied = [], unfixed = []
  const cps = CHARS_PER_SECOND

  for (const it of list) {
    const fix = it.fix || {}
    if (autoFix !== 'safe' || it.level === 'warn' && fix.op === 'expand') { unfixed.push(it); continue }
    const idx = out.findIndex((x, i) => s(x?.id ?? x?.shotId ?? x?.镜号 ?? `S${String(i + 1).padStart(2, '0')}`) === it.shotId)
    if (idx < 0) { unfixed.push(it); continue }
    const row = out[idx]
    if (fix.op === 'set' && fix.value != null) {
      row[fix.field] = fix.value
      applied.push({ shotId: it.shotId, field: fix.field, value: fix.value })
    } else if (fix.op === 'renumber') {
      // 重复镜号：往后找一个没用过的
      const used = new Set(out.map((x, i) => s(x?.id ?? x?.shotId ?? `S${String(i + 1).padStart(2, '0')}`)))
      let k = out.length + 1, next = ''
      do { next = `S${String(k++).padStart(2, '0')}` } while (used.has(next))
      row.id = next
      applied.push({ shotId: it.shotId, field: 'id', value: next })
    } else if (fix.op === 'set' && fix.field === 'duration' && fix.value == null) {
      // 缺时长：按台词估，没台词给 3s
      const line = normShot(row).line
      const est = line ? Math.max(MIN_SHOT_SECONDS, Math.ceil((line.replace(/\s+/g, '').length / cps) * 10) / 10) : 3
      row.duration = est
      applied.push({ shotId: it.shotId, field: 'duration', value: est })
    } else {
      unfixed.push(it)
    }
  }
  return { shots: out, applied, unfixed }
}

/**
 * reviewAndRepair(shots, {passes=2}) —— 审 → 补 → 再审，最多两轮。
 * 返回 {ok, shots, rounds:[{pass, errors, warnings}], remaining[]}。
 * remaining 里是机器补不了、必须模型/人改的（主要是画面描述偏薄/缺文案）。
 * 调用方约定：ok=false 就**别把这一批送去除图**，正好落实「一镜一镜看了没问题再生成下一镜」。
 */
export function reviewAndRepair(shots, { passes = 2, charsPerSecond = CHARS_PER_SECOND } = {}) {
  let cur = Array.isArray(shots) ? shots.map((x) => ({ ...(x && typeof x === 'object' ? x : {}) })) : []
  const rounds = []
  let last = null
  for (let pass = 1; pass <= Math.max(1, passes); pass++) {
    const lint = lintShotTable(cur, { charsPerSecond })
    rounds.push({ pass, errors: lint.stats.errors, warnings: lint.stats.warnings })
    last = lint
    if (lint.ok) break
    if (pass === passes) break
    const rep = repairShotTable(cur, { issues: lint.issues })
    cur = rep.shots
    // 全都没补动就别空转
    if (!rep.applied.length) break
  }
  return {
    ok: Boolean(last?.ok),
    shots: cur,
    rounds,
    remaining: (last?.issues || []).filter((x) => x.level === 'error'),
    stats: last?.stats ?? { shots: 0, errors: 1, warnings: 0, totalSeconds: 0 },
  }
}

/** 剧本阶段的轻量体检（章节数量、每章台词量、空章）。 */
export function lintScript(chapters) {
  const list = Array.isArray(chapters) ? chapters : []
  const issues = []
  if (!list.length) issues.push({ level: 'error', message: '没有章节' })
  list.forEach((c, i) => {
    const o = c && typeof c === 'object' ? c : {}
    const body = s(o.text ?? o.script ?? o.content ?? o.body ?? '')
    if (!body.trim()) issues.push({ level: 'error', chapterId: s(o.id ?? i + 1), message: '章节正文为空', fix: { op: 'write', chapterId: s(o.id ?? i + 1) } })
    else if (body.length < 200) issues.push({ level: 'warn', chapterId: s(o.id ?? i + 1), message: `章节只有 ${body.length} 字，偏短`, fix: { op: 'expand', chapterId: s(o.id ?? i + 1) } })
  })
  return { ok: !issues.some((x) => x.level === 'error'), issues, chapters: list.length }
}
