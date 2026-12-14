#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
模拟插件首次运行时的脚本释放，并校验 hash。
用于在没有真机调用插件的情况下验证：
  1. base64 落地后是否逐字节一致
  2. sha256 是否与 build 时一致
"""
import base64
import hashlib
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
BUILT = os.path.join(ROOT, "src", "video_probe.js")
TARGET = "/root/.video_core"

src = io.open(BUILT, encoding="utf-8").read()

# 抠出 base64 表
m = re.search(r"const EMBEDDED_SCRIPTS_B64 = \{(.*?)\n\};", src, re.S)
if not m:
    print("FAIL: 找不到 EMBEDDED_SCRIPTS_B64")
    sys.exit(1)

entries = re.findall(r'"([^"]+)":\s*"([^"]*)"', m.group(1))

# 抠出 hash 表
h = re.search(r"const SCRIPT_HASHES = \{(.*?)\n\}", src, re.S)
if not h:
    print("FAIL: 找不到 SCRIPT_HASHES")
    sys.exit(1)

hashes = dict(re.findall(r'"([^"]+)":\s*"([0-9a-f]{64})"', h.group(1)))

if len(entries) != 3:
    print("FAIL: 内嵌脚本数量不是 3，实际 %d" % len(entries))
    sys.exit(1)
if len(hashes) != 3:
    print("FAIL: hash 表数量不是 3，实际 %d" % len(hashes))
    sys.exit(1)

os.makedirs(TARGET, exist_ok=True)

ok = True
for name, b64 in entries:
    raw = base64.b64decode(b64)
    path = os.path.join(TARGET, name)
    with open(path, "wb") as f:
        f.write(raw)
    os.chmod(path, 0o755)

    got = hashlib.sha256(raw).hexdigest()
    want = hashes.get(name, "")
    match = "OK " if got == want else "MISMATCH"
    if got != want:
        ok = False
    print("  %-14s %6d bytes  %s  %s…" % (name, len(raw), match, got[:16]))

# 版本标记
ver = re.search(r'const SCRIPT_VERSION = "([^"]+)"', src)
if ver:
    with open(os.path.join(TARGET, ".vprobe_version"), "w") as f:
        f.write(ver.group(1))
    print("  版本标记: %s" % ver.group(1))

# 校验 shebang
for name, _ in entries:
    with open(os.path.join(TARGET, name), "rb") as f:
        head = f.read(2)
    if head != b"#!":
        print("FAIL: %s 不是以 #! 开头" % name)
        ok = False

print("RESULT: %s" % ("PASS" if ok else "FAIL"))
sys.exit(0 if ok else 1)
