/**
 * Skill 的中文名与中文简介。
 *
 * 为什么要有这一层：列表里绝大多数 Skill 的 name 是目录名（story-short-generator、
 * cli-anything-blender），description 也常是英文 —— 一眼扫过去不知道哪个是干什么的。
 * 这里给一份「目录名 → 中文」的对照表，界面显示中文，目录名作为副标题保留（用户要
 * 对照文件、或者想按原名搜的时候还得看得见）。
 *
 * 三条判据（按顺序）：
 *   1. ZH     —— 精确目录名（尾部 -2 / -3 这种重复装的副本会先被归一化）
 *   2. CLI    —— cli-anything-<软件> 这一族有上百个，模板化生成，不逐个列
 *   3. 规则    —— cli-hub-matrix-* 这类
 * 查不到就返回 null，界面继续显示原文 —— 宁可不翻，也不要瞎编一个看不懂的中文名。
 *
 * ZH 的第二个元素是中文简介；给 null 表示「原 description 已经是中文，保留它」。
 */

const ZH = {
  // ── 通用：工程 / 前端 / 设计 ──────────────────────────────
  animate: ['动画实现', '从零做一个网页动画：该不该动、用什么曲线和时长、怎么写实现。'],
  'animate-expo': ['Expo 动画', 'React Native / Expo 的动画：跑在哪条线程、弹簧还是补间、手势怎么交接。'],
  'animation-performance': ['动画性能', '把动画压在帧预算内：只动合成层属性，避开主线程的布局与重绘。'],
  'animation-vocabulary': ['动效词典', '把「那个弹一下的效果叫什么」反查成准确的动效术语。'],
  'apple-design': ['苹果式设计', 'Apple 那套界面与流体动效：手势驱动、弹簧、半透明材质与排版。'],
  'ask-sonner': ['Sonner 提示条', 'React 的 Sonner toast：接 Toaster、promise/loading 提示与主题样式。'],
  'break-ui': ['界面压力测试', '用最坏数据撑爆界面：超长名字、海量数字、空列表，然后逐条给出修法。'],
  'browser-cdp': ['浏览器接管', '用 Chrome DevTools 协议接管浏览器、复用已登录态做自动化。'],
  'character-management': ['角色管理', '建、改、合并故事角色，维护角色卡与人物关系。'],
  'context-search': ['旧会话检索', '在过去的工作区会话里搜与当前问题相关的片段。'],
  'dialogue-systems': ['分支对话', '用 Ink / Yarn Spinner / JSON 图搭引擎无关的分支对话与条件。'],
  'emil-design-eng': ['界面打磨', 'Emil Kowalski 的界面打磨哲学：组件设计、动效决策和看不见的细节。'],
  'ffmpeg-skill': ['FFmpeg 剪辑', '用本地 FFmpeg 剪视频音频：切、拼、改画幅、变速、字幕、响度、HDR。'],
  'find-animation-opportunities': ['找该动的地方', '在代码或界面里找「本该有动画却没有」的位置，并否掉不该动的。'],
  'find-skills': ['找 Skill', '帮你发现并安装新的 agent skill —— 当你说「怎么才能做 X」时。'],
  'image-generate': ['出图', '按提示词生成图片，通道走设置里当前配置的那一个。'],
  'improve-animations': ['动效审计', '以资深动效顾问视角扫代码，产出排好优先级的改进方案（只出方案）。'],
  'interactive-fiction': ['互动小说', '写分支故事/互动小说：选项、状态、多结局。'],
  'mobile-native': ['移动端原生感', '让网页在手机上像原生 App：点击高亮、100vh、输入框缩放、刘海适配。'],
  prototype: ['多版原型', '同一个界面做几个真正不同的版本，摆一起翻着比。'],
  'remove-animations': ['删多余动效', '找出界面里不该有的动画并删掉，顺带清掉留下的样式。'],
  'review-animations': ['动效评审', '按高标准评审动画代码：手感、打断、性能与意图。'],
  'security-audit': ['安全检查', '对代码库、API、服务、命令行工具做安全审查与漏洞定位。'],
  'session-handoff': ['交接备忘', '写一份紧凑的交接：项目状态、已定决策、下一步。'],
  speech: ['语音朗读', '文字转语音：旁白、无障碍朗读、批量生成。'],
  'taste-skill': ['前端品味', '反套路的前端审美：整站文案与视觉像 figma.com / x.ai 那样克制。'],
  'write-swift': ['Swift 写法', '现代 Swift：值类型建模、Swift 6 并发安全、协议与泛型。'],
  'pick-ui-library': ['选前端库', '按任务从精选清单里挑对的前端库（数字输入、验证码框、图表…）。'],
  quietshrink: ['静音压缩录屏', '用 Apple 芯片的硬件 HEVC 压 macOS 录屏，几乎不占 CPU。'],
  'ppt-design-skill': ['PPT 设计', '按 brief→PNG 的流程设计、生成、修订可编辑的 PPT。'],
  'mail-tm': ['临时邮箱', '用 mail.tm 收验证码、抓验证链接、批量建一次性邮箱。'],
  'moss-image-prompt-enhancer': ['MOSS 提示词扩写', '把一句出图需求扩成 MOSS-Image 的详细描述或空间布局。'],
  caveman: ['极简腔', '穴居人式表达：先给答案、去掉废话，技术事实一个不丢。'],
  'caveman-commit': ['极简提交信息', '把提交信息压成只剩意图的 Conventional Commits 一行。'],
  'caveman-compress': ['压缩记忆文件', '把 CLAUDE.md、待办这类文件压成极简格式省 token，留可读备份。'],
  'caveman-explore': ['极简巡仓库', '只读的仓库探索：冷启动熟悉代码、跨文件定位符号。'],
  'caveman-help': ['极简腔速查', 'caveman 系列三个 Skill 的命令速查卡。'],
  'caveman-learn': ['成本体检', '读 Caveman 的 token 报告，逐条改掉最贵的上下文消耗。'],
  'caveman-review': ['极简评审', '压缩式代码评审：一条问题一行 —— 位置、问题、改法。'],
  'caveman-stats': ['用量统计', '看本会话的输出量与缓存命中 token 用量。'],
  megacave: ['文言极简', '用文言文写极简回复：字少，术语照抄原样。'],
  ultracave: ['极限压缩', '压到极限的表达：碎片、能一个词就不写两句。'],
  pua: ['再使点劲', '被吐槽、反复失败、质量不过关时的推进式自查：换方法、拿证据。'],
  'aliysis-register': ['Alysis 批量注册', '批量注册 Alysis Code 账号并把 API key 导入 magpie 插件。'],
  'alysis-register': ['Alysis 批量注册', '批量注册 Alysis Code 账号并把 API key 导入 magpie 插件。'],
  'comfyui-skill-openclaw': ['ComfyUI 工作流', '用 comfyui-skill 命令行跑已登记的 ComfyUI 工作流，并接本地 Comfy MCP。'],
  'h3-prompt-writing': ['H3 视频提示词', '写 MiniMax H3 的 T2VA / I2VA / FL2VA 视频提示词与声音描述。'],
  'h3-image-prompt-writing': ['H3 图片提示词', '为 MiniMax-H3-Image 写文生图与改图提示词，可选走 API 出图。'],
  hyperframes: ['HyperFrames 剪辑', '从剧集剪辑单生成本地 HTML 工程并渲染 MP4。'],
  'video-recap': ['视频解说', '用极简 CLI 做 30–240 秒解说短片或长片解说：切、念、字幕一体。'],
  'video-reference': ['参考片拆解', '拆一部成品参考片：镜头节奏、响度密度、抽帧，提炼可复用的剪辑规律。'],

  // ── 通用：游戏 ────────────────────────────────────────
  'game-build': ['做游戏', '把已定的游戏设计落地成可运行的完整游戏，并跑通验收。'],
  'game-design': ['游戏设计', '选玩法概念、定世界规则与关卡、写视觉与声音方向。'],
  'game-qa': ['游戏盲测', '以第一次上手的玩家身份盲玩并验收一个游戏，写完整跑通记录。'],
  'novel-game-analyze': ['小说改编分析', '拆小说为游戏改编素材：主线、冲突场、人物关系、世界规则与改编边界。'],
  'novel-to-game': ['小说改游戏', '把一本小说做成可玩游戏的完整流水线：分析 → 概念 → 构建 → 盲测。'],

  // ── 通用：写作 / 叙事工程 ───────────────────────────────
  'plot-structure': ['情节结构', '搭故事结构：情节弧、情节点、时间线与因果链。'],
  'scene-craft': ['场景写法', '规划一场戏：场景结构、续场、对白潜台词与转折。'],
  'theme-craft': ['主题立意', '提炼主题、控制性思想与作品的道德论证。'],
  'voice-style': ['文风规范', '写一份文风表：人称、句长、用词与禁忌，保证全书一致。'],
  worldbuilding: ['世界观', '建地点、魔法/政治/经济体系，并管住它们的内部一致。'],
  'premise-workshop': ['前提工作坊', '从一句「如果…会怎样」打磨出故事前提与核心冲突。'],
  'series-continuity': ['系列连续性', '续写、前传、第二部时守住设定、时间线与人物状态。'],
  'visual-novel': ['视觉小说', '用 Ren\'Py 等引擎做视觉小说：分支、结局、存档、回想。'],
  'viral-copy-structure': ['爆款文案', '写爆款文案/短视频脚本的结构化指令：标题法、PREP/FIRE 结构、SEO 分层。'],

  // ── 小说侧 ───────────────────────────────────────────
  story: ['网文工具箱', '网络小说工具主入口：按需求路由到对应 Skill，可启动本地工作台。'],
  'story-cover': ['封面', '按书名、作者、题材构建封面提示词，要图就顺手出图。'],
  'story-deslop': ['去 AI 味', '从表达、叙事、因果三层诊断并修掉文本里的 AI 味，保留作者文风。'],
  expand: ['正文扩写', '中文网文正文扩写：把大纲/章纲写成可发布正文，控字数、节奏、爽点与章尾钩子。'],
  'story-import': ['导入小说', '把已写好的小说反向解析成标准项目结构，接上后续写作流程。'],
  'story-long-analyze': ['长篇拆文', '拆长篇网文：黄金三章体检、逐章摘要、因果与节奏分析，可断点续跑。'],
  'story-long-scan': ['长篇扫榜', '扫起点、番茄、晋江、七猫的榜与新书，提炼题材趋势。'],
  'story-long-write': ['长篇写作', '长篇网文规划与写作：设定、卷纲、细纲、日更续写。'],
  'story-publish': ['发布资料', '按平台整理书名、笔名、分类、标签与简介，备好建书表单。'],
  'story-review': ['多视角审查', '多视角对抗式审查稿件，缺 agent 时自动降级为单人评审。'],
  'story-setup': ['写作环境', '部署并检查网文写作工具集的基础设施与适配。'],
  'story-short-analyze': ['短篇拆文', '拆商业短篇：故事核、五段节奏、付费卡点、清算收尾与竖屏网感。'],
  'story-short-generator': ['故事短片生成', '一句创意 → 简报 → 大纲 → 角色卡 → 声线 → 镜头表 → 逐镜出片 → 成片。'],
  'story-short-scan': ['短篇扫榜', '扫短故事平台的热门数据，捕捉风口题材。'],
  'story-short-write': ['短篇写作', '商业短篇写作：选题导语到成稿清算，强情绪、快节奏、高密爽点。'],
  'tomato-novelist': ['番茄小说', '番茄平台特调的分章创作：情绪标签、黄金开篇、分章大纲、逐章正文。'],
  'brainstorm': ['脑暴创意', '围绕一个具体创作问题给至少 5 个互不重复的方向，每个都带可行性判断。'],
  'character-analysis': ['角色分析', '从一个角色卡推演性格、动机、弧光、关系与冲突点，并判断好不好用。'],
  'continuity-check': ['连续性检查', '逐章核对时间线、地理、角色状态、设定与伏笔，出分级问题表。只查不改。'],
  'review-chapter': ['章节审阅', '五维检查一章：逻辑、角色、节奏、伏笔、文笔，每维打分 + 改法。只诊断。'],
  'long-form-continuity': ['长篇连续性', '守住已确认的事实、因果、角色状态与伏笔，保证每场戏都有主动选择与代价。'],
  'writing-coach': ['写作教练', '针对具体写作问题讲技法，并用你这本书的原文做前后对比示例。'],
  'grill-first': ['开工先问', '需求太粗、花费太大、一句话有多种解法时，先把该问的问清楚再动手。'],
  'devflow': ['开发流水线', '改代码的统一流水线：需求确认 → 计划 → 分支 → 子代理 → TDD → 验收。'],

  // ── 短剧侧 ───────────────────────────────────────────
  'short-drama': ['短剧总控', '立短剧/漫剧项目：全局配置、形态选型、视觉定调、路由、创作台与打包。'],
  'short-drama-assets': ['短剧视觉设定', '拆并维护人物、造型、场景、道具与声线设定，写进《视觉设定.md》。'],
  'short-drama-breakdown': ['对标拆解', '拆一部对标成片：集长、镜长、对白密度、留钩节奏，也能反推成剧本。'],
  'short-drama-develop': ['短剧开发', '把点子、梗概或原著材料整理成改编方案、简报、导演阐述与分集大纲。'],
  'short-drama-edit': ['短剧剪辑', '把镜头与配音剪成成片：剪辑单、字幕、响度、渲染验收。'],
  'short-drama-image-prompts': ['短剧图片提示词', '为角色/场景/道具设定图、定调测试图、首尾帧写可直接复制的图片提示词。'],
  'short-drama-novel-analyze': ['原著拆解', '拆长篇小说：章节索引、改编价值、情节提取、爽点与分集候选。'],
  'short-drama-produce': ['短剧量产', '按批调用已配置接口出图、出视频、配音、配乐，并记录产物与花费。'],
  'short-drama-review': ['短剧审查', '独立审查全链路产物，负责跨场连戏核查与出片问题归因，只出问题单。'],
  'short-drama-series-production': ['整部量产', '微短剧整部量产总控：系列圣经 + 分集剧本 + 单集制作包 + 委派生产。'],
  'short-drama-series-writer': ['系列剧本', '50–100 集短剧的剧本创作：选题、受众、关系、爽点、卡点、分集与单集。'],
  'short-drama-storyboard': ['短剧分镜', '把剧本拆成切镜有据的分镜，带首尾帧提示词与场面调度。'],
  'short-drama-video-prompts': ['短剧视频提示词', '把分镜和首帧写成可直接复制的视频提示词：表演、运镜、口型、时长。'],
  'short-drama-write': ['短剧写稿', '写、改、格式化可拍摄的单集剧本，保留作者原文与口吻。'],
  'novel-outline': ['短剧大纲', '把小说改编成短剧大纲五件套：改编说明、人物表、爽点表、分集梗概、资产清单。'],
  'novel-script': ['短剧剧本', '把分集梗概落成结构化的场次 + 节拍流，台词带说话人与语气。'],
  'novel-storyboard': ['短剧分镜表', '三层结构：段 → 分镜 → 分镜图，每段自带一条视频提示词。'],
  'novel-art': ['短剧美术设定', '出场景与叙事道具的美术设定集：意图、一致性锚点、空景提示词。'],
  'novel-characters': ['短剧角色设定', '拆角色表、人物画像、形象提示词与音色提示词，可出评审报告。'],
  'novel-staging': ['短剧站位', '给每一场排开场站位：谁在哪件东西哪一侧、坐还是站、面朝哪。'],
  manju: ['漫剧制片厂', '一句想法 → 3 分钟漫剧：剧本、镜头表、角色场景卡、逐镜出图出片、配音、成片。'],
  'manju-character-look-prompt': ['角色外貌提示词', '把人物拆成脸、体型、发型服装三段写成角色描述与立绘提示词。'],
  'manju-shot-video-prompt': ['分镜视频提示词', '写分镜画面描述与喂给可灵/即梦/Seedance 的视频提示词，含运镜与动作。'],
  'code-animation-prompts': ['代码动画风格', '341 种代码动画风格提示词，用来选型、做片头转场花字或整片动效。'],
  'comfyflash': ['ComfyFlash 引擎', '本机 ComfyFlash 出图出片引擎（当前缺权重，未就绪）的能力登记。'],
  'methods-index': ['方法论索引', '外部创作方法论索引：改编、分镜、画风、提示词、量产、光线。'],
  'brand-promo-video-generator': ['品牌宣传片', '品牌素材 → 事实表 → 镜头表 → 逐镜出片 → 成片的完整宣传片流水线。'],
  'video-generate': ['单镜出片', '按提示词 + 参考图/首帧生成一段单镜头视频（r2v / i2v）。'],
  'video-studio': ['素材成片', '把一个素材目录做成成片：选段、转场、文字、配乐、调色、封面。'],

  // ── 出图 / 视频通道 ─────────────────────────────────────
  'anyaudio-clipbay': ['音频工程', '把音乐、旁白、音效落成可调整的多轨工程，一条一条改而不是一锅端。'],
  'anyaudio-scoring': ['配乐混音', '按乐谱渲染 SoundFont 音乐、编排与平衡、音效层级。'],
  'comfyflash-': ['ComfyFlash 引擎', '本机 ComfyFlash 出图出片引擎的能力登记。'],
  'character-refs': ['角色参考图', '给任何故事角色出参考图：一句话描述 → 正面全身锚点 → 其余视图。'],
  'doubao-canvas': ['豆包画布', '用豆包桌面版画布出图/出视频，账号池自动换号，支持本地立绘锁人物。'],
  'doubao-captcha': ['豆包验证码', '识别并自动通过豆包的「语义分类拖拽」人机验证。'],
  'dreamina-free-credits': ['即梦账号', '国际版即梦 Dreamina 的账号工具与结案记录（免费积分路线已验证不可用）。'],
  'image-edit-retouch-prompt': ['修图指令', '用「保留 + 修改 + 避免」三段式写 P 图/换背景/写真指令，不破坏人物身份。'],
  'jimeng-prompt-library': ['即梦提示词库', '即梦出图出视频的完整打法 + 941 条实拍提示词库。'],
  'kling-accounts': ['可灵账号', '可灵 Kling 多账号出图/出视频：网页通道与官方 CLI 通道。'],
  'musescore-display_name--MuseScore-version--1.0.0': ['MuseScore 命令行', '乐谱命令行：移调、导出 PDF/音频/MIDI、拆声部、管乐器。'],

  // ── 小说侧：写正文时的「审」与「校」（2026-12-02 从社区装进来的） ───────
  'novel-consistency-guards': ['连贯性硬约束', '跨章四表（道具链/时间锚/术语/关键数字）+ 可机械扫描的硬指标（破折号、引号、禁用词），把「前后对不上」变成能跑的检查。'],
  'novel-chapter-sop': ['单章作战流程', '场景级八步流程：目标、冲突、转折、钩子……一章按步骤走，不靠灵感。'],
  'novel-finalization': ['定稿终审', '多轮独立审稿 + P0/P1/P2 分级 + 最小改动，专治「改一处崩一片」。'],
  'aidetect': ['AI 味检测', '十二项指标给正文打 0–10 的 AI 味分，并指出扣分在哪一段。'],
  'human': ['人味修补', '治深层 AI 味：不理性、情绪不完整、不闭环——让文字像人写的而不是像模型写的。'],
  'sepia': ['脱 AI 味·叙事结构', '从叙事结构上修 AI 腔（基于 StoryScope，arXiv:2604.03136）：写 / 审 / 改 / 重写四种操作，虚构与专业文本通用。'],
  'novel-writing': ['小说写作工艺', '写小说的全流程工艺：规划、起草、修订、审稿，管住人物认知边界、场景因果、对白与文风保真。'],
  'goldfinger': ['金手指设计', '十种流派 + 四要素 + 防烂尾，给男频文一个立得住的爽点来源。'],
  'shuangdian': ['爽点节奏', '三段式爽感、打脸四拍、升级节奏，一章里该在哪儿给读者那口气。'],
  'hook': ['钩子设计', '开篇钩、章尾钩、付费节点钩的分型与写法。'],
}

