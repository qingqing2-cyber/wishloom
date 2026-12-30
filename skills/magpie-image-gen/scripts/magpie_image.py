#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""magpie_image.py — generate images through the local magpie gateway.

Default model: gptfree-pool/gpt-image-2.6-flare (GPT Image 2.6 Flare · GPT号池).
Gateway: http://127.0.0.1:3425 (auto-discovered if not given).

Examples:
  python magpie_image.py --list-models
  python magpie_image.py --list-models gptfree
  python magpie_image.py --prompt "一只橘猫，水彩风" -o cat.png
  python magpie_image.py --prompt-file prompt.txt -o out.png --resize 1024x1024
  python magpie_image.py --prompt "..." --n 2 -o avatar.png
"""
import argparse
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

DEFAULT_MODEL = "gptfree-pool/gpt-image-2.6-flare"
DEFAULT_BASE = "http://127.0.0.1:3425"
DEFAULT_SIZE = "1024x1024"


# --------------------------------------------------------------------------- #
# gateway discovery
# --------------------------------------------------------------------------- #
def _get_json(url, timeout=4):
    req = urllib.request.Request(url, headers={"Authorization": "Bearer magpie-local"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def is_magpie_gateway(base):
    # retry with a generous timeout: when magpie is busy (background jobs) the root endpoint can lag.
    for timeout in (6, 10):
        try:
            info = _get_json(base.rstrip("/") + "/", timeout=timeout)
            if isinstance(info, dict) and ("magpie" in str(info.get("name", "")).lower() or "apis" in info):
                return True
        except Exception:
            continue
    return False


def _listening_ports_of(pids):
    """Windows: return 127.0.0.1/0.0.0.0 LISTENING TCP ports owned by given pids."""
    ports = set()
    try:
        out = subprocess.check_output(["netstat", "-ano", "-p", "TCP"], text=True, errors="replace")
    except Exception:
        return ports
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[0].upper() == "TCP" and parts[3].upper() == "LISTENING":
            try:
                pid = int(parts[4])
            except ValueError:
                continue
            if pid in pids:
                m = re.search(r":(\d+)$", parts[1])
                if m:
                    ports.add(int(m.group(1)))
    return ports


def _magpie_pids():
    pids = set()
    try:
        out = subprocess.check_output(["tasklist", "/FO", "CSV", "/NH"], text=True, errors="replace")
    except Exception:
        return pids
    for line in out.splitlines():
        cols = [c.strip('"') for c in line.split('","')]
        if len(cols) >= 2 and cols[0].lower() in ("magpie.exe", "magpie-bun.exe"):
            try:
                pids.add(int(cols[1]))
            except ValueError:
                pass
    return pids


def discover_base(explicit=None):
    tried = []
    for cand in [explicit, os.environ.get("MAGPIE_BASE_URL"), DEFAULT_BASE]:
        if not cand:
            continue
        cand = cand.rstrip("/")
        if cand in tried:
            continue
        tried.append(cand)
        if is_magpie_gateway(cand):
            return cand
    # scan ports owned by magpie processes
    for pid in _magpie_pids():
        for port in sorted(_listening_ports_of({pid})):
            cand = "http://127.0.0.1:%d" % port
            if cand in tried:
                continue
            tried.append(cand)
            if is_magpie_gateway(cand):
                return cand
    raise SystemExit(
        "找不到 magpie 网关（已尝试: %s）。确认 magpie.exe 正在运行，或用 --base 指定地址。"
        % ", ".join(tried)
    )


# --------------------------------------------------------------------------- #
# models
# --------------------------------------------------------------------------- #
def fetch_models(base):
    data = _get_json(base + "/v1/models", timeout=15)
    return data.get("data", [])


def is_image_model(m):
    mods = (m.get("modalities") or {})
    out = mods.get("output") or []
    if isinstance(out, str):
        out = [out]
    if "image" in out:
        return True
    eps = " ".join(m.get("native_endpoints") or []).lower()
    return "/v1/images" in eps


def cmd_list_models(base, keyword=None):
    models = fetch_models(base)
    rows = []
    for m in models:
        if not is_image_model(m):
            continue
        hay = " ".join(str(m.get(k, "")) for k in ("id", "display_name", "magpie_label", "owned_by")).lower()
        if keyword and keyword.lower() not in hay:
            continue
        rows.append(m)
    if not rows:
        print("没有匹配的图像模型（关键词=%r，总模型数=%d）" % (keyword, len(models)))
        return
    print("gateway: %s  |  图像模型 %d 个" % (base, len(rows)))
    for m in rows:
        print("- %s\n    name=%s  owner=%s  endpoints=%s" % (
            m.get("id"), m.get("display_name") or m.get("magpie_label") or "",
            m.get("owned_by"), ",".join(m.get("native_endpoints") or [])))


# --------------------------------------------------------------------------- #
# generation
# --------------------------------------------------------------------------- #
def _post_json(url, payload, timeout):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url, data=data, method="POST",
        headers={"Content-Type": "application/json", "Authorization": "Bearer magpie-local"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read().decode("utf-8", "replace")


def _collect_images(obj):
    """Walk any OpenAI-ish response and return list of (kind, value) image refs."""
    found = []

    def add(kind, val):
        if val and all(v != val for _, v in found):
            found.append((kind, val))

    def walk(x):
        if isinstance(x, dict):
            for k, v in x.items():
                lk = k.lower()
                if isinstance(v, str):
                    if lk in ("b64_json", "b64", "base64") and len(v) > 200:
                        add("b64", v)
                    elif v.startswith("data:image/"):
                        add("dataurl", v)
                    elif lk in ("url", "image_url", "image") and v.startswith("http"):
                        add("url", v)
                    elif "![" in v and ("](http" in v or "](data:image" in v):
                        for u in re.findall(r"!\[[^\]]*\]\(([^)]+)\)", v):
                            if u.startswith("data:image/"):
                                add("dataurl", u)
                            elif u.startswith("http"):
                                add("url", u)
                else:
                    walk(v)
        elif isinstance(x, list):
            for i in x:
                walk(i)

    walk(obj)
    return found


def _decode_ref(kind, val):
    if kind == "b64":
        raw = base64.b64decode(val)
        return raw, _sniff_ext(raw)
    if kind == "dataurl":
        m = re.match(r"data:image/([a-zA-Z0-9.+-]+);base64,(.*)$", val, re.S)
        if not m:
            raise ValueError("无法解析 data URL")
        raw = base64.b64decode(m.group(2))
        return raw, (m.group(1).lower().replace("jpeg", "jpg").replace("svg+xml", "svg"))
    if kind == "url":
        req = urllib.request.Request(val, headers={"User-Agent": "magpie-image/1.0"})
        with urllib.request.urlopen(req, timeout=120) as r:
            raw = r.read()
        return raw, _sniff_ext(raw)
    raise ValueError("unknown ref kind: %s" % kind)


def _sniff_ext(raw):
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if raw[:3] == b"\xff\xd8\xff":
        return "jpg"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    return "png"


def _resize_and_save(path, raw, resize):
    """Save raw bytes to path; optionally downscale with Pillow."""
    tmp = path + ".rawtmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    if not resize:
        os.replace(tmp, path)
        return
    try:
        from PIL import Image
    except ImportError:
        os.replace(tmp, path)
        print("[warn] 没装 Pillow，跳过 --resize，按原始尺寸保存", file=sys.stderr)
        return
    m = re.match(r"^(\d+)\s*[xX*]\s*(\d+)$", resize.strip())
    if not m:
        os.replace(tmp, path)
        raise SystemExit("--resize 格式应为 宽x高，如 1024x1024")
    w, h = int(m.group(1)), int(m.group(2))
    with Image.open(tmp) as im:
        im = im.convert("RGB").resize((w, h), Image.LANCZOS)
        im.save(path, optimize=True)
    os.remove(tmp)


def generate(base, model, prompt, n, size, timeout, raw_out=None):
    payload = {
        "model": model,
        "prompt": prompt,
        "n": n,
        "size": size,
        "response_format": "b64_json",
    }
    url = base + "/v1/images/generations"
    body = None
    err = None
    try:
        status, body = _post_json(url, payload, timeout)
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        err = "HTTP %d: %s" % (e.code, detail[:600])
        if e.code not in (400, 404, 405, 422, 500, 501):
            raise SystemExit("出图失败 " + err)
    except Exception as e:  # noqa
        raise SystemExit("出图失败: %s: %s" % (type(e).__name__, e))

    if body is None:
        # fallback: chat/completions (some magpie image models only expose this native endpoint)
        print("[info] /v1/images/generations 不可用（%s），回退 /v1/chat/completions" % err, file=sys.stderr)
        chat_payload = {"model": model, "messages": [{"role": "user", "content": prompt}], "stream": False}
        try:
            status, body = _post_json(base + "/v1/chat/completions", chat_payload, timeout)
        except urllib.error.HTTPError as e:
            raise SystemExit("回退出图也失败 HTTP %d: %s" % (e.code, e.read().decode("utf-8", "replace")[:600]))
        except Exception as e:  # noqa
            raise SystemExit("回退出图也失败: %s: %s" % (type(e).__name__, e))

    if raw_out:
        with open(raw_out, "w", encoding="utf-8") as f:
            f.write(body)

    try:
        obj = json.loads(body)
    except Exception:
        raise SystemExit("网关返回非 JSON: " + body[:500])

    refs = _collect_images(obj)
    if not refs:
        # surface message for debugging (e.g. quota / upstream errors wrapped in 200)
        brief = json.dumps(obj, ensure_ascii=False)
        raise SystemExit("响应里没有图片: " + brief[:800])
    return refs


def main():
    ap = argparse.ArgumentParser(description="Generate images through the local magpie gateway (default: GPT Image 2.6 Flare).")
    ap.add_argument("--prompt", help="提示词")
    ap.add_argument("--prompt-file", help="从 UTF-8 文本文件读提示词")
    ap.add_argument("-o", "--out", help="输出文件路径（.png；省略则 magpie_<时间>.png）")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--size", default=DEFAULT_SIZE, help="透传给网关的尺寸，默认 1024x1024")
    ap.add_argument("--resize", help="出图后本地缩放到 宽x高，如 1024x1024（需 Pillow）")
    ap.add_argument("--n", type=int, default=1)
    ap.add_argument("--timeout", type=int, default=330)
    ap.add_argument("--base", help="网关地址，如 http://127.0.0.1:3425")
    ap.add_argument("--raw-out", help="保存网关原始 JSON 响应到文件")
    ap.add_argument("--list-models", nargs="?", const="", default=None, metavar="KEYWORD",
                    help="列出可出图模型后退出；可带关键词过滤")
    args = ap.parse_args()

    base = discover_base(args.base)

    if args.list_models is not None:
        cmd_list_models(base, args.list_models or None)
        return

    prompt = args.prompt
    if args.prompt_file:
        with open(args.prompt_file, "r", encoding="utf-8") as f:
            prompt = f.read().strip()
    if not prompt:
        ap.error("需要 --prompt 或 --prompt-file（或用 --list-models 查看模型）")
    if args.n < 1:
        ap.error("--n 至少为 1")

    out = args.out or ("magpie_%s.png" % datetime.now().strftime("%Y%m%d_%H%M%S"))
    out_dir = os.path.dirname(os.path.abspath(out))
    os.makedirs(out_dir, exist_ok=True)

    t0 = time.time()
    refs = generate(base, args.model, prompt, args.n, args.size, args.timeout, args.raw_out)
    elapsed = time.time() - t0

    saved = []
    stem, ext = os.path.splitext(out)
    for i, (kind, val) in enumerate(refs):
        raw, real_ext = _decode_ref(kind, val)
        if args.n == 1 and len(refs) == 1:
            path = out
        else:
            path = "%s_%d%s" % (stem, i + 1, ext or ("." + real_ext))
        _resize_and_save(path, raw, args.resize)
        try:
            from PIL import Image
            with Image.open(path) as im:
                dims = "%dx%d" % im.size
        except Exception:
            dims = "?"
        saved.append(path)
        print("saved: %s (%s) %.1f KB" % (path, dims, os.path.getsize(path) / 1024.0))

    print("model=%s  gateway=%s  images=%d  elapsed=%.1fs" % (args.model, base, len(saved), elapsed))


if __name__ == "__main__":
    main()
