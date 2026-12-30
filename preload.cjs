/**
 * 漫剧工坊 —— preload（CommonJS 版）
 *
 * 为什么是 .cjs 而不是 .mjs：Electron 的 sandbox 只支持 **CJS** preload。
 * 原来这里写的是 preload.mjs（ESM），为了让它能加载，两个 BrowserWindow 只能
 * 把 sandbox 关掉（sandbox:false）—— 等于把渲染进程的沙箱整层拆了。
 * 2026-12-05 审计：这个文件除了一行 `import { contextBridge, ipcRenderer } from 'electron'`
 * 之外没有任何 ESM 语法（没有 import.meta、没有顶层 await、没有 export），
 * 所以整体转成 CJS、sandbox 打开，行为一个字节都不变，但沙箱回来了。
 *
 * 原文件 preload.mjs 保留在仓库里作为对照，不进包（见 package.json build.files）。
 *
 * 漫剧工坊 —— preload
 *
 * 只暴露一组扁平的方法，全部走 ipcRenderer.invoke。
 * 渲染进程不碰 node，也不碰 ipcRenderer 本体。
 */

const { contextBridge, ipcRenderer } = require('electron')
const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args)

/** 订阅主进程推送（长任务进度 + Agent 走的每一步 + magpie 路由账本变化 + 画布跳转）。 */
const listeners = new Map()
for (const ch of ['progress', 'agent:event', 'magpie:routes', 'models:live', 'main:focusTarget', 'localPaths:scanProgress', 'cap:changed', 'updater:status', 'timeline:changed']) {
  ipcRenderer.on(ch, (_e, payload) => {
    for (const fn of listeners.get(ch) ?? []) fn(payload)
  })
}

