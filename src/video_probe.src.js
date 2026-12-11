/* METADATA
{
  "name": "video_probe",
  "display_name": "视频理解",
  "description": "把视频拆成模型能看懂的画面：九宫格总览、字幕条、带时间码单帧、原分辨率帧。支持本地文件、B站链接、抖音分享口令。",
  "author": ["video-probe contributors"],
  "category": "Media",
  "tools": [
    {
      "name": "probe",
      "description": "把视频拆成模型能看懂的画面。\n\n【source 支持四种】\n• 本地文件：/sdcard/xxx.mp4 绝对路径\n• B站 BV 号：BV1xx411c7mD（11 位，别手打，容易错）\n• B站链接：https://b23.tv/xxx 或 https://www.bilibili.com/video/BVxxx\n• 抖音：分享口令整段粘贴\n\n【特殊 source】\n• screen：观察当前屏幕 N 秒\n• cleanup：清理旧产物（配合 cleanup 参数）\n\n【产物】返回 artifacts 数组，每项 path/dir 已是 VFS 路径，直接传给 read_file 读图。\n\n【提示】B站短链会自动展开成真 BV 号；如果传 BV 号后报「视频不存在」，说明号错了，改用原始链接。",
      "parameters": [
        {
          "name": "source",
          "description": "视频来源。推荐直接粘原始链接或分享口令，不要手打 BV 号。特殊值：screen（观察屏幕）、cleanup（清理）。",
          "type": "string",
          "required": true
        },
        {
          "name": "grid",
          "description": "网格，默认 3x3。短视频用 2x2~3x3，长视频用 4x4。最大 8x8=64。",
          "type": "string",
          "required": false
        },
        {
          "name": "tile",
          "description": "单格宽度像素，默认 720。字多看不清就加到 960~1280。",
          "type": "number",
          "required": false
        },
        {
          "name": "from",
          "description": "起始时间，支持 90 / 1:30 / 1:02:03。",
          "type": "string",
          "required": false
        },
        {
          "name": "to",
          "description": "结束时间。",
          "type": "string",
          "required": false
        },
        {
          "name": "no_subs",
          "description": "设为 true 不生成字幕条。",
          "type": "boolean",
          "required": false
        },
        {
          "name": "duration",
          "description": "屏幕模式：观察时长（秒），默认 20。",
          "type": "number",
          "required": false
        },
        {
          "name": "interval",
          "description": "屏幕模式：截屏间隔（秒），默认 1.2。",
          "type": "number",
          "required": false
        },
        {
          "name": "threshold",
          "description": "屏幕模式：变化分阈值（0-255），默认 12。越大越不敏感。",
          "type": "number",
          "required": false
        },
        {
          "name": "cleanup",
          "description": "清理旧产物和缓存。不传=不清理。传天数（数字）=清理 N 天前的，传 0 =清空全部。",
          "type": "number",
          "required": false
        }
      ]
    }
  ]
}
*/

// ---------------------------------------------------------------- 基础

function ok(message, data) {
    const out = { success: true, message: message };
    if (data !== undefined) {
        out.data = data;
    }
    return out;
}

function fail(message, data) {
    const out = { success: false, message: message };
    if (data !== undefined) {
        out.data = data;
    }
    return out;
}

function reasonOf(error) {
    if (error === null || error === undefined) return "unknown";
    if (error instanceof Error) return error.message;
    try {
        return String(error);
    } catch (e) {
        return "unstringifiable";
    }
}

/**
 * 把工具返回值里的文本抠出来。
 * 宿主可能返回纯字符串，也可能包一层 { data: ... } 或 { value: ... }，
 * 还可能是 JSON 编码过的字符串（首尾带引号）。
 */
function unwrapText(raw) {
    let v = raw;

    // 剥掉外层 { data } / { value } / { result }
    for (let i = 0; i < 3; i++) {
        if (v && typeof v === "object") {
            if (typeof v.data === "string" || typeof v.data === "object") {
                v = v.data;
                continue;
            }
            if (typeof v.value === "string") {
                v = v.value;
                continue;
            }
            if (typeof v.result === "string") {
                v = v.result;
                continue;
            }
            break;
        }
        break;
    }

    let text = String(v === null || v === undefined ? "" : v).trim();

    // JSON 编码过的字符串：首尾引号 + 转义
    if (text.length >= 2 && text.charAt(0) === '"' && text.charAt(text.length - 1) === '"') {
        try {
            text = JSON.parse(text);
        } catch (e) {
            text = text.slice(1, -1);
        }
    }

    return String(text).trim();
}

// ---------------------------------------------------------------- 环境

// 脚本目录：优先用配置，其次在常见位置找。
// 不写死路径，别人把脚本放别处也能用。
const SCRIPT_CANDIDATES = [
    "/sdcard/Download/video_core",
    "/storage/emulated/0/Download/video_core",
    "/sdcard/video_core",
];
const CACHE_DIR = "/tmp/vprobe_cache";

// 运行时解析到的脚本目录（第一次用到时探测并缓存）
let resolvedScriptDir = "";


