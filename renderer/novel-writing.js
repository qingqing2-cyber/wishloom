/**
 * 写作工具条 —— 共写档位 / 卡文急救 / 返修标记 / 事件卡 / 进度页。
 *
 * 为什么单独一个文件：novel-mode.js 已经是这个仓库里最长的一个文件（三千多行，
 * 管着三栏、五个视图、存盘、Agent 对话）。这五样东西彼此相关、跟主流程只通过几个
 * 回调相连 —— 塞进去会让那个文件继续变长，而它已经很难一眼看完了。
 *
 * 约定：
 *   · 这里不读 state、不碰 project 对象，一切从回调拿（getProjectId / getChapter …）；
 *   · 所有「给 Agent 的话」由主进程的 core 模块生成（api.novelPrompt），这里只发 kind；
 *   · 界面上的档位必须真的改变 Agent 行为 —— 主进程每轮把档位写进系统提示
 *     （core/agent/index.js 的 cwLine），不是只改个按钮颜色。
 */
const api = window.manju

import { esc } from './esc.js'

function $(sel) {
  return document.querySelector(sel)
}

function unwrap(res) {
  if (!res || res.ok === false) {
    const e = new Error(res?.error || '操作失败')
    // code 要挂在 Error 上一起抛：界面靠它区分「账号没额度了（暂停等换模型）」
    // 和「这一条就是失败了（记进失败清单）」，只看人话文案会认错。
    if (res?.code) e.code = res.code
    if (res?.detail) e.detail = res.detail
    throw e
  }
  return res.data
}

/**
 * @param {{
 *   getProjectId:()=>string, getBook:()=>string, getChapter:()=>({id?:string,name?:string,text?:string}),
 *   askAgent:(text:string)=>Promise<void>|void, toast:(m:string,k?:string)=>void,
 *   openChapter?:(id:string)=>void, reloadOutline?:()=>void,
 * }} host
 */
