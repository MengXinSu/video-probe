// 注入防护测试：模拟恶意输入，看会不会被拦
// 在 node 里直接加载源码里的纯函数部分做单测

const fs = require("fs");
const path = require("path");
const SRC = path.join(__dirname, "src", "video_probe.src.js");
let src = fs.readFileSync(SRC, "utf8");

// 砍掉运行时依赖（toolCall/complete 等），只保留纯函数
// 简单做法：把 exports 那行去掉，然后 eval
src = src.replace(/exports\.probe\s*=\s*guard\(probe\);?/, "");
src = src.replace(/__SCRIPT_HASHES__/g, "{}");

// 提供最小桩
const sandbox = {
    console,
    URL,
    setTimeout,
    toolCall: async () => ({}),
    complete: () => {},
};

const vm = require("vm");
const ctx = vm.createContext(sandbox);
vm.runInContext(src + "\n;globalThis.__api = { detectPlatform, hostAllowed, firstUrlHost, urlParts, shellQuote, safeGrid, safeTime, safeNumber, DOUYIN_HOSTS, BILI_HOSTS };", ctx);

const A = sandbox.__api;

let pass = 0, fail = 0;
function check(name, cond, detail) {
    if (cond) { pass++; console.log("  PASS  " + name); }
    else { fail++; console.log("  FAIL  " + name + (detail ? "  → " + detail : "")); }
}

console.log("=== 1. host 白名单（审核第 1 条核心）===");

// 这是原始漏洞：文本里含 douyin.com 就算抖音
check("attacker.com/douyin.com 不被识别为抖音",
    A.detectPlatform("https://attacker.com/douyin.com").kind === "unknown_host",
    "实际 " + A.detectPlatform("https://attacker.com/douyin.com").kind);

check("douyin.com.attacker.com 不被识别为抖音",
    A.detectPlatform("https://douyin.com.attacker.com/x").kind === "unknown_host",
    "实际 " + A.detectPlatform("https://douyin.com.attacker.com/x").kind);

check("真抖音短链被识别",
    A.detectPlatform("https://v.douyin.com/abc123/").kind === "douyin");

check("真抖音主站被识别",
    A.detectPlatform("https://www.douyin.com/video/123").kind === "douyin");

check("子域名 www.douyin.com.evil.net 被拒",
    A.detectPlatform("https://www.douyin.com.evil.net/").kind === "unknown_host");

console.log("\n=== 2. hostAllowed 边界 ===");
check("douyin.com == douyin.com", A.hostAllowed("douyin.com", A.DOUYIN_HOSTS) === true);
check("v.douyin.com 通过", A.hostAllowed("v.douyin.com", A.DOUYIN_HOSTS) === true);
check("notdouyin.com 拒绝", A.hostAllowed("notdouyin.com", A.DOUYIN_HOSTS) === false);
check("douyin.com.evil 拒绝", A.hostAllowed("douyin.com.evil", A.DOUYIN_HOSTS) === false);
check("空 host 拒绝", A.hostAllowed("", A.DOUYIN_HOSTS) === false);

console.log("\n=== 3. 命令注入（shellQuote）===");
const evil = '"; rm -rf /tmp/canary; echo "';
const quoted = A.shellQuote(evil);
check("双引号被单引号包裹", quoted.startsWith("'") && quoted.endsWith("'"), quoted);
check("内部单引号被转义", A.shellQuote("a'b").indexOf("'\\''") > 0, A.shellQuote("a'b"));

// 关键：用 sh -c 验证，引号后的内容不会被当命令执行
const { execSync } = require("child_process");
const canary = "/tmp/canary_inject_test";
try {
    execSync("mkdir -p " + canary);
    execSync("echo safe > " + canary + "/marker");
    execSync("sh -c 'echo ' + " + quoted);
    check("canary 目录存活", fs.existsSync(canary + "/marker"));
} catch (e) {
    check("canary 目录存活", false, e.message);
} finally {
    try { execSync("rm -rf " + canary); } catch (e) {}
}

console.log("\n=== 4. 参数校验 ===");
check("grid 正常值通过", A.safeGrid("4x4", null) === "4x4");
check("grid 注入被拒", A.safeGrid("3x3; rm -rf /", null) === null);
check("grid 超范围被拒", A.safeGrid("9x9", null) === null);
check("time 正常值通过", A.safeTime("1:30") === "1:30");
check("time 注入被拒", A.safeTime("1:30; id") === null);
check("number 注入被拒", A.safeNumber("12; id", null) === null);
check("number NaN 被拒", A.safeNumber("abc", null) === null);

