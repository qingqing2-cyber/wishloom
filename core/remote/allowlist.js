/**
 * 手机端可以调用的通道白名单（2026-12-20，手机端 · M1）。
 *
 * 手机走的是电脑上同一批 IPC 处理函数（main.js 的 handle() 注册表），但绝不能
 * 「手机上能调全部 483 个」—— 那等于把 config.json 里的 API Key、插件安装、
 * 起进程全暴露出去。这里只列移动端真正要用的，并按风险分级：
 *
 *   read   只读（项目/章节/状态/用量/事件补发）
 *   write  改本机数据（改正文/设定/镜头、暂停、审批、建书）
 *   net    触发模型或外部生成（对话、出图、出片、配音）—— 会花钱/耗时，但属于正常使用
 *   exec   本机执行（起本地模型、装插件…）—— 默认不对手机开放，
 *          电脑设置里显式打开 allowExec 才放行；目前白名单里没有 exec 通道
 *
 * args 级保护：个别通道虽然要开（比如 cap:call 给侧栏清单/用量卡用），
 * 但只允许特定能力 ID，见 REMOTE_ARG_GUARDS。
 *
 * 测试会核对：这里每个通道都必须在 scripts/ipc-manifest.mjs 的 IPC_RISK 里存在，
 * 防止写错名字（写错了手机端调用只会一直报「没有这个接口」）。
 */

export const REMOTE_CHANNELS = {
  // ── 会话 / Agent（对话、过程、审批、专家团、子任务）────────────────
  'flow:agentState': 'read',
  'flow:agentBusy': 'read',
  'flow:agentLimits': 'read',
  'flow:agentLog': 'read',
  'flow:agentSend': 'net',
  'flow:agentApprove': 'net',
  'flow:agentSkip': 'net',
  'flow:agentAbort': 'write',
  'flow:agentSetMode': 'write',
  'flow:agentSetDraftTarget': 'write',
  'flow:agentReset': 'write',
  'flow:agentTruncate': 'write',
  // 多会话（2026-12-21）：手机端看会话列表 / 切换 / 新建 / 改名 / 删除
  'flow:agentSessions': 'read',
  'flow:agentSessionNew': 'write',
  'flow:agentSessionSwitch': 'write',
  'flow:agentSessionRename': 'write',
  'flow:agentSessionDelete': 'write',
  'agent:subtasks': 'read',
  'agent:subtaskDetail': 'read',
  'agent:subtaskCancel': 'write',
  'agent:subtaskResume': 'net',
  'agent:subtasksClear': 'write',
  'agent:compactBlock': 'read',
  // 手机端选文本模型：只读清单 + 一个严格限定的写通道（只改 llm.active / 这一家的 model）
  'remote:models': 'read',
  'remote:setModel': 'write',
  'remote:setChannelModel': 'write',
  'expert:list': 'read',
  'expert:team': 'read',
  'expert:member': 'read',
  'expert:abort': 'write',
  'usage:summary': 'read',
  // 侧栏「清单 / 用量」卡：只放 tool-todo 与 token-meter 两个能力（见下面守卫）
  'cap:call': 'write',

  // ── 短剧项目（列表、分镜、角色、任务、生成触发）──────────────────
  'project:list': 'read',
  'project:read': 'read',
  'project:cover': 'read',
  'project:create': 'write',
  'project:patch': 'write',
  'project:delete': 'write',
  'trash:list': 'read',
  'trash:restore': 'write',
  'flow:chapters': 'read',
  'flow:chapterText': 'read',
  'flow:patchChapter': 'write',
  'flow:deleteChapters': 'write',
  'flow:shots': 'read',
  'flow:patchScript': 'write',
  'flow:patchLines': 'write',
  'flow:patchCharacter': 'write',
  'flow:deleteShots': 'write',
  'flow:deleteCharacters': 'write',
  'flow:novelSummary': 'read',
  'flow:taskState': 'read',
  'flow:taskCenter': 'read',
  'flow:clearTask': 'write',
  'flow:abortTask': 'write',
  'flow:charImage': 'net',
  'flow:charShowcase': 'net',
  'flow:charDefaultFull': 'net',
  'flow:shotImage': 'net',
  'flow:shotVideo': 'net',
  'flow:shotAudio': 'net',
  // 音乐通道（2026-12-21）：手机端看音乐资产 / 触发本机音乐模型
  'music:list': 'read',
  'music:generate': 'net',
  'music:remove': 'write',
  'flow:images': 'net',
  'flow:videos': 'net',
  'flow:audios': 'net',
  'flow:regenScript': 'net',
  'flow:regenLines': 'net',
  'flow:genVoiceSample': 'net',
  'flow:designCharacterVoice': 'net',
  'flow:regenCharacterProfile': 'net',
  'flow:extractCharacters': 'net',
  'flow:optimizeOne': 'net',

  // ── 小说（书架、正文、大纲、线索、角色/设定文档、资料库、风格/分工）──
  'novel:listBooks': 'read',
  'novel:stats': 'read',
  'novel:marks': 'read',
  'novel:writingPatch': 'write',
  'manuscript:list': 'read',
  'manuscript:read': 'read',
  'manuscript:readBackup': 'read',
  'manuscript:write': 'write',
  'manuscript:addChapter': 'write',
  'manuscript:removeChapter': 'write',
  'manuscript:patchChapter': 'write',
  'novelDoc:read': 'read',
  'novelDoc:schema': 'read',
  'novelDoc:write': 'write',
  'novelDoc:patch': 'write',
  'novelDoc:addEntry': 'write',
  'novelDoc:updateEntry': 'write',
  'novelDoc:removeEntry': 'write',
  'blueprint:list': 'read',
  'blueprint:fields': 'read',
  'blueprint:digest': 'read',
  'blueprint:save': 'write',
  'blueprint:remove': 'write',
  'threads:list': 'read',
  'threads:add': 'write',
  'threads:patch': 'write',
  'threads:remove': 'write',
  'threads:sync': 'write',
  'library:list': 'read',
  'library:read': 'read',
  'library:add': 'write',
  'library:remove': 'write',
  'library:search': 'read',
  'style:read': 'read',
  'style:fields': 'read',
  'style:write': 'write',
  'routing:read': 'read',
  'routing:write': 'write',
  'routing:stages': 'read',
}

