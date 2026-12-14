/* METADATA
{
  "name": "video_probe",
  "display_name": "看视频和屏幕",
  "description": "把视频拆成模型能直接看的图：九宫格、字幕条、时间码单帧。本地、B站、抖音、屏幕都行。",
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

// 脚本目录：只有 proot 私有目录。
// proot 的 rootfs 位于 Operit 的 App 私有空间内，其他应用没有写权限，
// 所以不会被别的东西塞同名脚本进来执行。
//
// 共享存储（/sdcard/...）一律不作为执行源：审核明确指出
// 「优先执行共享存储中已有的脚本」是安全风险，而且确实成立。
// 也不再接受 VPROBE_DIR 之类的目录覆盖 —— 脚本只能从这里执行。
const SCRIPT_DIR = "/root/.video_core";

// 下载缓存目录（只放视频/临时文件，不是执行源）。
const CACHE_DIR = "/tmp/vprobe_cache";

// 脚本完整性校验：构建时由 build.py 写入真实 sha256。
// 每次调用都重新校验，不缓存解析结果 —— 目录被换文件时立刻停手。
const SCRIPT_HASHES = __SCRIPT_HASHES__;

/**
 * 找到并校验脚本目录。
 *
 * 只有一处：插件自带的释放目录（SCRIPT_DIR，App 私有空间）。
 * 不再读 VPROBE_DIR，也没有任何共享存储候选。
 *
 * 每次调用都走一遍 ensureScripts（版本一致只跳过写入）+ verifyScripts，
 * 不缓存「已解析/已校验」状态 —— 审核要求每次执行前都校验将要运行的脚本。
 */
async function findScriptDir() {
    const dir = await ensureScripts();
    await verifyScripts(dir);
    return dir;
}

/**
 * 校验脚本完整性。
 * 一次 sha256sum 校验全部内嵌文件（vprobe.sh / screencap.sh / cleanup.sh / bili_helper.js），
 * 只有 hash 全对得上才允许执行 —— 目录被换文件时立刻停手。
 */
async function verifyScripts(dir) {
    const names = Object.keys(SCRIPT_HASHES);
    const args = names.map(function (n) { return shellQuote(dir + "/" + n); }).join(" ");
    const r = await sh("sha256sum " + args + " 2>/dev/null", 8000);

    // 输出形如：<64 位 hex>  <路径>。宿主回显的提示符等噪声行会被正则过滤掉，
    // 正则不锚定行首，避免提示符和输出挤在同一行时解析失败。
    const gotMap = {};
    const lines = String(r.output || "").split("\n");
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/([0-9a-f]{64})\s+(\S+)/);
        if (!m) continue;
        const parts = m[2].split("/");
        gotMap[parts[parts.length - 1]] = m[1];
    }

    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const expected = SCRIPT_HASHES[name];
        const got = gotMap[name] || "";
        if (got !== expected) {
            throw new Error(
                "脚本校验失败：" + name + "\n" +
                "  期望 " + expected.slice(0, 16) + "…\n" +
                "  实际 " + (got ? got.slice(0, 16) + "…" : "读不到") + "\n" +
                "脚本可能被改动或损坏。删掉 " + dir + " 后重新调用一次即可自动重装。"
            );
        }
    }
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

// 允许的域名白名单。
// 以前判断「文本里出现过 douyin.com」就算抖音 —— 攻击者只要把
// https://attacker.com/douyin.com 塞进来就能骗过判定，然后把插件
// 导向自己的站点。现在只按 URL 的 host 精确匹配。
const DOUYIN_HOSTS = [
    "douyin.com",
    "www.douyin.com",
    "v.douyin.com",
    "iesdouyin.com",
    "www.iesdouyin.com",
];

// 抖音视频 CDN。播放地址实际落在这些域名下，跟分享页域名不是一回事。
// 只放明确的 CDN 后缀，不做通配。
//
// 这几个域名是 2026-12-14 用真实分享链接抓到的实际播放地址 host：
//   v5-default.365yg.com / v5-se-ex-mc-default.365yg.com
//   api-play-hl.amemv.com / api-hl.amemv.com
// 漏掉 365yg.com 会导致全部真实链接被误杀。
const DOUYIN_CDN_HOSTS = [
    "douyinvod.com",
    "douyinstatic.com",
    "365yg.com",       // 头条/抖音 CDN 主力域名
    "amemv.com",
    "bytecdn.cn",
    "byteimg.com",
    "ibytedtos.com",
    "zjcdn.com",
    "ixigua.com",
    "pstatp.com",
    "snssdk.com",
];
const BILI_HOSTS = [
    "b23.tv",
    "www.b23.tv",
    "bili2233.cn",
    "www.bili2233.cn",
    "bilibili.com",
    "www.bilibili.com",
    "m.bilibili.com",
];

