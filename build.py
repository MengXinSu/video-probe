#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
构建 video_probe.toolpkg

做三件事：
1. 计算脚本（三个 .sh + bili_helper.js）的 sha256，写进 src/video_probe.js 的 SCRIPT_HASHES
2. 把脚本内容以 base64 内嵌进 src/video_probe.js（EMBEDDED_SCRIPTS）
3. 打包成 video_probe.toolpkg

为什么内嵌 + base64：
  市场用户装完插件，目录里没有 sh 脚本，得让插件首次运行时自己释放。
  用 base64 而不是原始字符串，是为了让脚本内容原样落地 —— 原始字符串
  要处理反斜杠、引号、$ 的转义，任何一处漏了脚本就跑不起来。

为什么释放到 /root/.video_core：
  /root 在 proot 里，物理位置落在 Operit 的 App 私有空间内，
  别的应用没有写权限。
  审核明确指出「优先执行共享存储中的脚本」是风险，改到这里就从根本上没了。

用法：
    python3 build.py
"""

import base64
import hashlib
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

SCRIPTS = ["vprobe.sh", "screencap.sh", "cleanup.sh", "bili_helper.js"]

HASH_PLACEHOLDER = "__SCRIPT_HASHES__"

EMBED_HEADER = """// ---------------------------------------------------------------- 内嵌脚本

// 全部脚本文件（三个 .sh + bili_helper.js）随包分发，首次运行时释放到设备私有目录。
// 内容以 base64 存，落地时逐字节还原，避免字符串转义出错。
// 由 build.py 注入，勿手改。要改脚本请改 toolpkg/*.sh 再重新构建。
const EMBEDDED_SCRIPTS_B64 = {
"""

EMBED_FOOTER = """};

const EMBED_DIR = "__EMBED_DIR__";
const SCRIPT_VERSION = "__VERSION__";

/**
 * 确保自带脚本在设备上就位。
 * 版本一致就不动；不一致才重写。
 */
async function ensureScripts() {
    const verFile = EMBED_DIR + "/.vprobe_version";
    const cur = await sh('cat ' + shellQuote(verFile) + ' 2>/dev/null', 5000);
    // 不能要求整段输出刚好等于版本号：宿主的隐藏终端偶尔会把提示符
    // 混进 output 里。按行比对，只要有一行是版本号就算匹配。
    const curLines = String(cur.output || "").split("\\n");
    for (let i = 0; i < curLines.length; i++) {
        if (curLines[i].trim() === SCRIPT_VERSION) {
            return EMBED_DIR;
        }
    }

    await sh('mkdir -p ' + shellQuote(EMBED_DIR), 10000);

    for (const name of Object.keys(EMBEDDED_SCRIPTS_B64)) {
        const b64 = EMBEDDED_SCRIPTS_B64[name];
        // 走 shell 的 base64 -d 落地：宿主 write_file 对 proot 内路径
        // 不一定能写，shell 一定可以。
        await sh(
            'printf %s ' + shellQuote(b64) + ' | base64 -d > ' +
            shellQuote(EMBED_DIR + "/" + name) + ' && echo WROTE || echo FAIL',
            20000
        );
        // 不能只看 WROTE（输出里可能混进提示符噪声），直接按 sha256 验：
        // 对不上才算失败，同时也确认落地字节完全一致。
        const chk = await sh('sha256sum ' + shellQuote(EMBED_DIR + "/" + name) + ' 2>/dev/null', 8000);
        const got = (String(chk.output || "").match(/[0-9a-f]{64}/) || [""])[0];
        if (got !== SCRIPT_HASHES[name]) {
            throw new Error("释放脚本失败：" + name);
        }
    }

    await sh(
        'printf %s ' + shellQuote(SCRIPT_VERSION) + ' > ' + shellQuote(verFile) +
        ' && chmod 755 ' + shellQuote(EMBED_DIR) + '/*.sh 2>/dev/null; true',
        5000
    );

    return EMBED_DIR;
}