export function bindWritingTools(host) {
  const pid = () => host.getProjectId()
  const book = () => host.getBook() || ''
  const chapter = () => host.getChapter() || {}

  // ------------------------------------------------------------ 共写档位
  const seg = $('#cw-mode')
  if (seg) {
    seg.querySelectorAll('button').forEach((b) => {
      b.onclick = async () => {
        if (!pid()) return host.toast('先选一本书', 'error')
        try {
          unwrap(await api.novelWritingPatch(pid(), { coauthor: b.dataset.mode }))
          paintCowrite(b.dataset.mode)
          host.toast(`共写档位：${b.textContent}`)
        } catch (e) {
          host.toast(e.message, 'error')
        }
      }
    })
  }

  // ------------------------------------------------------------ 返修标记
  const bar = $('#mark-bar')
  const ta = $('#ch-text')
  let savedRange = null

  function hideBar() {
    if (bar) bar.hidden = true
  }

  /** 浮条贴着选区上方浮出来。
   *
   * 一开始把它钉在编辑器右上角，理由是「不跟着光标飘就不挡正在看的那一行」——
   * 实测下来那个理由站不住：人在正文中段选中一句话时，浮条出现在屏幕最顶上，
   * 眼睛得往上找一次，而那一行本来就在视线中央。贴着选区反而更省事。
   *
   * textarea 里的选区没有 DOM 矩形（range.getClientRects 对 textarea 返回空），
   * 所以按「行号 × 行高」自己算：行高从 computed style 读，行号靠换行符数。
   * 算不准只会让浮条高一行低一行，不会指错位置。
   */
  function caretRect(index) {
    const cs = getComputedStyle(ta)
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.7
    const padTop = parseFloat(cs.paddingTop) || 0
    const padLeft = parseFloat(cs.paddingLeft) || 0
    const before = ta.value.slice(0, index)
    const line = before.split('\n').length - 1
    const box = ta.getBoundingClientRect()
    return { top: box.top + padTop + line * lh - ta.scrollTop, left: box.left + padLeft, box }
  }

  function showBar() {
    if (!bar || !ta) return
    const sel = currentSelection()
    const at = caretRect(sel ? sel.start : ta.selectionStart || 0)
    const bw = bar.offsetWidth || 300
    const bh = bar.offsetHeight || 34
    // 落点：跟选区同一行高、贴编辑器右缘。
    //
    // 试过两种都不行：
    //   · 钉在编辑器右上角 —— 人在正文中段选中时，浮条在屏幕顶上，得抬头找；
    //   · 贴在选区正上方 —— 会压住上一行的字，而那一行往往正是要对照着看的那句。
    // 正文行都从左边起、右边留着大片空白，所以放在「同一行高度的右侧」既不挡字，
    // 又和正在看的那一行齐平，眼睛横着扫一下就到。
    const lh = parseFloat(getComputedStyle(ta).lineHeight) || 26
    const left = Math.min(Math.max(8, at.box.right - bw - 12), window.innerWidth - bw - 8)
    let top = at.top - 3
    if (top < 8) top = 8
    if (top + bh > window.innerHeight - 8) top = window.innerHeight - bh - 8
    bar.style.left = `${left}px`
    bar.style.top = `${top}px`
    bar.hidden = false
  }

  function currentSelection() {
    if (!ta) return null
    const start = ta.selectionStart
    const end = ta.selectionEnd
    if (start == null || end == null || start === end) return null
    return { start, end, text: ta.value.slice(start, end) }
  }

  function markSelection(kind) {
    const sel = currentSelection()
    if (!sel || !sel.text.trim()) return
    const wrapped = { expand: `**${sel.text}**`, trim: `~~${sel.text}~~`, polish: `*${sel.text}*` }[kind]
    ta.setRangeText(wrapped, sel.start, sel.end, 'select')
    // setRangeText 不会触发 input 事件，存盘是挂在 input 上的，得手动喊一声
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    hideBar()
    ta.focus()
    refreshMarks()
  }

  if (bar) {
    bar.querySelectorAll('button[data-mark]').forEach((b) => {
      // mousedown 里 preventDefault：不然点按钮的瞬间 textarea 失焦，选区就没了
      b.onmousedown = (e) => e.preventDefault()
      b.onclick = () => markSelection(b.dataset.mark)
    })
    const th = $('#btn-mark-thread')
    if (th) {
      // 跟扩/删/润一样：mousedown 里 preventDefault，否则点下去选区先没了
      th.onmousedown = (e) => e.preventDefault()
      th.onclick = async () => {
        const sel = currentSelection()
        const q = (sel?.text || '').replace(/\s+/g, ' ').trim()
        if (!q) return
        hideBar()
        try {
          await host.plantThread(q)
        } catch (e) {
          host.toast(e.message, 'error')
        }
      }
    }

    const run = $('#btn-mark-run')
    if (run) {
      run.onmousedown = (e) => e.preventDefault()
      run.onclick = async () => {
        const text = ta ? ta.value : chapter().text || ''
        try {
          const r = unwrap(
            await api.novelPrompt('mark', { text, book: book(), chapter: chapter().name || '' }),
          )
          if (!r.marks.length) return host.toast('正文里没有标记。选中一段，点「扩 / 删 / 润」先标一下。')
          hideBar()
          await host.askAgent(r.prompt)
        } catch (e) {
          host.toast(e.message, 'error')
        }
      }
    }
  }

  if (ta) {
    const sync = () => {
      const sel = currentSelection()
      if (sel && sel.text.trim()) {
        savedRange = sel
        showBar()
      } else {
        hideBar()
      }
    }
    ta.addEventListener('mouseup', sync)
    ta.addEventListener('keyup', (e) => {
      // 方向键扩选区时也要跟着更新；上下左右移位就不弹
      if (e.key.startsWith('Arrow') && e.shiftKey) sync()
      else if (e.key === 'Escape') hideBar()
    })
    ta.addEventListener('blur', () => setTimeout(hideBar, 120))
    ta.addEventListener('input', refreshMarks)
  }

  /** 正文里有多少个标记 —— 显示在工具条上，省得人忘了自己标过。 */
  let markTimer = 0
  function refreshMarks() {
    const n = $('#mark-count')
    if (!n || !ta) return
    clearTimeout(markTimer)
    markTimer = setTimeout(async () => {
      try {
        const r = unwrap(await api.novelMarks(ta.value))
        const c = r.marks.length
        n.hidden = !c
        if (c) n.innerHTML = `<b>${esc(c)}</b> 处标记`
      } catch {
        /* 标记只是提示，算不出来就别打扰 */
      }
    }, 500)
  }

  // ------------------------------------------------------------ 卡文急救
  const rescueBtn = $('#btn-rescue')
  const pop = $('#rescue-pop')
  if (rescueBtn && pop) {
    rescueBtn.onclick = (e) => {
      e.stopPropagation()
      const r = rescueBtn.getBoundingClientRect()
      pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 290))}px`
      pop.style.top = `${Math.min(r.bottom + 6, window.innerHeight - 190)}px`
      pop.hidden = !pop.hidden
    }
    pop.querySelectorAll('button[data-rescue]').forEach((b) => {
      b.onclick = async () => {
        pop.hidden = true
        const text = ta ? ta.value : chapter().text || ''
        const tail = text
          .split(/\n\s*\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(-3)
          .join('\n\n')
        try {
          const r = unwrap(
            await api.novelPrompt('rescue', {
              rescue: b.dataset.rescue,
              book: book(),
              chapter: chapter().name || '',
              tail,
            }),
          )
          await host.askAgent(r.prompt)
        } catch (e) {
          host.toast(e.message, 'error')
        }
      }
    })
    document.addEventListener('click', (e) => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== rescueBtn) pop.hidden = true
    })
  }

  // ------------------------------------------------------------ 修改稿导出
  const rev = $('#btn-revision')
  if (rev) {
    rev.onclick = async () => {
      if (!pid()) return host.toast('先选一本书', 'error')
      rev.disabled = true
      try {
        const r = unwrap(await api.revisionExport(pid()))
        host.toast(`已导出 ${r.chapters} 章 · ${(r.bytes / 1024).toFixed(0)} KB`)
      } catch (e) {
        host.toast(e.message, 'error')
      } finally {
        rev.disabled = false
      }
    }
  }

  // ------------------------------------------------------------ 全文 TXT 导出
  // 走 manuscriptExport（之前只有 preload/IPC，没有界面入口）：把所有已写章节拼一份 TXT 下载。
  const mse = $('#btn-manuscript-export')
  if (mse) {
    mse.onclick = async () => {
      if (!pid()) return host.toast('先选一本书', 'error')
      mse.disabled = true
      try {
        const r = unwrap(await api.manuscriptExport(pid()))
        const parts = (r.chapters || []).map((c) => `${c.name || c.id}\n\n${String(c.text || '').trim()}`)
        if (!parts.length) return host.toast('还没有写好的正文可导出', 'warn')
        const title = String(r.title || book() || '小说')
        const text = `${title}\n\n${parts.join('\n\n\n')}\n`
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = `${title.replace(/[\\/:*?"<>|]/g, '_')}-全文.txt`
        a.click()
        setTimeout(() => URL.revokeObjectURL(a.href), 4000)
        host.toast(`已导出 ${parts.length} 章 · ${(Number(r.chars) || 0).toLocaleString()} 字`)
      } catch (e) {
        host.toast(e.message, 'error')
      } finally {
        mse.disabled = false
      }
    }
  }

  // ------------------------------------------------------------ 事件卡
  const ecBox = $('#modal-eventcard')
  const ecValue = $('#ec-value')
  const ecLabel = $('#ec-label')
  const ecHint = $('#ec-hint')
  const ecSteps = $('#ec-steps')
  const LAYERS = [
    ['one', '这一章要发生什么', '一句话。主语 + 动作 + 结果，不要形容词堆叠。'],
    ['cause', '为什么非发生不可', '前因（谁逼的）与后果（不解决会怎样）。两句话。'],
    ['beats', '拆成几场', '一场一行：地点 · 谁在场 · 冲突 · 收在哪里。三到五场。'],
    ['threads', '接上哪些线', '这一章推进/回收哪些线索；章尾留什么钩子。'],
  ]
  let ecStep = 0
  let ecCard = {}

  function paintEc() {
    const [key, label, hint] = LAYERS[ecStep]
    ecLabel.textContent = label
    ecHint.textContent = hint
    ecValue.value = ecCard[key] || ''
    ecSteps.innerHTML = ''
    for (let i = 0; i < LAYERS.length; i++) {
      const s = document.createElement('span')
      if (i <= ecStep) s.className = 'on'
      ecSteps.appendChild(s)
    }
    const next = $('#btn-ec-next')
    next.textContent = ecStep === LAYERS.length - 1 ? '存成章纲' : '下一层'
    const ask = $('#btn-ec-ask')
    ask.textContent = ecStep === 0 ? '先聊一句' : '让小说家写这层'
  }

  function openEc() {
    if (!ecBox) return
    // 每章一份草稿：从 project.json 的 writing.eventCards 里读回来，切章不丢
    ecStep = 0
    ecCard = {}
    extractCard().then((c) => {
      ecCard = c || {}
      paintEc()
      ecBox.classList.add('show')
      ecValue.focus()
    })
  }

  async function extractCard() {
    try {
      // 桥上的名字是 readProject（对应 'project:read' 通道），不存在 projectRead 这个名字。
      // 以前写错成后者会直接抛 TypeError，被下面的 catch 吞成 {}，
      // 于是「事件卡」永远读不回上次填的内容，看起来像没保存过。
      const p = unwrap(await api.readProject(pid()))
      const id = chapter().id
      const all = p?.writing?.eventCards || {}
      return id ? all[id] || {} : {}
    } catch {
      return {}
    }
  }

  async function saveCard() {
    const id = chapter().id
    if (!id) return
    try {
      const p = unwrap(await api.readProject(pid()))
      const all = { ...(p?.writing?.eventCards || {}) }
      all[id] = ecCard
      unwrap(await api.novelWritingPatch(pid(), { eventCards: all }))
    } catch {
      /* 草稿存不上不影响主流程，下次重填即可 */
    }
  }

  if ($('#btn-event-card') && ecBox) {
    $('#btn-event-card').onclick = openEc
    $('#btn-ec-cancel').onclick = () => ecBox.classList.remove('show')
    $('#btn-ec-ask').onclick = async () => {
      ecCard[LAYERS[ecStep][0]] = ecValue.value
      try {
        const kind = ecStep === 0 ? 'eventStart' : 'eventNext'
        const r = unwrap(
          await api.novelPrompt(kind, {
            book: book(),
            idea: ecStep === 0 ? ecValue.value : undefined,
            layer: LAYERS[ecStep][0],
            card: ecCard,
          }),
        )
        ecBox.classList.remove('show')
        await host.askAgent(r.prompt)
      } catch (e) {
        host.toast(e.message, 'error')
      }
    }
    $('#btn-ec-next').onclick = async () => {
      ecCard[LAYERS[ecStep][0]] = ecValue.value
      await saveCard()
      if (ecStep < LAYERS.length - 1) {
        ecStep += 1
        paintEc()
        ecValue.focus()
        return
      }
      // 最后一层：写进「大纲 · 章纲」，跟手写的章纲条目是同一批文件
      if (!String(ecCard.one || '').trim()) return host.toast('第一层还空着：先写「这一章要发生什么」', 'error')
      try {
        const parts = []
        if (ecCard.one) parts.push(`## 这一章要发生什么\n\n${ecCard.one.trim()}`)
        if (ecCard.cause) parts.push(`## 为什么非发生不可\n\n${ecCard.cause.trim()}`)
        if (ecCard.beats) parts.push(`## 拆成几场\n\n${ecCard.beats.trim()}`)
        if (ecCard.threads) parts.push(`## 接上哪些线\n\n${ecCard.threads.trim()}`)
        unwrap(
          await api.novelDocAddEntry(pid(), 'outline', 'chapter', {
            title: String(ecCard.one).trim().slice(0, 40),
            body: parts.join('\n\n'),
          }),
        )
        ecBox.classList.remove('show')
        host.toast('已存进大纲的章纲')
        host.reloadOutline?.()
      } catch (e) {
        host.toast(e.message, 'error')
      }
    }
  }

  // ------------------------------------------------------------ 进度页
  async function renderStats() {
    const box = $('#stats-body')
    if (!box) return
    if (!pid()) {
      box.innerHTML = '<p class="stats-note">先选一本书。</p>'
      return
    }
    box.innerHTML = '<p class="stats-note">正在量…</p>'
    try {
      const d = unwrap(await api.novelStats(pid()))
      box.innerHTML = ''
      const cards = document.createElement('div')
      cards.className = 'stats-cards'
      const card = (k, v, s) => {
        const c = document.createElement('div')
        c.className = 'stats-card'
        c.innerHTML = `<div class="k">${esc(k)}</div><div class="v">${esc(v)}</div><div class="s">${esc(s || '')}</div>`
        return c
      }
      cards.append(
        card('总字数', d.total.toLocaleString(), `${d.chapters} 章`),
        card('已写章数', `${d.done} / ${d.chapters}`, d.done < d.chapters ? '还有空章' : '全部有稿'),
        card('平均每章', d.avg.toLocaleString(), '只算有稿的章'),
        card('偏平的章', String(d.flat.length), d.flat.length ? '情绪词几乎为零' : '暂时没有'),
      )
      box.appendChild(cards)

      const note = document.createElement('p')
      note.className = 'stats-note'
      note.innerHTML = [
        d.noHook.length ? `<b>章尾没有钩子</b>：${esc(d.noHook.slice(0, 6).join('、'))}${d.noHook.length > 6 ? ' …' : ''}` : '每章收尾都留了钩子。',
        '情绪是按章统计正/负/冲突/亲密四类词得出的强弱，只用来找「这一章平」，不代表写得好不好。',
      ].join('<br>')
      box.appendChild(note)

      const head = document.createElement('div')
      head.className = 'st-row head'
      head.innerHTML = '<span>章</span><span>字数</span><span>对话</span><span>情绪</span><span></span>'
      box.appendChild(head)
      for (const c of d.series) {
        const row = document.createElement('div')
        row.className = 'st-row'
        const name = document.createElement('span')
        name.textContent = c.name
        if (host.openChapter) {
          name.style.cursor = 'pointer'
          name.title = '打开这一章'
          name.onclick = () => host.openChapter(c.id)
        }
        const chars = document.createElement('span')
        chars.textContent = c.chars ? c.chars.toLocaleString() : '—'
        const dlg = document.createElement('span')
        dlg.textContent = c.chars ? `${Math.round((c.dialogue / Math.max(1, c.chars)) * 100)}%` : '—'
        const inten = document.createElement('span')
        inten.textContent = c.chars ? String(c.intensity) : '—'
        if (c.chars >= 300 && c.intensity < 8) inten.className = 'flat'
        const bar = document.createElement('div')
        bar.className = 'bar'
        const i = document.createElement('i')
        i.style.width = `${Math.min(100, c.intensity)}%`
        bar.appendChild(i)
        row.append(name, chars, dlg, inten, bar)
        box.appendChild(row)
      }
    } catch (e) {
      box.innerHTML = ''
      const p = document.createElement('p')
      p.className = 'stats-note'
      p.textContent = e.message
      box.appendChild(p)
    }
  }

  const lastDiff = { project: '' }
  return {
    paintCowrite,
    renderStats,
    refreshAfterLoad(project) {
      paintCowrite(project?.writing?.coauthor)
      if (lastDiff.project !== project?.id) {
        lastDiff.project = project?.id || ''
        refreshMarks()
      }
    },
  }
}

/** 档位按钮点亮。没有档位（老项目没这个字段）就当「辅助」。 */
export function paintCowrite(mode) {
  const seg = $('#cw-mode')
  if (!seg) return
  const m = mode === 'follow' || mode === 'lead' ? mode : 'assist'
  seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m))
}