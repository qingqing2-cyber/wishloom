/**
 * 跨集稳定身份资产库（借 DramaClaw 的 XiaTang 资产库）。
 *
 * 痛点：软件已有 stableShotSeed / formDeltaEn / voiceProfile / pushFileVersion，
 * 但都是**单镜、单卡**级别的。跨章节/跨集时同一个角色会被重新描述、重新抽卡，
 * 于是「第 3 集衣服变了」「第 8 集声线换了」。moss 多角色同镜一致性差也同源。
 * 这里不改任何生成代码，只补一层索引：把角色/场景/道具/声线的
 *   identity（不变的那部分） + variants（每集可变的那部分）
 * 收成一本账，出图/出声之前先查它，冲突就报出来让人确认。
 *
 * 纯本地、零模型、零网络。project 只读，不写入参。
 */
export const IDENTITY_KINDS = ['character', 'scene', 'prop', 'voice']
const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})

/** 从任意卡里抽「不随集变」的身份字段。字段名兼容软件里中英混用那套。 */
export function identityOf(card) {
  const c = obj(card)
  return {
    name: s(c.name ?? c.名字 ?? c.title ?? ''),
    identityEn: s(c.identityEn ?? c.lookEn ?? c.characterAnchor ?? c.faceEn ?? ''),
    formDeltaEn: s(c.formDeltaEn ?? c.outfitEn ?? c.clothesEn ?? ''),
    faceEn: s(c.faceEn ?? ''),
    frameEn: s(c.frameEn ?? c.bodyEn ?? ''),
    styleEn: s(c.styleEn ?? c.style ?? ''),
    seed: typeof c.seed === 'number' ? c.seed : null,
    refs: arr(c.refs ?? c.referenceImages ?? c.reference).map(s).filter(Boolean),
    voiceId: s(c.voiceId ?? (typeof c.voiceProfile === 'object' ? c.voiceProfile?.voice : c.voiceProfile) ?? c.voice ?? ''),
  }
}

/** 给一条身份算稳定 key：优先显式 id，其次名字+身份描述。 */
export function identityKey(card, fallback = '') {
  const c = obj(card)
  const id = s(c.id ?? c.key ?? c.assetId ?? '')
  if (id.trim()) return id.trim()
  const name = s(c.name ?? c.名字 ?? fallback).trim()
  const ident = s(c.identityEn ?? c.lookEn ?? '').trim()
  return (name || ident) ? `${name}|${ident.slice(0, 80)}` : ''
}

/**
 * buildIdentityLibrary(project) —— 扫项目里所有角色/场景/道具/声线卡，
 * 出一本 {assets:{character:[],scene:[],prop:[],voice:[]}, byChapter:{}}。
 * 重复 key 合并：身份取第一份，variants 按 chapterId/episode 挂上去。
 */
export function buildIdentityLibrary(project, { chapters } = {}) {
  const p = obj(project)
  const buckets = Object.fromEntries(IDENTITY_KINDS.map((k) => [k, []]))
  const index = new Map()

  const put = (kind, card, scope = {}) => {
    const key = identityKey(card, scope.fallbackName)
    if (!key) return
    let a = index.get(`${kind}|${key}`)
    if (!a) {
      a = {
        key, kind, ...identityOf(card),
        variants: [], sources: [],
      }
      index.set(`${kind}|${key}`, a)
      buckets[kind].push(a)
    }
    if (scope.base) for (const variant of arr(card?.variants)) {
      if (!a.variants.some((stored) => stored.chapterId === variant.chapterId && stored.episode === variant.episode && stored.file === variant.file && stored.formDeltaEn === variant.formDeltaEn)) a.variants.push({ ...variant })
    }
    const ep = s(scope.episode ?? card?.episode ?? '')
    const ch = s(scope.chapterId ?? card?.chapterId ?? card?.chapter ?? '')
    const variant = {
      episode: ep, chapterId: ch,
      formDeltaEn: s(card?.formDeltaEn ?? card?.outfitEn ?? ''),
      frameEn: s(card?.frameEn ?? ''),
      mood: s(card?.mood ?? card?.emotion ?? ''),
      file: s(card?.file ?? card?.image ?? card?.path ?? ''),
      seed: typeof card?.seed === 'number' ? card.seed : null,
    }
    // 顶层 / 显式资产库里的卡是「身份定义」，只贡献 identity 与 a.seed，
    // 不占一个变体名额；变体只来自带章节/集语境的卡。
    if (!scope.base && (variant.formDeltaEn || variant.frameEn || variant.file || variant.mood || variant.seed != null || ch || ep)) {
      if (!a.variants.some((v) => v.episode === ep && v.chapterId === ch && v.formDeltaEn === variant.formDeltaEn && v.file === variant.file)) a.variants.push(variant)
    }
    const src = s(card?.id ?? card?.key ?? card?.file ?? '')
    if (src && !a.sources.includes(src)) a.sources.push(src)
  }

  // 显式资产库 / 顶层容器 = 身份定义（不算变体）
  const baseScope = { base: true }
  const stored = obj(p.identityLibrary ?? p.assetLibrary ?? p.assets)
  const lib = obj(stored.assets ?? stored)
  for (const k of IDENTITY_KINDS) for (const c of arr(lib[k] ?? lib[`${k}s`])) put(k, c, baseScope)

  for (const c of arr(p.characters)) put('character', c, baseScope)
  for (const c of arr(p.scenes)) put('scene', c, baseScope)
  for (const c of arr(p.props)) put('prop', c, baseScope)
  for (const c of arr(p.voices)) put('voice', c, baseScope)

  // 章节/集里的卡（这才是「跨集」的来源）
  const chs = arr(chapters ?? p.chapters ?? p.episodes)
  chs.forEach((ch, i) => {
    const c = obj(ch)
    const scope = { chapterId: s(c.id ?? c.chapterId ?? i + 1), episode: s(c.episode ?? c.ep ?? ''), fallbackName: '' }
    for (const x of arr(c.characters)) put('character', x, scope)
    for (const x of arr(c.scenes)) put('scene', x, scope)
    for (const x of arr(c.props)) put('prop', x, scope)
    for (const x of arr(c.voices)) put('voice', x, scope)
    // 分镜里出现的角色名：已经建过身份卡的只是「引用」，别造出第二张卡，
    // 也不给它凭空挂一个空变体；只有完全没建卡的才落一条 name: 占位，
    // 交给 identityConflicts 报「先补卡再出图」。
    for (const sh of arr(c.shots)) {
      for (const nm of arr(obj(sh).characters)) {
        const name = s(nm).trim()
        if (!name) continue
        const built = [...index.values()].some((a) => a.kind === 'character' && (a.name === name || a.key === name))
        if (!built) put('character', { name, id: `name:${name}` }, scope)
      }
    }
  })

  // 按章节反查
  const byChapter = {}
  for (const a of index.values()) for (const v of a.variants) {
    const k = v.chapterId || v.episode || '(未标章节)'
    ;(byChapter[k] ||= []).push({ key: a.key, kind: a.kind, name: a.name, variant: v })
  }
  return {
    version: 1,
    projectId: s(p.id ?? ''),
    builtAt: new Date().toISOString(),
    assets: buckets,
    byChapter,
    totals: Object.fromEntries(IDENTITY_KINDS.map((k) => [k, buckets[k].length])),
  }
}

