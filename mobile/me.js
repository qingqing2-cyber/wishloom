/**
 * 西柚手机端 · 「我的」页（2026-12-20，M2）
 * 显示当前连的是哪台电脑、哪台设备、在线状态；可以手动改电脑地址（Capacitor 壳/中继）、
 * 重连、或断开这台手机（清掉本机 token，回配对页）。
 */
import { me, logout, wsConnect, wsState, session, memInfo, apiUrl, transportMode } from './api.js'
import * as U from './ui.js'

const { h } = U

export function createMe(ctx) {
  let rootEl = null
  let info = null
  let err = ''
  let loading = false

  async function load() {
    loading = true
    err = ''
    paint()
    try {
      info = await me()
    } catch (e) {
      err = e?.message || '读取失败'
    }
    loading = false
    paint()
  }

  function row(k, v) {
    return h('div', { class: 'kv' }, h('b', {}, k), h('span', {}, v))
  }

  function paint() {
    const root = rootEl
    if (!root) return
    U.clear(root)
    root.appendChild(h('div', { class: 'page-head' },
      h('div', { class: 'page-title', text: '我的' }),
      h('button', { class: 'btn mini ghost', type: 'button', onclick: () => load() }, '刷新'),
    ))
    const online = wsState() === 'online'
    const card = h('div', { class: 'card' })
    card.appendChild(h('div', { class: 'card-head' },
      h('span', { class: 'card-title', text: '连接' }),
      h('span', { class: `tag ${online ? 'ok' : 'dim'}` }, online ? '实时在线' : '未连接实时通道'),
    ))
    const mode = transportMode()
    card.appendChild(row('连接方式', mode === 'relay' ? '云中继（端到端加密）' : '局域网直连'))
    card.appendChild(row('电脑', `${info?.pc || memInfo.pc || '许愿台'}${info?.version ? ` · v${info.version}` : ''}`))
    card.appendChild(row('这台手机', `${info?.device?.name || session.deviceName || memInfo.deviceName || '未知设备'}`))
    card.appendChild(row('设备 ID', info?.device?.id || memInfo.deviceId || '—'))
    if (info?.device?.lastSeenAt) card.appendChild(row('最近在线', U.fmtTime(info.device.lastSeenAt)))
    card.appendChild(row('电脑地址', session.base || location.origin))
    if (mode === 'relay') card.appendChild(row('中继地址', session.relay?.url || '—'))
    if (err) card.appendChild(h('div', { class: 'hint err', text: err }))
    if (loading) card.appendChild(h('div', { class: 'hint', text: '正在读取…' }))
    root.appendChild(card)

    const acts = h('div', { class: 'card' })
    acts.appendChild(h('div', { class: 'card-title', text: '操作' }))
    acts.appendChild(h('div', { class: 'char-acts' },
      h('button', {
        class: 'btn ghost', type: 'button', onclick: () => {
          wsConnect()
          U.toast('正在重连实时通道…')
          setTimeout(paint, 1200)
        },
      }, '重连'),
      h('button', {
        class: 'btn ghost', type: 'button', onclick: async () => {
          const v = await U.promptDlg({ title: '电脑地址', value: session.base || location.origin, placeholder: 'http://192.168.1.10:10590（留空=当前页面地址）' })
          if (v == null) return
          session.base = String(v).trim()
          U.toast('已更新电脑地址，正在重连…')
          load()
          wsConnect()
        },
      }, '改电脑地址'),
      h('button', {
        class: 'btn ghost danger', type: 'button', onclick: async () => {
          const yes = await U.confirmDlg('断开这台手机？需要重新扫电脑上的二维码才能再连（电脑那边的配对记录还在，可以在电脑设置里吊销）。', { okText: '断开', danger: true })
          if (!yes) return
          logout()
          ctx.onLoggedOut()
        },
      }, '断开这台手机'),
    ))
    root.appendChild(acts)

    const tip = h('div', { class: 'card' })
    tip.appendChild(h('div', { class: 'card-title', text: '说明' }))
    tip.appendChild(h('div', { class: 'hint', text: '手机只是连到电脑上的许愿台：对话、跑 Agent、读写项目、出图出片都在电脑上完成，所有数据都在电脑里。电脑关机、软件没开或不在同一个网络时，手机就连不上。' }))
    tip.appendChild(h('div', { class: 'hint', text: `页面地址：${apiUrl('/')}` }))
    root.appendChild(tip)
  }

  function mount(root) {
    rootEl = root
    paint()
    load()
  }
  function unmount() {
    rootEl = null
  }
  return { mount, unmount }
}