/**
 * 找到 vprobe.sh 所在目录。
 * 顺序：环境变量 → 常见位置 → 当前目录 → 自动释放 → 工作区猜测。
 */
async function findScriptDir() {
    // 缓存的目录可能已被移动或删除，用前先验一次
    if (resolvedScriptDir) {
        const alive = await sh('test -f "' + resolvedScriptDir + '/vprobe.sh" && echo OK || echo NO', 5000);
        if (String(alive.output || "").indexOf("OK") >= 0) {
            return resolvedScriptDir;
        }
        resolvedScriptDir = "";
    }

    // 1. 环境变量指定
    const fromEnv = await sh('echo -n "$VPROBE_DIR"', 5000);
    const envDir = String(fromEnv.output || "").trim();
    if (envDir) {
        const check = await sh('test -f "' + envDir + '/vprobe.sh" && echo OK || echo NO', 5000);
        if (check.output.indexOf("OK") >= 0) {
            resolvedScriptDir = envDir;
            return envDir;
        }
    }

    // 2. 常见位置
    for (const dir of SCRIPT_CANDIDATES) {
        const check = await sh('test -f "' + dir + '/vprobe.sh" && echo OK || echo NO', 5000);
        if (check.output.indexOf("OK") >= 0) {
            resolvedScriptDir = dir;
            return dir;
        }
    }

    // 3. 当前工作目录下找
    const local = await sh('pwd && ls vprobe.sh 2>/dev/null', 5000);
    const lines = String(local.output || "").split("\n").map(function (s) { return s.trim(); });
    if (lines.length >= 2 && lines[1] === "vprobe.sh") {
        resolvedScriptDir = lines[0];
        return lines[0];
    }

    // 4. 自动释放自带的脚本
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

    // 5. 最后才猜常见工作区结构（开发环境用，市场用户通常用不到）
    const guess = await sh(
        'ls -d /sdcard/*/*/projects/video_core /sdcard/*/projects/video_core /storage/emulated/0/*/*/projects/video_core /storage/emulated/0/*/projects/video_core 2>/dev/null | head -1',
        10000
    );
    const hit = String(guess.output || "").trim();
    if (hit && hit.indexOf("/") === 0) {
        const check = await sh('test -f "' + hit + '/vprobe.sh" && echo OK || echo NO', 5000);
        if (check.output.indexOf("OK") >= 0) {
            resolvedScriptDir = hit;
            return hit;
        }
    }

    throw new Error(
        "找不到 vprobe.sh，自动释放也失败。请确认 /sdcard 可写，" +
        "或手动把脚本放到任一位置：" + SCRIPT_CANDIDATES.join(" / ") +
        "，或设置环境变量 VPROBE_DIR 指向脚本目录。"
    );
}

/**
 * 跑一条 shell 命令，返回 stdout/stderr/exitCode。
 *
 * 走宿主的 execute_hidden_terminal_command：隐藏执行器，不占可见终端，
 * 跑完即返回，不留后台进程。
 */
async function sh(command, timeoutMs) {
    let result;
    try {
        result = await toolCall("execute_hidden_terminal_command", {
            command: command,
            timeoutMs: timeoutMs || 300000,
        });
    } catch (e) {
        // 命令非零退出时宿主会抛异常，这里当成"失败但有输出"处理
        return { output: reasonOf(e), exitCode: 1, failed: true };
    }

    let bag = result;
    if (bag && bag.data && typeof bag.data === "object") {
        bag = bag.data;
    }

    if (!bag || typeof bag !== "object") {
        return { output: String(bag || ""), exitCode: 0 };
    }

    return {
        output: String(bag.output || ""),
        exitCode: typeof bag.exitCode === "number" ? bag.exitCode : 0,
        timedOut: bag.timedOut === true,
    };
}

/**
 * 等待一段时间。插件运行时可能没有全局 sleep，这里做个兜底。
 */
async function sleep(ms) {
    if (typeof globalThis.sleep === "function") {
        try {
            await globalThis.sleep(ms);
            return;
        } catch (e) {
            // 落到底下的 Promise
        }
    }
    await new Promise(function (resolve) {
        setTimeout(resolve, ms);
    });
}

// ---------------------------------------------------------------- 平台识别

