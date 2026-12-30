/**
 * 许愿台手机端 · 短剧页（2026-12-20 重做：资产补全 + 排版）
 *
 *   短剧项目列表（project:list + project:cover）
 *     └ 项目页：概览 | 分镜 | 角色 | 图片 | 视频 | 成片 | 建议
 *         概览：画幅/时长/风格 + 完成度进度（剧本/台词/图/视频/配音）+ 简介 + 大纲
 *         分镜：章节列表 → 章节内镜头卡（图/视频/高清/尾帧/音频/字幕/画面/台词）
 *         角色：角色卡（头像/展示图/身份/性格）+ 编辑
 *         图片：全部有图镜头的网格 → 点开大图
 *         视频：全部有视频的镜头（可直接播）
 *         成片：films 成片列表（可直接播）
 *         建议：editPlans 剪辑建议
 *   生成类动作（出图 / 出视频 / 配音 / 重写）走「让 Agent 做」→ 对话页发指令，在电脑上执行
 */
import { rpc } from './api.js'
import * as U from './ui.js'

const { h } = U

const TABS = [
  ['overview', '概览'],
  ['shots', '分镜'],
  ['chars', '角色'],
  ['images', '图片'],
  ['videos', '视频'],
  ['films', '成片'],
  ['music', '音乐'],
  ['plans', '建议'],
]

