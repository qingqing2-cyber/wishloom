import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8')
const store = fs.readFileSync(new URL('../core/store.js', import.meta.url), 'utf8')
const index = fs.readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8')

function functionSource(name) {
  const starts = [`function ${name}(`, `async function ${name}(`]
    .map((needle) => app.indexOf(needle))
    .filter((position) => position >= 0)
  assert.ok(starts.length, `${name} exists`)
  const start = Math.min(...starts)
  const tail = app.slice(start)
  const next = tail.slice(1).search(/\n(?:async )?function /)
  return app.slice(start, next < 0 ? app.length : start + next + 1)
}

function evaluator(functions, names, context) {
  return vm.runInNewContext(`(() => { ${functions}; return { ${names.join(', ')} } })()`, context)
}

function plain(value) { return JSON.parse(JSON.stringify(value)) }

test('删除卡片前确认；取消不写配置，确认只隐藏且保留已有隐藏项', async () => {
  const state = { config: { ui: { hiddenLocalServiceCards: ['already-hidden'] } } }
  const confirmations = []
  const writes = []
  let refreshed = 0
  const ctx = {
    state,
    askConfirm: async (options) => { confirmations.push(options); return confirmations.length > 1 },
    patchCfg: async (patch) => {
      writes.push(patch)
      state.config.ui.hiddenLocalServiceCards = patch.ui.hiddenLocalServiceCards
      return state.config
    },
    toast() {},
    refreshPathPanels: async () => { refreshed += 1 },
  }
  const code = [functionSource('hiddenLocalServiceCardIds'), functionSource('removeLocalServiceCard')].join('\n')
  const fns = evaluator(code, ['removeLocalServiceCard'], ctx)

  await fns.removeLocalServiceCard('comfyui', 'ComfyUI')
  assert.equal(writes.length, 0)
  assert.equal(refreshed, 0)
  assert.match(confirmations[0].desc, /模型文件和路径都保留/)

  await fns.removeLocalServiceCard('comfyui', 'ComfyUI')
  assert.deepEqual(plain(writes[0]), { ui: { hiddenLocalServiceCards: ['already-hidden', 'comfyui'] } })
  assert.equal(refreshed, 1)
})

test('恢复入口确认后清空隐藏列表，不会直接启动服务', async () => {
  const state = { config: { ui: { hiddenLocalServiceCards: ['comfyui', 'tela'] } } }
  let written
  let refreshed = 0
  const ctx = {
    state,
    askConfirm: async () => true,
    patchCfg: async (patch) => { written = patch; return state.config },
    toast() {},
    refreshPathPanels: async () => { refreshed += 1 },
  }
  const code = [functionSource('hiddenLocalServiceCardIds'), functionSource('restoreLocalServiceCards')].join('\n')
  const fns = evaluator(code, ['restoreLocalServiceCards'], ctx)
  await fns.restoreLocalServiceCards()
  assert.deepEqual(plain(written), { ui: { hiddenLocalServiceCards: [] } })
  assert.equal(refreshed, 1)
})

test('端口服务卡与无端口路径卡共用有无障碍名称的删除按钮', () => {
  let removal
  const ctx = {
    el: (_tag, cls, text) => ({ className: cls, textContent: text, setAttribute(k, v) { this[k] = v } }),
    removeLocalServiceCard: (...args) => { removal = args },
  }
  const { localCardDeleteButton } = evaluator(functionSource('localCardDeleteButton'), ['localCardDeleteButton'], ctx)
  const button = localCardDeleteButton('tela', 'Tela')
  assert.equal(button.className, 'btn ghost ls-mini ls-card-delete')
  assert.equal(button.title, '移除「Tela」卡片')
  assert.equal(button['aria-label'], button.title)
  button.onclick()
  assert.deepEqual(plain(removal), ['tela', 'Tela'])

  assert.match(app, /acts\.appendChild\(localCardDeleteButton\(s\.id, s\.label\)\)/)
  assert.match(app, /head\.appendChild\(localCardDeleteButton\(item\.id, item\.label \|\| item\.id\)\)/)
  assert.doesNotMatch(app, /删除这个服务/)
  assert.match(app, /state\.localServices = services[\s\S]*?const visibleServices = services\.filter/)
  assert.match(index, /btn-local-restore-hidden/)
  assert.match(store, /hiddenLocalServiceCards: \[\]/)
})