/** 按 key / 名字 / 身份片段找变体。 */
export function findVariants(library, query) {
  const lib = obj(library)
  const q = s(query).toLowerCase().trim()
  const all = IDENTITY_KINDS.flatMap((k) => arr(obj(lib.assets)[k]))
  return all
    .filter((a) => !q || `${a.key} ${a.name} ${a.identityEn}`.toLowerCase().includes(q))
    .map((a) => ({ key: a.key, kind: a.kind, name: a.name, identityEn: a.identityEn, seed: a.seed, refs: a.refs, variants: a.variants }))
}

/**
 * identityConflicts(library) —— 报「同一个身份却被写成了不同样子」。
 * 只报确定性可判的：身份描述为空 / 同 key 多个不同 seed / 变体里 formDelta 互斥 /
 * 角色被上镜但根本没建身份卡。不调模型，不猜。
 */
export function identityConflicts(library) {
  const lib = obj(library)
  const out = []
  const push = (level, key, message) => out.push({ level, key, message })
  for (const k of IDENTITY_KINDS) {
    for (const a of arr(obj(lib.assets)[k])) {
      if (!s(a.identityEn).trim()) push('warn', a.key, `${a.name || a.key} 没有身份描述（identityEn / lookEn），跨集必然漂移`)
      const seeds = new Set([a.seed, ...arr(a.variants).map((v) => v.seed)].filter((x) => x != null))
      if (seeds.size > 1) push('warn', a.key, `${a.name || a.key} 存在 ${seeds.size} 个不同 seed，建议固定主 seed 只让变体改 prompt`)
      const forms = [...new Set(arr(a.variants).map((v) => s(v.formDeltaEn)).filter(Boolean))]
      if (forms.length > 3) push('warn', a.key, `${a.name || a.key} 有 ${forms.length} 套造型变体，检查是否把不同角色混成一张卡`)
      if (k === 'character' && a.key.startsWith('name:') && !s(a.identityEn).trim()) {
        push('error', a.key, `角色「${a.name}」上了分镜却没建身份卡，先补卡再出图`)
      }
    }
  }
  return { ok: !out.some((x) => x.level === 'error'), conflicts: out }
}

/** 导出 / 导入：JSON 容器，坏数据直接抛。 */
export function exportLibrary(library) {
  return JSON.stringify({ format: 'manju-identity-library', exportedAt: new Date().toISOString(), ...obj(library) }, null, 2)
}

export function importLibrary(text) {
  let o = text
  if (typeof text === 'string') { try { o = JSON.parse(text) } catch { throw new Error('身份库不是合法 JSON') } }
  if (!o || typeof o !== 'object') throw new Error('身份库格式不对')
  if (!o.assets || typeof o.assets !== 'object' || Array.isArray(o.assets)) throw new Error('身份库 assets 必须按 character / scene / prop / voice 分组')
  for (const kind of IDENTITY_KINDS) if (o.assets[kind] != null && !Array.isArray(o.assets[kind])) throw new Error('身份库 ' + kind + ' 必须是数组')
  if (o.format && o.format !== 'manju-identity-library') throw new Error(`不认的身份库格式：${o.format}`)
  const assets = Object.fromEntries(IDENTITY_KINDS.map((k) => [k, arr(obj(o.assets)[k]).map((a) => ({ ...obj(a), variants: arr(a?.variants), refs: arr(a?.refs) }))]))
  return { version: 1, projectId: s(o.projectId), builtAt: s(o.builtAt) || new Date().toISOString(), assets, byChapter: obj(o.byChapter), totals: Object.fromEntries(IDENTITY_KINDS.map((k) => [k, assets[k].length])) }
}