/** cap:call 只放行这两张能力卡用到的方法入口（第一参数是能力 ID）。 */
export const CAP_CALL_ALLOWED_IDS = new Set(['tool-todo', 'token-meter'])

/** 参数级守卫：返回字符串 = 拒绝并把它当错误文案；返回空 = 放行。 */
export const REMOTE_ARG_GUARDS = {
  'cap:call': (args) => {
    const id = String(args?.[0] ?? '')
    if (!CAP_CALL_ALLOWED_IDS.has(id)) return '手机端只能操作清单与用量这两张能力卡'
    return ''
  },
}

/**
 * 检查一次远程调用是否放行。
 * @param {string} channel
 * @param {unknown[]} args
 * @param {{ allowExec?: boolean }} [opts]
 */
export function checkRemoteCall(channel, args = [], opts = {}) {
  const ch = String(channel || '')
  if (!ch) return { ok: false, error: '通道不对' }
  const risk = REMOTE_CHANNELS[ch]
  if (!risk) return { ok: false, error: '这个接口没有对手机开放' }
  if (risk === 'exec' && !opts.allowExec) {
    return { ok: false, error: '执行类接口默认不对手机开放，请在电脑上操作' }
  }
  const guard = REMOTE_ARG_GUARDS[ch]
  if (guard) {
    const bad = guard(Array.isArray(args) ? args : [])
    if (bad) return { ok: false, error: bad }
  }
  return { ok: true, risk }
}

export function remoteChannelsByRisk() {
  const out = { read: [], write: [], net: [], exec: [] }
  for (const [ch, risk] of Object.entries(REMOTE_CHANNELS)) {
    if (out[risk]) out[risk].push(ch)
  }
  return out
}
