const MAX_IMAGES = 6
const MAX_FILES = 6
const MAX_SOURCE_BYTES = 32 * 1024 * 1024
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_TOTAL_BYTES = 18 * 1024 * 1024
const MAX_TEXT_BYTES = 200 * 1024
const MAX_SIDE = 2048
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const MIME_BY_EXTENSION = new Map([
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
])

function imageMime(file) {
  const declared = String(file?.type || '').toLowerCase()
  if (ALLOWED_MIME.has(declared)) return declared
  const name = String(file?.name || '').toLowerCase()
  const ext = name.slice(name.lastIndexOf('.'))
  return MIME_BY_EXTENSION.get(ext) || ''
}

function canvasBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('图片压缩失败')), type, quality)
  })
}

function bytesToBase64(bytes) {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

async function normalizedBlob(file, mimeType) {
  if (file.size > MAX_SOURCE_BYTES) throw new Error(`「${file.name}」超过 32 MB，先缩小图片再添加`)
  if (typeof createImageBitmap !== 'function') return file

  let bitmap
  try {
    bitmap = await createImageBitmap(file)
    const side = Math.max(bitmap.width, bitmap.height)
    const scale = Math.min(1, MAX_SIDE / Math.max(1, side))
    const shouldEncode = scale < 1 || file.size > 5 * 1024 * 1024 || mimeType === 'image/gif'
    if (!shouldEncode) return file

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d', { alpha: mimeType === 'image/png' })
    if (!ctx) throw new Error('无法解码图片')
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)

    const outType = mimeType === 'image/png' ? 'image/png' : 'image/jpeg'
    let blob = await canvasBlob(canvas, outType, 0.86)
    if (blob.size > MAX_IMAGE_BYTES && outType !== 'image/png') {
      blob = await canvasBlob(canvas, outType, 0.72)
    }
    if (blob.size > MAX_IMAGE_BYTES) {
      const smaller = document.createElement('canvas')
      smaller.width = Math.max(1, Math.round(canvas.width * 0.72))
      smaller.height = Math.max(1, Math.round(canvas.height * 0.72))
      const smallerCtx = smaller.getContext('2d', { alpha: mimeType === 'image/png' })
      if (!smallerCtx) throw new Error('无法压缩图片')
      smallerCtx.drawImage(canvas, 0, 0, smaller.width, smaller.height)
      blob = await canvasBlob(smaller, outType, 0.72)
    }
    return blob
  } catch (error) {
    if (error instanceof Error && /超过 32 MB/.test(error.message)) throw error
    return file
  } finally {
    try { bitmap?.close() } catch { /* 已释放 */ }
  }
}

async function prepareImage(file) {
  const mimeType = imageMime(file)
  if (!mimeType) throw new Error(`「${file.name || '图片'}」格式不支持，请选 JPG、PNG、WebP 或 GIF`)
  const blob = await normalizedBlob(file, mimeType)
  if (blob.size > MAX_IMAGE_BYTES) throw new Error(`「${file.name}」压缩后仍超过 12 MB`)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return {
    kind: 'image',
    name: String(file.name || 'image').slice(0, 160),
    mimeType: blob.type && ALLOWED_MIME.has(blob.type) ? blob.type : mimeType,
    dataBase64: bytesToBase64(bytes),
    previewUrl: URL.createObjectURL(blob),
    sizeBytes: bytes.byteLength,
    text: '',
  }
}

/** 任意文件：文本类读正文给 Agent 看；二进制只带文件名与大小（不硬塞进消息）。 */
const TEXT_EXT = /\.(txt|md|json|yaml|yml|csv|tsv|js|mjs|cjs|ts|tsx|jsx|html|css|scss|py|sql|xml|log|ini|toml|env|sh|bat|cmd|gitignore|sql|\.[a-z0-9]{1,4})$/i
const TEXT_MIME = /^text\/|application\/(json|xml|javascript|typescript|yaml|x-python|shellscript)/i

async function prepareFile(file) {
  const name = String(file.name || '文件').slice(0, 160)
  const mimeType = String(file.type || '').slice(0, 120)
  const isText = TEXT_MIME.test(mimeType) || TEXT_EXT.test(name) || !mimeType
  let text = ''
  if (isText && file.size <= MAX_TEXT_BYTES) {
    try {
      text = String(await file.text()).slice(0, 60000)
    } catch { /* 读不出来就只带文件名 */ }
  }
  return {
    kind: 'file',
    name,
    mimeType,
    sizeBytes: Number(file.size) || 0,
    text,
    previewUrl: '',
    dataBase64: '',
  }
}

export function releaseAgentImages(images) {
  for (const image of Array.isArray(images) ? images : []) {
    if (image?.previewUrl) {
      try { URL.revokeObjectURL(image.previewUrl) } catch { /* 页面关闭 */ }
    }
  }
}

export function agentImagePayload(images) {
  return (Array.isArray(images) ? images : []).map((x) => ({
    kind: x?.kind === 'file' ? 'file' : 'image',
    name: String(x?.name || 'image'),
    mimeType: String(x?.mimeType || ''),
    dataBase64: String(x?.dataBase64 || ''),
    sizeBytes: Number(x?.sizeBytes) || 0,
    text: String(x?.text || '').slice(0, 60000),
  }))
}

