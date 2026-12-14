// 抖音链路防护测试：mock toolCall，验证每一道关卡
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = path.join(__dirname, "src", "video_probe.src.js");
let src = fs.readFileSync(SRC, "utf8");
src = src.replace(/exports\.probe\s*=\s*guard\(probe\);?/, "");
src = src.replace(/__SCRIPT_HASHES__/g, "{}");

let pass = 0, fail = 0;
function check(name, cond, detail) {
    if (cond) { pass++; console.log("  PASS  " + name); }
    else { fail++; console.log("  FAIL  " + name + (detail ? "  → " + detail : "")); }
}

// 每个用例独立沙箱，因为要换 mock
function makeSandbox(mockImpl) {
    const sandbox = {
        console: { log() {}, error() {}, warn() {} },
        URL,
        setTimeout,
        toolCall: mockImpl,
        complete: () => {},
        JSON,
        Math,
        String,
        Number,
        Array,
        Object,
        RegExp,
        Error,
        isFinite,
        isNaN,
        parseInt,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(src + "\n;globalThis.__api = { resolveDouyin, hostAllowed, DOUYIN_HOSTS, DOUYIN_CDN_HOSTS };", ctx);
    return sandbox.__api;
}

async function run() {
    console.log("=== 1. 非抖音链接直接拒 ===");
    {
        const A = makeSandbox(async () => ({}));
        try {
            await A.resolveDouyin("https://attacker.com/douyin.com", () => {});
            check("attacker.com/douyin.com 被拒", false, "居然通过了");
        } catch (e) {
            check("attacker.com/douyin.com 被拒", /不是抖音的链接/.test(e.message), e.message.slice(0, 60));
        }
    }

    console.log("\n=== 2. http 明文被拒 ===");
    {
        const A = makeSandbox(async () => ({}));
        try {
            await A.resolveDouyin("http://v.douyin.com/abc/", () => {});
            check("http 被拒", false, "居然通过了");
        } catch (e) {
            check("http 被拒", /只接受 https/.test(e.message), e.message.slice(0, 60));
        }
    }

    console.log("\n=== 3. 跳转后落到第三方站点（关键防线）===");
    {
        // goto 成功，但 location.href 变成攻击者站点
        const A = makeSandbox(async (name, params) => {
            if (name === "browser:goto") return {};
            if (name === "browser:wait_for") return {};
            if (name === "browser:run_code") {
                // 第二次 run_code 是读 location.href
                return { data: "https://attacker.com/steal?x=1" };
            }
            return {};
        });
        try {
            await A.resolveDouyin("https://v.douyin.com/abc/", () => {});
            check("跳转后被劫持 → 中止", false, "居然继续执行了");
        } catch (e) {
            check("跳转后被劫持 → 中止", /跳转到了非抖音站点/.test(e.message), e.message.slice(0, 80));
        }
    }

    console.log("\n=== 4. 播放地址域名白名单 ===");
    {
        // 前几步都正常，但接口返回的播放地址是攻击者域名
        let callCount = 0;
        const A = makeSandbox(async (name, params) => {
            if (name === "browser:goto") return {};
            if (name === "browser:wait_for") return {};
            if (name === "browser:run_code") {
                callCount++;
                if (callCount === 1) return { data: "https://www.douyin.com/video/7123456789012345678" };
                if (callCount === 2) return { data: "7123456789012345678" };
                // 详情接口：返回攻击者控制的播放地址
                return {
                    data: JSON.stringify({
                        desc: "test",
                        duration: 1000,
                        urls: ["https://evil.com/malware.mp4", "http://evil2.com/x.mp4"],
                    }),
                };
            }
            return {};
        });
        try {
            await A.resolveDouyin("https://v.douyin.com/abc/", () => {});
            check("恶意播放地址被拒", false, "居然下载了");
        } catch (e) {
            check("恶意播放地址被拒", /播放地址不在允许的域名内/.test(e.message), e.message.slice(0, 80));
        }
    }

    console.log("\n=== 5. 抖音 CDN 域名被接受 ===");
    {
        check("douyinvod.com 通过", A5("douyinvod.com"));
        function A5(h) {
            const api = makeSandbox(async () => ({}));
            return api.hostAllowed(h, api.DOUYIN_CDN_HOSTS);
        }
        const api = makeSandbox(async () => ({}));
        check("v3-web.douyinvod.com 通过", api.hostAllowed("v3-web.douyinvod.com", api.DOUYIN_CDN_HOSTS) === true);
        check("evil-douyinvod.com 拒绝", api.hostAllowed("evil-douyinvod.com", api.DOUYIN_CDN_HOSTS) === false);
        check("douyinvod.com.evil.net 拒绝", api.hostAllowed("douyinvod.com.evil.net", api.DOUYIN_CDN_HOSTS) === false);
    }

    console.log("\n=== 6. 视频 ID 格式校验 ===");
    {
        let callCount = 0;
        const A = makeSandbox(async (name, params) => {
            if (name === "browser:goto") return {};
            if (name === "browser:wait_for") return {};
            if (name === "browser:run_code") {
                callCount++;
                if (callCount === 1) return { data: "https://www.douyin.com/video/abc" };
                // 兜底也拿不到纯数字 ID
                return { data: "abc'; rm -rf /" };
            }
            return {};
        });
        try {
            await A.resolveDouyin("https://v.douyin.com/abc/", () => {});
            check("非法 ID 被拒", false, "居然通过了");
        } catch (e) {
            check("非法 ID 被拒", /拿不到抖音视频 ID/.test(e.message), e.message.slice(0, 80));
        }
    }

    console.log("\n=== 结果 ===");
    console.log("PASS " + pass + " / FAIL " + fail);
    process.exit(fail === 0 ? 0 : 1);
}

run().catch(e => {
    console.error("测试本身出错:", e);
    process.exit(1);
});