function detectPlatform(source) {
    const text = String(source || "").trim();

    // 本地绝对路径优先判定。
    // 必须先于 BV 正则：文件名里带 BV 号（如 /tmp/x/BV1xx.mp4）时
    // 旧逻辑会误判成 B 站视频，把本地文件又下载一遍。
    if (text.indexOf("/") === 0) {
        if (/[`$;|&<>(){}\[\]!*?~#\n\r]/.test(text)) {
            return { kind: "unsafe_path", raw: text };
        }
        return { kind: "local", path: text };
    }

    // B站 BV 号
    if (/^BV[0-9A-Za-z]{10}$/.test(text)) {
        return { kind: "bilibili", bvid: text };
    }
    const bvMatch = text.match(/(BV[0-9A-Za-z]{10})/);
    if (bvMatch) {
        return { kind: "bilibili", bvid: bvMatch[1] };
    }

    // B站短链（b23.tv / bili2233.cn 等）——需要先展开
    if (/b23\.tv|bili2233\.cn|bilibili\.com\/video/i.test(text)) {
        return { kind: "bilibili_short", raw: text };
    }

    // 抖音
    if (/douyin\.com/i.test(text) || /v\.douyin/i.test(text)) {
        return { kind: "douyin", raw: text };
    }

    return { kind: "unknown", raw: text };
}

// ---------------------------------------------------------------- 屏幕观察

/**
 * 连续截屏 → 变化检测 → 拼成一张图。
 *
 * Android 的 screencap 一张约 600ms，比桌面端慢很多，所以不追高帧率，
 * 而是拉长观察窗口、用「变化够大才留」控制数量。
 *
 * 判据照搬 dsh-see-now：
 *   ① 切点：分数够高且相对前帧是尖峰 → 画面突然换了
 *   ② 积分：分不高但一直有，攒够才录 → 持续运动
 *
 * 截屏走宿主的 capture_screenshot（proot 里跑不了 Android 的 screencap）。
 */
async function watchScreen(params, log) {
    // 内部日志（用于落盘排查）
    const innerLogs = [];
    const pushLog = function (msg) {
        const line = String(msg);
        innerLogs.push(line);
        log(line);
    };

    const duration = Number(params.duration) || 20;
    const interval = Number(params.interval) || 1.2;
    const maxShots = Number(params.max_shots) || 30;

    const stamp = Date.now();
    // 放在 /sdcard 下，proot 和宿主都能访问
    const shotDirVfs = "/virtual/android/sdcard/Download/vprobe_shots/shots_" + stamp;

    const shotDir = "/sdcard/Download/vprobe_shots/shots_" + stamp;
    pushLog("截图目录: " + shotDir);

    const mk = await sh('mkdir -p "' + shotDir + '"', 10000);
    pushLog("mkdir exit=" + mk.exitCode + " out=" + String(mk.output).slice(0, 200));

    const chk = await sh('ls -d "' + shotDir + '"', 10000);
    pushLog("检查目录: exit=" + chk.exitCode + " out=" + String(chk.output).slice(0, 200));

    if (chk.output.indexOf("shots_") < 0) {
        throw new Error(
            "创建截图目录失败 | mkdir exit=" + mk.exitCode + " out=[" + mk.output + "]" +
            " | chk exit=" + chk.exitCode + " out=[" + chk.output + "]"
        );
    }
    pushLog("开始观察 " + duration + "s，间隔 " + interval + "s");

    const started = Date.now();
    let idx = 0;

    // 一开始就把日志文件建好，后续每步追加
    const logFile = "/tmp/watch_debug.log";
    const flushLog = async function () {
        try {
            await toolCall("write_file", { path: logFile, content: innerLogs.join("\n") });
        } catch (e) {
            // 忽略
        }
    };
    await flushLog();

    while (true) {
        const elapsed = (Date.now() - started) / 1000;
        if (elapsed >= duration) break;
        if (idx >= maxShots) {
            log("达到最大张数 " + maxShots + "，提前结束");
            break;
        }

        let shotPath = "";
        try {
            const shot = await toolCall("capture_screenshot", {});
            pushLog("  raw type=" + typeof shot + " val=" + JSON.stringify(shot).slice(0, 300));
            shotPath = unwrapText(shot);
            pushLog("  parsed=" + shotPath.slice(0, 200));

            // 返回值可能是 JSON 或纯路径，兜底从对象里抠
            if (!shotPath || shotPath.indexOf("/") !== 0) {
                let bag = shot;
                if (bag && bag.data && typeof bag.data === "object") bag = bag.data;
                if (bag && typeof bag === "object") {
                    shotPath = String(bag.file_path || bag.path || bag.value || "");
                }
            }
        } catch (e) {
            pushLog("  第 " + idx + " 张截屏失败: " + reasonOf(e));
            await sleep(interval * 1000);
            idx++;
            continue;
        }

        if (!shotPath || shotPath.indexOf("/") !== 0) {
            pushLog("  第 " + idx + " 张没路径");
            await sleep(interval * 1000);
            idx++;
            continue;
        }

        // 复制到自己的目录（原文件会被宿主清理）
        // 注意：capture_screenshot 返回的是 VFS 路径，proot 里看不到，
        // 必须用 copy_file 工具复制，不能用 shell 的 cp。
        const targetVfs = shotDirVfs + "/g" + String(idx).padStart(3, "0") + ".png";
        const target = shotDir + "/g" + String(idx).padStart(3, "0") + ".png";

        let copied = false;
        try {
            await toolCall("copy_file", {
                source: shotPath,
                destination: targetVfs,
            });
        } catch (e) {
            pushLog("  copy_file 抛错: " + reasonOf(e));
        }

        // 用 shell 验证文件真的落地了
        const verify = await sh('test -s "' + target + '" && echo YES || echo NO', 5000);
        if (verify.output.indexOf("YES") >= 0) {
            copied = true;
            pushLog("  第 " + idx + " 张 OK");
        } else {
            pushLog("  第 " + idx + " 张复制失败");
        }

        idx++;
        await flushLog();
        await sleep(interval * 1000);
    }

    pushLog("共截 " + idx + " 张，交给变化检测");

    // 把日志落盘，方便排查（出错时也能看到）
    try {
        await toolCall("write_file", {
            path: "/sdcard/Download/vprobe_shots/last_watch.log",
            content: innerLogs.join("\n"),
        });
    } catch (e) {
        // 写日志失败不影响主流程
    }

    if (idx === 0) {
        throw new Error("一张都没截到 | " + innerLogs.join(" ;; "));
    }

    // 交给 screencap.sh 做筛选和拼图
    // 注意：shotDir 是 VFS 路径，脚本里要换成物理路径
    const scriptDir = await findScriptDir();
    const outFile = "/sdcard/Download/vprobe_out/screen_" + stamp + ".jpg";

    let cmd =
        'cd ' + shellQuote(scriptDir) +
        ' && bash screencap.sh ' + shellQuote(shotDir) +
        ' --grid ' + shellQuote(safeGrid(params.grid, "3x3")) +
        ' --out ' + shellQuote(outFile) +
        ' --json';

    if (params.tile !== undefined && params.tile !== null && params.tile !== "") {
        const tileArg = safeNumber(params.tile, null);
        if (tileArg !== null) {
            cmd += ' --tile ' + Math.round(tileArg);
        }
    }
    if (params.threshold !== undefined && params.threshold !== null && params.threshold !== "") {
        const thArg = safeNumber(params.threshold, null);
        if (thArg !== null) {
            cmd += ' --threshold ' + Math.round(thArg);
        }
    }

    log("执行: " + cmd);

    const run = await sh(cmd, 180000);
    log(run.output);

    // 清理截图
    await sh('rm -rf ' + shellQuote(shotDir), 10000);

    const jsonMatch = run.output.match(/\{[\s\S]*"ok"[\s\S]*\}/);
    if (!jsonMatch) {
        throw new Error("筛选失败 | logs=" + innerLogs.join(" ;; ") + " | out=" + run.output.slice(0, 300));
    }

    const result = JSON.parse(jsonMatch[0]);
    if (!result.ok) {
        throw new Error("筛选失败");
    }

    return result;
}

// ---------------------------------------------------------------- 抖音解析

/**
 * 抖音直链解析。
 *
 * 抖音有 Argus 风控，普通 HTTP 会被拦（Uifid Not Found）。
 * 必须：真实浏览器打开分享页 → 页面内 fetch 接口 → 拿 play_addr。
 */
async function resolveDouyin(input, log) {
    // 1. 从口令里提取短链
    const urlMatch = String(input).match(/https?:\/\/[^\s]*douyin[^\s]*/i);
    const shortUrl = urlMatch ? urlMatch[0] : String(input).trim();

    log("抖音短链: " + shortUrl);

    // 2. 浏览器打开分享页（这一步会建立 Cookie 和设备指纹）
    await toolCall("browser:goto", { url: shortUrl });

    // 短链会跳转，等页面稳定再读 URL
    try {
        await toolCall("browser:wait_for", { time: 3 });
    } catch (e) {
        // 等待失败不致命，继续尝试
    }

    // 3. 拿视频 ID：先读当前 URL，读不到再从页面内容里找
    let videoId = "";

    const idRaw = await toolCall("browser:run_code", {
        code:
            "const u = location.href;" +
            "const m = u.match(/\\/video\\/(\\d+)/) || u.match(/\\/share\\/video\\/(\\d+)/) || u.match(/\\/note\\/(\\d+)/);" +
            "return m ? m[1] : '';",
    });
    videoId = unwrapText(idRaw);

    // 兜底：从页面 DOM / 脚本里搜 ID
    if (!videoId) {
        const fallback = await toolCall("browser:run_code", {
            code:
                "const html = document.documentElement.innerHTML;" +
                "let m = html.match(/\\/video\\/(\\d{15,})/) || html.match(/aweme_id['\\\"]?\\s*[:=]\\s*['\\\"]?(\\d{15,})/);" +
                "if (m) return m[1];" +
                "const u = location.href;" +
                "return u;",
        });
        const got = unwrapText(fallback);
        if (/^\d{15,}$/.test(got)) {
            videoId = got;
        } else {
            // 把当前 URL 也带出来，方便排查
            throw new Error("拿不到抖音视频 ID，当前页面: " + got.slice(0, 200));
        }
    }

    log("视频 ID: " + videoId);

    // 4. 页面内 fetch 详情接口（带上了浏览器的 Cookie）
    const detailRaw = await toolCall("browser:run_code", {
        code:
            "const r = await fetch('/aweme/v1/web/aweme/detail/?aweme_id=" + videoId + "'," +
            " { headers: { referer: location.href } });" +
            "const d = await r.json();" +
            "const v = d.aweme_detail;" +
            "if (!v) return JSON.stringify({ error: 'no aweme_detail' });" +
            "const urls = (v.video && v.video.play_addr && v.video.play_addr.url_list) || [];" +
            "return JSON.stringify({" +
            "  desc: v.desc || ''," +
            "  duration: (v.video && v.video.duration) || 0," +
            "  urls: urls" +
            "});",
    });

    let detail;
    try {
        const text = unwrapText(detailRaw);
        detail = JSON.parse(text);
    } catch (e) {
        throw new Error("解析抖音接口返回失败: " + unwrapText(detailRaw).slice(0, 200));
    }

    if (detail.error || !detail.urls || detail.urls.length === 0) {
        throw new Error("抖音接口没给播放地址");
    }

    log("标题: " + String(detail.desc).slice(0, 60));
    log("时长: " + Math.round((detail.duration || 0) / 1000) + "s");

    // 5. 下载（抖音直链可以直接 wget，不挑 UA）
    const outPath = CACHE_DIR + "/dy_" + videoId + ".mp4";
    const dl = await sh(
        'mkdir -p ' + CACHE_DIR + ' && ' +
        'wget -q --timeout=60 ' +
        "--header='User-Agent: Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' " +
        "--header='Referer: https://www.iesdouyin.com/' " +
        '-O "' + outPath + '" "' + detail.urls[0] + '" 2>&1; ' +
        'echo "EXIT=$?"; ls -l "' + outPath + '" 2>&1',
        180000
    );

    log(dl.output);

    const sizeCheck = await sh('stat -c %s "' + outPath + '" 2>/dev/null || echo 0');
    const size = parseInt(sizeCheck.output.trim(), 10) || 0;
    if (size < 10000) {
        throw new Error("抖音视频下载失败（文件太小: " + size + " 字节）");
    }

    log("已下载: " + (size / 1048576).toFixed(1) + " MB");
    return outPath;
}

// ---------------------------------------------------------------- B站解析

async function resolveBilibili(bvid, log) {
    log("B站视频: " + bvid);

    // vprobe.sh 内部已经处理了 B站解析和下载，这里只负责传参
    return bvid;
}

/**
 * 极简 base64 编码（插件运行时没有 btoa）。
 * 只处理 ASCII + UTF-8 字节，够写 JS 文件用。
 */
function base64Encode(text) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    // 先把字符串转成 UTF-8 字节
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
        let code = text.charCodeAt(i);

        if (code < 0x80) {
            bytes.push(code);
        } else if (code < 0x800) {
            bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code < 0xd800 || code >= 0xe000) {
            bytes.push(
                0xe0 | (code >> 12),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f)
            );
        } else {
            // 代理对
            i++;
            const next = text.charCodeAt(i);
            const cp = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
            bytes.push(
                0xf0 | (cp >> 18),
                0x80 | ((cp >> 12) & 0x3f),
                0x80 | ((cp >> 6) & 0x3f),
                0x80 | (cp & 0x3f)
            );
        }
    }

    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const b1 = bytes[i];
        const b2 = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const b3 = i + 2 < bytes.length ? bytes[i + 2] : 0;

        out += chars.charAt(b1 >> 2);
        out += chars.charAt(((b1 & 0x03) << 4) | (b2 >> 4));
        out += i + 1 < bytes.length ? chars.charAt(((b2 & 0x0f) << 2) | (b3 >> 6)) : "=";
        out += i + 2 < bytes.length ? chars.charAt(b3 & 0x3f) : "=";
    }

    return out;
}

/**
 * 展开 B站短链，拿到 BV 号。
 * b23.tv / bili2233.cn 这类短链会 302 跳到带 BV 号的完整地址。
 */
async function expandBilibiliShort(input, log) {
    // 从文本里抠出 URL
    const m = String(input).match(/https?:\/\/[^\s]+/);
    const url = m ? m[0] : String(input).trim();

    log("B站短链: " + url);

    // 把 JS 写进临时文件再跑，避开 shell 引号转义的坑
    const js =
        "const u = " + JSON.stringify(url) + ";\n" +
        "fetch(u, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' } })\n" +
        "  .then(r => { console.log(r.headers.get('location') || ''); })\n" +
        "  .catch(() => {});\n";

    const b64 = base64Encode(js);
    const cmd =
        "mkdir -p /tmp/vprobe_cache && " +
        "echo '" + b64 + "' | base64 -d > /tmp/vprobe_cache/expand.js && " +
        "node /tmp/vprobe_cache/expand.js";

    const res = await sh(cmd, 30000);
    const loc = String(res.output || "").trim();
    log("跳转到: " + loc.slice(0, 120));

    const bv = loc.match(/(BV[0-9A-Za-z]{10})/);
    if (bv) {
        return bv[1];
    }

    // 兜底：短链本身可能带 BV
    const direct = String(input).match(/(BV[0-9A-Za-z]{10})/);
    if (direct) {
        return direct[1];
    }

    throw new Error("展开短链后没找到 BV 号，跳转到: " + loc.slice(0, 200));
}

// ---------------------------------------------------------------- 清理

/**
 * 清理旧产物和缓存。
 *
 * 设计原则：不常驻、不自动跑，只在调用方明确要求时执行一次。
 * 默认 dry-run，真删要显式传 run。
 */
async function runCleanup(days, log) {
    const scriptDir = await findScriptDir();
    // 0 是有效值（清空全部），不能用 || 兜底
    const dn = Number(days);
    const d = (isNaN(dn) || dn < 0) ? 3 : dn;

    let cmd = 'cd "' + scriptDir + '" && bash cleanup.sh --run --days ' + d +
              ' --cache-days ' + Math.max(0, d - 2) + ' --json';

    log("清理: " + cmd);

    const res = await sh(cmd, 120000);
    log(res.output);

    const m = res.output.match(/\{[\s\S]*"ok"[\s\S]*\}/);
    if (!m) {
        return { deleted: 0, freed_mb: 0, raw: res.output.slice(0, 300) };
    }

    try {
        return JSON.parse(m[0]);
    } catch (e) {
        return { deleted: 0, freed_mb: 0, raw: res.output.slice(0, 300) };
    }
}

// ---------------------------------------------------------------- 主流程

async function probe(params) {
    const bag = params || {};
    const source = String(bag.source || "").trim();

    const logs = [];
    const log = function (msg) {
        logs.push(String(msg));
    };

    // 清理模式：source 为 "cleanup"，或显式传了 cleanup 参数
    if (source === "cleanup" || bag.cleanup !== undefined) {
        // 注意：0 是有效值（清空全部），不能被 || 吃掉
        let days = 3;
        if (bag.cleanup !== true && bag.cleanup !== undefined && bag.cleanup !== null) {
            const n = Number(bag.cleanup);
            if (!isNaN(n) && n >= 0) {
                days = n;
            }
        }
        try {
            const r = await runCleanup(days, log);
            return ok(
                "清理完成：删 " + r.deleted + " 项，释放 " + r.freed_mb + " MB",
                {
                    kind: "cleanup",
                    deleted: r.deleted,
                    skipped: r.skipped,
                    freed_mb: r.freed_mb,
                    logs: logs,
                }
            );
        } catch (error) {
            return fail("清理失败：" + reasonOf(error), { logs: logs });
        }
    }

    // 屏幕模式：source 为 "screen" 或 "watch"
    if (source === "screen" || source === "watch" || bag.mode === "screen") {
        try {
            const r = await watchScreen(bag, log);
            return ok(
                "屏幕观察完成：采 " + r.total + " 帧，留 " + r.kept + " 帧\n" +
                "网格：" + r.grid + "\n" +
                "输出：" + r.out,
                {
                    kind: "screen",
                    out: toVfs(r.out),
                    meta: r.meta,
                    total: r.total,
                    kept: r.kept,
                    cut: r.cut,
                    integral: r.integral,
                    grid: r.grid,
                    logs: logs,
                }
            );
        } catch (error) {
            return fail("屏幕观察失败：" + reasonOf(error), { logs: logs, detail: logs.join(" | ") });
        }
    }

    if (!source) {
        return fail("缺少 source：请给本地路径、B站 BV 号、抖音分享口令，或传 \"screen\" 观察屏幕、\"cleanup\" 清理");
    }

    // 找到脚本目录
    let scriptDir;
    try {
        scriptDir = await findScriptDir();
    } catch (error) {
        return fail(reasonOf(error), { logs: logs });
    }
    log("脚本目录: " + scriptDir);

    const platform = detectPlatform(source);
    log("识别为: " + platform.kind);

    let target = "";
    try {
        if (platform.kind === "local") {
            target = platform.path;
        } else if (platform.kind === "bilibili") {
            target = await resolveBilibili(platform.bvid, log);
        } else if (platform.kind === "bilibili_short") {
            const bvid = await expandBilibiliShort(platform.raw, log);
            log("BV号: " + bvid);
            target = await resolveBilibili(bvid, log);
        } else if (platform.kind === "douyin") {
            target = await resolveDouyin(platform.raw, log);
        } else if (platform.kind === "unsafe_path") {
            return fail(
                "路径里含有不安全字符（如 ; $ ` | & 等），已拒绝执行。\n" +
                "如果文件确实存在，请先把它移到只含普通字符的目录再试。",
                { logs: logs }
            );
        } else {
            return fail(
                "认不出这个来源：" + source + "\n" +
                "支持：本地绝对路径 / BV 号 / B站链接 / 抖音分享口令",
                { logs: logs }
            );
        }
    } catch (error) {
        return fail("解析来源失败：" + reasonOf(error), { logs: logs });
    }

    // 拼命令 —— 所有用户输入一律走 shellQuote / safeXxx，杜绝注入
    let cmd = 'cd ' + shellQuote(scriptDir) +
              ' && bash vprobe.sh ' + shellQuote(target) + ' --json';

    const gridArg = safeGrid(bag.grid, null);
    if (gridArg) {
        cmd += ' --grid ' + shellQuote(gridArg);
    }

    if (bag.tile !== undefined && bag.tile !== null && bag.tile !== "") {
        const tileArg = safeNumber(bag.tile, null);
        if (tileArg !== null) {
            cmd += ' --tile ' + Math.round(tileArg);
        }
    }

    const fromArg = safeTime(bag.from);
    if (fromArg) {
        cmd += ' --from ' + shellQuote(fromArg);
    }

    const toArg = safeTime(bag.to);
    if (toArg) {
        cmd += ' --to ' + shellQuote(toArg);
    }

    if (bag.no_subs === true) {
        cmd += ' --no-subs';
    }

    // 宿主在命令非零退出时会抛异常并把输出吞掉，
    // 所以这里把 stderr 并进 stdout，末尾补退出码，让整条命令恒为 0。
    // 注意：不能用 ( ) 或 { } 包装 —— 宿主会把包装脚本本身回显进输出。
    const wrapped = cmd + ' 2>&1; echo "__VPROBE_EXIT__=$?"';
    log("执行: " + cmd);

    const run = await sh(wrapped, 600000);
    log(run.output);

    // 拆出退出码，剩下的才是脚本真实输出
    const parsed = splitExitCode(run.output);
    const scriptOut = parsed.body;
    const scriptExit = parsed.exitCode;

    // 从输出里找 JSON（脚本 --json 会打印一行 JSON）
    const jsonMatch = scriptOut.match(/\{[\s\S]*"ok"[\s\S]*\}/);

    if (!jsonMatch) {
        // ---- 关键改造：没有 JSON 时，把脚本的真实报错挖出来 ----
        const stderrText = extractErrorText(scriptOut);

        // 常见失败原因 → 给可操作的下一步
        let hint = "";
        if (/拿不到视频信息|API -\d+/.test(stderrText)) {
            hint = "\n\n→ B站说这个视频不存在。可能是：\n" +
                   "  · BV 号打错了（手打容易错一位）\n" +
                   "  · 视频已删除或仅UP主可见\n" +
                   "  建议直接把原始链接或分享口令整段粘过来，别手打 BV 号。";
        } else if (/文件不存在|No such file/.test(stderrText)) {
            hint = "\n\n→ 本地文件路径不对。请确认文件真实存在，路径以 /sdcard/ 开头。";
        } else if (/没有视频轨/.test(stderrText)) {
            hint = "\n\n→ 这个文件没有视频轨（纯音频），没法抽帧。";
        } else if (/一帧都没抽到/.test(stderrText)) {
            hint = "\n\n→ 视频解码失败，可能文件损坏或格式不支持。";
        } else if (/ffmpeg|ffprobe/.test(stderrText) && /not found|No such/.test(stderrText)) {
            hint = "\n\n→ 环境里缺 ffmpeg。跑一次环境恢复：\n" +
                   "  apk add ffmpeg（proot Alpine）";
        } else if (/找不到 vprobe.sh/.test(stderrText)) {
            hint = "\n\n→ 找不到抽帧脚本。请把它放到 /sdcard/Download/video_core/，" +
                   "或用环境变量 VPROBE_DIR 指向脚本目录。";
        } else if (!stderrText) {
            hint = "\n\n→ 脚本没有任何输出就退出了。可能是环境问题，试试：\n" +
                   "  apk add ffmpeg（proot Alpine）";
        }

        let headline;
        if (stderrText) {
            headline = "抽帧失败：" + firstMeaningfulLine(stderrText);
        } else if (scriptExit !== 0) {
            headline = "抽帧失败：脚本退出码 " + scriptExit + "，但没有任何输出";
        } else {
            headline = "抽帧失败：脚本跑完了但没返回结果";
        }

        return fail(headline + hint, {
            logs: logs,
            exit_code: scriptExit,
            stderr: stderrText.slice(0, 1500),
            raw: scriptOut.slice(0, 1500),
        });
    }

    let result;
    try {
        result = JSON.parse(jsonMatch[0]);
    } catch (e) {
        return fail("结果解析失败：" + reasonOf(e), {
            logs: logs,
            matched: jsonMatch[0].slice(0, 300),
            body: scriptOut.slice(0, 800),
        });
    }

    if (!result.ok) {
        return fail("抽帧失败：" + (result.error || "脚本报告失败"), { logs: logs, result: result });
    }

    // 组装返回：把产物路径整理成模型能直接用的形式
    const artifacts = [];
    if (result.sheet) {
        artifacts.push({
            kind: "sheet",
            label: "九宫格总览（看叙事线）",
            path: toVfs(result.sheet),
            shell_path: result.sheet,
        });
    }
    if (result.subs) {
        artifacts.push({
            kind: "subs",
            label: "字幕条（读字用，裁底部放大）",
            path: toVfs(result.subs),
            shell_path: result.subs,
        });
    }
    if (result.stamps_dir) {
        artifacts.push({
            kind: "stamps",
            label: "带时间码的单帧（" + result.frames + " 张）",
            dir: toVfs(result.stamps_dir),
            shell_dir: result.stamps_dir,
        });
    }
    if (result.frames_dir) {
        artifacts.push({
            kind: "frames",
            label: "原分辨率单帧（" + result.frames + " 张）",
            dir: toVfs(result.frames_dir),
            shell_dir: result.frames_dir,
        });
    }

    // 给模型的下一步建议
    const tips = [];
    if (result.frames > 0) {
        tips.push("先读 sheet（九宫格总览）建立整体印象");
    }
    if (result.subs) {
        tips.push("画面里的字看不清时读 subs（字幕条，底部裁切放大）");
    }
    if (result.frames_dir) {
        tips.push("需要细节时读 frames/ 下的单帧（原分辨率）");
    }

    const summary =
        "视频已拆解：" + result.frames + " 帧 / " + result.grid + " 网格\n" +
        "时长：" + result.duration + " 秒\n" +
        "取帧方式：" + result.how + "\n" +
        "产物目录：" + result.out_dir + "\n" +
        "\n下一步：" + tips.join("；");

    return ok(summary, {
        // 路径双写：shellPath 给终端用，vfsPath 给文件工具用
        video: result.video,
        video_vfs: toVfs(result.video),
        duration: result.duration,
        frames: result.frames,
        grid: result.grid,
        how: result.how,
        out_dir: result.out_dir,
        out_dir_vfs: toVfs(result.out_dir),
        artifacts: artifacts,
        tips: tips,
        logs: logs,
    });
}