export function renderAgentImages(images, mediaUrl = () => '') {
  const rows = (Array.isArray(images) ? images : []).filter((image) => image && (image.previewUrl || image.dataBase64 || image.path))
  if (!rows.length) return null
  const wrap = document.createElement('div')
  wrap.className = 'bubble-images'
  for (const image of rows) {
    const img = document.createElement('img')
    img.alt = String(image.name || '用户图片')
    img.title = img.alt
    img.loading = 'lazy'
    img.src = image.previewUrl || (image.path ? mediaUrl(image.path) : `data:${image.mimeType};base64,${image.dataBase64}`)
    wrap.appendChild(img)
  }
  return wrap
}

export function createAgentImageComposer({ input, button, fileInput, preview, countEl, bindPick = true, onError = () => {} } = {}) {
  let pending = []
  const report = (error) => {
    try { onError(String(error?.message || error || '文件添加失败')) } catch { /* 提示故障不影响输入 */ }
  }
  const paint = () => {
    if (preview) {
      preview.replaceChildren()
      preview.hidden = pending.length === 0
      for (const item of pending) {
        const chip = document.createElement('div')
        chip.className = item.kind === 'file' ? 'composer-file-chip' : 'composer-image-chip'
        chip.dataset.tip = item.kind === 'file'
          ? (item.text ? `${item.name}（${item.sizeBytes} 字节）\n${item.text.slice(0, 600)}` : `${item.name}（二进制文件，只带文件名）`)
          : item.name
        if (item.kind === 'image' && item.previewUrl) {
          const img = document.createElement('img')
          img.src = item.previewUrl
          img.alt = item.name
          chip.appendChild(img)
        } else {
          const span = document.createElement('span')
          span.className = 'composer-file-name'
          span.textContent = `📄 ${item.name}`
          chip.appendChild(span)
        }
        const remove = document.createElement('button')
        remove.className = 'composer-image-remove'
        remove.type = 'button'
        remove.textContent = '×'
        remove.title = `移除 ${item.name}`
        remove.onclick = () => {
          pending = pending.filter((x) => x !== item)
          releaseAgentImages([item])
          paint()
        }
        chip.appendChild(remove)
        preview.appendChild(chip)
      }
    }
    const nImg = pending.filter((x) => x.kind !== 'file').length
    const nFile = pending.filter((x) => x.kind === 'file').length
    if (countEl) countEl.textContent = pending.length ? `已附 ${nImg} 张图片${nFile ? ` · ${nFile} 个文件` : ''}` : ''
    // 「+」现在是菜单按钮，不再把它的文字改成「＋ 图片 N/6」；数量标在旁边
    if (button && !bindPick) button.textContent = pending.length ? `＋ ${pending.length}` : '＋'
  }

  const addFiles = async (fileList) => {
    const files = Array.from(fileList || [])
    if (!files.length) return
    const roomImg = Math.max(0, MAX_IMAGES - pending.filter((x) => x.kind !== 'file').length)
    const roomFile = Math.max(0, MAX_FILES - pending.filter((x) => x.kind === 'file').length)
    let usedImg = roomImg
    let usedFile = roomFile
    let total = pending.reduce((sum, x) => sum + (x.kind === 'image' ? x.sizeBytes : 0), 0)
    let skipped = 0
    for (const file of files) {
      const isImg = Boolean(imageMime(file))
      if (isImg) {
        if (!usedImg) { skipped += 1; continue }
        usedImg -= 1
        try {
          const image = await prepareImage(file)
          if (total + image.sizeBytes > MAX_TOTAL_BYTES) {
            releaseAgentImages([image])
            report('一条消息的图片总大小不能超过 18 MB')
            continue
          }
          total += image.sizeBytes
          pending.push(image)
          paint()
        } catch (error) {
          report(error)
        }
      } else {
        if (!usedFile) { skipped += 1; continue }
        usedFile -= 1
        try {
          pending.push(await prepareFile(file))
          paint()
        } catch (error) {
          report(error)
        }
      }
    }
    if (skipped) report(`最多附 ${MAX_IMAGES} 张图片和 ${MAX_FILES} 个文件，超出的已跳过`)
  }

  if (bindPick && button && fileInput) button.addEventListener('click', () => fileInput.click())
  if (fileInput) fileInput.addEventListener('change', () => {
    void addFiles(fileInput.files)
    fileInput.value = ''
  })
  if (input) {
    input.addEventListener('paste', (event) => {
      const items = Array.from(event.clipboardData?.items || [])
      const files = items.filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile()).filter(Boolean)
      if (!files.length) return
      const text = event.clipboardData?.getData('text/plain') || ''
      if (text) input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end')
      event.preventDefault()
      void addFiles(files)
    })
    input.addEventListener('dragover', (event) => {
      if (!Array.from(event.dataTransfer?.files || []).some((file) => file.type.startsWith('image/'))) return
      event.preventDefault()
      input.classList.add('image-drop-active')
    })
    input.addEventListener('dragleave', () => input.classList.remove('image-drop-active'))
    input.addEventListener('drop', (event) => {
      input.classList.remove('image-drop-active')
      const files = Array.from(event.dataTransfer?.files || [])
      if (!files.length) return
      event.preventDefault()
      void addFiles(files)
    })
  }

  return {
    addFiles,
    take() {
      const result = pending
      pending = []
      paint()
      return result
    },
    restore(images) {
      const restored = Array.isArray(images) ? images : []
      pending = [...restored, ...pending]
      paint()
    },
    clear() {
      releaseAgentImages(pending)
      pending = []
      paint()
    },
  }
}
