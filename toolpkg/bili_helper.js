#!/usr/bin/env node
// ============================================================================
// bili_helper.js —— B 站请求助手（固定程序）
//
// 由插件释放到 App 私有目录（与 vprobe.sh 同目录），随其他脚本一起做 sha256 校验。
// vprobe.sh 通过 argv 传参调用，远端返回的数据（bvid / cid / 播放地址）不会
// 嵌进任何源码里：
//
//   node bili_helper.js view    <bvid>        → JSON {cid,title,duration}
//   node bili_helper.js playurl <bvid> <cid>  → 播放直链
//   node bili_helper.js parse   <cid|title>   ← 从 stdin 读 view 的 JSON，输出指定字段
//   node bili_helper.js head    <url>         → Content-Length（没有就空输出）
//
// 出错时往 stderr 打消息并以非 0 退出。
// ============================================================================

const COMMON_HEADERS = {
    "user-agent": "Mozilla/5.0",
    "referer": "https://www.bilibili.com/",
};

function die(message) {
    process.stderr.write(String(message) + "\n");
    process.exit(1);
}

async function main() {
    const cmd = process.argv[2] || "";
    const arg1 = process.argv[3] || "";
    const arg2 = process.argv[4] || "";

    if (cmd === "view") {
        if (!/^BV[0-9A-Za-z]{10}$/.test(arg1)) {
            die("无效的 BV 号");
        }
        const r = await fetch(
            "https://api.bilibili.com/x/web-interface/view?bvid=" + encodeURIComponent(arg1),
            { headers: COMMON_HEADERS }
        );
        const d = await r.json();
        if (d.code !== 0) {
            die("API " + d.code + " " + d.message);
        }
        const v = d.data || {};
        const cid = v.pages && v.pages[0] ? v.pages[0].cid : v.cid;
        process.stdout.write(JSON.stringify({ cid: cid, title: v.title, duration: v.duration }));
        return;
    }

    if (cmd === "playurl") {
        if (!/^BV[0-9A-Za-z]{10}$/.test(arg1)) {
            die("无效的 BV 号");
        }
        if (!/^[0-9]+$/.test(arg2)) {
            die("无效的 cid");
        }
        const api =
            "https://api.bilibili.com/x/player/playurl?bvid=" + encodeURIComponent(arg1) +
            "&cid=" + encodeURIComponent(arg2) +
            "&qn=80&fnval=1&platform=pc&high_quality=1";
        const r = await fetch(api, { headers: COMMON_HEADERS });
        const d = await r.json();
        if (d.code !== 0) {
            die("playurl " + d.code);
        }
        const u = d.data && d.data.durl && d.data.durl[0];
        if (!u) {
            die("没有直链（可能需要登录或只有 dash 流）");
        }
        process.stdout.write(String(u.url));
        return;
    }

    if (cmd === "parse") {
        // 从 stdin 读 JSON，取出指定字段（cid / title）—— 供 shell 侧调用，
        // 取代以前内联在 vprobe.sh 里的 node -e 代码。
        if (arg1 !== "cid" && arg1 !== "title") {
            die("无效字段");
        }
        let s = "";
        for await (const chunk of process.stdin) {
            s += chunk;
        }
        let d;
        try {
            d = JSON.parse(s);
        } catch (e) {
            die("解析失败");
        }
        const v = d && d[arg1];
        if (v === undefined || v === null) {
            die("缺少字段 " + arg1);
        }
        process.stdout.write(String(v));
        return;
    }

    if (cmd === "head") {
        if (!/^https:\/\//i.test(arg1)) {
            die("只接受 https 地址");
        }
        try {
            const r = await fetch(arg1, { method: "HEAD", headers: COMMON_HEADERS });
            const n = r.headers.get("content-length");
            if (n) {
                process.stdout.write(String(n));
            }
        } catch (e) {
            // 拿不到远端大小就空输出，调用方会退回到 ffprobe 校验
        }
        return;
    }

    die("未知命令：" + cmd);
}

main().catch(function (e) {
    die(e && e.message ? e.message : String(e));
});
