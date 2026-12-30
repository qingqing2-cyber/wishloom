# magpie 本地网关图像接口（2026-12-27 实测）

## 网关定位

- magpie 主程序：`E:\XIQUE\magpie\magpie.exe`，监听本地 HTTP 网关，本次实测端口 `127.0.0.1:3425`（不是固定写死，重启后可能变；`scripts/magpie_image.py` 会先试 3425，再按 `magpie.exe` 进程 PID 扫 `netstat -ano -p TCP` 里的 LISTENING 端口）。
- `GET http://127.0.0.1:3425/` 返回能力清单：

```json
{"apis":["/v1/chat/completions","/v1/responses","/v1/messages", "...", "/v1/images/generations","/v1/images/edits","/v1/videos","/v1/magpie/native/{provider}/{path}", "/mcp/magpie/image" ...],
 "models":114,"name":"magpie","pid":31940,"serves":"app","version":"0.1.7712","window":true}
```

- 鉴权：本地网关不校验 key，`Authorization: Bearer <任意>` 或干脆不带都能通。

## 模型

`GET /v1/models` 返回 OpenAI 风格列表，图像模型看 `modalities.output == ["image"]`：

```json
{"id":"gptfree-pool/gpt-image-2.6-flare","display_name":"GPT Image 2.6 Flare",
 "magpie_label":"GPT Image 2.6 Flare · GPT号池","owned_by":"gptfree-pool",
 "modalities":{"input":["text","image"],"output":["image"]},
 "native_endpoints":["/v1/chat/completions"],
 "context_length":32000,"max_output_tokens":4096,"reasoning":false}
```

- `gptfree-pool`（magpie UI 里的「GPT号池」，插件宿主端口 `127.0.0.1:37986`）在 `/v1/models` 里只暴露 3 个模型：
  - `gptfree-pool/gpt-image-2.6-flare` — 唯一图像模型
  - `gptfree-pool/gpt-6` — 文本（`/v1/responses`）
  - `gptfree-pool/gpt-6-luna` — 文本（`/v1/responses`）
- 插件页截图里出现的 `GPT Image 2` / `GPT Image 2.6` / `GPT Image 2.6 Sunburst` 在网关 `/v1/models` 中查不到，调用时不要用这些名字。
- 2026-12-27 网关里所有 `output=image` 的模型：
  - `gptfree-pool/gpt-image-2.6-flare`（默认，GPT号池）
  - `qiniu/openai/gpt-image-2`
  - `qiniu/google/gemini-3.1-flash-image`
  - `qiniu/google/gemini-3-pro-image`
  - `qiniu/byteplus/dola-seedream-5.5`
- 备注：`native_endpoints` 写的是 `/v1/chat/completions`，但 magpie 网关的 `/v1/images/generations` 可以直接路由到它（实测 200 返回 `data[0].b64_json`）。

## 生成请求

```http
POST http://127.0.0.1:3425/v1/images/generations
Content-Type: application/json

{
  "model": "gptfree-pool/gpt-image-2.6-flare",
  "prompt": "……",
  "n": 1,
  "size": "1024x1024",
  "response_format": "b64_json"
}
```

响应（约 2.6–2.8 MB JSON，`b64_json` 是一张带 C2PA 元数据的 PNG）：

```json
{"created":1798379531,"data":[{"b64_json":"iVBORw0KGgoAAAANSUhEUgAABOYAAATm……"}]}
```

实测数据：

| 项目 | 结果 |
|---|---|
| 耗时 | 50.7s（v1）/ 73.5s（v2），单次同步返回 |
| 返回图片尺寸 | **1254×1254**（请求里的 `size=1024x1024` 没改变输出尺寸） |
| 格式 | PNG，约 2.0 MB（解码后） |
| 文生图 | 正常；`input: ["text","image"]` 说明也支持图生图，未实测 |

## 备选：/v1/chat/completions 回退

如果 `/v1/images/generations` 对某个模型报 4xx/5xx，可改发 chat 格式：

```json
{"model":"gptfree-pool/gpt-image-2.6-flare","stream":false,
 "messages":[{"role":"user","content":"……提示词……"}]}
```

图片可能出现在 `choices[0].message.content`（markdown 图片 / data URL）或 `choices[0].message.images[].image_url.url`。`scripts/magpie_image.py` 已内置该回退与解析。

## 排查

- 端口不在 3425：`tasklist /FO CSV /NH | findstr magpie` 找 `magpie.exe` 的 PID → `netstat -ano -p TCP | findstr LISTENING` 找该 PID 监听端口 → `curl http://127.0.0.1:<port>/` 看到 `"name":"magpie"` 即对。
- 只有 `magpie.exe` 是网关；`magpie-bun.exe` 是插件宿主（多个本地端口 3491/4392/18886/37986 等），不是出图入口。
- 200 但没图：看响应体里的 message/error 字段（额度或上游波动），稍后重试即可。
- 原始脚本来源：`C:\Users\Administrator\WorkBuddy\Claw\avatar_out\gen_avatar.py`（第一版手写脚本）。
