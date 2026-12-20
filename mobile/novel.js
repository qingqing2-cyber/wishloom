/**
 * 西柚手机端 · 小说页（2026-12-20，M2）
 *
 *   书架（novel:listBooks）
 *     └ 一本书 → 正文 / 大纲 / 设定 / 角色 / 详情
 *         正文：章节列表 + 编辑器（manuscript:list / read / write / addChapter / removeChapter / patchChapter）
 *         大纲 · 设定：novelDoc:read / schema + addEntry / updateEntry / removeEntry
 *         角色：project:read → characters + flow:patchCharacter
 *         详情：novelDoc:patch({ detail })
 *
 * 写操作全部落到电脑上的项目文件里；手机上不存副本。
 */
import { rpc } from './api.js'
import * as U from './ui.js'

const { h } = U

const TABS = [
  ['chapters', '正文'],
  ['outline', '大纲'],
  ['threads', '线索'],
  ['settings', '设定'],
  ['characters', '角色'],
  ['library', '资料库'],
  ['detail', '详情'],
]

const DETAIL_FIELDS = [
  ['title', '书名', true],
  ['subtitle', '副题', false],
  ['genre', '题材', false],
  ['style', '风格', false],
  ['audience', '目标读者', false],
  ['length', '预计篇幅', false],
  ['person', '人称', false],
  ['pov', '叙事视角', false],
  ['tone', '基调', false],
  ['logline', '一句话卖点', true],
  ['synopsis', '简介', true],
  ['sellpoint', '卖点', true],
  ['refs', '参考作品', false],
  ['note', '备注', true],
]