/** cli-anything-<软件> → [显示名, 一句话能力] */
const CLI = {
  '': ['CLI 生成器', '给 GUI 软件或源码仓库生成一份 agent 可用的命令行 harness。'],
  generator: ['CLI 生成器', '生成、改进、测试、校验 GUI 软件的命令行 harness。'],
  '3mf': ['3MF 网格', '3MF 网格编辑：识别并改圆柱孔、修网格、比对打印件。'],
  threemf: ['3MF 网格', '3MF 网格编辑：识别并改圆柱孔、修网格、比对打印件。'],
  adguardhome: ['AdGuard Home', 'DNS 管理与广告拦截：过滤规则、重写、客户端、查询日志。'],
  anygen: ['Anygen', '生成幻灯片、文档与网页（AnyGen OpenAPI）。'],
  audacity: ['Audacity', '音频编辑：项目、轨道、效果与导出。'],
  blender: ['Blender', '3D 场景编辑：物体、网格、材质、渲染与导出。'],
  browser: ['浏览器自动化', '用 DOMShell 把浏览器可访问性树映射成虚拟文件系统来操作网页。'],
  calibre: ['Calibre', '电子书库管理与格式转换：元数据、书库、导出。'],
  ccswitch: ['CC Switch', '从命令行管理各家 AI 编码工具的配置。'],
  chromadb: ['ChromaDB', '向量库管理：集合、文档与语义检索。'],
  cloudanalyzer: ['CloudAnalyzer', '点云与感知结果的质量评测：配准、轨迹、地面分割。'],
  cloudcompare: ['CloudCompare', '点云与网格处理：抽稀、滤波、配准、距离计算、导出。'],
  comfyui: ['ComfyUI', '工作流队列管理：提交、下载结果、监控队列。'],
  'dify-workflow': ['Dify 工作流', '创建、检查、校验、编辑并导出 Dify 工作流 DSL。'],
  drawio: ['draw.io', '命令行画与改架构图、流程图，并导出。'],
  'eez-studio': ['EEZ Studio', '编辑 .eez-project、LVGL 界面与 SCPI 命令。'],
  'eth2-quickstart': ['以太坊节点部署', '自动部署加固的以太坊节点：执行层、共识层、验证者与健康检查。'],
  exa: ['Exa 搜索', 'agent 原生的网页搜索与正文抓取。'],
  'firefly-iii': ['Firefly III', '个人财务记账：账户、交易、预算。'],
  freecad: ['FreeCAD', '参数化 CAD：草图、零件、装配、出图与导出（258 个命令）。'],
  gimp: ['GIMP', '图像编辑：图层、滤镜、批处理与导出。'],
  godot: ['Godot', 'Godot 项目、场景与脚本管理，含导出。'],
  hermes: ['Hermes 适配', '让 Hermes Agent 生成、改进、测试命令行 harness。'],
  inkscape: ['Inkscape', '矢量图编辑：对象、路径、导出。'],
  intelwatch: ['情报雷达', '竞争情报、并购尽调与 OSINT 的终端工具。'],
  iterm2: ['iTerm2', '控制 iTerm2：发文本、读输出、窗口与分屏、tmux 集成。'],
  'iterm2-ctl': ['iTerm2', '控制 iTerm2：发文本、读输出、窗口与分屏、tmux 集成。'],
  joplin: ['Joplin', '笔记管理：笔记本、笔记与检索。'],
  jumpserver: ['JumpServer', '堡垒机管理：资产、用户、权限、会话与审计。'],
  kdenlive: ['Kdenlive', '视频剪辑工程编辑与导出。'],
  krita: ['Krita', '数字绘画：工程、图层、滤镜与导出。'],
  libreoffice: ['LibreOffice', '文档编辑：生成与转换 ODF 文档。'],
  live2d: ['Live2D', '检查、校验、编辑、批量管理与部署 Cubism 模型。'],
  lldb: ['LLDB 调试', '有状态的 LLDB 调试：断点、栈、变量。'],
  macrocli: ['GUI 宏', '定义、查看并执行参数化的 GUI 宏。'],
  mailchimp: ['Mailchimp', '邮件营销 API：名单、活动、报表、模板（303 个命令）。'],
  mermaid: ['Mermaid 图', '用工程文件创建、编辑并渲染 Mermaid 图。'],
  minimax: ['MiniMax', 'MiniMax 的对话与语音合成 API。'],
  mubu: ['幕布', '幕布大纲与文档的实时桥接。'],
  n8n: ['n8n', '自动化工作流：工作流、执行记录、凭据与变量。'],
  notebooklm: ['NotebookLM', '列笔记本、管来源、提问、生成并下载产物。'],
  novita: ['Novita AI', 'OpenAI 兼容的模型调用（DeepSeek、GLM 等）。'],
  'nsight-graphics': ['Nsight Graphics', '图形抓帧、GPU Trace 摘要与回放分析。'],
  nslogger: ['NSLogger', '解析、过滤、导出并监控 NSLogger 日志。'],
  'obs-studio': ['OBS Studio', '编辑 OBS 场景集合与源。'],
  obs_studio: ['OBS Studio', '编辑 OBS 场景集合与源。'],
  obsidian: ['Obsidian', '笔记库管理：写笔记、搜索、执行命令。'],
  ollama: ['Ollama', '本地大模型：拉取、生成、对话与向量化。'],
  openrefine: ['OpenRefine', '脏数据清洗：导入、操作历史、检查、导出、撤销。'],
  openscreen: ['Openscreen', '屏幕录制剪辑：缩放、变速、裁剪、注释与导出。'],
  pm2: ['PM2', 'Node 进程管理：列出、启停、日志。'],
  qgis: ['QGIS', '工程、图层、要素、版面与导出。'],
  quietshrink: ['静音压缩录屏', '用 Apple 硬件 HEVC 压录屏，几乎不占 CPU。'],
  rekordbox: ['Rekordbox', 'DJ 曲库检查、歌单管理与现场混音（只读 DB + MIDI）。'],
  renderdoc: ['RenderDoc', '图形抓帧分析。'],
  rms: ['Teltonika RMS', '设备管理与监控。'],
  safari: ['Safari 自动化', '在 macOS 上控制真实 Safari，保留登录态。'],
  sbox: ['s&box', 's&box 引擎：项目、场景/预制体、材质、代码生成、校验。'],
  seaclip: ['SeaClip-Lite', '项目管理板：issue、流水线、agent、排期与动态。'],
  shotcut: ['Shotcut', '基于 MLT XML 的视频剪辑工程编辑。'],
  siyuan: ['思源笔记', '笔记本、文档、块与检索。'],
  'slay-the-spire-ii': ['杀戮尖塔2', '通过本地桥接 mod 读取游戏状态并执行操作。'],
  sts2: ['杀戮尖塔2', '通过本地桥接 mod 读取游戏状态并执行操作。'],
  tigris: ['Tigris 对象存储', '桶、对象、预签名 URL、快照与访问密钥。'],
  'unimol-tools': ['Uni-Mol', '分子性质预测的训练与推理工作流。'],
  unrealinsights: ['UE Insights', '抓取 UE trace、检查 Trace Store、导出时序与计数器摘要。'],
  videocaptioner: ['视频字幕', '转写语音、整理/翻译字幕并烧进视频。'],
  wavetone: ['WaveTone', '用 JSON 清单驱动 WaveTone 2.61 的真实工作流。'],
  'web-yu-pri': ['日本邮政', '驱动真实浏览器完成登录、查询、截图与内容表单填写。'],
  wiremock: ['WireMock', 'HTTP mock 服务的管理。'],
  zoom: ['Zoom', '会议、参会人与录制管理。'],
  zotero: ['Zotero', '文献库管理：条目、分类、附件。'],
}

