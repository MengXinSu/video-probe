#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
构建 video_probe.toolpkg

做两件事：
1. 把 toolpkg/*.sh 内嵌进 src/video_probe.src.js，生成 src/video_probe.js
2. 打包成 video_probe.toolpkg

为什么内嵌：市场用户装完插件，目录里没有 sh 脚本。
让插件首次运行时自动释放，用户不需要手动拷文件。

用法：
    python3 build.py
"""

import io
import json
import os
import shutil
import sys
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(ROOT, "src")
TOOLPKG = os.path.join(ROOT, "toolpkg")
BUILD = os.path.join(ROOT, "build")
OUT = os.path.join(ROOT, "video_probe.toolpkg")

SCRIPTS = ["vprobe.sh", "screencap.sh", "cleanup.sh"]

EMBED_HEADER = """// ---------------------------------------------------------------- 内嵌脚本

// 三个 shell 脚本随包分发，首次运行时释放到设备。
// 由 build.py 注入，勿手改。要改脚本请改 toolpkg/*.sh 再重新构建。
const EMBEDDED_SCRIPTS = {
"""

EMBED_FOOTER = """};

const EMBED_DIR = "/sdcard/Download/video_core";
const SCRIPT_VERSION = "%s";

/**
 * 确保自带脚本在设备上就位。
 * 版本一致就不动；不一致才重写，避开开发者在自定义目录里改的版本。
 */
async function ensureScripts() {
    const verFile = EMBED_DIR + "/.vprobe_version";
    const cur = await sh('cat "' + verFile + '" 2>/dev/null', 5000);
    if (String(cur.output || "").trim() === SCRIPT_VERSION) {
        return EMBED_DIR;
    }

    await sh('mkdir -p "' + EMBED_DIR + '"', 10000);

    // 宿主的 write_file 只认 VFS 路径，不能直接给 /sdcard
    const vfsDir = "/virtual/android/sdcard/Download/video_core";
    for (const name of Object.keys(EMBEDDED_SCRIPTS)) {
        await toolCall("write_file", {
            path: vfsDir + "/" + name,
            content: EMBEDDED_SCRIPTS[name]
        });
    }

    await toolCall("write_file", {
        path: vfsDir + "/.vprobe_version",
        content: SCRIPT_VERSION
    });
    await sh('chmod 755 "' + EMBED_DIR + '"/*.sh 2>/dev/null; true', 5000);

    return EMBED_DIR;
}

"""

FALLBACK = """    // 5. 都没找到，把自带的脚本释放出来
    try {
        const dir = await ensureScripts();
        const check = await sh('test -f "' + dir + '/vprobe.sh" && echo OK || echo NO', 5000);
        if (check.output.indexOf("OK") >= 0) {
            resolvedScriptDir = dir;
            return dir;
        }
    } catch (e) {
        // 释放失败就走下面的错误提示
    }

    throw new Error(
        "找不到 vprobe.sh，自动释放也失败。请确认 /sdcard 可写，" +
        "或手动把脚本放到任一位置：" + SCRIPT_CANDIDATES.join(" / ") +
        "，或设置环境变量 VPROBE_DIR 指向脚本目录。"
    );"""


def read(path):
    with io.open(path, encoding="utf-8") as f:
        return f.read()


def write(path, text):
    with io.open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def fail(msg):
    sys.stderr.write("ERROR: %s\n" % msg)
    sys.exit(1)


def embed(src_text, version):
    """把脚本内嵌进源码，返回成品代码。"""
    if "EMBEDDED_SCRIPTS" in src_text:
        fail("src/video_probe.src.js 里已经含内嵌块，源码被污染了")

    parts = []
    for name in SCRIPTS:
        path = os.path.join(TOOLPKG, name)
        if not os.path.isfile(path):
            fail("缺脚本：%s" % path)
        body = read(path)
        if "\r" in body:
            fail("%s 含 CRLF，会让 bash 报 $'\\r' 错误" % name)
        parts.append("    %s: %s," % (json.dumps(name), json.dumps(body, ensure_ascii=False)))

    block = EMBED_HEADER + "\n".join(parts) + "\n" + (EMBED_FOOTER % version)

    anchor = "/**\n * 找到 vprobe.sh 所在目录。"
    idx = src_text.find(anchor)
    if idx < 0:
        fail("找不到 findScriptDir 的注释锚点")

    out = src_text[:idx] + block + src_text[idx:]

    # 在 findScriptDir 末尾挂上自动释放兜底
    old_tail = """    throw new Error(
        "找不到 vprobe.sh，自动释放也失败。请确认 /sdcard 可写，" +
        "或手动把脚本放到任一位置：" + SCRIPT_CANDIDATES.join(" / ") +
        "，或设置环境变量 VPROBE_DIR 指向脚本目录。"
    );"""
    if old_tail not in out:
        fail("找不到 findScriptDir 的兜底错误锚点")

    out = out.replace(old_tail, FALLBACK)
    return out


def main():
    manifest_path = os.path.join(SRC, "manifest.json")
    manifest = json.loads(read(manifest_path))
    version = manifest.get("version", "0.0.0")

    src_path = os.path.join(SRC, "video_probe.src.js")
    if not os.path.isfile(src_path):
        fail("缺 src/video_probe.src.js")

    print("版本: %s" % version)
    built = embed(read(src_path), version)
    out_js = os.path.join(SRC, "video_probe.js")
    write(out_js, built)
    print("生成 src/video_probe.js  %d 字节" % len(built.encode("utf-8")))

    # 组装
    if os.path.isdir(BUILD):
        shutil.rmtree(BUILD)
    os.makedirs(os.path.join(BUILD, "dist"))
    os.makedirs(os.path.join(BUILD, "packages"))

    shutil.copy2(os.path.join(SRC, "main.js"), os.path.join(BUILD, "dist", "main.js"))
    shutil.copy2(out_js, os.path.join(BUILD, "packages", "video_probe.js"))
    shutil.copy2(manifest_path, os.path.join(BUILD, "manifest.json"))

    # 打包
    files = []
    for root, _dirs, names in os.walk(BUILD):
        for name in names:
            full = os.path.join(root, name)
            files.append(os.path.relpath(full, BUILD).replace(os.sep, "/"))
    files.sort()

    if os.path.exists(OUT):
        os.remove(OUT)

    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        for name in files:
            z.write(os.path.join(BUILD, name), name)

    # 校验
    with zipfile.ZipFile(OUT) as z:
        bad = z.testzip()
        if bad is not None:
            fail("zip 损坏：%s" % bad)
        names = z.namelist()
        if "manifest.json" not in names:
            fail("归档根目录没有 manifest.json")

    size = os.path.getsize(OUT)
    print("打包完成 %s  %d 字节" % (os.path.basename(OUT), size))
    print("内容: %s" % ", ".join(files))


if __name__ == "__main__":
    main()