export function createNovel(ctx) {
  const { S } = ctx
  let rootEl = null
  /** 浏览位置：list → book → chapter（模块级保留，切去对话再回来还在原处） */
  const nav = { level: 'list', bookId: '', tab: 'chapters', chapterId: '' }
  let books = null
  let booksErr = ''
  let book = null // 当前书的 project:read 结果（角色等）
  let chapters = null // manuscript:list 结果
  let chaptersErr = ''
  let doc = null
  let schema = null
  let threadsData = null // threads:list → { items, counts, cur }
  let threadsErr = ''
  let libraryData = null // library:list → { docs, chars }
  let libraryErr = ''
  let chapter = null // { id, name, text, savedText, loading, error, saveTimer, saving }
  let loading = ''
  let error = ''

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
    if (nav.level === 'book') return paintBook(root)
    return paintChapter(root)
  }

  // ────────────────────────────────────────────── 书架

  async function loadBooks() {
    loading = 'books'
    booksErr = ''
    try {
      books = await rpc('novel:listBooks')
    } catch (e) {
      booksErr = e?.message || '读取失败'
    }
    loading = ''
    if (rootEl && nav.level === 'list') paint()
  }

  function paintList(root) {
    root.appendChild(h('div', { class: 'page-head' },
      h('div', { class: 'page-title', text: '小说书架' }),
      btn('刷新', 'ghost', () => loadBooks()),
    ))
    if (booksErr) {
      root.appendChild(h('div', { class: 'hint err', text: `读不到书架：${booksErr}` }))
      return
    }
    if (!books) {
      root.appendChild(h('div', { class: 'empty', text: loading ? '正在读书架…' : '' }))
      return
    }
    if (!books.length) {
      root.appendChild(h('div', { class: 'empty' },
        h('div', { text: '电脑上还没有小说项目' }),
        h('div', { class: 'hint', text: '回到「对话」页，让 Agent 帮你开一本新书。' }),
      ))
      return
    }
    const list = h('div', { class: 'cards' })
    for (const b of books) {
      list.appendChild(h('button', { class: 'book-card', type: 'button', onclick: () => openBook(b) },
        h('div', { class: 'book-title', text: b.title || b.id }),
        h('div', { class: 'book-meta', text: [b.author || '', `${b.chapters || 0} 章`, U.fmtWords(b.words), b.updatedAt ? `更新 ${U.fmtTime(b.updatedAt)}` : ''].filter(Boolean).join(' · ') }),
      ))
    }
    root.appendChild(list)
  }

  function openBook(b) {
    nav.level = 'book'
    nav.bookId = b.id
    nav.tab = 'chapters'
    nav.chapterId = ''
    book = null
    chapters = null
    doc = null
    schema = null
    threadsData = null
    threadsErr = ''
    libraryData = null
    libraryErr = ''
    error = ''
    paint()
    loadBookBase()
    if (nav.tab === 'chapters') loadChapters()
  }

  // ────────────────────────────────────────────── 书内

  async function loadBookBase() {
    const id = nav.bookId
    try {
      const [p, sc] = await Promise.all([rpc('project:read', id), schema ? Promise.resolve(schema) : rpc('novelDoc:schema').catch(() => null)])
      if (nav.bookId !== id) return
      book = p
      schema = sc || schema
    } catch (e) {
      if (nav.bookId !== id) return
      error = e?.message || '读取失败'
    }
    if (rootEl && nav.level === 'book') paint()
  }

  async function loadChapters() {
    const id = nav.bookId
    chaptersErr = ''
    chapters = null
    if (rootEl && nav.level === 'book') paint()
    try {
      const r = await rpc('manuscript:list', id)
      if (nav.bookId !== id) return
      chapters = r
    } catch (e) {
      if (nav.bookId !== id) return
      chaptersErr = e?.message || '读取章节失败'
    }
    if (rootEl && nav.level === 'book') paint()
  }

  async function loadDoc() {
    const id = nav.bookId
    if (!doc) {
      if (rootEl && nav.level === 'book') paint()
      try {
        const [d, sc] = await Promise.all([rpc('novelDoc:read', id), schema ? Promise.resolve(schema) : rpc('novelDoc:schema').catch(() => null)])
        if (nav.bookId !== id) return
        doc = d
        schema = sc || schema
      } catch (e) {
        if (nav.bookId !== id) return
        error = e?.message || '读取设定失败'
      }
    }
    if (rootEl && nav.level === 'book') paint()
  }

  function paintBook(root) {
    const title = (books || []).find((b) => b.id === nav.bookId)?.title || book?.title || nav.bookId
    root.appendChild(topBar(title, () => {
      nav.level = 'list'
      nav.bookId = ''
      paint()
      if (!books) loadBooks()
    }))
    const tabs = h('div', { class: 'seg-tabs' })
    for (const [key, label] of TABS) {
      tabs.appendChild(h('button', {
        class: `seg-tab${nav.tab === key ? ' on' : ''}`,
        type: 'button',
        onclick: () => {
          if (nav.tab === key) return
          nav.tab = key
          error = ''
          paint()
          if (key === 'chapters') loadChapters()
          else if (key === 'outline' || key === 'settings') loadDoc()
          else if (key === 'characters') loadBookBase()
          else if (key === 'detail') loadDoc()
          else if (key === 'threads') loadThreads()
          else if (key === 'library') loadLibrary()
        },
      }, label))
    }
    root.appendChild(tabs)
    if (error) root.appendChild(h('div', { class: 'hint err', text: error }))
    const body = h('div', { class: 'page-body' })
    root.appendChild(body)
    if (nav.tab === 'chapters') paintChapters(body)
    else if (nav.tab === 'outline' || nav.tab === 'settings') paintDoc(body, nav.tab)
    else if (nav.tab === 'characters') paintCharacters(body)
    else if (nav.tab === 'threads') paintThreads(body)
    else if (nav.tab === 'library') paintLibrary(body)
    else paintDetail(body)
  }

  // ────────────────────────────────────────────── 正文

  function paintChapters(body) {
    const head = h('div', { class: 'row-between' })
    const info = chapters ? `共 ${chapters.count} 章 · 已写 ${chapters.written} 章 · ${U.fmtWords(chapters.total)}` : chaptersErr ? '' : '正在读章节…'
    head.appendChild(h('span', { class: 'hint', text: info }))
    head.appendChild(btn('＋ 新章', 'primary', addChapter))
    body.appendChild(head)
    if (chaptersErr) {
      body.appendChild(h('div', { class: 'hint err', text: chaptersErr }))
      body.appendChild(btn('重试', 'ghost', () => loadChapters()))
      return
    }
    if (!chapters) return
    const list = h('div', { class: 'list' })
    for (const c of chapters.chapters || []) {
      const row = h('button', { class: 'list-row', type: 'button', onclick: () => openChapter(c) },
        h('span', { class: 'list-idx', text: String(c.position || '') }),
        h('span', { class: 'list-main' },
          h('span', { class: 'list-title', text: c.name || c.id }),
          h('span', { class: 'hint', text: `${c.chars || 0} 字${c.summary ? ` · ${String(c.summary).slice(0, 30)}` : ''}` }),
        ),
        h('span', { class: `tag${c.status === 'written' ? '' : ' dim'}`, text: c.status === 'written' ? '已写' : '空白' }),
      )
      list.appendChild(row)
    }
    body.appendChild(list)
  }

  async function addChapter() {
    const name = await U.promptDlg({ title: '新的一章', placeholder: '章名（留空就按序号自动起名）', okText: '添加' })
    if (name == null) return
    try {
      await rpc('manuscript:addChapter', nav.bookId, { name: String(name).trim() })
      U.toast('已添加一章（在电脑上）')
      await loadChapters()
    } catch (e) {
      U.toast(e?.message || '添加失败', 'error')
    }
  }

  function openChapter(c) {
    nav.level = 'chapter'
    nav.chapterId = c.id
    chapter = { id: c.id, meta: c, name: c.name || c.id, text: '', savedText: '', loading: true, error: '' }
    paint()
    loadChapterText(c.id)
  }

  async function loadChapterText(chapterId) {
    try {
      const r = await rpc('manuscript:read', nav.bookId, chapterId)
      if (nav.level !== 'chapter' || nav.chapterId !== chapterId || !chapter) return
      const text = String(r?.text ?? '')
      chapter.text = text
      chapter.savedText = text
      chapter.loading = false
    } catch (e) {
      if (!chapter || nav.chapterId !== chapterId) return
      chapter.loading = false
      chapter.error = e?.message || '读取正文失败'
    }
    paint()
  }

  function paintChapter(root) {
    if (!chapter) {
      nav.level = 'book'
      return paint()
    }
    root.appendChild(topBar(chapter.name || chapter.id, () => {
      if (chapter && chapter.text !== chapter.savedText) {
        U.confirmDlg('这一章还有没保存的修改，确定不保存就返回？', { okText: '不保存返回', danger: true }).then((yes) => {
          if (!yes) return
          if (chapter?.saveTimer) clearTimeout(chapter.saveTimer)
          nav.level = 'book'
          chapter = null
          paint()
        })
        return
      }
      if (chapter?.saveTimer) clearTimeout(chapter.saveTimer)
      nav.level = 'book'
      chapter = null
      paint()
    }))
    if (chapter.loading) {
      root.appendChild(h('div', { class: 'empty', text: '正在读这一章…' }))
      return
    }
    if (chapter.error) {
      root.appendChild(h('div', { class: 'hint err', text: chapter.error }))
      root.appendChild(btn('重试', 'ghost', () => loadChapterText(chapter.id)))
      return
    }
    const head = h('div', { class: 'chapter-tools' })
    head.appendChild(btn('改名', 'ghost', async () => {
      const name = await U.promptDlg({ title: '章名', value: chapter.name, okText: '改名' })
      if (name == null || !String(name).trim()) return
      try {
        await rpc('manuscript:patchChapter', nav.bookId, chapter.id, { name: String(name).trim() })
        chapter.name = String(name).trim()
        U.toast('章名已改')
        paint()
      } catch (e) {
        U.toast(e?.message || '改名失败', 'error')
      }
    }))
    head.appendChild(btn('删章', 'ghost danger', async () => {
      const yes = await U.confirmDlg(`删掉「${chapter.name}」？电脑上的这一章正文会一起删掉（至少会留一章）。`, { okText: '删章', danger: true })
      if (!yes) return
      try {
        await rpc('manuscript:removeChapter', nav.bookId, chapter.id, { expectedName: chapter.name })
        U.toast('已删章')
        nav.level = 'book'
        chapter = null
        paint()
        loadChapters()
      } catch (e) {
        U.toast(e?.message || '删章失败', 'error')
      }
    }))
    head.appendChild(h('span', { class: 'spacer' }))
    head.appendChild(btn('让 Agent 写这一章', 'ghost', () => {
      ctx.gotoChat(nav.bookId, `继续写「${chapter.name}」（${chapter.id}），按已定大纲和设定来，别改前面已经写好的。`)
    }))
    root.appendChild(head)

    const ta = h('textarea', { class: 'chapter-text', placeholder: '这一章还是空的 —— 直接在这里写，或者点上面的「让 Agent 写这一章」' })
    ta.value = chapter.text
    ta.addEventListener('input', () => {
      chapter.text = ta.value
      updateSaveBar()
      autoGrow(ta)
      scheduleAutoSave()
    })
    root.appendChild(ta)

    const bar = h('div', { class: 'chapter-savebar' })
    const stat = h('span', { class: 'hint' })
    const saveBtn = btn('保存', 'primary', () => saveChapter(false))
    bar.append(stat, h('span', { class: 'spacer' }), saveBtn)
    root.appendChild(bar)
    function updateSaveBar(tag) {
      if (!chapter) return
      const n = String(chapter.text || '').replace(/\s/g, '').length
      const dirty = chapter.text !== chapter.savedText
      stat.textContent = `${n} 字${dirty ? (chapter.saving ? ' · 保存中…' : ' · 有未保存修改') : ` · ${tag || '已保存'}`}`
      saveBtn.disabled = !dirty || Boolean(chapter.saving)
    }
    chapter._ui = { updateSaveBar }
    updateSaveBar()
    requestAnimationFrame(() => autoGrow(ta))
  }

  /** 停手 1.2 秒自动存一次（手机切后台 / 切 Tab 不容易丢字）；显式点「保存」仍然可用。 */
  function scheduleAutoSave() {
    if (!chapter) return
    if (chapter.saveTimer) clearTimeout(chapter.saveTimer)
    chapter.saveTimer = setTimeout(() => {
      if (chapter) chapter.saveTimer = null
      saveChapter(true)
    }, 1200)
  }

  function autoGrow(ta) {
    ta.style.height = 'auto'
    ta.style.height = `${Math.max(240, Math.min(20000, ta.scrollHeight + 4))}px`
  }

  async function saveChapter(silent = false) {
    if (!chapter || nav.level !== 'chapter') return
    if (chapter.saving) return
    const text = String(chapter.text ?? '')
    if (text === chapter.savedText) {
      if (!silent) chapter._ui?.updateSaveBar()
      return
    }
    chapter.saving = true
    chapter._ui?.updateSaveBar()
    try {
      await rpc('manuscript:write', nav.bookId, chapter.id, text, {})
      chapter.savedText = text
      chapter.saving = false
      if (silent) {
        // 自动保存不重画页面（重画会把光标和键盘弄丢），只更新底部状态
        chapter._ui?.updateSaveBar('已自动保存')
      } else {
        U.toast('已保存（写到电脑上了）')
        paint()
      }
    } catch (e) {
      chapter.saving = false
      chapter._ui?.updateSaveBar()
      U.toast(e?.message || '保存失败', 'error')
    }
  }

  // ────────────────────────────────────────────── 大纲 / 设定

  function paintDoc(body, tab) {
    if (!schema) {
      body.appendChild(h('div', { class: 'empty', text: doc ? '读不到分组信息' : '正在读设定…' }))
      return
    }
    if (!doc) return
    const groups = tab === 'outline' ? schema.outline || [] : schema.settings || []
    const where = tab === 'outline' ? 'outline' : 'settings'
    for (const g of groups) {
      const entries = (doc[where] && doc[where][g.key]) || []
      const sec = h('div', { class: 'doc-sec' })
      const head = h('div', { class: 'row-between' })
      head.appendChild(h('div', { class: 'doc-sec-name', text: `${g.name}（${entries.length}）` }))
      head.appendChild(btn('＋ 新增', 'ghost', () => editEntry(where, g, null)))
      sec.appendChild(head)
      if (g.hint) sec.appendChild(h('div', { class: 'hint', text: g.hint }))
      if (!entries.length) {
        sec.appendChild(h('div', { class: 'hint dim', text: '还没有内容 —— 点「＋ 新增」写一条，或者让 Agent 帮你拉。' }))
      } else {
        const list = h('div', { class: 'list' })
        for (const it of entries) {
          list.appendChild(h('button', { class: 'list-row', type: 'button', onclick: () => editEntry(where, g, it) },
            h('span', { class: 'list-main' },
              h('span', { class: 'list-title', text: it.title || '（无标题）' }),
              h('span', { class: 'hint', text: String(it.body || '').replace(/\s+/g, ' ').slice(0, 46) || '（空）' }),
            ),
            U.icon('edit'),
          ))
        }
        sec.appendChild(list)
      }
      body.appendChild(sec)
    }
  }

  function editEntry(where, group, entry) {
    const isNew = !entry
    const titleIn = h('input', { class: 'inp', type: 'text', placeholder: '标题' })
    titleIn.value = entry?.title || ''
    const bodyTa = h('textarea', { class: 'inp area', rows: '10', placeholder: '内容（一段一条，想到哪写到哪）' })
    bodyTa.value = entry?.body || ''
    const err = h('div', { class: 'hint err' })
    const sh = U.openSheet({
      title: `${isNew ? '新增' : '编辑'} · ${group.name}`,
      full: true,
      content: h('div', { class: 'form' },
        h('label', { class: 'fld' }, h('span', {}, '标题'), titleIn),
        h('label', { class: 'fld' }, h('span', {}, '内容'), bodyTa),
        err,
        h('div', { class: 'dlg-btns' },
          !isNew ? h('button', {
            class: 'btn ghost danger', type: 'button', onclick: async () => {
              const yes = await U.confirmDlg(`删掉「${entry.title || '这条'}」？`, { okText: '删掉', danger: true })
              if (!yes) return
              try {
                await rpc('novelDoc:removeEntry', nav.bookId, where, group.key, entry.id)
                sh.close()
                doc = null
                loadDoc()
                U.toast('已删掉')
              } catch (e) {
                err.textContent = e?.message || '删除失败'
              }
            },
          }, '删除') : null,
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn ghost', type: 'button', onclick: () => sh.close() }, '取消'),
          h('button', {
            class: 'btn primary', type: 'button', onclick: async () => {
              const patch = { title: titleIn.value.trim(), body: bodyTa.value }
              try {
                if (isNew) await rpc('novelDoc:addEntry', nav.bookId, where, group.key, patch)
                else await rpc('novelDoc:updateEntry', nav.bookId, where, group.key, entry.id, patch)
                sh.close()
                doc = null
                await loadDoc()
                U.toast('已保存')
              } catch (e) {
                err.textContent = e?.message || '保存失败'
              }
            },
          }, '保存'),
        ),
      ),
    })
    setTimeout(() => titleIn.focus(), 80)
  }

  // ────────────────────────────────────────────── 角色

  function paintCharacters(body) {
    if (!book) return
    const chars = Array.isArray(book.characters) ? book.characters : []
    if (!chars.length) {
      body.appendChild(h('div', { class: 'empty' }, h('div', { text: '还没有角色' }), h('div', { class: 'hint', text: '可以让 Agent 从大纲 / 正文里提取角色。' })))
      return
    }
    for (const c of chars) {
      const imgRel = U.currentFile(c.image)
      const card = h('div', { class: 'card char-card' })
      if (imgRel) card.appendChild(U.mediaEl(nav.bookId, imgRel, { class: 'char-thumb', alt: c.name || '' }))
      const main = h('div', { class: 'char-main' },
        h('div', { class: 'char-name' }, c.name || c.id, c.role ? h('span', { class: 'tag' }, c.role) : null),
        h('div', { class: 'hint', text: [c.identity, c.personality, c.goal].filter(Boolean).join(' · ').slice(0, 80) || '（还没写描述）' }),
        h('div', { class: 'char-acts' },
          btn('编辑', 'ghost', () => editCharacter(c)),
          btn('让 Agent 改', 'ghost', () => ctx.gotoChat(nav.bookId, `帮我完善角色「${c.name || c.id}」（${c.id}）的设定：身份、外形、性格、目标。`)),
        ),
      )
      card.appendChild(main)
      body.appendChild(card)
    }
    U.fillMedia(body)
  }

  function editCharacter(c) {
    const fields = [
      ['name', '名字', false],
      ['role', '定位（主角/配角/反派…）', false],
      ['identity', '身份', false],
      ['appearance', '外形', true],
      ['personality', '性格', true],
      ['goal', '目标', true],
      ['fear', '软肋 / 恐惧', true],
      ['background', '背景', true],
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
                await rpc('flow:patchCharacter', nav.bookId, c.id, patch)
                sh.close()
                book = null
                await loadBookBase()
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

  // ────────────────────────────────────────────── 详情

  function paintDetail(body) {
    if (!doc) return
    const d = doc.detail || {}
    const inputs = {}
    const box = h('div', { class: 'form' })
    for (const [key, label, multi] of DETAIL_FIELDS) {
      const inp = multi ? h('textarea', { class: 'inp area', rows: key === 'synopsis' ? '6' : '3' }) : h('input', { class: 'inp', type: 'text' })
      inp.value = String(d[key] ?? '')
      inputs[key] = inp
      box.appendChild(h('label', { class: 'fld' }, h('span', {}, label), inp))
    }
    const save = h('button', {
      class: 'btn primary wide', type: 'button', onclick: async () => {
        const patch = {}
        for (const [key] of DETAIL_FIELDS) {
          const v = inputs[key].value
          if (v !== String(d[key] ?? '')) patch[key] = v
        }
        if (!Object.keys(patch).length) return U.toast('没有改动')
        try {
          await rpc('novelDoc:patch', nav.bookId, { detail: patch })
          doc = null
          await loadDoc()
          U.toast('已保存')
        } catch (e) {
          U.toast(e?.message || '保存失败', 'error')
        }
      },
    }, '保存本书详情')
    body.append(box, save)
  }

  // ────────────────────────────────────────────── 线索（伏笔与长线）

  async function loadThreads() {
    const id = nav.bookId
    threadsErr = ''
    if (rootEl && nav.level === 'book') paint()
    try {
      if (!chapters) {
        try {
          chapters = await rpc('manuscript:list', id)
        } catch {
          /* 读不到章节就按第 0 章算状态，不挡线索 */
        }
      }
      if (nav.bookId !== id) return
      const cur = (chapters?.chapters || []).filter((c) => Number(c.chars) > 0).length
      const r = await rpc('threads:list', id, cur)
      if (nav.bookId !== id) return
      threadsData = r || { items: [], counts: {} }
    } catch (e) {
      if (nav.bookId !== id) return
      threadsErr = e?.message || '读取线索失败'
    }
    if (rootEl && nav.level === 'book') paint()
  }

  const THREAD_TONE = { open: '', due: 'warn', overdue: 'bad', sleeping: 'dim', later: 'dim', closed: 'ok' }

  function paintThreads(body) {
    if (threadsErr) {
      body.appendChild(h('div', { class: 'hint err', text: threadsErr }))
      body.appendChild(btn('重试', 'ghost', () => loadThreads()))
      return
    }
    if (!threadsData) {
      body.appendChild(h('div', { class: 'empty', text: '正在读线索…' }))
      return
    }
    const items = threadsData.items || []
    const counts = threadsData.counts || {}
    const head = h('div', { class: 'row-between' })
    head.appendChild(h('span', { class: 'hint', text: `共 ${items.length} 条 · 待收 ${counts.open || 0} · 到期 ${counts.due || 0} · 逾期 ${counts.overdue || 0} · 已收 ${counts.closed || 0}` }))
    head.appendChild(btn('＋ 新增线索', 'primary', () => editThread(null)))
    body.appendChild(head)
    if (!items.length) {
      body.appendChild(h('div', { class: 'empty' },
        h('div', { text: '还没有线索' }),
        h('div', { class: 'hint', text: '伏笔和长线记在这里：埋在第几章、计划第几章回收，到期没收会提醒。' }),
      ))
      return
    }
    const list = h('div', { class: 'list' })
    for (const it of items) {
      list.appendChild(h('button', { class: 'list-row', type: 'button', onclick: () => editThread(it) },
        h('span', { class: 'list-main' },
          h('span', { class: 'list-title', text: it.name || '未命名线索' }),
          h('span', { class: 'hint', text: [it.note ? String(it.note).replace(/\s+/g, ' ').slice(0, 40) : '', it.planted ? `埋 ${it.planted}` : '', it.due ? `收 ${it.due}` : ''].filter(Boolean).join(' · ') || '（没有备注）' }),
        ),
        h('span', { class: `tag ${THREAD_TONE[it.state] || ''}`, text: it.stateLabel || (it.done ? '已回收' : '待收') }),
      ))
    }
    body.appendChild(list)
  }

  function editThread(it) {
    const isNew = !it
    const fName = h('input', { class: 'inp', type: 'text', placeholder: '线索名，比如「怀表里的照片」' })
    fName.value = it?.name || ''
    const fNote = h('textarea', { class: 'inp area', rows: '4', placeholder: '这条线埋了什么、准备怎么收' })
    fNote.value = it?.note || ''
    const fPlant = h('input', { class: 'inp', type: 'number', min: '0', step: '1', placeholder: '第几章' })
    fPlant.value = it?.planted ? String(it.planted) : ''
    const fDue = h('input', { class: 'inp', type: 'number', min: '0', step: '1', placeholder: '第几章' })
    fDue.value = it?.due ? String(it.due) : ''
    const fDone = h('input', { type: 'checkbox' })
    fDone.checked = Boolean(it?.done)
    const err = h('div', { class: 'hint err' })
    const sh = U.openSheet({
      title: isNew ? '新增线索' : '编辑线索',
      full: true,
      content: h('div', { class: 'form' },
        h('label', { class: 'fld' }, h('span', {}, '线索名'), fName),
        h('label', { class: 'fld' }, h('span', {}, '备注'), fNote),
        h('div', { class: 'fld-2' },
          h('label', { class: 'fld' }, h('span', {}, '埋设章'), fPlant),
          h('label', { class: 'fld' }, h('span', {}, '回收章'), fDue),
        ),
        !isNew ? h('label', { class: 'check-row' }, fDone, h('span', {}, '已经回收了')) : null,
        err,
        h('div', { class: 'dlg-btns' },
          !isNew
            ? h('button', {
                class: 'btn ghost danger', type: 'button', onclick: async () => {
                  const yes = await U.confirmDlg(`删掉线索「${it.name || '这条'}」？`, { okText: '删掉', danger: true })
                  if (!yes) return
                  try {
                    await rpc('threads:remove', nav.bookId, it.id)
                    sh.close()
                    threadsData = null
                    await loadThreads()
                    U.toast('已删掉')
                  } catch (e) {
                    err.textContent = e?.message || '删除失败'
                  }
                },
              }, '删除')
            : null,
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn ghost', type: 'button', onclick: () => sh.close() }, '取消'),
          h('button', {
            class: 'btn primary', type: 'button', onclick: async () => {
              const name = fName.value.trim()
              if (!name) {
                err.textContent = '先给线索起个名字'
                return
              }
              const patch = {
                name,
                note: fNote.value,
                planted: Math.max(0, Math.floor(Number(fPlant.value) || 0)),
                due: Math.max(0, Math.floor(Number(fDue.value) || 0)),
              }
              try {
                if (isNew) await rpc('threads:add', nav.bookId, patch)
                else await rpc('threads:patch', nav.bookId, it.id, { ...patch, done: fDone.checked })
                sh.close()
                threadsData = null
                await loadThreads()
                U.toast('已保存')
              } catch (e) {
                err.textContent = e?.message || '保存失败'
              }
            },
          }, '保存'),
        ),
      ),
    })
    setTimeout(() => fName.focus(), 80)
  }

  // ────────────────────────────────────────────── 资料库

  async function loadLibrary() {
    const id = nav.bookId
    libraryErr = ''
    if (rootEl && nav.level === 'book') paint()
    try {
      const r = await rpc('library:list', id)
      if (nav.bookId !== id) return
      libraryData = r || { docs: [], chars: 0 }
    } catch (e) {
      if (nav.bookId !== id) return
      libraryErr = e?.message || '读取资料库失败'
    }
    if (rootEl && nav.level === 'book') paint()
  }

  function paintLibrary(body) {
    if (libraryErr) {
      body.appendChild(h('div', { class: 'hint err', text: libraryErr }))
      body.appendChild(btn('重试', 'ghost', () => loadLibrary()))
      return
    }
    if (!libraryData) {
      body.appendChild(h('div', { class: 'empty', text: '正在读资料库…' }))
      return
    }
    const docs = libraryData.docs || []
    const head = h('div', { class: 'row-between' })
    head.appendChild(h('span', { class: 'hint', text: `共 ${docs.length} 份 · ${U.fmtWords(libraryData.chars || 0)}` }))
    head.appendChild(btn('＋ 粘贴资料', 'primary', addLibraryDoc))
    body.appendChild(head)
    if (!docs.length) {
      body.appendChild(h('div', { class: 'empty' },
        h('div', { text: '资料库还是空的' }),
        h('div', { class: 'hint', text: '写作时要查的外部资料放这里：网页笔记、设定参考、采访稿，Agent 也能搜到。' }),
      ))
      return
    }
    const list = h('div', { class: 'list' })
    for (const d of docs) {
      list.appendChild(h('button', { class: 'list-row', type: 'button', onclick: () => viewLibraryDoc(d) },
        h('span', { class: 'list-main' },
          h('span', { class: 'list-title', text: d.title || '未命名资料' }),
          h('span', { class: 'hint', text: [U.fmtWords(d.chars || 0), d.source || '', d.addedAt ? U.fmtTime(d.addedAt) : ''].filter(Boolean).join(' · ') }),
        ),
        h('span', { class: 'list-arrow', text: '›' }),
      ))
    }
    body.appendChild(list)
  }

  function addLibraryDoc() {
    const fTitle = h('input', { class: 'inp', type: 'text', placeholder: '标题（留空就取第一行）' })
    const fText = h('textarea', { class: 'inp area', rows: '12', placeholder: '把要查的资料粘贴进来…' })
    const err = h('div', { class: 'hint err' })
    const sh = U.openSheet({
      title: '粘贴资料',
      full: true,
      content: h('div', { class: 'form' },
        h('label', { class: 'fld' }, h('span', {}, '标题'), fTitle),
        h('label', { class: 'fld' }, h('span', {}, '内容'), fText),
        err,
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => sh.close() }, '取消'),
          h('button', {
            class: 'btn primary', type: 'button', onclick: async () => {
              const text = fText.value
              if (!text.trim()) {
                err.textContent = '内容不能为空'
                return
              }
              try {
                await rpc('library:add', nav.bookId, { title: fTitle.value.trim(), text })
                sh.close()
                libraryData = null
                await loadLibrary()
                U.toast('已存进资料库（电脑上）')
              } catch (e) {
                err.textContent = e?.message || '保存失败'
              }
            },
          }, '存进资料库'),
        ),
      ),
    })
    setTimeout(() => fText.focus(), 80)
  }

  async function viewLibraryDoc(d) {
    const sh = U.openSheet({
      title: d.title || '资料',
      full: true,
      content: h('div', { class: 'lib-view' }, h('div', { class: 'hint', text: '正在读…' })),
    })
    let full = null
    let errText = ''
    try {
      full = await rpc('library:read', nav.bookId, d.id)
    } catch (e) {
      errText = e?.message || '读不到这份资料'
    }
    const box = h('div', { class: 'lib-view' })
    if (errText) box.appendChild(h('div', { class: 'hint err', text: errText }))
    else {
      const meta = h('div', { class: 'hint lib-meta', text: [full?.chars ? U.fmtWords(full.chars) : '', full?.source || '', d.addedAt ? U.fmtTime(d.addedAt) : ''].filter(Boolean).join(' · ') })
      const content = h('div', { class: 'lib-text' }, U.richText(full?.text || '（空）'))
      const del = h('button', {
        class: 'btn ghost danger', type: 'button', onclick: async () => {
          const yes = await U.confirmDlg(`删掉资料「${d.title || '这份'}」？`, { okText: '删掉', danger: true })
          if (!yes) return
          try {
            await rpc('library:remove', nav.bookId, d.id)
            sh.close()
            libraryData = null
            await loadLibrary()
            U.toast('已删掉')
          } catch (e) {
            U.toast(e?.message || '删除失败', 'error')
          }
        },
      }, '删除这份资料')
      box.append(meta, content, h('div', { class: 'dlg-btns' }, del))
    }
    U.clear(sh.body)
    sh.body.appendChild(box)
  }

  // ────────────────────────────────────────────── 挂载

  function mount(root) {
    rootEl = root
    paint()
    if (nav.level === 'list' && !books) loadBooks()
    if (nav.level === 'book') {
      if (nav.tab === 'chapters' && !chapters) loadChapters()
      if ((nav.tab === 'outline' || nav.tab === 'settings' || nav.tab === 'detail') && !doc) loadDoc()
      if (nav.tab === 'threads' && !threadsData) loadThreads()
      if (nav.tab === 'library' && !libraryData) loadLibrary()
    }
  }

  function unmount() {
    rootEl = null
  }

  function reset() {
    nav.level = 'list'
    nav.bookId = ''
    books = null
    book = null
    chapters = null
    doc = null
    chapter = null
    threadsData = null
    threadsErr = ''
    libraryData = null
    libraryErr = ''
    error = ''
  }

  return { mount, unmount, reset }
}