console.log("\n=== 5. 本地路径 ===");
check("含 $ 的路径被拒",
    A.detectPlatform("/sdcard/$(whoami).mp4").kind === "unsafe_path");
check("含反引号的路径被拒",
    A.detectPlatform("/sdcard/`id`.mp4").kind === "unsafe_path");
check("普通路径通过",
    A.detectPlatform("/sdcard/Download/a.mp4").kind === "local");
check("文件名带 BV 不被当B站",
    A.detectPlatform("/sdcard/Download/BV1xx411c7mD.mp4").kind === "local");

console.log("\n=== 6. B站 ===");
check("b23.tv 短链被识别",
    A.detectPlatform("https://b23.tv/abc").kind === "bilibili_short");
check("假 b23.tv 被拒",
    A.detectPlatform("https://b23.tv.evil.com/x").kind === "unknown_host");
check("完整B站链接带 BV 直接识别",
    A.detectPlatform("https://www.bilibili.com/video/BV1xx411c7mD").kind === "bilibili");

console.log("\n=== 7. 审核复审项 ===");
const srcRaw = fs.readFileSync(SRC, "utf8");
check("源码里没有 VPROBE_DIR 读取", srcRaw.indexOf('"$VPROBE_DIR"') < 0 && srcRaw.indexOf("resolvedScriptDir") < 0);
check("findScriptDir 每次都 verifyScripts", /await ensureScripts\(\);\s*\n\s*await verifyScripts\(dir\);/.test(srcRaw));
check("调用脚本走全路径", srcRaw.indexOf("bash ' + shellQuote(scriptDir + '/vprobe.sh')") >= 0);
check("屏幕模式 try/finally 清理 shotDir", /finally \{\s*\n\s*await sh\('rm -rf ' \+ shellQuote\(shotDir\), 10000\);/.test(srcRaw));
check("safeTime 放行 1:08", A.safeTime("1:08") === "1:08");

const vprobeSh = fs.readFileSync(path.join(__dirname, "toolpkg", "vprobe.sh"), "utf8");
check("vprobe.sh 无 node -e 内联", vprobeSh.indexOf("node -e") < 0);
check("to_seconds 十进制解析", vprobeSh.indexOf("10#$p") >= 0);

console.log("\n=== 8. 无 URL 环境（插件运行时）===");
const sbNoUrl = { console, setTimeout, toolCall: async () => ({}), complete: () => {} };
const ctx2 = vm.createContext(sbNoUrl);
vm.runInContext(src + "\n;globalThis.__api2 = { detectPlatform, firstUrlHost, urlParts };", ctx2);
const B = sbNoUrl.__api2;

check("urlParts 拆 host", B.urlParts("https://www.douyin.com/video/1").hostname === "www.douyin.com");
check("urlParts 去端口", B.urlParts("https://www.douyin.com:443/video/1").hostname === "www.douyin.com");
check("userinfo 不能冒充", B.urlParts("https://douyin.com@evil.com/x").hostname === "evil.com");
check("反斜杠不能冒充", B.urlParts("https://evil.com\\@douyin.com/").hostname === "evil.com");
check("无 URL 时能识别抖音链接", B.detectPlatform("https://www.douyin.com/video/7428858588996685056").kind === "douyin");
check("无 URL 时能识别 B站链接", B.detectPlatform("https://www.bilibili.com/video/BV1xx411c7mD").kind === "bilibili");
check("无 URL 时 attacker.com/douyin.com 仍被拒", B.detectPlatform("https://attacker.com/douyin.com").kind === "unknown_host");

console.log("\n=== 9. ffmpeg 不抢 stdin ===");
const nonCommentFfmpeg = function (text) {
    return text.split("\n").filter(function (l) { return !/^\s*#/.test(l) && /\bffmpeg\b/.test(l); });
};
const vf = nonCommentFfmpeg(vprobeSh);
const sf = nonCommentFfmpeg(fs.readFileSync(path.join(__dirname, "toolpkg", "screencap.sh"), "utf8"));
check("vprobe.sh 的 ffmpeg 都带 -nostdin", vf.length > 0 && vf.every(function (l) { return l.indexOf("ffmpeg -nostdin") >= 0; }));
check("screencap.sh 的 ffmpeg 都带 -nostdin", sf.length > 0 && sf.every(function (l) { return l.indexOf("ffmpeg -nostdin") >= 0; }));

console.log("\n=== 结果 ===");
console.log("PASS " + pass + " / FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