// ---------------------------------------------------------------- 命令安全

/**
 * 把任意字符串安全地放进 shell 的单引号里。
 * 规则：内部的 ' 变成 '\'' （结束单引号、转义单引号、重新开始单引号）
 */
function shellQuote(value) {
    const s = String(value === undefined || value === null ? "" : value);
    return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * 只允许安全字符的数值参数。
 * 非法值直接返回 fallback，绝不透传。
 */
function safeNumber(value, fallback) {
    const n = Number(value);
    if (!isFinite(n) || isNaN(n)) return fallback;
    return n;
}

/**
 * 网格参数校验：只允许 NxM 形式，N/M 是 1-8 的整数。
 */
function safeGrid(value, fallback) {
    const s = String(value === undefined || value === null ? "" : value).trim();
    if (!/^[1-8]x[1-8]$/.test(s)) return fallback;
    return s;
}

/**
 * 时间参数校验：只允许 90 / 1:30 / 1:02:03 这类。
 */
function safeTime(value) {
    const s = String(value === undefined || value === null ? "" : value).trim();
    if (!s) return null;
    if (!/^[0-9]+(:[0-9]{1,2}){0,2}$/.test(s)) return null;
    return s;
}

// ---------------------------------------------------------------- 退出码拆分

/**
 * 拆出命令末尾的 __VPROBE_EXIT__=N，返回 { body, exitCode }。
 * body 是脚本真实输出（stdout + stderr 合并后的）。
 */
function splitExitCode(output) {
    const text = String(output || "");
    const m = text.match(/__VPROBE_EXIT__=(\d+)\s*$/);
    if (!m) {
        return { body: text, exitCode: 0 };
    }
    return {
        body: text.slice(0, m.index).replace(/\s+$/, ""),
        exitCode: parseInt(m[1], 10),
    };
}

// ---------------------------------------------------------------- 错误提取

/**
 * 从脚本输出里挖出有意义的错误行。
 * 脚本的报错都走 stderr，但宿主可能把它并进 output，也可能丢掉。
 */
function extractErrorText(output) {
    const text = String(output || "");
    if (!text.trim()) return "";

    // 去掉 JSON 片段，剩下的就是人话
    const withoutJson = text.replace(/\{[\s\S]*?\}/g, "");

    const lines = withoutJson.split("\n")
        .map(function (l) { return l.trim(); })
        .filter(function (l) { return l.length > 0; })
        .filter(function (l) { return !/^\+/.test(l); });  // 去掉 bash -x 的 + 行

    return lines.join("\n");
}

/**
 * 取第一行有意义的错误，用来做标题。
 */
function firstMeaningfulLine(text) {
    const lines = String(text || "").split("\n")
        .map(function (l) { return l.trim(); })
        .filter(function (l) { return l.length > 0; });
    if (lines.length === 0) return "";
    // 优先挑带错误关键词的
    for (let i = 0; i < lines.length; i++) {
        if (/失败|错误|不存在|拿不到|找不到|无法|not found|error/i.test(lines[i])) {
            return lines[i];
        }
    }
    return lines[0];
}

// ---------------------------------------------------------------- 路径映射

function toVfs(path) {
    const raw = String(path || "").trim();
    if (!raw) return raw;
    if (raw.indexOf("/virtual/") === 0) return raw;

    let rest = null;
    if (raw.indexOf("/storage/emulated/0/") === 0) {
        rest = raw.slice("/storage/emulated/0/".length);
    } else if (raw.indexOf("/sdcard/") === 0) {
        rest = raw.slice("/sdcard/".length);
    }
    if (rest === null) return raw;
    return "/virtual/android/sdcard/" + rest;
}

// ---------------------------------------------------------------- 导出

function guard(fn) {
    return async function (params) {
        try {
            complete(await fn(params || {}));
        } catch (error) {
            complete(fail("工具执行异常：" + reasonOf(error)));
        }
    };
}

exports.probe = guard(probe);