export function createDrama(ctx) {
  const { S } = ctx
  let rootEl = null
  /** list → project（tab=overview|shots|chars|images|videos|films|plans）→ shots（chapterId） */
  const nav = { level: 'list', projectId: '', tab: 'overview', chapterId: '' }
  let projects = null
  let projectsErr = ''
  let loading = ''
  let project = null
  let projectErr = ''
  let coverMap = {}
  let expandedOutline = false

  const btn = (text, cls, fn) => h('button', { class: `btn mini ${cls || ''}`, type: 'button', onclick: fn }, text)

  function topBar(title, onBack) {
    const bar = h('div', { class: 'subbar' })
    if (onBack) bar.appendChild(h('button', { class: 'btn mini ghost', type: 'button', onclick: onBack }, '‹ 返回'))
    bar.appendChild(h('div', { class: 'subbar-title', text: title }))
    return bar
  }

  function paint() {
    const root = rootEl
    if (!root) return
    U.clear(root)
    if (nav.level === 'list') return paintList(root)
    if (nav.level === 'project') return paintProject(root)
    return paintShots(root)
  }

  // ────────────────────────────────────────────── 小工具

  /** 媒体字段可能是字符串 / {versions,current} / 布尔；统一取出当前文件。 */
  function fileOf(v) {
    if (!v) return ''
    if (typeof v === 'string') return v
    if (typeof v === 'object') return U.currentFile(v)
    return ''
  }

  function statsOf(p) {
    const shots = Array.isArray(p.shots) ? p.shots : []
    const chars = Array.isArray(p.characters) ? p.characters : []
    const chapters = Array.isArray(p.chapters) ? p.chapters : []
    const n = (fn) => shots.filter(fn).length
    return {
      chapters: chapters.length,
      shots: shots.length,
      chars: chars.length,
      script: n((s) => s.visualZh || s.visualEn),
      lines: n((s) => (Array.isArray(s.lines) && s.lines.length) || s.scriptLinesText),
      image: n((s) => Boolean(fileOf(s.image))),
      video: n((s) => Boolean(fileOf(s.video))),
      audio: n((s) => Boolean(fileOf(s.audio))),
      films: Array.isArray(p.films) ? p.films.length : 0,
      music: Array.isArray(p.music) ? p.music.length : 0,
      plans: Array.isArray(p.editPlans) ? p.editPlans.length : 0,
    }
  }

  function bar(label, done, total) {
    const pct = total ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0
    return h('div', { class: 'pg-row' },
      h('div', { class: 'pg-head' }, h('span', { text: label }), h('span', { class: 'pg-num', text: `${done}/${total}` })),
      h('div', { class: 'pg-track' }, h('div', { class: `pg-fill${pct >= 100 ? ' full' : ''}`, style: { width: `${pct}%` } })),
    )
  }

  function outlineText(o) {
    if (!o) return ''
    if (typeof o === 'string') return o.trim()
    if (Array.isArray(o)) {
      return o.map((x) => (typeof x === 'string' ? x : x?.text || x?.summary || x?.name || '')).filter(Boolean).join('\n').trim()
    }
    if (typeof o === 'object') {
      const parts = []
      for (const [k, v] of Object.entries(o)) {
        if (v == null || v === '') continue
        if (typeof v === 'string') parts.push(`${k}：${v}`)
        else if (Array.isArray(v)) parts.push(`${k}：${v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' / ')}`)
        else parts.push(`${k}：${JSON.stringify(v)}`)
      }
      return parts.join('\n').slice(0, 4000)
    }
    return ''
  }

  function fmtDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0))
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }

  function emptyState(body, title, sub) {
    body.appendChild(h('div', { class: 'empty' }, h('div', { text: title }), sub ? h('div', { class: 'hint', text: sub }) : null))
  }

  // ────────────────────────────────────────────── 项目列表

  async function loadProjects() {
    loading = 'projects'
    projectsErr = ''
    try {
      const all = await rpc('project:list')
      projects = (Array.isArray(all) ? all : []).filter((p) => (p.mode || 'drama') !== 'novel')
      loading = ''
      if (rootEl && nav.level === 'list') paint()
      // 封面一个个异步取（失败不影响列表）
      for (const p of projects.slice(0, 40)) {
        rpc('project:cover', p.id)
          .then((r) => {
            const f = r?.file || r?.data?.file || ''
            if (!f) return
            coverMap[p.id] = f
            if (rootEl && nav.level === 'list') {
              const holder = rootEl.querySelector(`[data-cover="${CSS.escape(p.id)}"]`)
              if (holder && !holder.firstChild && holder.getAttribute('data-p') === p.id) {
                holder.appendChild(U.mediaEl(p.id, f, { class: 'cover-img', alt: p.title || '' }))
                U.fillMedia(holder)
              }
            }
          })
          .catch(() => {})
      }
      return
    } catch (e) {
      loading = ''
      projectsErr = e?.message || '读取失败'
      if (rootEl && nav.level === 'list') paint()
    }
  }

  function paintList(root) {
    root.appendChild(h('div', { class: 'page-head' },
      h('div', { class: 'page-title', text: '短剧项目' }),
      btn('刷新', 'ghost', () => loadProjects()),
    ))
    if (projectsErr) {
      root.appendChild(h('div', { class: 'hint err', text: `读不到项目：${projectsErr}` }))
      return
    }
    if (!projects) {
      root.appendChild(h('div', { class: 'empty', text: loading ? '正在读项目…' : '' }))
      return
    }
    if (!projects.length) {
      root.appendChild(h('div', { class: 'empty' },
        h('div', { text: '电脑上还没有短剧项目' }),
        h('div', { class: 'hint', text: '回到「对话」页，让 Agent 帮你从小说拆出一部短剧。' }),
      ))
      return
    }
    const list = h('div', { class: 'cards' })
    for (const p of projects) {
      const cover = h('div', { class: 'cover-box', 'data-cover': p.id, 'data-p': p.id })
      if (coverMap[p.id]) cover.appendChild(U.mediaEl(p.id, coverMap[p.id], { class: 'cover-img', alt: p.title || '' }))
      const card = h('button', { class: 'drama-card', type: 'button', onclick: () => openProject(p) },
        cover,
        h('div', { class: 'drama-info' },
          h('div', { class: 'book-title', text: p.title || p.id }),
          h('div', { class: 'book-meta', text: [`${p.chapterCount || 0} 章`, `${p.shotCount || 0} 镜`, p.aspectRatio || '', p.updatedAt ? `更新 ${U.fmtTime(Date.parse(p.updatedAt) || Number(p.updatedAt) || 0)}` : ''].filter(Boolean).join(' · ') }),
        ),
      )
      list.appendChild(card)
    }
    root.appendChild(list)
    U.fillMedia(list)
  }

  function openProject(p) {
    nav.level = 'project'
    nav.projectId = p.id
    nav.tab = 'overview'
    nav.chapterId = ''
    project = null
    projectErr = ''
    expandedOutline = false
    paint()
    loadProject()
  }

  async function loadProject() {
    const id = nav.projectId
    projectErr = ''
    if (!project) {
      if (rootEl && nav.level !== 'list') paint()
    }
    try {
      const p = await rpc('project:read', id)
      if (nav.projectId !== id) return
      project = p
    } catch (e) {
      if (nav.projectId !== id) return
      projectErr = e?.message || '读取项目失败'
    }
    if (rootEl && nav.level !== 'list') paint()
  }

  // ────────────────────────────────────────────── 项目页

  function paintProject(root) {
    const title = project?.title || (projects || []).find((p) => p.id === nav.projectId)?.title || nav.projectId
    root.appendChild(topBar(title, () => {
      nav.level = 'list'
      nav.projectId = ''
      project = null
      paint()
      if (!projects) loadProjects()
    }))
    if (projectErr) {
      root.appendChild(h('div', { class: 'hint err', text: projectErr }))
      root.appendChild(btn('重试', 'ghost', () => loadProject()))
      return
    }
    if (!project) {
      root.appendChild(h('div', { class: 'empty', text: '正在读项目…' }))
      return
    }
    const st = statsOf(project)
    const tabs = h('div', { class: 'seg-tabs' })
    for (const [key, label] of TABS) {
      const badge = key === 'films' && st.films ? ` ${st.films}` : key === 'music' && st.music ? ` ${st.music}` : key === 'plans' && st.plans ? ` ${st.plans}` : ''
      tabs.appendChild(h('button', {
        class: `seg-tab${nav.tab === key ? ' on' : ''}`, type: 'button',
        onclick: () => { nav.tab = key; paint() },
      }, label + badge))
    }
    root.appendChild(tabs)
    const body = h('div', { class: 'page-body' })
    root.appendChild(body)
    if (nav.tab === 'overview') paintOverview(body)
    else if (nav.tab === 'shots') paintChapters(body)
    else if (nav.tab === 'chars') paintChars(body)
    else if (nav.tab === 'images') paintImages(body)
    else if (nav.tab === 'videos') paintVideos(body)
    else if (nav.tab === 'films') paintFilms(body)
    else if (nav.tab === 'music') paintMusic(body)
    else paintPlans(body)
  }

  // ────────────────────────────────────────────── 概览

  function paintOverview(body) {
    const p = project
    const st = statsOf(p)

    const info = h('div', { class: 'card ov-card' })
    const meta = [p.aspectRatio, p.duration ? `${p.duration} 秒` : '', p.width && p.height ? `${p.width}×${p.height}` : '', p.style || ''].filter(Boolean)
    if (meta.length) info.appendChild(h('div', { class: 'ov-meta', text: meta.join(' · ') }))
    const stats = h('div', { class: 'ov-stats' })
    for (const [label, val] of [['章节', st.chapters], ['镜头', st.shots], ['角色', st.chars], ['图片', st.image], ['视频', st.video], ['成片', st.films]]) {
      stats.appendChild(h('div', { class: 'ov-stat' }, h('b', { text: String(val) }), h('span', { text: label })))
    }
    info.appendChild(stats)
    body.appendChild(info)

    const brief = String(p.novelSummary || p.idea || '').trim()
    if (brief) {
      body.appendChild(h('div', { class: 'card ov-block' },
        h('div', { class: 'ov-block-title', text: '故事简介' }),
        h('div', { class: 'ov-text', text: brief.length > 260 ? `${brief.slice(0, 260)}…` : brief }),
      ))
    }

    const pg = h('div', { class: 'card ov-block' })
    pg.appendChild(h('div', { class: 'ov-block-title', text: '完成度' }))
    pg.appendChild(bar('剧本 · 画面描述', st.script, st.shots))
    pg.appendChild(bar('台词', st.lines, st.shots))
    pg.appendChild(bar('图片', st.image, st.shots))
    pg.appendChild(bar('视频', st.video, st.shots))
    pg.appendChild(bar('配音', st.audio, st.shots))
    body.appendChild(pg)

    const outline = outlineText(p.outline)
    if (outline) {
      const long = outline.length > 320 && !expandedOutline
      body.appendChild(h('div', { class: 'card ov-block' },
        h('div', { class: 'ov-block-title', text: '大纲' }),
        h('div', { class: 'ov-text', text: long ? `${outline.slice(0, 320)}…` : outline }),
        outline.length > 320
          ? h('button', { class: 'btn mini ghost', type: 'button', onclick: () => { expandedOutline = !expandedOutline; paint() } }, expandedOutline ? '收起' : '展开全部')
          : null,
      ))
    }

    const acts = h('div', { class: 'ov-acts' })
    acts.appendChild(btn('让 Agent 看进度', 'ghost', () => ctx.gotoChat(p.id, '看一下这个短剧项目现在的进度，接下来该做什么？先告诉我，再动手。')))
    acts.appendChild(btn('让 Agent 拆分镜', 'ghost', () => ctx.gotoChat(p.id, '给这个项目还没拆分镜的章节拆分镜。')))
    acts.appendChild(btn('让 Agent 配音', 'ghost', () => ctx.gotoChat(p.id, '给还没配音的镜头配音。')))
    body.appendChild(acts)
  }

  // ────────────────────────────────────────────── 分镜（章节 → 镜头）

  function chaptersOf(p) {
    const chapters = Array.isArray(p.chapters) ? p.chapters : []
    const shots = Array.isArray(p.shots) ? p.shots : []
    const byId = new Map(shots.map((s) => [s.id, s]))
    const groups = []
    const used = new Set()
    for (const c of chapters) {
      const arr = (Array.isArray(c.shotIds) ? c.shotIds : []).map((sid) => byId.get(sid)).filter(Boolean)
      for (const s of arr) used.add(s.id)
      groups.push({ id: c.id, name: c.name || c.id, summary: c.summary || '', shots: arr })
    }
    const rest = shots.filter((s) => !used.has(s.id))
    if (rest.length) groups.push({ id: '__rest', name: '未分章镜头', summary: '', shots: rest })
    return groups
  }

  function paintChapters(body) {
    const p = project
    const st = statsOf(p)
    const groups = chaptersOf(p)
    const brief = h('div', { class: 'row-between' })
    brief.appendChild(h('span', { class: 'hint', text: `共 ${st.chapters} 章 · ${st.shots} 镜 · ${st.chars} 个角色` }))
    brief.appendChild(btn('让 Agent 处理', 'ghost', () => ctx.gotoChat(p.id, '看一下这个短剧项目现在的进度，接下来该做什么？先告诉我，再动手。')))
    body.appendChild(brief)
    if (!groups.length) {
      emptyState(body, '还没有章节和分镜', '可以让 Agent 从小说原文拆章、拆镜。')
      return
    }
    const list = h('div', { class: 'list' })
    for (const g of groups) {
      const imgN = g.shots.filter((s) => fileOf(s.image)).length
      const vidN = g.shots.filter((s) => fileOf(s.video)).length
      const firstShot = g.shots.find((s) => fileOf(s.image))
      const thumb = firstShot ? U.mediaEl(p.id, fileOf(firstShot.image), { class: 'chap-thumb', alt: '' }) : null
      const bits = [`${g.shots.length} 镜`]
      if (imgN) bits.push(`图 ${imgN}`)
      if (vidN) bits.push(`视频 ${vidN}`)
      if (g.summary) bits.push(String(g.summary).slice(0, 20))
      list.appendChild(h('button', { class: 'list-row chap-row', type: 'button', onclick: () => openChapterShots(g) },
        thumb,
        h('span', { class: 'list-main' },
          h('span', { class: 'list-title', text: g.name }),
          h('span', { class: 'hint', text: bits.join(' · ') }),
        ),
        h('span', { class: 'list-arrow', text: '›' }),
      ))
    }
    body.appendChild(list)
    U.fillMedia(list)
  }

  function openChapterShots(g) {
    nav.level = 'shots'
    nav.chapterId = g.id
    nav._chapterName = g.name
    paint()
  }

  // ────────────────────────────────────────────── 角色

  function paintChars(body) {
    const p = project
    const chars = Array.isArray(p.characters) ? p.characters : []
    if (!chars.length) {
      emptyState(body, '还没有角色', '可以让 Agent 从原文里提取角色。')
      return
    }
    for (const c of chars) {
      const rel = fileOf(c.views?.full) || fileOf(c.image)
      const showcase = fileOf(c.views?.showcase)
      const card = h('div', { class: 'card char-card' })
      if (rel) card.appendChild(U.mediaEl(p.id, rel, { class: 'char-thumb', alt: c.name || '' }))
      card.appendChild(h('div', { class: 'char-main' },
        h('div', { class: 'char-name' }, c.name || c.id, c.role ? h('span', { class: 'tag' }, c.role) : null),
        h('div', { class: 'hint', text: [c.identity, c.personality, c.goal].filter(Boolean).join(' · ').slice(0, 80) || '（还没写描述）' }),
        c.look ? h('div', { class: 'hint dim', text: String(c.look).slice(0, 70) }) : null,
        h('div', { class: 'char-acts' },
          btn('编辑', 'ghost', () => editCharacter(c)),
          btn('让 Agent 改', 'ghost', () => ctx.gotoChat(p.id, `帮我完善角色「${c.name || c.id}」（${c.id}）的设定：身份、外形、性格、目标。`)),
          btn('让 Agent 出图', 'ghost', () => ctx.gotoChat(p.id, `给角色「${c.name || c.id}」（${c.id}）出一张角色图。`)),
        ),
      ))
      body.appendChild(card)
      if (showcase) {
        const sc = U.mediaEl(p.id, showcase, { class: 'char-showcase', alt: `${c.name || ''} 展示图` })
        sc.addEventListener('click', () => openLightbox(p.id, showcase))
        body.appendChild(sc)
      }
    }
    U.fillMedia(body)
  }

  // ────────────────────────────────────────────── 图片 / 视频 / 成片 / 建议

  function paintImages(body) {
    const p = project
    const list = (p.shots || []).filter((s) => fileOf(s.image))
    if (!list.length) {
      emptyState(body, '还没有镜头图片', '让 Agent 给镜头出图，出完会出现在这里。')
      return
    }
    const grid = h('div', { class: 'img-grid' })
    for (const s of list) {
      const rel = fileOf(s.image)
      grid.appendChild(h('button', { class: 'img-cell', type: 'button', onclick: () => openLightbox(p.id, rel) },
        U.mediaEl(p.id, rel, { class: 'img-cell-img', alt: s.name || s.id }),
        h('span', { class: 'img-cell-id', text: s.id }),
      ))
    }
    body.appendChild(grid)
    U.fillMedia(grid)
  }

  function paintVideos(body) {
    const p = project
    const list = (p.shots || []).filter((s) => fileOf(s.video))
    if (!list.length) {
      emptyState(body, '还没有镜头视频', '让 Agent 给镜头出视频，出完会出现在这里。')
      return
    }
    for (const s of list) {
      const card = h('div', { class: 'card shot-card' })
      card.appendChild(h('div', { class: 'shot-head' },
        h('span', { class: 'shot-id', text: s.id }),
        h('span', { class: 'shot-name', text: s.name || '' }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'hint', text: s.duration ? `${s.duration}s` : '' }),
      ))
      card.appendChild(U.mediaEl(p.id, fileOf(s.video), { class: 'shot-video' }))
      const hq = fileOf(s.videoHq)
      if (hq && hq !== fileOf(s.video)) {
        card.appendChild(h('div', { class: 'hint dim', text: '高清版' }))
        card.appendChild(U.mediaEl(p.id, hq, { class: 'shot-video' }))
      }
      body.appendChild(card)
    }
    U.fillMedia(body)
  }

  function paintFilms(body) {
    const p = project
    const films = Array.isArray(p.films) ? p.films : []
    if (!films.length) {
      emptyState(body, '还没有成片', '在电脑上跑完剪辑后，成片会出现在这里。')
      return
    }
    for (const f of [...films].reverse()) {
      const rel = typeof f.file === 'string' ? f.file : ''
      const chName = (p.chapters || []).find((c) => c.id === f.chapterId)?.name || f.chapterId || '成片'
      const card = h('div', { class: 'card shot-card' })
      card.appendChild(h('div', { class: 'shot-head' },
        h('span', { class: 'shot-id', text: f.chapterId || '' }),
        h('span', { class: 'shot-name', text: chName }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'hint', text: [f.seconds ? fmtDur(f.seconds) : '', f.shots ? `${f.shots} 镜` : '', String(f.at || '').slice(0, 10)].filter(Boolean).join(' · ') }),
      ))
      if (rel) card.appendChild(U.mediaEl(p.id, rel, { class: 'shot-video' }))
      body.appendChild(card)
    }
    U.fillMedia(body)
  }

  /** 音乐：项目 music/ 下已生成的曲子，手机上直接播放、看提示词。 */
  function paintMusic(body) {
    const p = project
    const items = Array.isArray(p.music) ? [...p.music].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)) : []
    if (!items.length) {
      emptyState(body, '还没有音乐', '在电脑上生成音乐后（左栏「音乐」页或让 Agent 生成），这里可以直接播放。')
      return
    }
    const LABEL = { 'ace-step': 'ACE-Step', yue2: 'YuE2', musicgen: 'MusicGen' }
    for (const m of items) {
      const card = h('div', { class: 'card shot-card music-card' })
      card.appendChild(h('div', { class: 'shot-head' },
        h('span', { class: 'shot-name', text: m.title || '未命名音乐' }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'hint', text: [LABEL[m.providerId] || m.providerId || '', m.duration ? `${m.duration}s` : ''].filter(Boolean).join(' · ') }),
      ))
      const rel = typeof m.file === 'string' ? m.file : ''
      if (rel) card.appendChild(U.mediaEl(p.id, rel, { class: 'shot-audio' }))
      if (m.prompt) card.appendChild(h('div', { class: 'hint', text: String(m.prompt).slice(0, 200) }))
      body.appendChild(card)
    }
    U.fillMedia(body)
  }

  function keepLabel(k) {
    if (k === 'cut') return '删'
    if (k === 'trim') return '缩短'
    return '全留'
  }

  function paintPlans(body) {
    const p = project
    const plans = Array.isArray(p.editPlans) ? p.editPlans : []
    if (!plans.length) {
      emptyState(body, '还没有剪辑建议', '在电脑上跑一遍剪辑通道，建议会出现在这里。')
      return
    }
    for (const pl of [...plans].reverse()) {
      const ch = (p.chapters || []).find((c) => c.id === pl.chapterId)
      const decs = Array.isArray(pl.decisions) ? pl.decisions : []
      const card = h('div', { class: 'card shot-card' })
      card.appendChild(h('div', { class: 'shot-head' },
        h('span', { class: 'shot-id', text: pl.chapterId || '' }),
        h('span', { class: 'shot-name', text: ch?.name || '' }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'hint', text: String(pl.at || '').replace('T', ' ').slice(0, 16) }),
      ))
      card.appendChild(h('div', { class: 'hint', text: `建议 ${decs.length} 条${pl.targetSeconds ? ` · 目标 ${pl.targetSeconds}s` : ''}` }))
      if (pl.summary) card.appendChild(h('div', { class: 'shot-visual', text: String(pl.summary).slice(0, 300) }))
      if (decs.length) {
        const box = h('div', { class: 'plan-decs' })
        for (const d of decs.slice(0, 8)) {
          box.appendChild(h('div', { class: 'plan-dec' },
            h('b', { text: d.id || '' }),
            h('span', { class: `tag ${d.keep === 'cut' ? 'bad' : d.keep === 'trim' ? 'warn' : ''}`, text: keepLabel(d.keep) }),
            h('span', { class: 'plan-dec-t', text: `${d.seconds ? `${d.seconds}s ` : ''}${String(d.reason || '').slice(0, 46)}` }),
          ))
        }
        if (decs.length > 8) box.appendChild(h('div', { class: 'hint', text: `…还有 ${decs.length - 8} 条` }))
        card.appendChild(box)
      }
      body.appendChild(card)
    }
  }

  // ────────────────────────────────────────────── 某章的镜头

  function paintShots(root) {
    const p = project
    const title = nav._chapterName || '分镜'
    root.appendChild(topBar(title, () => {
      nav.level = 'project'
      nav.chapterId = ''
      paint()
    }))
    if (!p) {
      root.appendChild(h('div', { class: 'empty', text: '正在读项目…' }))
      return
    }
    const chap = (p.chapters || []).find((c) => c.id === nav.chapterId) || null
    if (chap && nav.level === 'shots') {
      const tools = h('div', { class: 'chapter-tools' })
      tools.appendChild(btn('改本章信息', 'ghost', () => editChapterInfo(chap)))
      if (chap.source) tools.appendChild(btn('读原文', 'ghost', () => openChapterSource(chap)))
      tools.appendChild(btn('让 Agent 拆分镜', 'ghost', () => ctx.gotoChat(p.id, `给「${chap.name || chap.id}」（${chap.id}）拆分镜：按这一章原文出镜头卡，别动其他章已经做好的。`)))
      root.appendChild(tools)
    }
    const g = chaptersOf(p).find((x) => x.id === nav.chapterId) || { shots: [] }
    const body = h('div', { class: 'page-body' })
    root.appendChild(body)
    if (!g.shots.length) {
      emptyState(body, '这一章还没有镜头', '可以让 Agent 给这一章拆分镜。')
      return
    }
    for (const s of g.shots) {
      const img = fileOf(s.image)
      const vid = fileOf(s.video)
      const aud = fileOf(s.audio)
      const hq = fileOf(s.videoHq)
      const tail = fileOf(s.lastFrame)
      const card = h('div', { class: 'card shot-card' })
      const head = h('div', { class: 'shot-head' },
        h('span', { class: 'shot-id', text: s.id }),
        h('span', { class: 'shot-name', text: s.name || '' }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'hint', text: [s.shotSize, s.cameraMove, s.duration ? `${s.duration}s` : ''].filter(Boolean).join(' · ') }),
      )
      card.appendChild(head)
      if (img) {
        const im = U.mediaEl(p.id, img, { class: 'shot-img', alt: s.name || s.id })
        im.addEventListener('click', () => openLightbox(p.id, img))
        card.appendChild(im)
      }
      if (vid) card.appendChild(U.mediaEl(p.id, vid, { class: 'shot-video' }))
      if (hq && hq !== vid) {
        card.appendChild(h('div', { class: 'hint dim', text: '高清版' }))
        card.appendChild(U.mediaEl(p.id, hq, { class: 'shot-video' }))
      }
      if (tail && tail !== img) {
        card.appendChild(h('div', { class: 'hint dim', text: '尾帧' }))
        card.appendChild(U.mediaEl(p.id, tail, { class: 'shot-tail' }))
      }
      if (aud) card.appendChild(U.mediaEl(p.id, aud, { class: 'shot-audio' }))
      if (s.subtitle) card.appendChild(h('div', { class: 'shot-sub' }, h('b', { text: '字幕' }), String(s.subtitle).slice(0, 120)))
      if (s.visualZh) card.appendChild(h('div', { class: 'shot-visual' }, U.richText(s.visualZh)))
      const lines = Array.isArray(s.lines) && s.lines.length ? s.lines : null
      if (lines) {
        const box = h('div', { class: 'shot-lines' })
        for (const ln of lines.slice(0, 6)) {
          box.appendChild(h('div', { class: 'shot-line' }, h('b', { text: ln.who ? `${ln.who}：` : '' }), String(ln.text || '')))
        }
        if (lines.length > 6) box.appendChild(h('div', { class: 'hint', text: `…还有 ${lines.length - 6} 句` }))
        card.appendChild(box)
      } else if (s.scriptLinesText) {
        card.appendChild(h('div', { class: 'shot-lines', text: String(s.scriptLinesText).slice(0, 200) }))
      }
      const acts = h('div', { class: 'char-acts' },
        btn('编辑这一镜', 'ghost', () => editShot(s)),
        btn('让 Agent 出图', 'ghost', () => ctx.gotoChat(p.id, `给镜头 ${s.id}（${s.name || ''}）出图。`)),
        btn('让 Agent 出视频', 'ghost', () => ctx.gotoChat(p.id, `给镜头 ${s.id}（${s.name || ''}）出视频。`)),
      )
      card.appendChild(acts)
      body.appendChild(card)
    }
    U.fillMedia(body)
  }

  function openChapterSource(chap) {
    const src = String(chap.source || '')
    const sh = U.openSheet({
      title: `原文 · ${chap.name || chap.id}`,
      full: true,
      content: h('div', { class: 'src-view' }, h('div', { class: 'hint dim', text: `${src.replace(/\s/g, '').length} 字` }), h('div', { class: 'src-text', text: src })),
    })
    void sh
  }

  function editChapterInfo(chap) {
    const pid = nav.projectId
    const fName = h('input', { class: 'inp', type: 'text', placeholder: '章节名' })
    fName.value = chap.name || ''
    const fSum = h('textarea', { class: 'inp area', rows: '5', placeholder: '这一章讲了什么（概要）' })
    fSum.value = chap.summary || ''
    const err = h('div', { class: 'hint err' })
    const sh = U.openSheet({
      title: `本章信息 · ${chap.id}`,
      content: h('div', { class: 'form' },
        h('label', { class: 'fld' }, h('span', {}, '章节名'), fName),
        h('label', { class: 'fld' }, h('span', {}, '概要'), fSum),
        err,
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => sh.close() }, '取消'),
          h('button', {
            class: 'btn primary', type: 'button', onclick: async () => {
              const patch = {}
              if (fName.value.trim() !== String(chap.name || '')) patch.name = fName.value.trim()
              if (fSum.value !== String(chap.summary || '')) patch.summary = fSum.value
              if (!Object.keys(patch).length) return sh.close()
              try {
                await rpc('flow:patchChapter', pid, chap.id, patch)
                nav._chapterName = fName.value.trim() || chap.name || chap.id
                sh.close()
                project = null
                await loadProject()
                U.toast('本章信息已保存')
              } catch (e) {
                err.textContent = e?.message || '保存失败'
              }
            },
          }, '保存'),
        ),
      ),
    })
  }

  function openLightbox(pid, rel) {
    const sh = U.openSheet({
      title: '',
      full: true,
      content: h('div', { class: 'lightbox' },
        U.mediaEl(pid, rel, { class: 'lightbox-img', alt: '' }),
        h('div', { class: 'dlg-btns' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => sh.close() }, '关闭')),
      ),
    })
    U.fillMedia(sh.body)
  }

  // ────────────────────────────────────────────── 编辑镜头

  function editShot(s) {
    const pid = nav.projectId
    const fName = h('input', { class: 'inp', type: 'text' })
    fName.value = s.name || ''
    const fSize = h('input', { class: 'inp', type: 'text', placeholder: '大远景 / 近景 / 特写…' })
    fSize.value = s.shotSize || ''
    const fMove = h('input', { class: 'inp', type: 'text', placeholder: '推 / 拉 / 摇 / 固定…' })
    fMove.value = s.cameraMove || ''
    const fDur = h('input', { class: 'inp', type: 'number', min: '1', max: '120', step: '1' })
    fDur.value = String(s.duration || 5)
    const fVis = h('textarea', { class: 'inp area', rows: '6', placeholder: '画面里发生什么（中文描述）' })
    fVis.value = s.visualZh || ''
    const fSfx = h('input', { class: 'inp', type: 'text', placeholder: '脚步 / 海浪 / 静默…' })
    fSfx.value = s.sfx || ''
    const fTrans = h('input', { class: 'inp', type: 'text', placeholder: '硬切 / 叠化 / 淡出…' })
    fTrans.value = s.transition || ''

    // 台词行编辑
    const lines = Array.isArray(s.lines) ? s.lines.map((l) => ({ who: l.who || '', text: l.text || '', emotion: l.emotion || '' })) : []
    const linesBox = h('div', { class: 'lines-edit' })
    function paintLines() {
      U.clear(linesBox)
      lines.forEach((ln, i) => {
        const who = h('input', { class: 'inp sm', type: 'text', placeholder: '谁' })
        who.value = ln.who
        who.addEventListener('input', () => { ln.who = who.value })
        const txt = h('input', { class: 'inp', type: 'text', placeholder: '台词' })
        txt.value = ln.text
        txt.addEventListener('input', () => { ln.text = txt.value })
        const del = h('button', { class: 'btn mini ghost danger', type: 'button', onclick: () => { lines.splice(i, 1); paintLines() } }, '删')
        linesBox.appendChild(h('div', { class: 'line-row' }, who, txt, del))
      })
      linesBox.appendChild(btn('＋ 加一句台词', 'ghost', () => { lines.push({ who: '', text: '', emotion: '' }); paintLines() }))
    }
    paintLines()

    const err = h('div', { class: 'hint err' })
    const sh = U.openSheet({
      title: `编辑镜头 · ${s.id}`,
      full: true,
      content: h('div', { class: 'form' },
        h('label', { class: 'fld' }, h('span', {}, '镜头名'), fName),
        h('div', { class: 'fld-2' },
          h('label', { class: 'fld' }, h('span', {}, '景别'), fSize),
          h('label', { class: 'fld' }, h('span', {}, '运镜'), fMove),
        ),
        h('div', { class: 'fld-2' },
          h('label', { class: 'fld' }, h('span', {}, '时长（秒）'), fDur),
          h('label', { class: 'fld' }, h('span', {}, '转场'), fTrans),
        ),
        h('label', { class: 'fld' }, h('span', {}, '音效'), fSfx),
        h('label', { class: 'fld' }, h('span', {}, '画面描述（中文）'), fVis),
        h('div', { class: 'fld' }, h('span', { class: 'lbl' }, '台词'), linesBox),
        err,
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => sh.close() }, '取消'),
          h('button', {
            class: 'btn primary', type: 'button', onclick: async () => {
              try {
                const patch = {
                  name: fName.value.trim(),
                  shotSize: fSize.value.trim(),
                  cameraMove: fMove.value.trim(),
                  duration: Math.max(1, Math.min(120, Number(fDur.value) || 5)),
                  visualZh: fVis.value,
                  sfx: fSfx.value.trim(),
                  transition: fTrans.value.trim(),
                }
                await rpc('flow:patchScript', pid, s.id, patch)
                const oldLines = Array.isArray(s.lines) ? s.lines : []
                const changed = JSON.stringify(lines.map((l) => [l.who, l.text])) !== JSON.stringify(oldLines.map((l) => [l.who || '', l.text || '']))
                if (changed) await rpc('flow:patchLines', pid, s.id, lines.map((l) => ({ who: l.who, text: l.text, voice: '', emotion: l.emotion || '' })))
                sh.close()
                project = null
                await loadProject()
                U.toast('镜头已保存')
              } catch (e) {
                err.textContent = e?.message || '保存失败'
              }
            },
          }, '保存'),
        ),
      ),
    })
  }

  // ────────────────────────────────────────────── 编辑角色

  function editCharacter(c) {
    const pid = nav.projectId
    const fields = [
      ['name', '名字', false],
      ['role', '定位（主角/配角/反派…）', false],
      ['identity', '身份', false],
      ['appearance', '外形', true],
      ['personality', '性格', true],
      ['goal', '目标', true],
      ['fear', '软肋 / 恐惧', true],
    ]
    const inputs = {}
    const box = h('div', { class: 'form' })
    for (const [key, label, multi] of fields) {
      const inp = multi ? h('textarea', { class: 'inp area', rows: '3' }) : h('input', { class: 'inp', type: 'text' })
      inp.value = String(c[key] ?? '')
      inputs[key] = inp
      box.appendChild(h('label', { class: 'fld' }, h('span', {}, label), inp))
    }
    const err = h('div', { class: 'hint err' })
    const sh = U.openSheet({
      title: `编辑角色 · ${c.name || c.id}`,
      full: true,
      content: h('div', {}, box, err,
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => sh.close() }, '取消'),
          h('button', {
            class: 'btn primary', type: 'button', onclick: async () => {
              const patch = {}
              for (const [key] of fields) {
                const v = inputs[key].value
                if (v !== String(c[key] ?? '')) patch[key] = v
              }
              if (!Object.keys(patch).length) return sh.close()
              try {
                await rpc('flow:patchCharacter', pid, c.id, patch)
                sh.close()
                project = null
                await loadProject()
                U.toast('角色已保存')
              } catch (e) {
                err.textContent = e?.message || '保存失败'
              }
            },
          }, '保存'),
        ),
      ),
    })
  }

  // ────────────────────────────────────────────── 挂载

  function mount(root) {
    rootEl = root
    paint()
    if (nav.level === 'list' && !projects) loadProjects()
    if (nav.level !== 'list' && !project) loadProject()
  }

  function unmount() {
    rootEl = null
  }

  function reset() {
    nav.level = 'list'
    nav.projectId = ''
    projects = null
    project = null
    expandedOutline = false
  }

  return { mount, unmount, reset }
}
