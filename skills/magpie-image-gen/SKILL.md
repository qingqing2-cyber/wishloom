---
name: magpie-image-gen
version: "1.0.0"
display_name: Magpie 生图（GPT Image 2.6 Flare）
display_name_en: Magpie Image Gen
description: Generate images through the local magpie gateway (http://127.0.0.1:3425) using gptfree-pool/gpt-image-2.6-flare (GPT Image 2.6 Flare, GPT号池) or any other image-output model magpie exposes. Use this skill whenever the user asks to generate/draw/create an image with magpie, GPT Image 2.6 Flare, GPT号池, GPT Image, 或在本软件里「生图 / 出图 / 画图」且想走本机 magpie 网关、免外部 API key。
description_zh: 通过本机 magpie 网关（127.0.0.1:3425）调用 GPT号池 的 GPT Image 2.6 Flare 等图像模型出图，无需密钥、不走插件页面。
category: 图像生成
---

# Magpie 生图（GPT Image 2.6 Flare）

直接打本机 magpie 网关出图，不碰 magpie 插件 UI、不需要 API key。

## 最短路径

本副本已装进许愿台短剧模式专用 Skill 目录：`<软件目录>/skills/magpie-image-gen`（本机为 `E:\AI短剧\许愿台开发版\skills\magpie-image-gen`）。`run_command` 默认工作目录是项目目录，所以脚本要用软件目录下的绝对路径（软件挪过位置就换掉前半段）：

```bash
python "E:\AI短剧\许愿台开发版\skills\magpie-image-gen\scripts\magpie_image.py" \
  --prompt "..." -o out.png --resize 1024x1024
```

默认模型 `gptfree-pool/gpt-image-2.6-flare`（magpie 里显示的「GPT Image 2.6 Flare · GPT号池」），默认请求 1024x1024、约 50–75 秒返回一张。

## 脚本用法

`scripts/magpie_image.py` 参数：

| 参数 | 说明 |
|---|---|
| `--prompt` / `--prompt-file` | 提示词；长提示词或中文多行写文件更稳 |
| `-o` / `--out` | 输出 PNG 路径（`--n > 1` 时自动加 `_1` `_2` 后缀） |
| `--model` | 默认 `gptfree-pool/gpt-image-2.6-flare`；可换任意 magpie 图像模型 |
| `--size` | 请求尺寸，默认 `1024x1024`（**原样透传，上游不一定遵守，实测固定返回 1254x1254**） |
| `--resize` | 本地后处理缩放到 `宽x高`（如 `1024x1024`），Lanczos，依赖 Pillow |
| `--n` | 生成张数，默认 1 |
| `--timeout` | 单次请求超时秒数，默认 330 |
| `--base` | 网关地址，默认 `MAGPIE_BASE_URL` 环境变量或自动探测（先试 `http://127.0.0.1:3425`，再扫 `magpie.exe` 进程的监听端口） |
| `--list-models [关键词]` | 列出 magpie 当前暴露的图像模型（可按关键词过滤）后退出，不出图 |
| `--raw-out` | 把网关原始 JSON 响应落盘，排查用 |

## 发现模型 / 换模型

- 列出全部可出图模型：`python .../magpie_image.py --list-models`
- 当前（2026-12-27）网关里 `owned_by=gptfree-pool` 的模型只有 3 个：`gptfree-pool/gpt-image-2.6-flare`、`gptfree-pool/gpt-6`、`gptfree-pool/gpt-6-luna`。插件页面上列出的 GPT Image 2 / 2.6 / 2.6 Sunburst 在网关 `/v1/models` 里**不可见**，`gpt-image-2.6-flare` 是唯一可用的 GPT号池 图像模型。
- 其它可出图模型（备选，非 GPT号池）：`qiniu/openai/gpt-image-2`、`qiniu/google/gemini-3.1-flash-image`、`qiniu/google/gemini-3-pro-image`、`qiniu/byteplus/dola-seedream-5.5`。用户点名 GPT号池 / Flare 时不要替换。

## 写提示词

- 用自然语言分段写清：画面比例与用途 → 主体（发色/发型/服饰）→ 表情动作（矛盾情绪要写出「表层 vs 里层」）→ 背景 → 光线 → 画风 → 输出尺寸。中文直接写即可，模型理解没问题。
- 头像类加一句「1:1 正方形构图，半身胸像居中，适合裁成圆形头像」「无文字无水印无边框」。
- 用户审美基准（长期适用）：日系通透插画感、冷背景 + 暖色轮廓光、明暗层次分明，**不接受泛白过曝/奶油色**；不要 3D 写实、真人照片感。详见 `references/prompt-recipes.md`。
- 情绪复杂的角色一次出 2 张不同侧重的 A/B 让用户挑（如 v1 含蓄 vs v2 直给），比反复磨一张快。

## 常见坑

- **尺寸不生效**：`size=1024x1024` 只影响请求，返回图固定 1254x1254；需要 1024 就用 `--resize 1024x1024`。
- **不需要密钥**：本地网关不校验，`Authorization: Bearer magpie-local` 任意占位即可。
- **必须等**：单张 50–75 秒，同步阻塞返回；前台跑时把 timeout 设到 330s 以上，或放后台任务。
- **别去打插件端口**：`127.0.0.1:37986` 是 GPT号池 插件宿主端口，重启插件后可能拒连；出图走的是主程序 `magpie.exe` 的网关端口（本次为 3425）。端口丢了用 `--list-models` 让脚本自动探测，或 `netstat -ano | findstr LISTENING` 配合 `tasklist | findstr magpie` 查 PID。
- 网关不可达时：确认 `magpie.exe` 在跑（`tasklist | findstr magpie`）；它在 `E:\XIQUE\magpie\magpie.exe`。不要为了出图去杀或重启 magpie。
- 网关被后台任务占用时，根路径 `/` 探测可能慢几秒甚至超时，脚本已按 6s→10s 重试，别误判成网关挂了。
- 实测脚本端到端（2026-12-27 22:16）：一条简单提示 27.4s 返回，`--resize 1024x1024` 正常输出 1024×1024 PNG。
- `--list-models` 过滤规则：以 `modalities.output` 含 `image` 为准；不要按名字含 `image` 过滤（会把能读图的文本模型算进来）。

## 参考

- `references/magpie-api.md`：网关接口细节、请求/响应结构、chat 回退方式、本次实测数据。
- `references/prompt-recipes.md`：头像提示词模板、本次两版白发少女提示词全文、审美红线。
