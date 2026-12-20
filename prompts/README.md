# 提示词外置（改这里不用重启软件）

> **先读这段**：文本 AI 不会自己读硬盘。`core/llm.js` 的 `chat()` 只发拼好的
> `system` + `user` 两段纯文本。所谓「外置」= 软件在调模型之前，把本目录的
> `.md` 读进来拼进这两段文字。所以改这里**立刻生效**（按文件修改时间自动重新读），
> 但**不会让画质凭空变好** —— 内容一样，结果就一样。

## 现在的状态（2026-11-10 起）

> 2026-12 补充：设置页「提示词模板」里的 21 个可编辑 key（`core/prompt-templates.js` 的
> `EDITABLE_KEYS`）走 JSON 三段式覆盖（`<userData>/prompts/<key>.<lang>.json`，含
> systemRole / content / taskGuidance），由 `core/prompt-loader.js` 的 `resolveTemplate` /
> `writeTemplateText` 读取和写入；`novel-agent` 的内置正文仍以本目录 `novel-agent.md` 为准。
> 本 README 下面写的是老 `.md` 外置层（`overlay()`），对非可编辑 key（短剧分镜/音色等）仍适用。

**18 条提示词的 USER 段已经全部搬到这里**，一条一个 `.md`，全部是「完全覆盖模式」。
也就是说：改提示词现在**只改这份目录里的 `.md`**，改完保存、下次调用就生效，不用重启。

`SYSTEM` 段（人设底座：编剧 / 分镜师、小说编辑）**仍留在 `core/prompt.js` 里**
（`SYSTEM_BASE` / `SYSTEM_TEXT`）—— 这两个是 18 条共用的，搬出来会变成 18 份副本，
改一处要改 18 处。`.md` 里不写 `===== SYSTEM =====`，就等于「system 沿用内置」。

| 文件 | 对应哪一步 |
|---|---|
| `promptShotPlan.md` | 判断一章切多少镜 |
| `promptShotScript.md` | **拆分镜**（画面 / 台词 / 视频提示词，最常改） |
| `promptRewriteShot.md` | 单镜重写 |
| `promptVisualEn.md` | 中文画面 → 英文 tag |
| `promptNovelSummary.md` | 小说分段摘要 |
| `promptReviseSummary.md` | 按意见改梗概 |
| `promptMergeSummary.md` | 合并分段摘要 |
| `promptChapterDigest.md` | 长章分段概括 |
| `promptMergeChapterDigest.md` | 合并全章脉络 |
| `promptExtractCharacters.md` | 从原文抽角色 |
| `promptClusterCharacterForms.md` | 角色形态聚类 |
| `promptSplitFormIdentity.md` | 拆脸 / 骨架 / 造型三段 |
| `promptVoiceProfile.md` | 角色音色 |
| `promptCharacterProfile.md` | 重写角色外形 |
| `promptCharacterShowcase.md` | 角色展示图（写真） |
| `promptChapterCards.md` | 拆章节卡 |
| `promptLineEmotions.md` | 台词语气 |
| `promptChat.md` | 自由对话 |

用 `node scripts/export-prompts.mjs` 打印清单（带 `*` 的才是当前生效的外置文件）。

## 文件长什么样

```
<!-- 一行说明，HTML 注释会被忽略 -->
===== USER =====
正文……{{变量}} 是软件在调用前塞进来的动态数据。
```

- 改文字：直接改正文，**不要动 `{{...}}`**。
- 想让某段失效：删掉那一段文字即可；删掉整个文件 = 这一条完全恢复内置。
- `===== USER =====` 这行必须留着 —— 有它才是「覆盖模式」。
  删了它，整份正文会变成「追加要求」拼在内置后面（旧写法），结果通常不是你想要的。

## 变量表（`{{名字}}` 会被替换成什么）

| 文件 | 可用变量 |
|---|---|
| `promptShotPlan` | `chapter` `styleCtx` `chapterText` |
| `promptShotScript` | `chapter` `chapterText` `carryBlock` `rosterBlock` `styleCtx` `aspectRatio` `extraLine` `planLine` |
| `promptRewriteShot` | `shotJson` `styleCtx` `note` |
| `promptVisualEn` | `styleCtx` `aspectRatioText` `visualZhText` |
| `promptChat` | `ctx` `historyText` `userText` |
| `promptNovelSummary` | `part` `want` `text` |
| `promptReviseSummary` | `title` `prev` `extra` |
| `promptMergeSummary` | `title` `partsText` |
| `promptChapterDigest` | `name` `index` `total` `text` |
| `promptExtractCharacters` | `index` `total` `styleCtx` `text` |
| `promptClusterCharacterForms` | `extraBlock` `styleCtx` `charCount` `charactersText` |
| `promptSplitFormIdentity` | `styleCtx` `lockedBlock` `name` `formLabel` `appearance` `lookEn` `outfitLine` `propsLine` |
| `promptMergeChapterDigest` | `name` `partsText` |
| `promptVoiceProfile` | `roster` `styleId` `menuBlock` `menuHint` |
| `promptCharacterProfile` | `noteBlock` `lockBlock` `name` `formLabel` `role` `look` `lookEn` `identityLine` `formDeltaLine` `styleCtx` `keepFaceRule` `ageLookRule` |
| `promptCharacterShowcase` | `noteBlock` `name` `formLabel` `role` `ageHint` `faceEn` `frameEn` `formDeltaEn` `styleCtx`（2026-11-12：模板正文已不再使用 faceEn/frameEn/formDeltaEn，变量仍传入以免老模板报错；`ageHint` 只给年龄+身份，不给五官） |
| `promptChapterCards` | `title` `count` `summary` `digest` |
| `promptLineEmotions` | `chapterLine` `srcLine` `rosterLine` `body` |

- 还有两个通用变量：`{{__user}}` = 内置完整 user（已把原文/角色表/画风渲染好），
  `{{__system}}` = 内置 system。拿不准怎么拼时，用它们兜底最稳。
- 支持 `{{名字|默认值}}` 兜底。
- **删掉某个变量 = 那段动态数据就没了**（不报错，静默丢）。改的时候只动文字、别动变量。

## 兜底 / 应急

- 文件删掉、为空、只有注释 → 完全用内置（no-op）。
- 占位符**名字写错** → 整条自动回退内置 + 控制台 `[manju prompt]` 警告 + 返回值挂 `overlayWarning`。
- `MANJU_PROMPT_OFF=1` → 无视本目录，全部走内置（调试 / A-B 对比用）。
- `MANJU_PROMPT_DIR=<绝对路径>` → 换整包目录，可按项目挂不同提示词包。
- 缓存按「文件修改时间 + 大小」失效，改完保存即可，不用重启主进程。

## 别踩的坑

- **别删变量**：`{{styleCtx}}` 没了 = 画风上下文没了；`{{chapterText}}` 没了 = 模型看不到原文。
- 软件硬约束别改坏：`visualEn` 必须英文 Danbooru tag、不许句子；
  字幕只能是台词原文、不许画面概括；`appearance` 只写长相不写服装。
- 改了 `core/*` 或 `main.js` 才需要重启软件；**只改本目录不用重启**。
- 校验：`node scripts/verify-prompt-overlay.mjs`（覆盖层机制）、
  `node scripts/verify-prompt-audio-video.mjs`（提示词硬约束）。