/** cli-hub 系列：能力矩阵 / 目录 */
const HUB = {
  'matrix-3d-cad': ['3D/CAD 工具选型', '按能力（网格、参数化、摄影测量、打印）列出可组合的 3D 工具矩阵。'],
  'matrix-game-development': ['游戏开发工具选型', '引擎、2D/3D 资产、AI 资产、agent 试玩、打包、上架与遥测。'],
  'matrix-image-design': ['图像设计工具选型', '出图、位图/矢量、UI 稿、图表、放大、图库与发布。'],
  'matrix-knowledge-research': ['研究工具选型', '调研、笔记、文档写作与发布的可组合工具矩阵。'],
  'matrix-video-creation': ['视频制作工具选型', '分镜、音频、素材、抓取、生成、分析、字幕、剪辑、审核与打包。'],
  'meta-skill': ['CLI 目录', '查有哪些 agent 原生的命令行工具可用，并安装。'],
}

/** 把尾部重复安装的 -2 / -3 去掉，下划线归一到连字符 */
function norm(dir) {
  return String(dir || '')
    .replace(/-\d+$/, '')
    .replace(/_/g, '-')
}

/**
 * @param {string} dir  技能目录名
 * @param {string} description 原文简介
 * @returns {{name: string, description: string}|null}
 */
export function zhOf(dir, description = '') {
  const key = norm(dir)
  const hit = ZH[dir] || ZH[key]
  if (hit) return { name: hit[0], description: hit[1] || description }

  let m = key.match(/^cli-anything(?:-(.+))?$/)
  if (m) {
    const soft = CLI[m[1] || ''] || CLI[m[1]?.toLowerCase() || '']
    const label = soft ? soft[0] : m[1] || '通用'
    const what = soft ? soft[1] : '把 GUI 软件包成命令行调用'
    return {
      name: `${label}${/命令行|适配|生成器|库|自动化|搜索|调试|图$/.test(label) ? '' : '命令行'}`,
      description: `${what}（CLI-Anything 生成，具体命令见 SKILL.md）`,
    }
  }
  m = key.match(/^cli-hub-(.+)$/)
  if (m) {
    const hub = HUB[m[1]]
    if (hub) return { name: hub[0], description: hub[1] }
  }
  return null
}

export const ZH_TABLE = ZH
export const CLI_TABLE = CLI