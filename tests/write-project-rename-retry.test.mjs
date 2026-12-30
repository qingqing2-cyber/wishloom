import test from 'node:test'
import assert from 'node:assert/strict'

// 2026-12-26 实测：神烦子车道 tzp2 跑到第 117 章时报
// 「EPERM: operation not permitted, rename project.json.tmp-... -> project.json」整车道崩掉。
// 根因：writeProject 同步 rename 覆盖大 project.json 时，外部实时扫描/占用句柄短暂锁文件，
// Windows 直接报 EPERM；同步写没有重试，一次瞬时占用就毁掉一整条 agent 车道。
test('① renameWithRetrySync：前两次 EPERM/EBUSY 后第三次成功，应按退避重试并最终成功', async () => {
  const mod = await import('../core/fs-retry.js').catch(() => null)
  assert.ok(mod && typeof mod.renameWithRetrySync === 'function', '应有 core/fs-retry.js 导出 renameWithRetrySync')
  let calls = 0
  const sleeps = []
  const rename = () => {
    calls++
    if (calls === 1) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e }
    if (calls === 2) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e }
    return 'renamed'
  }
  const r = mod.renameWithRetrySync('a.tmp', 'a.json', { retries: 5, delayMs: 25, _rename: rename, _sleep: (ms) => sleeps.push(ms) })
  assert.equal(r, 'renamed')
  assert.equal(calls, 3, '第三次应成功，总调用 3 次')
  assert.equal(sleeps.length, 2, '失败两次应各睡一次退避')
  assert.ok(sleeps.every((x) => x > 0))
})

test('② renameWithRetrySync：超过重试次数仍 EPERM 才抛错；ENOSPC/ENOENT 不属占用锁绝不重试', async () => {
  const mod = await import('../core/fs-retry.js')
  let calls = 0
  let sleeps = 0
  const alwaysPerm = () => { calls++; const e = new Error('EPERM'); e.code = 'EPERM'; throw e }
  assert.throws(() => mod.renameWithRetrySync('a', 'b', { retries: 3, _rename: alwaysPerm, _sleep: () => { sleeps++ } }), /EPERM/)
  assert.equal(calls, 4, 'retries=3 表示首次+3 次重试共 4 次')
  assert.equal(sleeps, 3)

  calls = 0; sleeps = 0
  const noSpace = () => { calls++; const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e }
  assert.throws(() => mod.renameWithRetrySync('a', 'b', { retries: 5, _rename: noSpace, _sleep: () => { sleeps++ } }), /ENOSPC/)
  assert.equal(calls, 1, '磁盘满等非锁错误立即抛，不重试')
  assert.equal(sleeps, 0)
})

test('③ store.js 的 writeProject 原子 rename 已接上 renameWithRetrySync', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync('core/store.js', 'utf8')
  assert.match(src, /renameWithRetrySync\(tmp, f\)/, 'writeProject 里不能再用裸 renameSync(tmp, f)')
  assert.match(src, /from '\.\/fs-retry\.js'/, 'store.js 应引入 fs-retry')
})
