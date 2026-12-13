import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import fs from 'node:fs'
import path from 'node:path'

import { createTrayController, hideToTrayOnClose, resolveTrayIconPath, shouldHideWindowToTray } from '../core/tray-controller.js'

class FakeTray extends EventEmitter {
  static last
  constructor(icon) { super(); this.icon = icon; this.destroyed = false; FakeTray.last = this }
  setToolTip(value) { this.tooltip = value }
  setContextMenu(value) { this.menu = value }
  destroy() { this.destroyed = true }
}

const fakeMenu = { buildFromTemplate: (template) => ({ template }) }

test('托盘图标可打开主窗口，菜单提供显式退出', () => {
  let opened = 0
  let quit = 0
  const controller = createTrayController({
    Tray: FakeTray,
    Menu: fakeMenu,
    iconPath: 'tray-icon.png',
    hasIcon: () => true,
    showWindow: () => { opened += 1 },
    requestQuit: () => { quit += 1 },
  })

  const tray = controller.ensure()
  assert.equal(controller.available, true)
  assert.equal(tray.icon, 'tray-icon.png')
  assert.equal(tray.tooltip, '许愿台（后台运行）')
  tray.emit('click')
  tray.emit('double-click')
  tray.menu.template[0].click()
  tray.menu.template[2].click()
  assert.equal(opened, 3)
  assert.equal(quit, 1)

  controller.destroy()
  assert.equal(controller.available, false)
  assert.equal(tray.destroyed, true)
})

test('缺少托盘图标时不启用隐藏，退出流程始终放行关闭', () => {
  const controller = createTrayController({ Tray: FakeTray, Menu: fakeMenu, iconPath: 'missing.png', hasIcon: () => false })
  assert.equal(controller.ensure(), null)
  assert.equal(controller.available, false)
  assert.equal(shouldHideWindowToTray({ quitting: false, trayAvailable: false }), false)
  assert.equal(shouldHideWindowToTray({ quitting: true, trayAvailable: true }), false)
  assert.equal(shouldHideWindowToTray({ quitting: false, trayAvailable: true }), true)
})

test('关闭窗口时托盘已就绪则拦截并隐藏，正常退出时放行', () => {
  const event = { prevented: false, preventDefault() { this.prevented = true } }
  const window = { hidden: false, hide() { this.hidden = true } }
  assert.equal(hideToTrayOnClose({ event, window, quitting: false, trayAvailable: true }), true)
  assert.equal(event.prevented, true)
  assert.equal(window.hidden, true)

  const exitEvent = { prevented: false, preventDefault() { this.prevented = true } }
  const exitWindow = { hidden: false, hide() { this.hidden = true } }
  assert.equal(hideToTrayOnClose({ event: exitEvent, window: exitWindow, quitting: true, trayAvailable: true }), false)
  assert.equal(exitEvent.prevented, false)
  assert.equal(exitWindow.hidden, false)
})

test('开发版与打包版都解析到随包图标，打包清单包含该资源', () => {
  assert.equal(resolveTrayIconPath({ packaged: false, developmentPath: 'build/icon.png' }), 'build/icon.png')
  assert.equal(resolveTrayIconPath({ packaged: true, resourcesPath: 'resources', developmentPath: 'build/icon.png' }), path.join('resources', 'tray-icon.png'))
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.build.extraResources.some((entry) => entry.from === 'build/icon.png' && entry.to === 'tray-icon.png'))
  assert.equal(fs.existsSync(new URL('../build/icon.png', import.meta.url)), true)
  assert.equal(fs.existsSync(new URL('../node_modules/electron/dist/electron.exe', import.meta.url)), true)
})
