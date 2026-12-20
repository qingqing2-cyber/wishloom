import fs from 'node:fs'
import path from 'node:path'
import { normalizeCharacter, selectVersion } from '../cards.js'
import * as identity from '../assets/identity.js'
import * as genLog from './gen-log.js'
import * as pool from './candidate-pool.js'

const list = (value) => Array.isArray(value) ? value : []

export function projectShots(project, payload = {}) {
  if (payload.shots != null && !Array.isArray(payload.shots)) throw new Error('shots 必须是数组')
  const stored = list(project?.shots)
  const shots = payload.shots ?? (stored.length ? stored : list(project?.chapters).flatMap((chapter) => list(chapter.shots).map((shot) => ({ ...shot, chapterId: shot.chapterId || chapter.id }))))
  return shots.filter((shot) => (!payload.chapterId || shot.chapterId === payload.chapterId) && (!payload.shotId || shot.id === payload.shotId))
}

export function projectChapters(project, payload = {}) {
  if (payload.chapters != null && !Array.isArray(payload.chapters)) throw new Error('chapters 必须是数组')
  const chapters = payload.chapters ?? list(project?.chapters).map((chapter) => {
    const text = chapter.text || chapter.script || chapter.content || chapter.body
    if (typeof text === 'string' && text.trim()) return chapter
    const shots = projectShots(project, { chapterId: chapter.id })
    const body = shots.map((shot) => [typeof shot.script === 'string' ? shot.script : '', shot.visualZh || shot.visualEn || '', ...list(shot.lines).map((line) => line.text || '')].filter(Boolean).join('\n')).join('\n')
    return { ...chapter, text: body }
  })
  return chapters.filter((chapter) => !payload.chapterId || chapter.id === payload.chapterId)
}

export function mergeIdentityProject(project, library) {
  const merged = structuredClone(project)
  const assets = identity.buildIdentityLibrary(project).assets
  const fields = { character: 'characters', scene: 'scenes', prop: 'props', voice: 'voices' }
  let imported = 0
  for (const kind of identity.IDENTITY_KINDS) {
    const cards = list(merged[fields[kind]])
    merged[fields[kind]] = cards
    for (const asset of list(library.assets[kind])) {
      const key = identity.identityKey(asset)
      if (!key) continue
      const position = assets[kind].findIndex((entry) => identity.identityKey(entry) === key)
      if (position < 0) assets[kind].push(asset)
      else assets[kind][position] = { ...assets[kind][position], ...asset }
      const found = cards.find((card) => identity.identityKey(card) === key || (card.name === asset.name && !card.form))
      const card = found || { id: key, name: asset.name || key }
      for (const field of ['identityEn', 'formDeltaEn', 'faceEn', 'frameEn', 'styleEn', 'seed', 'refs']) {
        if (asset[field] != null && asset[field] !== '' && (!Array.isArray(asset[field]) || asset[field].length)) card[field] = structuredClone(asset[field])
      }
      if (asset.voiceId) card.voiceProfile = { ...(typeof card.voiceProfile === 'object' ? card.voiceProfile : {}), voice: asset.voiceId }
      if (!found) cards.push(kind === 'character' ? normalizeCharacter(card, cards.length) : card)
      imported += 1
    }
  }
  merged.identityLibrary = assets
  return { project: merged, imported }
}

export function mergeGenLogProject(project, imported) {
  const existing = genLog.collectGenLog(project)
  const entries = []
  const seen = new Set()
  for (const entry of [...existing.entries, ...imported.entries]) {
    const key = JSON.stringify([entry.file, entry.prompt, entry.seed, entry.createdAt])
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
  return { project: { ...project, genLog: entries }, imported: entries.length - existing.entries.length, log: { ...existing, entries } }
}

function imageDimensions(file) {
  const descriptor = fs.openSync(file, 'r')
  const header = Buffer.alloc(65536)
  let length
  try { length = fs.readSync(descriptor, header, 0, header.length, 0) } finally { fs.closeSync(descriptor) }
  if (length >= 24 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && header.toString('ascii', 12, 16) === 'IHDR') return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
  if (length >= 10 && /^GIF8[79]a$/.test(header.toString('ascii', 0, 6))) return { width: header.readUInt16LE(6), height: header.readUInt16LE(8) }
  if (length >= 30 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
    const format = header.toString('ascii', 12, 16)
    if (format === 'VP8X') return { width: 1 + header.readUIntLE(24, 3), height: 1 + header.readUIntLE(27, 3) }
    if (format === 'VP8 ' && header.subarray(23, 26).equals(Buffer.from([157, 1, 42]))) return { width: header.readUInt16LE(26) & 16383, height: header.readUInt16LE(28) & 16383 }
    if (format === 'VP8L' && header[20] === 47) return { width: 1 + (header.readUInt32LE(21) & 16383), height: 1 + ((header.readUInt32LE(21) >>> 14) & 16383) }
  }
  if (length >= 4 && header[0] === 255 && header[1] === 216) {
    let offset = 2
    while (offset + 4 < length) {
      if (header[offset] !== 255) break
      const marker = header[offset + 1]
      if (marker === 255) { offset += 1; continue }
      if (marker === 216 || marker === 217 || marker >= 208 && marker <= 215) { offset += 2; continue }
      const size = header.readUInt16BE(offset + 2)
      if (size < 2 || offset + 2 + size > length) break
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && size >= 7) return { width: header.readUInt16BE(offset + 7), height: header.readUInt16BE(offset + 5) }
      offset += size + 2
    }
  }
  throw new Error('文件不是可识别的 PNG / JPEG / WebP / GIF 图片')
}

export function verifiedCandidate(candidate, root) {
  const file = String(candidate?.file || candidate?.path || '')
  const item = { ...candidate, seed: candidate?.seed ?? candidate?.meta?.seed, refs: candidate?.refs ?? candidate?.meta?.refs }
  try {
    if (!file) throw new Error('没有图片文件')
    const absolute = path.resolve(root, file)
    const stat = fs.statSync(absolute)
    if (!stat.isFile()) throw new Error('图片路径不是文件')
    return { ...item, file, ...imageDimensions(absolute), bytes: stat.size }
  } catch (error) {
    return { ...item, file, width: 0, height: 0, bytes: 0, placeholder: true, error: error.message }
  }
}

export function pickProjectImages(project, payload, root) {
  const shots = projectShots(project, payload)
  if (payload.shotId && !shots.length) throw new Error('找不到镜头：' + payload.shotId)
  if (payload.candidates != null && !Array.isArray(payload.candidates)) throw new Error('candidates 必须是数组')
  if (payload.candidates && shots.length !== 1) throw new Error('给候选图片时请同时给出一个 shotId')
  const picks = shots.map((shot) => {
    const candidates = (payload.candidates ?? list(shot.image?.versions)).map((candidate) => verifiedCandidate(candidate, root))
    const picked = pool.pickBest(candidates, shot, payload.policy)
    let applied = false
    if (picked.winner && payload.apply !== false) {
      const selected = candidates[picked.winner.index]
      const version = list(shot.image?.versions).find((entry) => path.resolve(root, entry.file || '') === path.resolve(root, selected.file))
      if (version) applied = Boolean(selectVersion(shot.image, version.n))
    }
    return { shotId: shot.id, ...picked, applied }
  })
  return { picks, changed: picks.filter((pick) => pick.applied).length, unselected: picks.filter((pick) => !pick.winner).length }
}
