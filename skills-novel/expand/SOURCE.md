# 来源与本地适配

- 上游仓库：https://github.com/tance-mang/chinese-webnovel-skills
- 固定提交：`7e797ec9d4fcdd240db1039da8bea77beb86b5df`
- 原始技能路径：`skills/expand/SKILL.md`
- 原始技能 Git blob：`47263fa84ff7870ef9d84ec428d5c0a830dd47da`
- 上游许可证：MIT，Copyright (c) 2026 tance-mang；完整许可见同目录 `LICENSE`。
- 安装位置：许愿台 `skills-novel/expand/`，小说专用。

本地适配仅涉及资料路径和许愿台调用约定：

1. 保留上游扩写方法，追加“许愿台小说模式适配”，明确已有作品的人称、文风、平台和目标字数优先。
2. 说明软件的非空白 Unicode 字符计数、短稿定点扩展和完整章节覆盖提交方式。
3. 将上游 `project-memory.md` 指向本包的 `references/project-memory.md`。
4. 将上游根 `references/` 中本技能直接和递归引用的 23 份资料随包保存。
5. 修正 `references/dialogue-library.md` 中的 `references/xiushi-ci.md` 为同目录 `xiushi-ci.md`。
6. 将上游伴随技能名与许愿台已有能力衔接；小说对白直接使用随附资料，不映射成游戏分支对话技能。

本包不附带可执行脚本，不安装模型或其他软件依赖。正文扩写由软件中当前选定的模型执行。
