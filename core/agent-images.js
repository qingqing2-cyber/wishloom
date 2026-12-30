import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

import { projectPath } from './store.js'

const MAX_IMAGES = 6
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_TOTAL_BYTES = 18 * 1024 * 1024
const MIME_EXT = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
])

function hasValidSignature(bytes, mime) {
  if (mime === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if (mime === 'image/png') return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if (mime === 'image/webp') return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (mime === 'image/gif') return bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))
  return false
}

/** Validate and persist renderer-provided image attachments inside the selected project. */
export async function storeAgentImages(projectId, images, owner = 'agent') {
  // 非图片附件（任意文件）走文本拼接，不进图片落盘流程
  const list = (Array.isArray(images) ? images : []).filter((x) => x?.kind !== 'file')
  if (!list.length) return []
  if (list.length > MAX_IMAGES) throw new Error(`一条消息最多附 ${MAX_IMAGES} 张图片`)
  const root = projectPath(projectId)
  const directory = path.join(root, owner === 'editor' ? '.editor' : '.agent', 'images')
  await fs.mkdir(directory, { recursive: true })

  let totalBytes = 0
  const stored = []
  for (const item of list) {
    const mimeType = String(item?.mimeType || '')
    const extension = MIME_EXT.get(mimeType)
    const encoded = String(item?.dataBase64 || '')
    if (!extension || !encoded || encoded.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new Error('图片数据无效或格式不支持，请重新添加 JPG、PNG、WebP 或 GIF 图片')
    }
    const bytes = Buffer.from(encoded, 'base64')
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || !hasValidSignature(bytes, mimeType)) {
      throw new Error('图片内容校验失败，或单张图片超过 12 MB')
    }
    totalBytes += bytes.length
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('一条消息的图片总大小不能超过 18 MB')

    const filename = `${crypto.randomUUID()}${extension}`
    const imagePath = path.join(directory, filename)
    await fs.writeFile(imagePath, bytes, { flag: 'wx' })
    stored.push({
      name: String(item?.name || 'image').slice(0, 160),
      mimeType,
      path: path.relative(root, imagePath).replace(/\\/g, '/'),
      sizeBytes: bytes.length,
    })
  }
  return stored
}
