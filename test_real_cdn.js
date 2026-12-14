// 用真实抓包数据验证 CDN 白名单（防止误杀真实链接）
// 数据来源：2026-12-14 用一条公开抖音分享链接实测，接口返回 4 个播放地址，
// host 记录在下面。链接本身已去掉，只留域名用于回归。

const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = path.join(__dirname, "src", "video_probe.src.js");
let src = fs.readFileSync(SRC, "utf8");
src = src.replace(/exports\.probe\s*=\s*guard\(probe\);?/, "");
src = src.replace(/__SCRIPT_HASHES__/g, "{}");

const sandbox = {
    console, URL, setTimeout, toolCall: async () => ({}), complete: () => {},
    JSON, Math, String, Number, Array, Object, RegExp, Error, isFinite, isNaN, parseInt,
};
const ctx = vm.createContext(sandbox);
vm.runInContext(src + "\n;globalThis.__api = { hostAllowed, DOUYIN_CDN_HOSTS, DOUYIN_HOSTS };", ctx);
const A = sandbox.__api;

let pass = 0, fail = 0;
function check(name, cond, detail) {
    if (cond) { pass++; console.log("  PASS  " + name); }
    else { fail++; console.log("  FAIL  " + name + (detail ? "  → " + detail : "")); }
}

// 真实抓到的 4 个播放地址 host
const REAL_HOSTS = [
    "v5-default.365yg.com",
    "v5-se-ex-mc-default.365yg.com",
    "api-play-hl.amemv.com",
    "api-hl.amemv.com",
];

console.log("=== 真实抖音播放地址必须全部放行 ===");
for (const h of REAL_HOSTS) {
    check(h, A.hostAllowed(h, A.DOUYIN_CDN_HOSTS) || A.hostAllowed(h, A.DOUYIN_HOSTS));
}

console.log("\n=== 恶意域名必须全部拦截 ===");
const EVIL = [
    "evil.com",
    "365yg.com.evil.net",
    "not365yg.com",
    "amemv.com.attacker.io",
    "evil-amemv.com",
];
for (const h of EVIL) {
    check(h, A.hostAllowed(h, A.DOUYIN_CDN_HOSTS) === false);
}

console.log("\n=== 结果 ===");
console.log("PASS " + pass + " / FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