"""


def read(path):
    with io.open(path, encoding="utf-8") as f:
        return f.read()


def copy_plain(src, dst):
    """复制文件内容 + 权限，不复制时间戳。
    共享存储/SAF 文件系统不支持 utime，shutil.copy2 会抛 OSError(95)。
    """
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    with open(src, "rb") as f:
        data = f.read()
    with open(dst, "wb") as f:
        f.write(data)
    try:
        shutil.copymode(src, dst)
    except OSError:
        pass


def write(path, text):
    with io.open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def fail(msg):
    sys.stderr.write("ERROR: %s\n" % msg)
    sys.exit(1)


def sha256_of_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def build_scripts():
    """读全部脚本文件，算 hash，返回 (hashes, b64map)。"""
    hashes = {}
    b64map = {}
    for name in SCRIPTS:
        path = os.path.join(TOOLPKG, name)
        if not os.path.isfile(path):
            fail("缺脚本：%s" % path)

        with open(path, "rb") as f:
            raw = f.read()

        if b"\r" in raw:
            fail("%s 含 CRLF，会让 bash 报 $'\\r' 错误" % name)

        # 脚本必须以 shebang 开头
        if not raw.startswith(b"#!/"):
            fail("%s 没有 shebang" % name)

        hashes[name] = sha256_of_file(path)
        b64map[name] = base64.b64encode(raw).decode("ascii")

    return hashes, b64map


def inject(src_text, hashes, b64map, version, embed_dir):
    """把 hash 表和脚本内容注入源码，返回成品代码。"""
    if HASH_PLACEHOLDER not in src_text:
        fail("src/video_probe.src.js 里找不到 %s 占位符" % HASH_PLACEHOLDER)

    if "EMBEDDED_SCRIPTS_B64" in src_text:
        fail("src/video_probe.src.js 里已经含内嵌块，源码被污染了")

    # 1. 填 hash 表
    lines = ["{"]
    for name in SCRIPTS:
        lines.append('    %s: "%s",' % (json.dumps(name), hashes[name]))
    lines.append("}")
    hash_block = "\n".join(lines)

    out = src_text.replace(HASH_PLACEHOLDER, hash_block, 1)

    # 2. 插入内嵌脚本块
    parts = []
    for name in SCRIPTS:
        parts.append('    %s: "%s",' % (json.dumps(name), b64map[name]))

    block = EMBED_HEADER + "\n".join(parts) + "\n" + (
        EMBED_FOOTER.replace("__EMBED_DIR__", embed_dir).replace("__VERSION__", version)
    )

    anchor = "/**\n * 找到并校验脚本目录。"
    idx = out.find(anchor)
    if idx < 0:
        fail("找不到 findScriptDir 的注释锚点")

    out = out[:idx] + block + out[idx:]
    return out


def main():
    manifest_path = os.path.join(SRC, "manifest.json")
    manifest = json.loads(read(manifest_path))
    version = manifest.get("version", "0.0.0")

    src_path = os.path.join(SRC, "video_probe.src.js")
    if not os.path.isfile(src_path):
        fail("缺 src/video_probe.src.js")

    print("版本: %s" % version)

    hashes, b64map = build_scripts()
    for name in SCRIPTS:
        print("  %-14s sha256 %s…  %d KB" % (
            name, hashes[name][:16], len(b64map[name]) * 3 // 4 // 1024))

    # 释放目录：proot 内 /root 下，物理位置在 App 私有空间
    embed_dir = "/root/.video_core"

    built = inject(read(src_path), hashes, b64map, version, embed_dir)
    out_js = os.path.join(SRC, "video_probe.js")
    write(out_js, built)
    print("生成 src/video_probe.js  %d 字节" % len(built.encode("utf-8")))

    # 组装
    if os.path.isdir(BUILD):
        shutil.rmtree(BUILD)
    os.makedirs(os.path.join(BUILD, "dist"))
    os.makedirs(os.path.join(BUILD, "packages"))

    copy_plain(os.path.join(SRC, "main.js"), os.path.join(BUILD, "dist", "main.js"))
    copy_plain(out_js, os.path.join(BUILD, "packages", "video_probe.js"))
    copy_plain(manifest_path, os.path.join(BUILD, "manifest.json"))

    # resources（logo 等）
    res_src = os.path.join(SRC, "resources")
    if os.path.isdir(res_src):
        for root, _d, names in os.walk(res_src):
            rel = os.path.relpath(root, res_src)
            dest = os.path.join(BUILD, "resources", rel) if rel != "." else os.path.join(BUILD, "resources")
            os.makedirs(dest, exist_ok=True)
            for n in names:
                copy_plain(os.path.join(root, n), os.path.join(dest, n))
        print("打包 resources: %s" % ", ".join(sorted(os.listdir(res_src))))

    # 校验 manifest 里声明的 resource 都真的存在
    for res in manifest.get("resources", []):
        rel = res.get("path", "")
        if rel and not os.path.isfile(os.path.join(BUILD, rel)):
            fail("manifest 声明的资源不存在：%s" % rel)
    logo_key = manifest.get("logo")
    if logo_key:
        keys = [r.get("key") for r in manifest.get("resources", [])]
        if logo_key not in keys:
            fail("manifest.logo 指向了未声明的 key：%s" % logo_key)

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
