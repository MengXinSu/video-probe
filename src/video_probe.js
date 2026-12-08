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
 * 顺序：环境变量 → 常见位置 → 当前工作目录。
 */
async function findScriptDir() {
    if (resolvedScriptDir) {
        return resolvedScriptDir;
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

    // 4. 常见工作区结构（Operit 的 projects/ 子目录）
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
        "找不到 vprobe.sh。请把它放到以下任一位置：" + SCRIPT_CANDIDATES.join(" / ") +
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

    // 本地文件：拒绝含 shell 元字符的路径（防注入）
    if (text.indexOf("/") === 0) {
        if (/[`$;|&<>(){}\[\]!*?~#\n\r]/.test(text)) {
            return { kind: "unsafe_path", raw: text };
        }
        return { kind: "local", path: text };
    }

    return { kind: "unknown", raw: text };
}