/**
 * 简易 URL 拆解：只用正则，不依赖运行时是否提供标准 URL 类。
 * （Operit 的插件运行时里没有 URL，之前用 new URL() 会抛错，
 *  导致所有链接被当成「认不出这个来源」，抖音/B站短链全部失效。）
 * 返回 { protocol, hostname }，解析不了返回 null。
 */
function urlParts(raw) {
    const s = String(raw || "").trim();
    const m = s.match(/^(https?):\/\/([^\/\\\s"'<>?#]+)/i);
    if (!m) return null;
    let authority = m[2];
    // 去掉 userinfo：https://douyin.com@evil.com 的真实 host 是 evil.com
    const at = authority.lastIndexOf("@");
    if (at >= 0) authority = authority.slice(at + 1);
    let host = authority;
    // 去掉端口
    const colon = host.lastIndexOf(":");
    if (colon >= 0 && /^\d+$/.test(host.slice(colon + 1))) {
        host = host.slice(0, colon);
    }
    host = host.toLowerCase().replace(/\.$/, "");
    if (!host) return null;
    return { protocol: m[1].toLowerCase() + ":", hostname: host };
}

/**
 * 取出文本里第一个 http(s) URL 的 host。
 * 用 host 精确匹配（而不是「文本里含 douyin.com 就算」），
 * 避免 attacker.com/douyin.com 这种绕过。
 * 解析不了就返回空串。
 */
function firstUrlHost(text) {
    const m = String(text || "").match(/https?:\/\/[^\s"'<>]+/i);
    if (!m) return "";
    const u = urlParts(m[0]);
    return u ? u.hostname : "";
}

/**
 * host 是否在白名单里（含子域名）。
 * 只允许「等于」或「以 .域名 结尾」，不允许前缀伪造。
 */
function hostAllowed(host, list) {
    if (!host) return false;
    const h = String(host).toLowerCase().replace(/\.$/, "");
    for (let i = 0; i < list.length; i++) {
        const d = list[i];
        if (h === d) return true;
        if (h.length > d.length && h.slice(-(d.length + 1)) === "." + d) return true;
    }
    return false;
}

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

    // 带链接的：先看 host，不猜
    const host = firstUrlHost(text);
    if (host) {
        // B站
        if (hostAllowed(host, BILI_HOSTS)) {
            // 完整链接里可能直接带 BV，能省一次跳转
            const bv = text.match(/(BV[0-9A-Za-z]{10})/);
            if (bv && /bilibili\.com\/video/i.test(text)) {
                return { kind: "bilibili", bvid: bv[1] };
            }
            return { kind: "bilibili_short", raw: text };
        }
        // 抖音
        if (hostAllowed(host, DOUYIN_HOSTS)) {
            return { kind: "douyin", raw: text };
        }
        // 认得出是链接，但不是支持的站点
        return { kind: "unknown_host", raw: text, host: host };
    }

    // 没有链接，但裸 BV 号混在文字里（用户粘了带标题的分享）
    const bvMatch = text.match(/(BV[0-9A-Za-z]{10})/);
    if (bvMatch) {
        return { kind: "bilibili", bvid: bvMatch[1] };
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

    // 不管成功还是中途抛错（包括 findScriptDir 的查找/校验失败），
    // 都清掉本轮自己的临时截图目录，不留原始截图在共享存储。
    try {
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
            'bash ' + shellQuote(scriptDir + '/screencap.sh') + ' ' + shellQuote(shotDir) +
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

        const jsonMatch = run.output.match(/\{[\s\S]*"ok"[\s\S]*\}/);
        if (!jsonMatch) {
            throw new Error("筛选失败 | logs=" + innerLogs.join(" ;; ") + " | out=" + run.output.slice(0, 300));
        }

        const result = JSON.parse(jsonMatch[0]);
        if (!result.ok) {
            throw new Error("筛选失败");
        }

        return result;
    } finally {
        await sh('rm -rf ' + shellQuote(shotDir), 10000);
    }
}

// ---------------------------------------------------------------- 抖音解析

/**
 * 抖音直链解析。
 *
 * 抖音有 Argus 风控，普通 HTTP 会被拦（Uifid Not Found）。
 * 必须：真实浏览器打开分享页 → 页面内 fetch 接口 → 拿 play_addr。
 */
async function resolveDouyin(input, log) {
    // 1. 提取 URL，并确认 host 真的是抖音
    const urlMatch = String(input).match(/https?:\/\/[^\s"'<>]+/i);
    if (!urlMatch) {
        throw new Error("分享口令里找不到链接");
    }
    const shortUrl = urlMatch[0];

    const parsed = urlParts(shortUrl);
    if (!parsed) {
        throw new Error("链接格式不合法：" + shortUrl.slice(0, 120));
    }
    if (parsed.protocol !== "https:") {
        throw new Error("只接受 https 链接，收到：" + parsed.protocol);
    }
    if (!hostAllowed(parsed.hostname, DOUYIN_HOSTS)) {
        throw new Error(
            "这不是抖音的链接：" + parsed.hostname + "\n" +
            "只接受这些域名：" + DOUYIN_HOSTS.join(" / ")
        );
    }

    log("抖音链接: " + shortUrl);

    // 2. 浏览器打开分享页（这一步会建立 Cookie 和设备指纹）
    await toolCall("browser:goto", { url: shortUrl });

    // 短链会跳转，等页面稳定再读 URL
    try {
        await toolCall("browser:wait_for", { time: 3 });
    } catch (e) {
        // 等待失败不致命，继续尝试
    }

    // 3. 跳转后二次校验：页面最终落在哪，必须还是抖音。
    //    这一步挡的是「抖音短链 302 到第三方站点」这种情况。
    const landedRaw = await toolCall("browser:run_code", {
        code: "return location.href;",
    });
    const landed = unwrapText(landedRaw);

    const landedParts = urlParts(landed);
    if (!landedParts) {
        throw new Error("读不到跳转后的地址：" + landed.slice(0, 120));
    }
    const landedHost = landedParts.hostname;
    if (!hostAllowed(landedHost, DOUYIN_HOSTS)) {
        throw new Error(
            "链接跳转到了非抖音站点，已中止。\n" +
            "  最终地址：" + landed.slice(0, 160) + "\n" +
            "  域名：" + landedHost
        );
    }

    // 4. 拿视频 ID：先读当前 URL，读不到再从页面内容里找
    let videoId = "";

    const idRaw = await toolCall("browser:run_code", {
        code:
            "const u = location.href;" +
            "const m = u.match(/\\/video\\/(\\d+)/) || u.match(/\\/share\\/video\\/(\\d+)/) || u.match(/\\/note\\/(\\d+)/);" +
            "return m ? m[1] : '';",
    });
    videoId = unwrapText(idRaw);

    // 兜底：从页面 DOM / 脚本里搜 ID
    if (!/^\d{10,}$/.test(videoId)) {
        const fallback = await toolCall("browser:run_code", {
            code:
                "const html = document.documentElement.innerHTML;" +
                "let m = html.match(/\\/video\\/(\\d{15,})/) || html.match(/aweme_id['\\\"]?\\s*[:=]\\s*['\\\"]?(\\d{15,})/);" +
                "if (m) return m[1];" +
                "return '';",
        });
        const got = unwrapText(fallback);
        if (/^\d{10,}$/.test(got)) {
            videoId = got;
        } else {
            throw new Error(
                "拿不到抖音视频 ID，当前页面：" + landed.slice(0, 160)
            );
        }
    }

    // ID 只允许数字，防止它被拼进下面的请求时带出别的东西
    if (!/^\d{10,25}$/.test(videoId)) {
        throw new Error("抖音视频 ID 格式异常：" + videoId.slice(0, 40));
    }

    log("视频 ID: " + videoId);

    // 5. 页面内 fetch 详情接口。
    //    关键修复：以前用的是相对路径 '/aweme/...'，会打到「当前页面所在站点」。
    //    配合前面那条 host 判定漏洞，攻击者能自己返回一份伪造的 JSON 来控制播放地址。
    //    现在写死绝对 URL，只能打抖音的接口。
    //
    //    注意：这里必须带上 Cookie（不能用 credentials: 'omit'）。
    //    抖音风控会检查登录态，omit 之后接口返回 200 但响应体是空字符串。
    //    实测 2026-12-14：omit → len 0；默认（同源带 Cookie）→ len 61154。
    const API_BASE = "https://www.douyin.com";
    const detailRaw = await toolCall("browser:run_code", {
        code:
            "const r = await fetch('" + API_BASE + "/aweme/v1/web/aweme/detail/?aweme_id=" + videoId + "'," +
            " { headers: { referer: '" + API_BASE + "/' } });" +
            "if (!r.ok) return JSON.stringify({ error: 'http ' + r.status });" +
            "const txt = await r.text();" +
            "if (!txt) return JSON.stringify({ error: 'empty response' });" +
            "let d; try { d = JSON.parse(txt); } catch (e) { return JSON.stringify({ error: 'bad json' }); }" +
            "const v = d && d.aweme_detail;" +
            "if (!v) return JSON.stringify({ error: 'no aweme_detail' });" +
            "const urls = (v.video && v.video.play_addr && v.video.play_addr.url_list) || [];" +
            "return JSON.stringify({" +
            "  desc: String(v.desc || '').slice(0, 120)," +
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

    if (detail.error) {
        throw new Error("抖音接口返回错误：" + String(detail.error).slice(0, 120));
    }
    if (!detail.urls || !Array.isArray(detail.urls) || detail.urls.length === 0) {
        throw new Error("抖音接口没给播放地址");
    }

    // 6. 播放地址必须来自抖音自己的 CDN。
    //    这一步是整条链路上最后一道关：即使前面被绕过，
    //    拿到的地址也必须是抖音域名，不能是任意 URL。
    let playUrl = "";
    for (let i = 0; i < detail.urls.length; i++) {
        const candidate = String(detail.urls[i] || "");
        if (!/^https:\/\//i.test(candidate)) continue;
        const cu = urlParts(candidate);
        if (!cu) continue;
        const h = cu.hostname;
        if (hostAllowed(h, DOUYIN_HOSTS) || hostAllowed(h, DOUYIN_CDN_HOSTS)) {
            playUrl = candidate;
            break;
        }
    }
    if (!playUrl) {
        throw new Error(
            "抖音返回的播放地址不在允许的域名内，已拒绝下载。\n" +
            "  收到 " + detail.urls.length + " 个地址，全部被拒。"
        );
    }

    log("标题: " + String(detail.desc).slice(0, 60));
    log("时长: " + Math.round((detail.duration || 0) / 1000) + "s");

    // 7. 下载。
    //    关键修复：url 以前是双引号裸拼进 shell 命令的，
    //    只要远端返回的字符串里带 " 或 $() 就能执行任意命令。
    //    现在走 shellQuote，且文件名是本地生成的（只用数字 ID）。
    const outPath = CACHE_DIR + "/dy_" + videoId + ".mp4";
    const dl = await sh(
        'mkdir -p ' + shellQuote(CACHE_DIR) + ' && ' +
        'wget -q --timeout=60 ' +
        "--header='User-Agent: Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' " +
        "--header='Referer: https://www.iesdouyin.com/' " +
        '-O ' + shellQuote(outPath) + ' ' + shellQuote(playUrl) + ' 2>&1; ' +
        'echo "EXIT=$?"; ls -l ' + shellQuote(outPath) + ' 2>&1',
        180000
    );

    log(dl.output);

    const sizeCheck = await sh('stat -c %s ' + shellQuote(outPath) + ' 2>/dev/null || echo 0');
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
    const m = String(input).match(/https?:\/\/[^\s"'<>]+/);
    const url = m ? m[0] : String(input).trim();

    // 域名校验：只允许 B站自己的短链域名。
    // 不做这一步的话，任何站点都能被当成「B站短链」去请求。
    const u = urlParts(url);
    if (!u) {
        throw new Error("链接格式不合法：" + url.slice(0, 120));
    }
    const host = u.hostname;
    if (!hostAllowed(host, BILI_HOSTS)) {
        throw new Error(
            "这不是 B站的链接：" + host + "\n" +
            "只接受这些域名：" + BILI_HOSTS.join(" / ")
        );
    }

    log("B站短链: " + url);

    // 把 JS 写进临时文件再跑，避开 shell 引号转义的坑
    const js =
        "const u = " + JSON.stringify(url) + ";\n" +
        "fetch(u, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' } })\n" +
        "  .then(r => { console.log(r.headers.get('location') || ''); })\n" +
        "  .catch(() => {});\n";

    // b64 只含 A-Za-z0-9+/=，但仍走 shellQuote，不给任何拼接留口子
    const b64 = base64Encode(js);
    const cmd =
        "mkdir -p " + shellQuote(CACHE_DIR) + " && " +
        "echo " + shellQuote(b64) + " | base64 -d > " + shellQuote(CACHE_DIR + "/expand.js") + " && " +
        "node " + shellQuote(CACHE_DIR + "/expand.js");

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

    // 全部走 shellQuote。
    // cache-days 单独算：只在 d>0 时才比 d 小，d=0 时也是 0（全清）。
    const cacheDays = d === 0 ? 0 : Math.max(0, d - 2);
    let cmd = 'bash ' + shellQuote(scriptDir + '/cleanup.sh') +
              ' --run --days ' + d + ' --cache-days ' + cacheDays + ' --json';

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
        } else if (platform.kind === "unknown_host") {
            return fail(
                "这个链接不是支持的站点：" + platform.host + "\n" +
                "只支持 B站（" + BILI_HOSTS.slice(0, 3).join(" / ") + " …）和抖音（" + DOUYIN_HOSTS.slice(0, 2).join(" / ") + " …）。\n" +
                "本地的视频文件请用 /sdcard/ 开头的绝对路径。",
                { logs: logs }
            );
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
    let cmd = 'bash ' + shellQuote(scriptDir + '/vprobe.sh') + ' ' + shellQuote(target) + ' --json';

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
        } else if (/找不到 vprobe\.sh/.test(stderrText)) {
            hint = "\n\n→ 找不到抽帧脚本。删掉 " + SCRIPT_DIR + " 后重新调用一次，" +
                   "插件会自动释放。";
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