const api = {
  // 配置
  getConfig: () => call('config:get'),
  patchConfig: (patch) => call('config:patch', patch),
  // 自定义供应商
  providerSpecs: () => call('provider:specs'),
  addProvider: (payload) => call('provider:add', payload),
  removeProvider: (channel, id) => call('provider:remove', channel, id),
  draftModels: (kind, opts) => call('provider:draftModels', kind, opts),
  // 主界面布局（三栏宽度 + 窗口位置大小）
  getUiLayout: () => call('ui:get'),
  saveUiLayout: (patch) => call('ui:save', patch),
  getWindowBounds: () => call('ui:windowBounds'),
  /** 把「现在到底是深还是浅」告诉主进程，让窗口按钮条（titleBarOverlay）跟上。 */
  syncTitleBar: (dark) => call('ui:titlebar', dark),
  resetConfig: () => call('config:reset'),
  getPaths: () => call('config:paths'),
  storagePickDirectory: (payload) => call('storage:pickDirectory', payload),
  storagePickConfigFile: (payload) => call('storage:pickConfigFile', payload),
  storageMigrate: (kind, target) => call('storage:migrate', kind, target),
  storageSetBackupDir: (target) => call('storage:setBackupDir', target),
  storageBackup: (backupDir) => call('storage:backup', backupDir),
  storageRestart: () => call('storage:restart'),

  // ---------------------------------------------------------------- 自动更新
  // 主进程握状态（要写安装包、要拦退出），渲染层只发「检查/下载/安装」三个动作
  // 并订阅状态推送。详见 main.js 里「自动更新」那一段。
  updaterStatus: () => call('updater:status'),
  updaterCheck: () => call('updater:check'),
  updaterDownload: () => call('updater:download'),
  updaterInstall: () => call('updater:install'),
  /** 订阅更新状态变化，返回退订函数（跟 onCapChanged 一个用法）。 */
  onUpdaterStatus: (fn) => {
    const list = listeners.get('updater:status') ?? []
    list.push(fn)
    listeners.set('updater:status', list)
    return () => {
      const cur = listeners.get('updater:status') ?? []
      listeners.set('updater:status', cur.filter((f) => f !== fn))
    }
  },

  // 测试
  llmList: () => call('llm:list'),
  llmResolve: () => call('llm:resolve'),
  testLlm: () => call('test:llm'),
  testImage: (id) => call('test:image', id),
  /** 本地 ComfyUI：真实状态 / 一键启动 / 轮询到在线 / 停止 */
  comfyStatus: () => call('comfy:status'),
  comfyCached: () => call('comfy:cached'),
  comfyStart: (launchPath) => call('comfy:start', launchPath),
  comfyWait: (timeoutMs) => call('comfy:wait', timeoutMs),
  comfyStop: () => call('comfy:stop'),
  /** 本地 Ollama：真实状态 / 一键启动 / 轮询到在线 / 停止 */
  ollamaStatus: () => call('ollama:status'),
  ollamaCached: () => call('ollama:cached'),
  ollamaStart: () => call('ollama:start'),
  ollamaWait: (timeoutMs) => call('ollama:wait', timeoutMs),
  ollamaStop: () => call('ollama:stop'),
  /** 本地 FramePack（长镜头） */
  framepackStatus: () => call('framepack:status'),
  framepackStart: () => call('framepack:start'),
  framepackWait: (timeoutMs) => call('framepack:wait', timeoutMs),
  framepackStop: () => call('framepack:stop'),
  /** 本地 GPT-SoVITS（音色克隆） */
  gsvStatus: () => call('gsv:status'),
  gsvStart: () => call('gsv:start'),
  gsvWait: (timeoutMs) => call('gsv:wait', timeoutMs),
  gsvStop: () => call('gsv:stop'),
  gsvVoices: () => call('gsv:voices'),
  gsvAllVoices: () => call('gsv:allVoices'),
  gsvSaveVoiceMeta: (id, patch) => call('gsv:saveVoiceMeta', id, patch),
  /** 免费额度面板 */
  quotaList: () => call('quota:list'),
  quotaOne: (id) => call('quota:one', id),
  /** 模型定位分类 */
  capsGroup: () => call('caps:group'),
  /** 账号登录型免费渠道（复用 Our Free Model 的登录态） */
  accountsList: () => call('accounts:list'),
  accountQuota: (id) => call('accounts:quota', id),
  accountModels: (id) => call('accounts:models', id),
  accountChat: (opts) => call('accounts:chat', opts),
  accountListOf: (id) => call('accounts:accountsOf', id),
  accountClearCooldown: (ref) => call('accounts:clearCooldown', ref),
  accountClearChannel: (id) => call('accounts:clearChannel', id),
  accountMeta: () => call('accounts:meta'),
  accountImageList: (prefix) => call('accounts:imageList', prefix),
  accountPin: (id, ref) => call('accounts:pin', id, ref),
  accountPinned: (id) => call('accounts:pinned', id),
  accountRefreshBalances: (id) => call('accounts:refreshBalances', id),
  accountBalances: (id) => call('accounts:balances', id),
  accountDeleteCredential: (ref) => call('accounts:deleteCredential', ref),
  /** WorkBuddy 两版（国内版 / 国际版） */
  wbAccounts: () => call('wb:accounts'),
  wbBeginLogin: (region) => call('wb:beginLogin', region),
  wbPollLogin: (region, state) => call('wb:pollLogin', region, state),
  wbForgetLogin: (state) => call('wb:forgetLogin', state),
  wbSaveAccount: (rec) => call('wb:saveAccount', rec),
  wbDeleteAccount: (ref) => call('wb:deleteAccount', ref),
  wbImportAccount: (region, uid) => call('wb:importAccount', region, uid),
  wbModels: () => call('wb:models'),
  // 豆包桌面版多账号
  doubaoAccounts: () => call('doubao:accounts'),
  doubaoAdd: (rec) => call('doubao:add', rec),
  doubaoRemove: (id, opts) => call('doubao:remove', id, opts),
  doubaoLogin: (id) => call('doubao:login', id),
  doubaoStart: (id) => call('doubao:start', id),
  doubaoStop: (id) => call('doubao:stop', id),
  doubaoQuota: (id) => call('doubao:quota', id),
  doubaoModels: () => call('doubao:models'),
  // 主窗口：一个客户端窗口装全部账号，换号 = 换 sid，不关窗
  doubaoHost: () => call('doubao:host'),
  doubaoHostSwitch: (uid) => call('doubao:hostSwitch', uid),
  doubaoHostNext: (tried) => call('doubao:hostNext', tried),
  doubaoHostRemember: () => call('doubao:hostRemember'),
  // 可灵 Kling 多账号（每号每天 1 次免费，用掉自动换下一个号）
  klingAccounts: (opts) => call('kling:accounts', opts),
  klingAdd: (rec) => call('kling:add', rec),
  klingImport: (rec) => call('kling:import', rec),
  klingRemove: (id) => call('kling:remove', id),
  klingLogin: (id) => call('kling:login', id),
  klingLoginUrl: (id) => call('kling:loginUrl', id),
  klingCancelLogin: (id) => call('kling:cancelLogin', id),
  klingLogout: (id) => call('kling:logout', id),
  klingRefresh: (id) => call('kling:refresh', id),
  klingUpdate: (id, patch) => call('kling:update', id, patch),
  klingStatus: () => call('kling:status'),
  klingModels: () => call('kling:models'),

// 即梦 Dreamina 多账号（每号每天 1 次免费，用掉自动换下一个号）
  dreaminaAccounts: () => call('dreamina:accounts'),
  dreaminaAdd: (rec) => call('dreamina:add', rec),
  dreaminaRegister: (rec) => call('dreamina:register', rec),
  dreaminaRemove: (id) => call('dreamina:remove', id),
  dreaminaRefresh: (id) => call('dreamina:refresh', id),
  dreaminaUpdate: (id, patch) => call('dreamina:update', id, patch),
  dreaminaStatus: () => call('dreamina:status'),
  clineAccounts: () => call('cline:accounts'),
  clineBeginLogin: () => call('cline:beginLogin'),
  clinePollLogin: (state) => call('cline:pollLogin', state),
  clineForgetLogin: (state) => call('cline:forgetLogin', state),
  clineSaveAccount: (rec) => call('cline:saveAccount', rec),
  clineDeleteAccount: (ref) => call('cline:deleteAccount', ref),
  clineModels: () => call('cline:models'),
  traeBeginLogin: () => call('trae:beginLogin'),
  traePollLogin: (state) => call('trae:pollLogin', state),
  traeForgetLogin: (state) => call('trae:forgetLogin', state),
  traeDeleteAccount: (ref) => call('trae:deleteAccount', ref),
  raccoonBeginLogin: () => call('raccoon:beginLogin'),
  raccoonPollLogin: (state) => call('raccoon:pollLogin', state),
  raccoonForgetLogin: (state) => call('raccoon:forgetLogin', state),
  raccoonDeleteAccount: (ref) => call('raccoon:deleteAccount', ref),
  minimaxBeginLogin: () => call('minimax:beginLogin'),
  minimaxPollLogin: (state) => call('minimax:pollLogin', state),
  minimaxForgetLogin: (state) => call('minimax:forgetLogin', state),
  minimaxDeleteAccount: (ref) => call('minimax:deleteAccount', ref),
  loomyBeginLogin: () => call('loomy:beginLogin'),
  loomyPollLogin: (state) => call('loomy:pollLogin', state),
  loomyForgetLogin: (state) => call('loomy:forgetLogin', state),
  loomyDeleteAccount: (ref) => call('loomy:deleteAccount', ref),
  testFfmpeg: () => call('test:ffmpeg'),
  testTts: () => call('test:tts'),

  // 项目
  listProjects: () => call('project:list'),
  createProject: (opts) => call('project:create', opts),
  readProject: (id) => call('project:read', id),
  patchProject: (id, patch) => call('project:patch', id, patch),
  /** 切某一镜的版本（只改 current，不删旧版本）。kind: image/video/videoHq/audio */
  shotSetVersion: (id, shotId, kind, n) => call('shot:setVersion', id, shotId, kind, n),
  deleteProject: (id) => call('project:delete', id),
  trashList: () => call('trash:list'),
  trashRestore: (entry) => call('trash:restore', entry),
  trashPurge: (entry) => call('trash:purge', entry),
  /** 选一个文件夹当项目根。只返回路径，不落盘。→ { canceled, dir } */
  pickProjectRoot: (payload) => call('project:pickRoot', payload),
  /** 把已有项目的资产整体搬到新文件夹。→ { ok, root, moved, from } */
  moveProjectRoot: (id, dir) => call('project:moveRoot', id, dir),

  // 小说导入
  pickNovel: () => call('novel:pick'),
  importNovel: (opts) => call('flow:importNovel', opts),
  /**
   * 「识别小说」：把一本已有作品接进当前项目并切章建卡。
   * opts = { projectId（目标）, fromProjectId（小说模式的作品）| filePath（TXT）, replace }
   */
  recognizeNovel: (opts) => call('flow:recognizeNovel', opts),
  /** 小说模式里那些作品（给「识别小说」的下拉框用）。 */
  listNovelBooks: () => call('novel:listBooks'),
  novelSummary: (id, extra) => call('flow:novelSummary', id, extra),
  deleteShots: (id, shotIds) => call('flow:deleteShots', id, shotIds),
  deleteCharacters: (id, characterIds) => call('flow:deleteCharacters', id, characterIds),
  deleteChapters: (id, chapterIds, opts) => call('flow:deleteChapters', id, chapterIds, opts),
  chapters: (id) => call('flow:chapters', id),
  patchChapter: (id, chapterId, patch) => call('flow:patchChapter', id, chapterId, patch),
  chapterText: (id, chapterId) => call('flow:chapterText', id, chapterId),
  /** 单章导入：{ chapterId, text, name } → 换掉这一章的原文并重出概要 */
  importChapter: (id, opts) => call('flow:importChapter', id, opts),
  /** 选一个 TXT 只读正文（不建项目），给「导入单章」贴进输入框 */
  readNovelText: () => call('novel:readText'),

  // 创作（卡牌流）
  shots: (id, opts) => call('flow:shots', id, opts),
  charImage: (id, characterId, opts) => call('flow:charImage', id, characterId, opts),
  charShowcase: (id, characterId, opts) => call('flow:charShowcase', id, characterId, opts),
  charShowcases: (id, ids, opts) => call('flow:charShowcases', id, ids, opts),
  /** 只写角色展示图提示词（不出图）。 */
  showcasePrompts: (id, ids, opts) => call('flow:showcasePrompts', id, ids, opts),
  /** 「上传图片」：把本地图片导成角色卡全身图的新版本（不调模型）。 */
  importCharacterImage: (id, characterId, filePath) => call('flow:importCharacterImage', id, characterId, filePath),
  /** 「一键优化」：把一张已落盘的图送本地 ComfyUI 放大 2 倍 + 轻度锐化，覆盖回卡（旧版留着可回退）。 */
  optimizeOne: (id, target) => call('flow:optimizeOne', id, target),
  /** 图生图 / ControlNet：拿一张现成图去改，返回 dataUrl。 */
  img2img: (opts) => call('image:img2img', opts),
  /** 只画默认形态的全身图（初始图）；选中的其它形态自动跳过。 */
  charDefaultFull: (id, ids, opts) => call('flow:charDefaultFull', id, ids, opts),
  /** 只画非默认形态的全身图，参考默认形态的 full 保脸。 */
  charFormFull: (id, ids, opts) => call('flow:charFormFull', id, ids, opts),
  formRefGroups: (id, ids) => call('flow:formRefGroups', id, ids),
  /** 批量任务取消：主进程置位后，各批量循环在下一个边界跳出（正在跑的那一条会跑完）。 */
  // 取消/暂停按项目隔离：传项目 id 只断这个项目的活（用户 m39805）
  abortTask: (id) => call('flow:abortTask', id),
  /** 批量任务开跑前清取消标记。 */
  resetCancel: (id) => call('flow:resetCancel', id),
  patchCharacter: (id, characterId, patch) => call('flow:patchCharacter', id, characterId, patch),
  regenCharacterProfile: (id, characterId, note) => call('flow:regenCharacterProfile', id, characterId, note),
  duplicateCharacterForm: (id, characterId, form) => call('flow:duplicateCharacterForm', id, characterId, form),
  /** 把同名多形态的 lookEn 拆成身份锚 + 形态增量（存量项目跑一次）。 */
  migrateFormIdentities: (id, opts) => call('flow:migrateFormIdentities', id, opts),
  /** 待拆分的多形态角色统计（只读）。 */
  pendingFormIdentities: (id) => call('flow:pendingFormIdentities', id),
  extractCharacters: (id, opts) => call('flow:extractCharacters', id, opts),
  /** 断点：长任务撞额度会暂停落盘，这里读所有 paused 的任务（启动时提示用）。 */
  taskState: (id) => call('flow:taskState', id),
  /** 放弃断点（连批级缓存一起清）。 */
  clearTask: (id, kind) => call('flow:clearTask', id, kind),
  /** 续跑断点落盘（渲染层批量任务暂停时写，重启后能还原）。 */
  taskStateWrite: (id, kind, state) => call('flow:taskStateWrite', id, kind, state),
  /** 思考强度的可选档位 + 每家认哪几档（设置页那个下拉用）。 */
  reasoningEfforts: () => call('llm:reasoningEfforts'),
  probeEfforts: (providerId, model, only) => call('llm:probeEfforts', providerId, model, only),
  probeThinking: (providerId, model) => call('llm:probeThinking', providerId, model),
  probeAllThinking: () => call('llm:probeAllThinking'),
  probeProvider: (id) => call('llm:probeProvider', id),
  regenCharacterProfiles: (id, characterIds, note) => call('flow:regenCharacterProfiles', id, characterIds, note),
  voiceProfiles: (id, opts) => call('flow:voiceProfiles', id, opts),
  patchVoiceProfile: (id, name, patch, form) => call('flow:patchVoiceProfile', id, name, patch, form),
  genVoiceSample: (id, name, opts) => call('flow:genVoiceSample', id, name, opts),
  delVoiceSample: (id, name, form) => call('flow:delVoiceSample', id, name, form),
  designVoice: (providerId, opts) => call('flow:designVoice', providerId, opts),
  mossChapterAudio: (id, chapterId, opts) => call('flow:mossChapterAudio', id, chapterId, opts),
  designCharacterVoice: (id, name, opts) => call('flow:designCharacterVoice', id, name, opts),
  regenScript: (id, shotId, note) => call('flow:regenScript', id, shotId, note),
  regenLines: (id, shotId, note) => call('flow:regenLines', id, shotId, note),
  /** 台词页「生成语气」：逐句推断语气并填进 emotion。 */
  genLineEmotions: (id, chapterId) => call('flow:genLineEmotions', id, chapterId),
  patchScript: (id, shotId, patch, opts) => call('flow:patchScript', id, shotId, patch, opts),
  patchLines: (id, shotId, lines) => call('flow:patchLines', id, shotId, lines),
  createLinesCardFromScript: (id, shotIds) => call('flow:createLinesCardFromScript', id, shotIds),
  cardVersion: (id, shotId, type, n) => call('flow:cardVersion', id, shotId, type, n),
  shotImage: (id, shotId, opts) => call('flow:shotImage', id, shotId, opts),
  shotRefGroups: (id, shotIds) => call('flow:shotRefGroups', id, shotIds),
  voiceRefGroups: (id, shotIds) => call('flow:voiceRefGroups', id, shotIds),
  /** 选一张本地图片（ControlNet 骨架图等）。返回 { canceled, filePath }。 */
  pickImage: () => call('file:pickImage'),
  images: (id, shotIds, opts) => call('flow:images', id, shotIds, opts),
  shotVideo: (id, shotId, opts) => call('flow:shotVideo', id, shotId, opts),
  setShotLastFrame: (id, shotId, file) => call('flow:setShotLastFrame', id, shotId, file),
  videos: (id, shotIds, opts) => call('flow:videos', id, shotIds, opts),
  enhanceShot: (id, shotId, opts) => call('flow:enhanceShot', id, shotId, opts),
  enhanceShots: (id, shotIds, opts) => call('flow:enhanceShots', id, shotIds, opts),
  enhanceConfig: () => call('flow:enhanceConfig'),
  shotAudio: (id, shotId, opts) => call('flow:shotAudio', id, shotId, opts),
  audios: (id, shotIds, opts) => call('flow:audios', id, shotIds, opts),
  videoProviders: () => call('video:providers'),
  builtinModels: (kind, providerId) => call('models:builtin', kind, providerId),
  /**
   * 某个模型能吃几张参考图 / 几段参考音频。
   *
   * 一次可以问一批（models 是数组），界面刷模型列表时只发一次 IPC，
   * 不用每个模型问一次。
   */
  refCaps: (kind, providerId, models) => call('models:refCaps', kind, providerId, models),
  modelNicknames: () => call('models:nicknames'),
  /** 本地 ComfyUI 模型的架构与能力标签（能不能图生图 / 参考编辑 / ControlNet）。 */
  localModelTraits: (files) => call('models:localTraits', files),
  imageEcosystems: (modelFile) => call('image:ecosystems', modelFile),
  fetchModels: (kind, providerId) => call('models:fetch', kind, providerId),
  freeModels: () => call('models:free'),
  probeLiveModels: (opts) => call('models:probeLive', opts),
  liveModels: () => call('models:liveSnapshot'),
  testVideoProvider: (providerId) => call('video:test', providerId),
  chat: (id, text) => call('flow:chat', id, text),
  clearChat: (id) => call('flow:clearChat', id),

  // 风格
  listStyles: () => call('styles:list'),
  getStyle: (id) => call('styles:get', id),
  getStylesConfig: () => call('styles:config'),
  saveStyles: (map) => call('styles:save', map),
  // 中文画风 → 英文 tag 的译文（出图前自动翻，见 core/style-i18n.js）
  getStylesI18n: () => call('styles:i18n'),
  retranslateStyle: (id) => call('styles:retranslate', id),

  // 动效风格（代码动画施工说明，独立于出图画风；可增删改）
  listMgStyles: (opts) => call('mgstyles:list', opts),
  getMgStyle: (id) => call('mgstyles:get', id),
  getMgStylesConfig: () => call('mgstyles:config'),
  saveMgStyles: (map) => call('mgstyles:save', map),

  // 配音
  ttsProviders: () => call('tts:providers'),
  voices: (providerId) => call('tts:voices', providerId),
  testTtsProvider: (providerId) => call('tts:test', providerId),
  previewVoice: (providerId, voiceId) => call('tts:preview', providerId, voiceId),
  fetchVoices: (providerId) => call('tts:fetchVoices', providerId),
  audioDataUrl: (file) => call('audio:dataUrl', file),

  // 音乐通道（三家本机模型 + 项目音乐资产）
  musicProviders: () => call('music:providers'),
  musicModels: (id) => call('music:models', id),
  musicGenerate: (projectId, opts) => call('music:generate', projectId, opts),
  musicList: (projectId) => call('music:list', projectId),
  musicRemove: (projectId, id) => call('music:remove', projectId, id),

  // 下载
  pickFolder: () => call('card:pickFolder'),
  download: (id, relPath, name, targetDir) => call('card:download', id, relPath, name, targetDir),
  // opts 必须透传：主进程靠 opts.dryRun 在弹「选文件夹」对话框之前就返回，
  // 以前这里只传两个参数，dryRun 永远进不去，预检/批量导出照样被对话框挂住。
  exportChapter: (id, chapterId, opts) => call('export:chapter', id, chapterId, opts),
  exportLinesSelected: (id, shotIds) => call('export:linesSelected', id, shotIds),
  clearLinesCard: (id, shotIds) => call('flow:clearLinesCard', id, shotIds),

  // 成片：只读状态 / 删除历史成片 / 清理旧版本。
  // 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映 ——
  // 原 filmRender（film:render）已连同主进程 handler 和 core/film.js 的 renderChapter 一起删掉。
  filmStatus: (id, chapterId) => call('film:status', id, chapterId),
  filmDelete: (id, index, opts) => call('film:delete', id, index, opts),
  filmCleanup: (id) => call('film:cleanup', id),
  // 剪映草稿（默认剪片路线）
  jianyingStatus: () => call('jianying:status'),
  jianyingExport: (id, chapterId, opts) => call('jianying:export', id, chapterId, opts),
  jianyingCatalog: () => call('jianying:catalog'),
  jianyingList: (override) => call('jianying:list', override),
  jianyingOpen: (dir) => call('jianying:open', dir),
  // projectId 必传：只删目录会留下 project.json 里的 jianyingDrafts 记录，
  // 界面刷新后卡片又回来（2026-12-05 用户实测「删除点了没效果」的根因）。
  jianyingRemove: (dir, projectId) => call('jianying:remove', dir, projectId),
  // 2026-12-05 补齐剪映缺口：写前预览 / 读回修改 / 草稿概览 / 素材重链接
  jianyingPreview: (id, chapterId, opts) => call('jianying:preview', id, chapterId, opts),
  jianyingRead: (id, chapterId, dir, opts) => call('jianying:read', id, chapterId, dir, opts),
  jianyingDescribe: (dir) => call('jianying:describe', dir),
  jianyingRelink: (id, dir, opts) => call('jianying:relink', id, dir, opts),
  projectCover: (id) => call('project:cover', id),

  // 剪辑通道：先选供应商再选模型，一个视觉模型兼管看画面和排剪
  editProviders: () => call('edit:providers'),
  editStatus: () => call('edit:status'),
  editSetRoute: (id, chapterId, route) => call('edit:setRoute', id, chapterId, route),
  /** HyperFrames 路线：生成工程 → check → 渲染 MP4（进度走 onProgress，phase=hyperframes） */
  hyperframesRender: (id, chapterId, opts) => call('hyperframes:run', id, chapterId, opts),
  hyperframesCancel: (id) => call('hyperframes:cancel', id),
  /** 试跑：真发一张图，确认这家认不认图 */
  testEditChannel: () => call('edit:test'),
  /** 跑一遍：先看画面，再排剪（同一次调用） */
  editRun: (id, chapterId, opts) => call('edit:run', id, chapterId, opts),
  /** 按配音自动收镜：逐镜测配音长度，把镜头尾巴收掉。只算不写盘，返回 EDL 给界面看 */
  editAutoEdl: (id, chapterId, opts) => call('edit:autoEdl', id, chapterId, opts),
  /** 把一份剪辑建议翻成决定书（与 Agent 共用 core/concat/plan-edl.js，界面不再自己算） */
  editEdlFromPlan: (id, planId) => call('edit:edlFromPlan', id, planId),
  /** 喊停「按配音自动收镜」：下一镜开头生效，取消后这次的结果作废 */
  editCancelAutoEdl: () => call('edit:cancelAutoEdl'),
  /** 读这一章存下来的草稿决定书（「落库」模式下才有） */
  editDraftEdl: (id, chapterId) => call('edit:draftEdl', id, chapterId),
  /** 存/删草稿决定书：传 draft 保存，传 null 清掉 */
  editSaveDraftEdl: (id, chapterId, draft) => call('edit:saveDraftEdl', id, chapterId, draft),
  editList: (id, chapterId) => call('edit:list', id, chapterId),
  editDeletePlans: (id, planIds) => call('edit:deletePlans', id, planIds),
  /** 最近一次审片结果（只读，界面显示历史） */
  visionReviewList: (id, chapterId) => call('vision:reviewList', id, chapterId),

  // 字幕卡（一镜一张，落盘 subtitles/<镜号>.srt）
  subtitleRead: (id, shotId) => call('subtitle:read', id, shotId),
  subtitleRegen: (id, shotId) => call('subtitle:regen', id, shotId),
  subtitleRegenChapter: (id, chapterId, opts) => call('subtitle:regenChapter', id, chapterId, opts),
  subtitlePatchCue: (id, shotId, index, patch) => call('subtitle:patchCue', id, shotId, index, patch),
  subtitleAddCue: (id, shotId, cue) => call('subtitle:addCue', id, shotId, cue),
  subtitleDeleteCue: (id, shotId, index) => call('subtitle:deleteCue', id, shotId, index),

  // 分析 / 质检
  /** 本地服务总控：四个模型的真实状态 + 独立/批量启停 */
  localServices: () => call('localServices:list'),
  localServiceStart: (id, opts) => call('localServices:start', id, opts),
  localServiceStop: (id) => call('localServices:stop', id),
  localServicesStartAll: (opts) => call('localServices:startAll', opts),
  localServicesStopAll: () => call('localServices:stopAll'),

  // 本地路径（开源后每台机器自己填，不再写死在代码里）
  /** 每个服务有哪些路径槽位 → [{ id, label, slots: [{service,key,label,hint,value,from,exists}] }] */
  localPathsList: () => call('localPaths:list'),
  /** 写一个槽位。value 传空串 = 清掉回到自动推导。 */
  localPathSet: (id, key, value) => call('localPaths:set', id, key, value),
  /** 选一个文件夹 → { canceled, dir }。只返回路径，不落盘。 */
  localPathPick: (payload) => call('localPaths:pick', payload),
  // 选一个文件（.exe / .js / .py）—— 添加 MCP 服务时用
  localPathPickFile: (payload) => call('localPaths:pickFile', payload),
  /** 全盘扫一遍（几十秒）→ { scanned, timedOut, ms, rows, results } */
  localPathsScan: (opts) => call('localPaths:scan', opts),
  /** 扫描进度 { scanned, found } */
  onLocalPathsScanProgress: (fn) => {
    const list = listeners.get('localPaths:scanProgress') ?? []
    list.push(fn)
    listeners.set('localPaths:scanProgress', list)
    return () => {
      const cur = listeners.get('localPaths:scanProgress') ?? []
      listeners.set('localPaths:scanProgress', cur.filter((f) => f !== fn))
    }
  },
  /** 把扫描结果写进配置（默认不覆盖已填的值）→ { written } */
  localPathsApplyScan: (results, overwrite) => call('localPaths:applyScan', results, overwrite),
  /** 不是常驻服务、但也有路径要配的项（超分/转录/参考音频/豆包/Python） */
  localPathsExtras: () => call('localPaths:extras'),
  /** 还没配安装目录的服务 id 数组 */
  localPathsMissing: () => call('localPaths:missing'),
  /** 加一个自定义本地服务 → { id, label } */
  localServiceAdd: (payload) => call('localServices:addCustom', payload),
  /** 删掉一个自定义本地服务 */
  localServiceRemove: (id) => call('localServices:removeCustom', id),
  /** 给某个服务加一个模型（内置服务 / 自定义服务都行）→ { key, label } */
  localServiceAddModel: (payload) => call('localServices:addModel', payload),
  /** 删掉自己加的那个模型 */
  localServiceRemoveModel: (payload) => call('localServices:removeModel', payload),
  /** 改自定义服务的启动命令（空字符串 = 清掉） */
  localServiceSetCmd: (payload) => call('localServices:setCmd', payload),
  /** 转录：faster-whisper（CPU）。status 用来看环境通不通。 */
  transcribeStatus: () => call('transcribe:status'),
  transcribeShot: (id, shotId, opts) => call('transcribe:shot', id, shotId, opts),
  /** 语音输入（2026-12-25）：「转文字」键的状态 + 转写（本地优先、云端兜底）。 */
  voiceStatus: () => call('voice:status'),
  voiceTranscribe: (payload) => call('voice:transcribe', payload),
  mediaBeats: (id, relPath, opts) => call('media:beats', id, relPath, opts),
  mediaCheck: (id, relPath, opts) => call('media:check', id, relPath, opts),

  // 系统
  openPath: (p) => call('shell:openPath', p),
  showItem: (p) => call('shell:showItem', p),
  openExternal: (u) => call('shell:openExternal', u),
  /** 在软件内打开番茄作家专区，使用独立持久登录会话。 */
  tomatoWriterOpen: () => call('tomatoWriter:open'),
  /** 打开 DSH 的 Web GUI（地址走配置，不再在渲染层写死端口）。 */
  dshOpenWeb: () => call('dsh:openWeb'),

  // billion-context 压缩代理（设置页「上下文压缩」标签页）
  billionStatus: () => call('billion:status'),
  billionStats: () => call('billion:stats'),
  billionStart: () => call('billion:start'),
  billionOpenWeb: (origin) => call('billion:openWeb', origin),
  billionOpenConfig: () => call('billion:openConfig'),
  billionSetCompress: (enabled) => call('billion:setCompress', enabled),
  // 与 DSH 对齐的两条：/acp（状态面板原文）与 /acp-cache（缓存对账）。
  billionAcp: () => call('billion:acp'),
  billionCache: (detail) => call('billion:cache', detail),
  billionTool: (tool, args) => call('billion:tool', tool, args),

  // 进度订阅
  onProgress: (fn) => {
    const list = listeners.get('progress') ?? []
    list.push(fn)
    listeners.set('progress', list)
    return () => {
      const cur = listeners.get('progress') ?? []
      listeners.set('progress', cur.filter((f) => f !== fn))
    }
  },

  // ── 漫剧 Agent（取代中间对话框：它自己动手做完整条链）──
  agentState: (id, sessionId = '') => call('flow:agentState', id, sessionId),
  compactBlock: (id, blockId) => call('agent:compactBlock', id, blockId),
  agentContextUsage: (id, sessionId = '') => call('agent:contextUsage', id, sessionId),
  agentSetContextWindow: (id, value, sessionId = '') => call('agent:setContextWindow', id, value, sessionId),
  agentSend: (id, text, images = [], sessionId = '', audio = null) => call('flow:agentSend', id, text, images, sessionId, audio),
  // pendingId：界面上那张卡对应哪一步。带上它，另一个窗口先处理过就会被拒。
  agentApprove: (id, pendingId, sessionId = '') => call('flow:agentApprove', id, pendingId || '', sessionId),
  agentSkip: (id, pendingId, sessionId = '') => call('flow:agentSkip', id, pendingId || '', sessionId),
  // 暂停 / 现在忙不忙。名字叫 abort 是因为底下就是 AbortController：
  // 掐的是「正在等的那次模型请求」，不是把已经做完的事撤回去。
  agentAbort: (id, opts) => call('flow:agentAbort', id, opts),
  // 传 sessionId = 只看这一条会话；传 id = 看这个项目在跑的所有会话；都不传 = 所有项目。
  agentBusy: (id, sessionId = '') => call('flow:agentBusy', id, sessionId),
  agentSetMode: (id, mode) => call('flow:agentSetMode', id, mode),
  agentSetDraftTarget: (id, v) => call('flow:agentSetDraftTarget', id, v),
  agentReset: (id, sessionId = '') => call('flow:agentReset', id, sessionId),
  agentTruncate: (id, beforeRef, sessionId = '') => call('flow:agentTruncate', id, beforeRef, sessionId),
  // 多会话（2026-12-21）：列表 / 新建 / 切换 / 重命名 / 删除
  agentSessions: (id) => call('flow:agentSessions', id),
  agentSessionNew: (id, opts = {}) => call('flow:agentSessionNew', id, opts),
  agentSessionSwitch: (id, sessionId) => call('flow:agentSessionSwitch', id, sessionId),
  agentSessionRename: (id, sessionId, title) => call('flow:agentSessionRename', id, sessionId, title),
  agentSessionDelete: (id, sessionId) => call('flow:agentSessionDelete', id, sessionId),
  /** 这一轮干过什么的流水账（项目目录/.agent/run.log）在哪。 */
  agentLog: (id) => call('flow:agentLog', id),

  // ── 子智能体（subagent）只读：主对话派出去的隔离子任务 ──
  subtaskList: (projectId) => call('agent:subtasks', projectId),
  subtaskDetail: (projectId, id) => call('agent:subtaskDetail', projectId, id),
  /** 停掉一个还在跑/排队的子任务（不能撤回已经写完的东西）。 */
  subtaskCancel: (id) => call('agent:subtaskCancel', id),
  /** 从「等你确认」处接着跑（子任务的待确认动作在它自己的车道上）。 */
  subtaskResume: (id) => call('agent:subtaskResume', id),
  /** 清掉已做完/被中断的子任务记录（正在跑、排队、等你确认的不动）。 */
  subtaskClear: (projectId) => call('agent:subtasksClear', projectId),

  // ── magpie 路由账本（本机网关自己的 groups[]，改了立刻推）──
  /** 账本状态：文件在哪、几条组、几条生图组。 */
  magpieBridgeStatus: () => call('magpie:bridgeStatus'),
  /** 立刻读一次账本（正常不需要，主进程会推）。 */
  magpieRoutes: (kind) => call('magpie:routes', kind),
  /** 订阅账本变化：magpie 里新建路由 / 拖顺序 / 加减成员都会触发。 */
  onMagpieRoutes: (fn) => {
    const list = listeners.get('magpie:routes') ?? []
    list.push(fn)
    listeners.set('magpie:routes', list)
    return () => {
      const cur = listeners.get('magpie:routes') ?? []
      listeners.set('magpie:routes', cur.filter((f) => f !== fn))
    }
  },
  /** 订阅实时模型清单变化（主进程探活完 / magpie 账本变了会推新快照）。 */
  onLiveModels: (fn) => {
    const list = listeners.get('models:live') ?? []
    list.push(fn)
    listeners.set('models:live', list)
    return () => {
      const cur = listeners.get('models:live') ?? []
      listeners.set('models:live', cur.filter((f) => f !== fn))
    }
  },
  /** 订阅 Agent 的每一步（thinking / tool-pick / tool-done / need-confirm / reply / error）。 */
  onAgentEvent: (fn) => {
    const list = listeners.get('agent:event') ?? []
    list.push(fn)
    listeners.set('agent:event', list)
    return () => {
      const cur = listeners.get('agent:event') ?? []
      listeners.set('agent:event', cur.filter((f) => f !== fn))
    }
  },

  // ── 账号（真注册/登录）：连 server/auth-server.js，跟上面那组「本机笔名」并存 ──
  authPing: () => call('auth:ping'),
  authStored: () => call('auth:stored'),
  authBaseUrl: () => call('auth:baseUrl'),
  authSetBaseUrl: (url) => call('auth:setBaseUrl', url),
  authCode: (opts) => call('auth:code', opts),
  authSignup: (opts) => call('auth:signup', opts),
  authLogin: (opts) => call('auth:login', opts),
  authVerify: () => call('auth:verify'),
  authRefresh: () => call('auth:refresh'),
  authLogout: () => call('auth:logout'),
  authReset: (opts) => call('auth:reset', opts),
  authRenamePen: (pen) => call('auth:renamePen', pen),

  // ── 剪辑师 Agent（独立于上面那个：只会剪，碰不到拆镜/出图）──
  editorState: (id) => call('edit:editorState', id),
  editorSend: (id, text, images = []) => call('edit:editorSend', id, text, images),
  editorApprove: (id) => call('edit:editorApprove', id),
  editorSkip: (id) => call('edit:editorSkip', id),
  editorAbort: (id, opts) => call('edit:editorAbort', id, opts),
  editorBusy: () => call('edit:editorBusy'),
  editorSetMode: (id, mode) => call('edit:editorSetMode', id, mode),
  editorSetChapter: (id, chapterId) => call('edit:editorSetChapter', id, chapterId),
  editorReset: (id) => call('edit:editorReset', id),
  editorLog: (id) => call('edit:editorLog', id),

  // 决定书（EDL）+ 审片
  // 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
  // 原 concatStatus（edit:engineStatus）、concatTest（edit:testEngine）、
  // renderFilm（edit:renderFilm）三个方法连同主进程 handler 一起删掉。
  // reviewFilm 留着 —— 剪映导出的 mp4 仍然要过一遍客观体检 + 视觉审片。
  readEdl: (id, chapterId) => call('edit:readEdl', id, chapterId),
  /** 只读：这一章有哪些镜已经有视频能剪（工作区展示用，不催成片）。 */
  editTimeline: (id, chapterId) => call('edit:timeline', id, chapterId),
  writeEdl: (id, chapterId, edl) => call('edit:writeEdl', id, chapterId, edl),
  previewEdl: (id, chapterId, edl) => call('edit:previewEdl', id, chapterId, edl),
  reviewFilm: (id, chapterId, file) => call('edit:reviewFilm', id, chapterId, file),

  // 剪辑工作台 · 时间线（UI 与剪辑师 Agent 共用同一套命令总线，主进程 TimelineService）
  timelineRead: (id, chapterId) => call('timeline:read', id, chapterId),
  timelineSeed: (id, chapterId, opts = {}) => call('timeline:seed', id, chapterId, opts),
  timelineDispatch: (id, chapterId, req) => call('timeline:dispatch', id, chapterId, req),
  timelineExportDraft: (id, chapterId, opts = {}) => call('timeline:exportDraft', id, chapterId, opts),
  onTimelineChanged: (fn) => {
    const list = listeners.get('timeline:changed') ?? []
    list.push(fn)
    listeners.set('timeline:changed', list)
    return () => {
      const cur = listeners.get('timeline:changed') ?? []
      listeners.set('timeline:changed', cur.filter((f) => f !== fn))
    }
  },

  // ── 外部 MCP（ 参考实现本地画布等）：token 只进主进程 ──
  mcpList: (mode) => call('mcp:list', mode),
  // 设置界面用：每条多一个 resolved（命令会翻成哪个真实路径、缺什么）
  mcpListDetailed: (mode) => call('mcp:listDetailed', mode),
  mcpAddToonflow: () => call('mcp:addToonflow'),
  mcpUpsert: (input) => call('mcp:upsert', input),
  // 表单交上来的新服务：整理 → 存 → 回一份带解析结果的列表
  mcpCreate: (draft, mode) => call('mcp:create', draft, mode),
  mcpResolve: (id) => call('mcp:resolve', id),
  mcpRuntime: () => call('mcp:runtime'),
  mcpRemove: (id) => call('mcp:remove', id),
  mcpTest: (id) => call('mcp:test', id),
  mcpTools: (id) => call('mcp:tools', id),
  mcpCall: (id, tool, args) => call('mcp:call', id, tool, args),
  mcpResources: (id) => call('mcp:resources', id),
  mcpRead: (id, uri) => call('mcp:read', id, uri),

  // ── 能力总闸：任务中心 / 身份库 / 审片自检 / Skill 包 / 图池 / 风格 / 配音 ──
  // 全部是本地数据操作；唯一写项目 JSON 的 applyStyle 也不调模型、不花余额。
  flowCall: (action, payload) => call('flow:call', action, payload),
  flowActions: () => call('flow:actions'),
  /** 出图前角色一致性体检：只算不发，零余额。 */
  preflight: (projectId, opts) => call('flow:preflight', projectId, opts),

  /** 内置参考实现能力：读画布 / 跑节点工作流 / 读方法论，本地离线，零余额。 */
  toonflow: (projectId, opts) => call('flow:toonflow', projectId, opts),
  /** Agent 步数限制与自动续跑配置；只读。 */
  agentLimits: () => call('flow:agentLimits'),

  /** 在软件内新开一个本地工作区窗口（ 参考实现/ Concat）；不连外部应用、不联网、零余额。 */
  openWorkspace: (kind, projectId, opts) => call('workspace:open', kind, projectId, opts),

  /** 项目画布：读结构 / 存覆盖层 / 执行一次画布动作。只碰本地文件，零余额。 */
  canvasLoad: (projectId) => call('canvas:load', projectId),
  canvasSave: (projectId, overlay) => call('canvas:save', projectId, overlay),
  canvasAct: (projectId, payload) => call('canvas:act', projectId, payload),

  /**
   * 中栏章板（画布模式）：一章一块板，读 / 写动作 / 重新导入 / 生成。
   * 只碰本地文件与既有生成通道，不新增依赖、不联网探活。
   */
  boardLoad: (projectId, chapterId) => call('board:load', projectId, chapterId),
  boardAct: (projectId, payload) => call('board:act', projectId, payload),
  boardReseed: (projectId, chapterId) => call('board:reseed', projectId, chapterId),
  boardGen: (projectId, chapterId, cardId, opts) => call('board:gen', projectId, chapterId, cardId, opts),
  /** 画布双击某项 → 把主窗口叫到前台并定位到它。 */
  focusMain: (projectId, target) => call('main:focus', projectId, target),
  /** 订阅「回主界面定位」：主进程推 main:focusTarget，主窗口照着切标签。 */
  onFocusTarget: (fn) => {
    const list = listeners.get('main:focusTarget') ?? []
    list.push(fn)
    listeners.set('main:focusTarget', list)
    return () => {
      const cur = listeners.get('main:focusTarget') ?? []
      listeners.set('main:focusTarget', cur.filter((f) => f !== fn))
    }
  },

  /** 白模预演台：读台子 / 存台子 / 拍一张 / 收下编码好的预演片。3D 与编码都在页面里，零余额。 */
  stageLoad: (projectId) => call('stage:load', projectId),
  stageFromChapter: (projectId, chapterId, opts) => call('stage:fromChapter', projectId, chapterId, opts),
  stageSave: (projectId, payload) => call('stage:save', projectId, payload),
  stageShot: (projectId, payload) => call('stage:shot', projectId, payload),
  stageEncode: (projectId, payload) => call('stage:encode', projectId, payload),
  /** 任务中心单条删除：只删这条断点记录，项目文件不动。 */
  deleteRun: (projectId, runId) => call('flow:deleteRun', projectId, runId),

  // ── 设置页新增十类要用的能力（全部只碰本机文件，除 netTest / nodeInstallUrl 外不出网）──
  /** 开发者选项：打开 DevTools（detach，不挤占主窗口）。 */
  openDevTools: () => call('app:devtools'),
  /** 更新说明：读仓库根 CHANGELOG.md，没有就回内置文案。 */
  getChangelog: () => call('app:changelog'),
  /** Agent 系统提示词：读写 prompts/agent.md。 */
  getAgentPrompt: () => call('app:agentPrompt:get'),
  saveAgentPrompt: (text) => call('app:agentPrompt:save', text),
  /** 项目手册 = prompts/agent-manual.md（Agent 的 remember 工具写这里）。 */
  memoryView: () => call('memory:view'),
  memoryClear: () => call('memory:clear'),

  /**
   * 跨会话记忆（core/memory.js）—— 短剧 / 小说各一份，第一个参数都是 mode。
   *
   * 跟上面那两个 memoryView/memoryClear 不是一回事：那两个动的是项目手册，
   * 这批动的是个人记忆（<数据根>/memory/<mode>/*.md）。
   */
  memStats: (mode) => call('mem:stats', mode),
  memList: (mode) => call('mem:list', mode),
  memSearch: (mode, query, opts) => call('mem:search', mode, query, opts),
  memSave: (mode, input) => call('mem:save', mode, input),
  memUpdate: (mode, id, patch) => call('mem:update', mode, id, patch),
  memForget: (mode, id) => call('mem:forget', mode, id),
  memClear: (mode) => call('mem:clear', mode),
  memSweep: (mode) => call('mem:sweep', mode),
  memPreview: (mode) => call('mem:preview', mode),
  memDir: (mode) => call('mem:dir', mode),
  ctxStatus: (projectId) => call('ctx:status', projectId),
  ctxSearch: (projectId, query) => call('ctx:search', projectId, query),
  ctxClear: (projectId) => call('ctx:clear', projectId),
  ctxExpand: (projectId, id) => call('ctx:expand', projectId, id),
  // 记忆星图：一个模式一个子进程、一个端口。recall/overview/hygiene 都转发给星图，
  // 不在这里做任何加工 —— 图只在星图里存一份。
  nebulaStatus: (mode) => call('nebula:status', mode),
  nebulaStart: (mode) => call('nebula:start', mode),
  nebulaStop: (mode) => call('nebula:stop', mode),
  nebulaOpen: (mode) => call('nebula:open', mode),
  nebulaOpenExternal: (mode) => call('nebula:openExternal', mode),
  nebulaRecall: (mode, query, opts) => call('nebula:recall', mode, query, opts),
  nebulaOverview: (mode) => call('nebula:overview', mode),
  nebulaHygiene: (mode) => call('nebula:hygiene', mode),
  nebulaRefresh: (mode) => call('nebula:refresh', mode),
  /** 默认打开方式：叫出 Windows 的「默认应用」设置页。 */
  openDefaultApps: () => call('app:openDefaultApps'),

  /** Skill 页：列 / 导出（返回 JSON 字符串）/ 导入 / 预检 / 读单个。 */
  skillList: (mode) => call('skill:list', mode),
  skillSetEnabled: (dir, enabled, mode) => call('skill:setEnabled', dir, enabled, mode),
  skillSetMany: (dirs, enabled, mode) => call('skill:setManyEnabled', dirs, enabled, mode),
  /** 归属：'common' 两个模式都看得见 / 'drama' / 'novel'；传 null 恢复出厂判断。 */
  skillSetScope: (dir, scope) => call('skill:setScope', dir, scope),
  /** 分区（按种类归类）：cat 传空 / 'reset' = 回到出厂判断。 */
  skillSetCategory: (dir, cat, mode) => call('skill:setCategory', dir, cat, mode),
  /** 分区表（有序，界面渲染分区头用）。 */
  skillCategories: (mode) => call('skill:categories', mode),
  /** 优先级：0 默认、100 优先（同类里排前面，Agent 默认先用它）。 */
  skillSetPriority: (dir, priority, mode) => call('skill:setPriority', dir, priority, mode),
  skillExport: (names, mode) => call('skill:export', names, mode),
  skillImport: (text, opts) => call('skill:import', text, opts),
  skillInspect: (text) => call('skill:inspect', text),
  skillRead: (name, mode) => call('skill:read', name, mode),
  /** 删 skill：目录挪进数据根的 skill-trash（可恢复），返回 { done, failed }。 */
  skillDelete: (dirs, mode) => call('skill:deleteMany', dirs, mode),

  /**
   * 双模式：模式表 / 当前模式。
   *
   * 模式表由主进程给（真源 core/modes.js），渲染层缓存一份，不在前端写死 ——
   * 两边各写一份必然漂移。
   */
  modesList: () => call('modes:list'),
  modesCurrent: () => call('modes:current'),
  modesSetCurrent: (id) => call('modes:setCurrent', id),

  /**
   * 本地账号（笔名）。全部是本机文件操作，不发网络请求。
   * summary 是主页要的那一小撮状态（是否登录、笔名、账号数）。
   */
  accountSummary: () => call('account:summary'),
  accountList: () => call('account:list'),
  accountCreate: (penName) => call('account:create', penName),
  accountSwitch: (id) => call('account:switch', id),
  accountRename: (id, penName) => call('account:rename', id, penName),
  accountRemove: (id) => call('account:remove', id),

  /**
   * 小说手稿：一章一个 md 文件，正文不进 project.json。
   * read 返回 { chapterId, text }；write 返回 { chars, paragraphs, dialogue, chapter }。
   */
  manuscriptList: (projectId) => call('manuscript:list', projectId),
  manuscriptRead: (projectId, chapterId) => call('manuscript:read', projectId, chapterId),
  /** 读上一版备份（正文.md.bak）：返回 { chapterId, text }，没有备份时 text 为空串。 */
  manuscriptReadBackup: (projectId, chapterId) => call('manuscript:readBackup', projectId, chapterId),
  manuscriptWrite: (projectId, chapterId, text, opts) => call('manuscript:write', projectId, chapterId, text, opts),
  manuscriptAddChapter: (projectId, opts) => call('manuscript:addChapter', projectId, opts),
  manuscriptRemoveChapter: (projectId, chapterId, opts) => call('manuscript:removeChapter', projectId, chapterId, opts),
  manuscriptPatchChapter: (projectId, chapterId, patch) =>
    call('manuscript:patchChapter', projectId, chapterId, patch),
  manuscriptExport: (projectId) => call('manuscript:export', projectId),
  newBook: (opts) => call('manuscript:newBook', opts),

  /* ---- 写作辅助：共写档 / 返修标记 / 卡文急救 / 事件卡 / 数据 / 修改稿 ---- */
  novelWritingPatch: (projectId, patch) => call('novel:writingPatch', projectId, patch),
  novelMarks: (text) => call('novel:marks', text),
  novelStats: (projectId) => call('novel:stats', projectId),
  revisionExport: (projectId) => call('revision:export', projectId),
  novelPrompt: (kind, ctx) => call('novel:prompt', kind, ctx),
  novelLeadLine: (mode) => call('novel:leadLine', mode),
  // 文本模型线：不经 Agent，一次调用直接出结果
  novelLineActions: () => call('novelLine:actions'),
  novelLineRun: (projectId, action, opts) => call('novelLine:run', projectId, action, opts),

  /* ---- 小说模式的结构化设定 ---- */
  novelDocRead: (projectId) => call('novelDoc:read', projectId),
  novelDocWrite: (projectId, doc) => call('novelDoc:write', projectId, doc),
  novelDocPatch: (projectId, patch) => call('novelDoc:patch', projectId, patch),
  novelDocAddEntry: (projectId, where, key, entry) =>
    call('novelDoc:addEntry', projectId, where, key, entry),
  novelDocUpdateEntry: (projectId, where, key, entryId, patch) =>
    call('novelDoc:updateEntry', projectId, where, key, entryId, patch),
  novelDocRemoveEntry: (projectId, where, key, entryId) =>
    call('novelDoc:removeEntry', projectId, where, key, entryId),
  novelDocSchema: () => call('novelDoc:schema'),

  /* ---- 章节蓝图 / 线索板 / 资料库 / 分工模型 / 提示词模板 ---- */
  blueprintList: (projectId) => call('blueprint:list', projectId),
  /** patch 是八格的局部：{ role, purpose, keyEvents, characters, relationships, hook, state, threads } */
  blueprintSave: (projectId, chapterId, patch) => call('blueprint:save', projectId, chapterId, patch),
  blueprintRemove: (projectId, chapterId) => call('blueprint:remove', projectId, chapterId),
  blueprintDigest: (projectId, chapterId) => call('blueprint:digest', projectId, chapterId),
  blueprintFields: () => call('blueprint:fields'),

  threadsList: (projectId, cur) => call('threads:list', projectId, cur),
  threadsAdd: (projectId, patch) => call('threads:add', projectId, patch),
  threadsPatch: (projectId, threadId, patch) => call('threads:patch', projectId, threadId, patch),
  threadsRemove: (projectId, threadId) => call('threads:remove', projectId, threadId),
  threadsSync: (projectId) => call('threads:sync', projectId),

  libraryList: (projectId) => call('library:list', projectId),
  libraryAdd: (projectId, payload) => call('library:add', projectId, payload),
  libraryRead: (projectId, docId) => call('library:read', projectId, docId),
  libraryRemove: (projectId, docId) => call('library:remove', projectId, docId),
  librarySearch: (projectId, q, limit, mode) => call('library:search', projectId, q, limit, mode),
  libraryImport: (projectId) => call('library:import', projectId),
  /** 让模型逐段判一次：先用关键词初筛，再读原文判相关。慢、花钱，所以是按钮。 */
  libraryRerank: (projectId, q, opts) => call('library:rerank', projectId, q, opts),

  /** Pagekin 式三层模板：项目 id 必须第一个传，主进程据此定项目层目录。 */
  promptList: (projectId, lang) => call('prompt:list', projectId, lang),
  promptRead: (projectId, key, lang, scope) => call('prompt:read', projectId, key, lang, scope),
  promptWrite: (projectId, key, lang, scope, text) => call('prompt:write', projectId, key, lang, scope, text),
  promptReset: (projectId, key, lang, scope) => call('prompt:reset', projectId, key, lang, scope),
  promptReload: (projectId) => call('prompt:reload', projectId),
  // 增强提示词（2026-12-24）：把输入框里那句改写清楚，填回输入框，不替他发出去。
  enhancePrompt: (id, text, opts = {}) => call('prompt:enhance', id, text, opts),

  routingRead: (projectId) => call('routing:read', projectId),
  routingWrite: (projectId, patch) => call('routing:write', projectId, patch),
  routingStages: () => call('routing:stages'),
  // 检索模型（向量）：可选层。没配 key 时 status 里 built=false，界面据此提示
  retrievalGet: () => call('retrieval:get'),
  retrievalSet: (patch) => call('retrieval:set', patch),
  retrievalUse: (id) => call('retrieval:use', id),
  retrievalTest: () => call('retrieval:test'),
  retrievalStatus: (projectId) => call('retrieval:status', projectId),
  retrievalIndex: (projectId, force) => call('retrieval:index', projectId, force),
  retrievalSpace: (projectId) => call('retrieval:space', projectId),
  retrievalDrop: (projectId) => call('retrieval:drop', projectId),
  /** 文风档案：八格（读取 / 写入 / 从正文抽一份）。 */
  styleRead: (projectId) => call('style:read', projectId),
  styleFields: () => call('style:fields'),
  styleWrite: (projectId, patch) => call('style:write', projectId, patch),
  styleSample: (projectId) => call('style:sample', projectId),
  styleExtract: (projectId) => call('style:extract', projectId),
  /** 导入已有小说：选文件 / 预览切章 / 建书。 */
  importPickFile: () => call('import:pickFile'),
  importPreview: (text) => call('import:preview', text),
  importCreate: (payload) => call('import:create', payload),
  /** 建完后补料：章纲（本地）+ 角色（调模型）。opts.characters=false 就不抽角色。 */
  importEnrich: (projectId, opts) => call('import:enrich', projectId, opts),
  /** 开书时对齐磁盘：迁移旧布局、补目录、同步人物镜像。详见 main.js 的 novel:prepare。 */
  novelPrepare: (projectId) => call('novel:prepare', projectId),
  /** 把角色同步成 人物/主要角色|次要角色/NN-名字.md（project.characters 仍是真相）。 */
  novelSyncCharacters: (projectId, characters) =>
    call('novel:syncCharacters', projectId, characters),
  /** 角色关系网（2026-12-25）：读 / 存整张图（project.relationGraph）。 */
  relationGraphGet: (projectId) => call('relationGraph:get', projectId),
  relationGraphSave: (projectId, graph) => call('relationGraph:save', projectId, graph),

  /** 手动安装插件：选本地文件 / 从 URL 下载，落到 userdata/nodes/<target>/。 */
  nodeInstallFile: (target) => call('node:installFile', target),
  nodeInstallUrl: (url, target, opts) => call('node:installUrl', url, target, opts),

  /** 插件市场：五类（node/tool/ext/skill/agent）的列 / 装 / 启停 / 卸。 */
  pluginList: (type) => call('plugin:list', type),
  pluginInspect: (type, fileName, source) => call('plugin:inspect', type, fileName, source),
  pluginInstallFile: (type, opts) => call('plugin:installFile', type, opts),
  pluginInstallZip: (type, opts) => call('plugin:installZip', type, opts),
  pluginInstallUrl: (type, url, opts) => call('plugin:installUrl', type, url, opts),
  /** 装之前先看清楚：下载 + 校验，只读预览，不写盘。返回 token，装的时候带回来。 */
  pluginInspectUrl: (type, url) => call('plugin:inspectUrl', type, url),
  pluginSetEnabled: (type, name, enabled) => call('plugin:setEnabled', type, name, enabled),
  pluginUninstall: (type, name) => call('plugin:uninstall', type, name),

  /** 单个插件的设置（插件在元数据里声明 configRules，宿主据此生成表单）。 */
  pluginSource: (type, name) => call('plugin:source', type, name),
  pluginConfigGet: (type, name) => call('plugin:config:get', type, name),
  pluginConfigSave: (type, name, values) => call('plugin:config:save', type, name, values),

  /** 插件市场：索引（内置或本地 market.json）+ 多源订阅 + 一键安装。 */
  marketList: () => call('market:list'),
  marketSetIndex: (opts) => call('market:setIndex', opts),
  marketReset: () => call('market:reset'),
  marketInstall: (id, opts) => call('market:install', id, opts),
  marketSources: () => call('market:sources'),
  marketSourcesAdd: (url) => call('market:sourcesAdd', url),
  marketSourcesRemove: (url) => call('market:sourcesRemove', url),

  /** 开发者文档：现渲一张网页（<userData>/docs-web/index.html）并用浏览器打开。 */
  docOpenWeb: () => call('doc:openWeb'),

  /** Agent 预设：谁坐在导演旁边干活（列 / 选 / 加 / 改 / 删）。 */
  presetList: (runner) => call('preset:list', runner),
  presetSetActive: (id) => call('preset:setActive', id),
  // 专家包（WorkBuddy 格式的专家 / 专家团，2026-12-19）。mode: 'drama' | 'novel'，两模式互不相通。
  expertList: (mode) => call('expert:list', mode),
  expertSetActive: (mode, id) => call('expert:setActive', mode, id),
  expertRemove: (id) => call('expert:remove', id),
  expertSetMode: (id, mode) => call('expert:setMode', id, mode),
  expertInstallZip: (mode) => call('expert:installZip', mode),
  expertInstallDir: (mode) => call('expert:installDir', mode),
  expertTeam: (projectId) => call('expert:team', projectId),
  expertMember: (projectId, memberId) => call('expert:member', projectId, memberId),
  expertAbort: (projectId, target = '') => call('expert:abort', projectId, target),
  presetAdd: (payload) => call('preset:add', payload),
  presetUpdate: (id, patch) => call('preset:update', id, patch),
  presetRemove: (id) => call('preset:remove', id),

  /** MCP 服务地址：当前端口 / 保存端口 / 探活 / 告诉主进程现在打开的是哪个项目。 */
  mcpPort: () => call('mcp:port'),
  mcpSavePort: (port) => call('mcp:savePort', port),
  mcpLiveStatus: () => call('mcp:liveStatus'),
  mcpSetActiveProject: (id) => call('mcp:setActiveProject', id),

  /** 网络代理三态：读 / 存（存完立刻作用到主进程 session）/ 按当前设置真发一次请求。 */
  netGet: () => call('net:get'),
  netSave: (patch) => call('net:save', patch),
  netTest: (patch) => call('net:test', patch),

  /** 能力层（core/dsh-lite）：13 个能力包的清单、启停、配置、诊断。 */
  capList: () => call('cap:list'),  capDetail: (id) => call('cap:detail', id),
  capSetEnabled: (id, enabled) => call('cap:setEnabled', id, enabled),
  capSetRemoved: (id, removed) => call('cap:setRemoved', id, removed),
  /** 只传 id = 读配置；带 patch = 合并写入。 */
  capConfig: (id, patch) => call('cap:config', id, patch),
  capCall: (id, method, ...args) => call('cap:call', id, method, ...args),
  capDiagnose: () => call('cap:diagnose'),
  capClearLog: () => call('cap:clearLog'),
  capReset: () => call('cap:reset'),
  capExportDiagnostic: () => call('cap:exportDiagnostic'),

  /**
   * Token 用量（2026-12-05）：设置里的「用量」页。
   * 数据是本地 JSONL 逐次记录后聚合出来的，不是估算。
   */
  usageSummary: (opts) => call('usage:summary', opts),
  usagePath: () => call('usage:path'),
  usagePricingGet: () => call('usage:pricing:get'),
  usagePricingSave: (pricing) => call('usage:pricing:save', pricing),
  /**
   * 订阅能力状态变化（设置页开着的时候另一个窗口改了开关）。
   *
   * 返回退订函数，和 onAgentEvent 一致 —— 设置页被切走时不是每次都能跑到
   * 清理代码，但两页共用同一个 DOM，重复订阅会让一次变化触发两次重画，
   * 所以订阅方要能主动退。
   */
  onCapChanged: (fn) => {
    const list = listeners.get('cap:changed') ?? []
    list.push(fn)
    listeners.set('cap:changed', list)
    return () => {
      const cur = listeners.get('cap:changed') ?? []
      listeners.set('cap:changed', cur.filter((f) => f !== fn))
    }
  },
  // 观察窗开关。capCall 走不通 —— web-app 默认关着，capEnabled 会先把它拦掉。
  capWebToggle: (want) => call('cap:web-toggle', want),
  /**
   * row 自己声明的那一个按钮（row.action.ipc）。
   *
   * 为什么要有白名单：渲染进程能发任意通道名的话，能力层就多了一个不受控的
   * IPC 入口。这里只放能力页真正会用到的那几个，加新的必须同步改这里。
   */
  capRowAction: (ipc, ...args) => {
    const ALLOW = new Set(['cap:web-toggle', 'cap:rebuild-index'])
    if (!ALLOW.has(String(ipc))) return Promise.resolve({ ok: false, error: `能力页不允许调这个通道：${ipc}` })
    return call(String(ipc), ...args)
  },

  // ── 手机连接（远程网关，2026-12-20）──
  // 开关 / 端口 / 局域网 在设置页「手机连接」里改；手机实际调用的业务接口走远程网关，
  // 不在 preload 这里（白名单见 core/remote/allowlist.js）。
  remoteStatus: () => call('remote:status'),
  remoteUpdate: (patch) => call('remote:update', patch),
  remotePairStart: () => call('remote:pairStart'),
  remotePairCancel: () => call('remote:pairCancel'),
  remoteRevokeDevice: (id) => call('remote:revokeDevice', id),
  remoteRenameDevice: (id, name) => call('remote:renameDevice', id, name),

  /**
   * 渲染层错误上报（见 renderer/error-guard.js）。
   * 只往主进程的 crash.log 里记一笔，不返回任何东西、不会抛。
   */
  reportError: (payload) => {
    try {
      return ipcRenderer.invoke('app:reportError', payload).catch(() => false)
    } catch {
      return Promise.resolve(false)
    }
  },

  /** 把绝对路径转成 manju:// URL 给 <img src> 用。 */
  mediaUrl: (absPath) => {    if (!absPath) return ''
    const norm = String(absPath).replace(/\\/g, '/')
    // 一律按绝对路径走 manju://abs/…：
    // 项目可能放在用户自选的文件夹里（p.root），那时资产根本不在数据根下面，
    // 老的「先找出数据根锚点、再拼相对路径」写法拼不出来，界面就全 404。
    // 主进程那边会校验绝对路径必须落在数据根或已登记的项目根之内，越界一律 403，
    // 所以这里放宽成绝对路径不会把本机文件暴露给页面。
    return `manju://abs/${norm.split('/').map(encodeURIComponent).join('/')}`
  },
}

contextBridge.exposeInMainWorld('manju', api)
