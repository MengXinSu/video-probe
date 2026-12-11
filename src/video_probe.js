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

// ---------------------------------------------------------------- 内嵌脚本

// 三个 shell 脚本随包分发，首次运行时释放到设备。
// 由 build.py 注入，勿手改。要改脚本请改 toolpkg/*.sh 再重新构建。
const EMBEDDED_SCRIPTS = {
    "vprobe.sh": "#!/bin/bash\n# ============================================================================\n# vprobe.sh —— 视频解码与拆分核心\n#\n# 只做一件事：给一个视频文件，吐出能让模型看懂的画面和文字。\n# 不依赖任何平台，本地视频就能跑。平台接入是另一层的事。\n#\n# 输出四件套：\n#   sheet.jpg      九宫格拼图（总览，看叙事线）\n#   subs.jpg       字幕条版（裁底部放大，读字用）\n#   frames/        原始单帧（原分辨率保留，要细节时调）\n#   stamps/        时间戳标注单帧（叠了 mm:ss，方便定位）\n#\n# 用法：\n#   ./vprobe.sh <视频路径> [选项]\n#\n# 选项：\n#   --grid 3x3        网格，默认 3x3，最大 8x8=64 格\n#   --tile 720        单格宽度，默认 720，范围 240-1280\n#   --out DIR         输出目录，默认 /sdcard/Download/vprobe_out/<文件名>\n#   --from 秒         只抽这一段（支持 12:34 / 1:02:03）\n#   --to 秒\n#   --uniform         纯等间隔，不做变化点吸附\n#   --no-subs         不生成字幕条\n#   --no-frames       不保留原始单帧\n#   --no-stamps       不生成时间戳标注\n#   --subs-ratio 0.17 字幕带高度占比，默认 0.17\n#   --quality 2       JPEG 质量，默认 2（1-31，越小越好）\n#   --json            输出 JSON 结果（给程序调用）\n#\n# 依赖：ffmpeg / ffprobe（proot Alpine: apk add ffmpeg font-dejavu）\n# ============================================================================\n\nset -euo pipefail\n\n# ---------------------------------------------------------------- 默认值\n\nGRID=\"3x3\"\nTILE=720\nOUT_DIR=\"\"\nFROM_SEC=\"\"\nTO_SEC=\"\"\nUNIFORM=0\nWANT_SUBS=1\nWANT_FRAMES=1\nWANT_STAMPS=1\nSUBS_RATIO=\"0.17\"\nQUALITY=2\nJSON_OUT=0\nDEDUP=1\nDUP_THRESHOLD=10\n\nVIDEO=\"\"\n\n# ---------------------------------------------------------------- 参数解析\n\n# 把 12:34 / 1:02:03 / 90 统一转成秒\nto_seconds() {\n    local t=\"$1\"\n    if [[ \"$t\" == *:* ]]; then\n        local IFS=':'\n        local parts=($t)\n        local n=${#parts[@]}\n        local sec=0\n        local i=0\n        while [ $i -lt $n ]; do\n            sec=$(( sec * 60 + ${parts[$i]} ))\n            i=$(( i + 1 ))\n        done\n        echo \"$sec\"\n    else\n        echo \"$t\"\n    fi\n}\n\nwhile [ $# -gt 0 ]; do\n    case \"$1\" in\n        --grid)        GRID=\"$2\"; shift 2 ;;\n        --tile)        TILE=\"$2\"; shift 2 ;;\n        --out)         OUT_DIR=\"$2\"; shift 2 ;;\n        --from)        FROM_SEC=$(to_seconds \"$2\"); shift 2 ;;\n        --to)          TO_SEC=$(to_seconds \"$2\"); shift 2 ;;\n        --uniform)     UNIFORM=1; shift ;;\n        --no-subs)     WANT_SUBS=0; shift ;;\n        --no-frames)   WANT_FRAMES=0; shift ;;\n        --no-stamps)   WANT_STAMPS=0; shift ;;\n        --subs-ratio)  SUBS_RATIO=\"$2\"; shift 2 ;;\n        --quality)     QUALITY=\"$2\"; shift 2 ;;\n        --json)        JSON_OUT=1; shift ;;\n        -h|--help)     sed -n '2,40p' \"$0\" | sed 's/^# \\?//'; exit 0 ;;\n        -*)            echo \"未知选项: $1\" >&2; exit 2 ;;\n        *)             VIDEO=\"$1\"; shift ;;\n    esac\ndone\n\n# ---------------------------------------------------------------- 平台解析\n\n# 从链接里提取 BV 号\nextract_bvid() {\n    local input=\"$1\"\n    if [[ \"$input\" =~ ^BV[0-9A-Za-z]{10}$ ]]; then\n        echo \"$input\"\n        return 0\n    fi\n    if [[ \"$input\" =~ (BV[0-9A-Za-z]{10}) ]]; then\n        echo \"${BASH_REMATCH[1]}\"\n        return 0\n    fi\n    return 1\n}\n\n# B站：BV号/链接 → 本地文件（下载到临时目录）\nresolve_bilibili() {\n    local bvid=\"$1\"\n    local cache_dir=\"${VPROBE_CACHE:-/tmp/vprobe_cache}\"\n    mkdir -p \"$cache_dir\"\n\n    local cached=\"$cache_dir/${bvid}.mp4\"\n\n    # 已经下过就直接用（同一 BV 只下一次）\n    if [ -f \"$cached\" ] && [ -s \"$cached\" ]; then\n        echo \"$cached\"\n        return 0\n    fi\n\n    local info\n    info=$(node -e \"\n        fetch('https://api.bilibili.com/x/web-interface/view?bvid=$bvid', {\n            headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/' }\n        }).then(r => r.json()).then(d => {\n            if (d.code !== 0) { console.error('API ' + d.code + ' ' + d.message); process.exit(1) }\n            const v = d.data;\n            const cid = v.pages && v.pages[0] ? v.pages[0].cid : v.cid;\n            console.log(JSON.stringify({ cid, title: v.title, duration: v.duration }));\n        }).catch(e => { console.error(e.message); process.exit(1) })\n    \" 2>&1)\n\n    if [ $? -ne 0 ] || [ -z \"$info\" ]; then\n        echo \"拿不到视频信息: $info\" >&2\n        return 1\n    fi\n\n    local cid title\n    cid=$(echo \"$info\" | node -e \"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).cid)}catch(e){process.exit(1)}})\" 2>/dev/null)\n    title=$(echo \"$info\" | node -e \"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).title)}catch(e){process.exit(1)}})\" 2>/dev/null)\n\n    if [ -z \"$cid\" ]; then\n        echo \"拿不到 cid\" >&2\n        return 1\n    fi\n\n    echo \"B站: ${title:-未知标题}\" >&2\n\n    local url\n    url=$(node -e \"\n        fetch('https://api.bilibili.com/x/player/playurl?bvid=$bvid&cid=$cid&qn=80&fnval=1&platform=pc&high_quality=1', {\n            headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/' }\n        }).then(r => r.json()).then(d => {\n            if (d.code !== 0) { console.error('playurl ' + d.code); process.exit(1) }\n            const u = d.data && d.data.durl && d.data.durl[0];\n            if (!u) { console.error('没有直链（可能需要登录或只有 dash 流）'); process.exit(1) }\n            console.log(u.url);\n        }).catch(e => { console.error(e.message); process.exit(1) })\n    \" 2>&1)\n\n    if [ $? -ne 0 ] || [ -z \"$url\" ]; then\n        echo \"拿不到直链: $url\" >&2\n        return 1\n    fi\n\n    echo \"下载中...\" >&2\n    # ffmpeg 直连会被 403，必须用 wget\n    # 注意：wget 常因网络中断只下一部分，必须校验完整性\n    local attempt=0\n    local ok=0\n    while [ $attempt -lt 3 ] && [ $ok -eq 0 ]; do\n        attempt=$(( attempt + 1 ))\n        rm -f \"$cached\"\n\n        # 拿远端大小（Content-Length）用于校验\n        local remote_size\n        remote_size=$(node -e \"\n            fetch('$url', { method: 'HEAD', headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/' } })\n                .then(r => { const n = r.headers.get('content-length'); if (n) console.log(n) })\n                .catch(() => {})\n        \" 2>/dev/null || true)\n\n        wget -q --header='Referer: https://www.bilibili.com/' \\\n             --header='User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \\\n             -O \"$cached\" \"$url\" 2>/dev/null || true\n\n        if [ ! -s \"$cached\" ]; then\n            echo \"  第 ${attempt} 次下载：文件为空\" >&2\n            continue\n        fi\n\n        local local_size\n        local_size=$(stat -c %s \"$cached\")\n\n        # 有远端大小就精确比对，没有就至少确认能读到时长\n        if [ -n \"$remote_size\" ] && [ \"$remote_size\" -gt 0 ]; then\n            if [ \"$local_size\" -ge \"$remote_size\" ]; then\n                ok=1\n            else\n                local pct\n                pct=$(awk -v a=\"$local_size\" -v b=\"$remote_size\" 'BEGIN{printf \"%.1f\", a*100/b}')\n                echo \"  第 ${attempt} 次下载：不完整 ${pct}% (${local_size}/${remote_size})\" >&2\n            fi\n        else\n            # 没有 Content-Length，用 ffprobe 确认能读到时长\n            if ffprobe -v error -show_entries format=duration -of csv=p=0 \"$cached\" 2>/dev/null | grep -qE '^[0-9]'; then\n                ok=1\n            else\n                echo \"  第 ${attempt} 次下载：文件损坏\" >&2\n            fi\n        fi\n    done\n\n    if [ $ok -eq 0 ]; then\n        echo \"下载失败（重试 ${attempt} 次仍不完整）\" >&2\n        rm -f \"$cached\"\n        return 1\n    fi\n\n    local mb\n    mb=$(awk -v b=\"$(stat -c %s \"$cached\")\" 'BEGIN{printf \"%.1f\", b/1048576}')\n    echo \"已下载: ${mb} MB\" >&2\n    echo \"$cached\"\n    return 0\n}\n\n# ---------------------------------------------------------------- 校验\n\nif [ -z \"$VIDEO\" ]; then\n    echo \"用法: $0 <视频路径|B站链接|BV号> [选项]\" >&2\n    echo \"      $0 --help 看完整说明\" >&2\n    exit 2\nfi\n\n# 输入不是本地文件时，尝试按平台解析\nif [ ! -f \"$VIDEO\" ]; then\n    BVID=$(extract_bvid \"$VIDEO\" 2>/dev/null || true)\n    if [ -n \"$BVID\" ]; then\n        echo \"识别为 B站视频: $BVID\" >&2\n        RESOLVED=$(resolve_bilibili \"$BVID\")\n        if [ $? -ne 0 ] || [ -z \"$RESOLVED\" ]; then\n            echo \"B站视频解析失败\" >&2\n            exit 2\n        fi\n        VIDEO=\"$RESOLVED\"\n    else\n        echo \"文件不存在，也不是可识别的视频链接: $VIDEO\" >&2\n        exit 2\n    fi\nfi\n\n# 网格校验：NxM，各 1-8，总数 <= 64\nCOLS=$(echo \"$GRID\" | cut -dx -f1)\nROWS=$(echo \"$GRID\" | cut -dx -f2)\nif ! [[ \"$COLS\" =~ ^[0-9]+$ ]] || ! [[ \"$ROWS\" =~ ^[0-9]+$ ]]; then\n    echo \"网格格式错误，应形如 3x3\" >&2\n    exit 2\nfi\nif [ \"$COLS\" -lt 1 ] || [ \"$ROWS\" -lt 1 ] || [ $(( COLS * ROWS )) -gt 64 ]; then\n    echo \"网格超范围：各维至少 1，总数不超过 64\" >&2\n    exit 2\nfi\nN=$(( COLS * ROWS ))\n\n# 单格宽度校验\nif [ \"$TILE\" -lt 240 ] || [ \"$TILE\" -gt 1280 ]; then\n    echo \"单格宽度应在 240-1280 之间\" >&2\n    exit 2\nfi\n\n# ---------------------------------------------------------------- 探测视频\n\nDURATION=$(ffprobe -v error -show_entries format=duration -of csv=p=0 \"$VIDEO\" 2>/dev/null || echo \"\")\nif [ -z \"$DURATION\" ] || [ \"$DURATION\" = \"N/A\" ]; then\n    echo \"读不到视频时长，可能不是有效的媒体文件\" >&2\n    exit 3\nfi\n# 取整（awk 处理小数）\nDURATION_INT=$(awk -v d=\"$DURATION\" 'BEGIN { printf \"%d\", (d + 0.5) }')\n\n# 是否有视频轨\nHAS_VIDEO=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_type -of csv=p=0 \"$VIDEO\" 2>/dev/null | head -1)\nif [ -z \"$HAS_VIDEO\" ]; then\n    echo \"这个文件没有视频轨（纯音频），不抽帧\" >&2\n    exit 3\nfi\n\n# 起点终点\nSTART=${FROM_SEC:-0}\nif [ -n \"$TO_SEC\" ]; then\n    END=$TO_SEC\nelse\n    END=$DURATION_INT\nfi\nif [ \"$END\" -gt \"$DURATION_INT\" ]; then\n    END=$DURATION_INT\nfi\nSPAN=$(( END - START ))\nif [ \"$SPAN\" -le 0 ]; then\n    echo \"时间段无效：from=$START to=$END\" >&2\n    exit 3\nfi\n\n# ---------------------------------------------------------------- 输出目录\n\nif [ -z \"$OUT_DIR\" ]; then\n    BASE=$(basename \"$VIDEO\")\n    BASE=\"${BASE%.*}\"\n    OUT_DIR=\"/sdcard/Download/vprobe_out/${BASE}_${COLS}x${ROWS}\"\nfi\n\n# 输出目录必须落在 /sdcard 下，防止写到系统目录\ncase \"$OUT_DIR\" in\n    /sdcard/*) ;;\n    *)\n        echo \"输出目录必须在 /sdcard 下：$OUT_DIR\" >&2\n        exit 2\n        ;;\nesac\n\n# 拒绝 .. 路径穿越\ncase \"$OUT_DIR\" in\n    *..*)\n        echo \"输出目录不能包含 ..：$OUT_DIR\" >&2\n        exit 2\n        ;;\nesac\n\nFRAMES_DIR=\"$OUT_DIR/frames\"\nSTAMPS_DIR=\"$OUT_DIR/stamps\"\nTMP_DIR=\"$OUT_DIR/.tmp\"\nmkdir -p \"$OUT_DIR\" \"$TMP_DIR\"\nif [ \"$WANT_FRAMES\" -eq 1 ]; then mkdir -p \"$FRAMES_DIR\"; fi\nif [ \"$WANT_STAMPS\" -eq 1 ]; then mkdir -p \"$STAMPS_DIR\"; fi\n\n# ---------------------------------------------------------------- 选帧\n\n# 格式化为 mm:ss 或 hh:mm:ss\nfmt_time() {\n    local s=$1\n    local h=$(( s / 3600 ))\n    local m=$(( (s % 3600) / 60 ))\n    local sec=$(( s % 60 ))\n    if [ $h -gt 0 ]; then\n        printf \"%d:%02d:%02d\" $h $m $sec\n    else\n        printf \"%02d:%02d\" $m $sec\n    fi\n}\n\n# 场景变化点（返回每行一个秒数）\nscene_times() {\n    local file=\"$1\"\n    local th=\"$2\"\n    ffmpeg -hide_banner -i \"$file\" \\\n        -vf \"select='gt(scene,${th})',metadata=print:file=-\" \\\n        -an -f null - 2>/dev/null \\\n        | grep -oE 'pts_time:[0-9.]+' \\\n        | cut -d: -f2 \\\n        | awk -v s=\"$START\" -v e=\"$END\" '$1 > s && $1 < e' \\\n        || true\n}\n\n# 生成 N 个等间隔骨架点\ngen_uniform() {\n    awk -v n=\"$N\" -v s=\"$START\" -v e=\"$END\" 'BEGIN {\n        span = e - s\n        for (i = 0; i < n; i++) {\n            printf \"%.3f\\n\", s + ((i + 0.5) * span) / n\n        }\n    }'\n}\n\nTIMES_FILE=\"$TMP_DIR/times.txt\"\nHOW=\"\"\n\nif [ \"$UNIFORM\" -eq 1 ]; then\n    gen_uniform > \"$TIMES_FILE\"\n    HOW=\"纯等间隔 ${N} 帧（每 $(awk -v s=\"$SPAN\" -v n=\"$N\" 'BEGIN{printf \"%.1f\", s/n}') 秒一帧）\"\nelse\n    # 阈值阶梯：0.3 → 0.15 → 0.08，检出数够 N 就停\n    SCENE_FILE=\"$TMP_DIR/scenes.txt\"\n    : > \"$SCENE_FILE\"\n    USED_TH=0.3\n    for th in 0.3 0.15 0.08; do\n        USED_TH=$th\n        scene_times \"$VIDEO\" \"$th\" > \"$SCENE_FILE\"\n        CNT=$(wc -l < \"$SCENE_FILE\" | tr -d ' ')\n        if [ \"$CNT\" -ge \"$N\" ]; then break; fi\n    done\n    SCENE_CNT=$(wc -l < \"$SCENE_FILE\" | tr -d ' ')\n\n    if [ \"$SCENE_CNT\" -eq 0 ]; then\n        gen_uniform > \"$TIMES_FILE\"\n        HOW=\"纯等间隔 ${N} 帧（阈值 0.08 也未检出变化，每 $(awk -v s=\"$SPAN\" -v n=\"$N\" 'BEGIN{printf \"%.1f\", s/n}') 秒一帧）\"\n    else\n        # 等间隔骨架 + 吸附到 ±半格内最近的变化点\n        # 吸附后做去重：两帧靠得太近就退回等间隔位置，保证 N 个位置互不重叠\n        awk -v n=\"$N\" -v s=\"$START\" -v e=\"$END\" -v half=\"$(awk -v sp=\"$SPAN\" -v n=\"$N\" 'BEGIN{printf \"%.3f\", sp/n/2}')\" -v mingap=\"$(awk -v sp=\"$SPAN\" -v n=\"$N\" 'BEGIN{g = sp/n*0.6; if (g < 0.5) g = 0.5; printf \"%.3f\", g}')\" '\n            BEGIN {\n                i = 0\n                while ((getline line < \"'\"$SCENE_FILE\"'\") > 0) {\n                    if (line != \"\") { scenes[i++] = line + 0 }\n                }\n                sc = i\n                snapped = 0\n                span = e - s\n                picked = 0\n                for (k = 0; k < n; k++) {\n                    u = s + ((k + 0.5) * span) / n\n                    best = -1\n                    bestd = 999999\n                    for (j = 0; j < sc; j++) {\n                        d = scenes[j] - u\n                        if (d < 0) d = -d\n                        if (d <= half && d < bestd) { bestd = d; best = scenes[j] }\n                    }\n                    t = (best >= 0) ? best : u\n                    # 去重：和已选的任一帧距离小于 mingap 就退回等间隔\n                    if (best >= 0) {\n                        tooClose = 0\n                        for (m = 0; m < picked; m++) {\n                            dd = t - chosen[m]\n                            if (dd < 0) dd = -dd\n                            if (dd < mingap) { tooClose = 1; break }\n                        }\n                        if (tooClose) { t = u }\n                    }\n                    chosen[picked++] = t\n                    if (t != u) snapped++\n                    printf \"%.3f\\n\", t\n                }\n                printf \"%d\\n\", snapped > \"/dev/stderr\"\n            }\n        ' > \"$TIMES_FILE\" 2> \"$TMP_DIR/snapped.txt\"\n        SNAPPED=$(cat \"$TMP_DIR/snapped.txt\" 2>/dev/null | tail -1)\n        HOW=\"等间隔骨架 + 吸附变化点 ${N} 帧（阈值 ${USED_TH} 检出 ${SCENE_CNT} 处；${SNAPPED}/${N} 帧吸到）\"\n    fi\nfi\n\n# ---------------------------------------------------------------- 抽帧\n\n# 先抽「候选帧」：数量是目标格数的 2 倍，给去重留出挑选余地。\n# 如果去重后不够，再降级用 1 倍重新走一遍。\nCANDIDATE_FACTOR=\"${CANDIDATE_FACTOR:-2}\"\nCAND_N=$(( N * CANDIDATE_FACTOR ))\nif [ \"$CAND_N\" -gt 128 ]; then CAND_N=128; fi\n\nFRAME_LIST=\"$TMP_DIR/framelist.txt\"\n: > \"$FRAME_LIST\"\n\n# 生成候选时间点：在等间隔骨架上再细分一层\ngen_candidates() {\n    local count=\"$1\"\n    awk -v n=\"$count\" -v s=\"$START\" -v e=\"$END\" 'BEGIN {\n        span = e - s\n        for (i = 0; i < n; i++) printf \"%.3f\\n\", s + ((i + 0.5) * span) / n\n    }'\n}\n\nIDX=0\nwhile read -r T; do\n    NAME=$(printf \"c%03d\" \"$IDX\")\n    SEEK=$(awk -v t=\"$T\" 'BEGIN{ if (t < 0) t = 0; printf \"%.3f\", t }')\n\n    GOT=0\n    for adj in 0 0.3 0.6 1.0; do\n        SEEKA=$(awk -v t=\"$SEEK\" -v a=\"$adj\" 'BEGIN{ x = t - a; if (x < 0) x = 0; printf \"%.3f\", x }')\n        ffmpeg -y -loglevel error -ss \"$SEEKA\" -i \"$VIDEO\" \\\n            -frames:v 1 -vf \"format=yuvj420p\" -q:v \"$QUALITY\" \\\n            \"$TMP_DIR/$NAME.jpg\" 2>/dev/null || true\n        if [ -f \"$TMP_DIR/$NAME.jpg\" ] && [ -s \"$TMP_DIR/$NAME.jpg\" ]; then\n            GOT=1\n            break\n        fi\n    done\n\n    if [ \"$GOT\" -eq 1 ]; then\n        echo \"$NAME\" >> \"$FRAME_LIST\"\n    fi\n    IDX=$(( IDX + 1 ))\ndone < <(gen_candidates \"$CAND_N\")\n\nFRAME_COUNT=$(wc -l < \"$FRAME_LIST\" | tr -d ' ')\nif [ \"$FRAME_COUNT\" -eq 0 ]; then\n    echo \"一帧都没抽到\" >&2\n    rm -rf \"$TMP_DIR\"\n    exit 4\nfi\n\n# ---------------------------------------------------------------- 去重挑选\n\n# dHash：缩到 9x8 灰度，比较相邻像素，得 64 位指纹。\nframe_hash() {\n    ffmpeg -v error -i \"$1\" -vf \"scale=9:8,format=gray\" -f rawvideo - 2>/dev/null \\\n    | od -An -tu1 -v \\\n    | awk '\n        { for (i = 1; i <= NF; i++) px[n++] = $i }\n        END {\n            if (n < 72) { print \"0000000000000000\"; exit }\n            bits = \"\"\n            for (row = 0; row < 8; row++) {\n                base = row * 9\n                for (col = 0; col < 8; col++) {\n                    bits = bits ((px[base + col] > px[base + col + 1]) ? \"1\" : \"0\")\n                }\n            }\n            out = \"\"\n            for (i = 0; i < 64; i += 4) {\n                v = 0\n                for (j = 0; j < 4; j++) v = v * 2 + substr(bits, i + j + 1, 1)\n                out = out sprintf(\"%x\", v)\n            }\n            print out\n        }\n    '\n}\n\nhash_distance() {\n    awk -v x=\"$1\" -v y=\"$2\" 'BEGIN {\n        dist = 0\n        for (i = 1; i <= length(x); i++) {\n            n1 = index(\"0123456789abcdef\", tolower(substr(x, i, 1))) - 1\n            n2 = index(\"0123456789abcdef\", tolower(substr(y, i, 1))) - 1\n            if (n1 < 0) n1 = 0\n            if (n2 < 0) n2 = 0\n            v = xor(n1, n2)\n            while (v > 0) { dist += v % 2; v = int(v / 2) }\n        }\n        print dist\n    }'\n}\n\nSELECTED_LIST=\"$TMP_DIR/selected.txt\"\n: > \"$SELECTED_LIST\"\n\nif [ \"$DEDUP\" -eq 1 ]; then\n    # 贪心挑选：按时间顺序走一遍，和已选的任一帧太像就跳过。\n    # 因为候选是 2 倍密度，跳过重复帧后仍然能铺满时间轴。\n    declare -a SEL_HASHES=()\n    declare -a SEL_NAMES=()\n    DROPPED=0\n\n    while read -r NAME; do\n        H=$(frame_hash \"$TMP_DIR/$NAME.jpg\")\n        IS_DUP=0\n        for OLD in \"${SEL_HASHES[@]}\"; do\n            D=$(hash_distance \"$H\" \"$OLD\")\n            if [ \"$D\" -le \"$DUP_THRESHOLD\" ]; then\n                IS_DUP=1\n                break\n            fi\n        done\n        if [ \"$IS_DUP\" -eq 0 ]; then\n            SEL_NAMES+=(\"$NAME\")\n            SEL_HASHES+=(\"$H\")\n        else\n            DROPPED=$(( DROPPED + 1 ))\n        fi\n    done < \"$FRAME_LIST\"\n\n    UNIQUE_COUNT=${#SEL_NAMES[@]}\n\n    # 去重后太多：均匀抽稀到 N 个\n    if [ \"$UNIQUE_COUNT\" -gt \"$N\" ]; then\n        for (( k = 0; k < N; k++ )); do\n            idx=$(awk -v k=\"$k\" -v u=\"$UNIQUE_COUNT\" -v n=\"$N\" 'BEGIN{ printf \"%d\", (k * u) / n }')\n            echo \"${SEL_NAMES[$idx]}\" >> \"$SELECTED_LIST\"\n        done\n    else\n        for name in \"${SEL_NAMES[@]}\"; do\n            echo \"$name\" >> \"$SELECTED_LIST\"\n        done\n    fi\nelse\n    # 不去重：从候选里均匀取 N 个\n    for (( k = 0; k < N; k++ )); do\n        idx=$(awk -v k=\"$k\" -v u=\"$FRAME_COUNT\" -v n=\"$N\" 'BEGIN{ printf \"%d\", (k * u) / n }')\n        sed -n \"$((idx + 1))p\" \"$FRAME_LIST\" >> \"$SELECTED_LIST\"\n    done\nfi\n\n# 用选中的帧替换列表，并按顺序重命名成 f00/f01/...\n# 同时记录每帧的实际时间点（时间戳标注要用）\nFINAL_LIST=\"$TMP_DIR/final.txt\"\nFINAL_TIMES=\"$TMP_DIR/final_times.txt\"\n: > \"$FINAL_LIST\"\n: > \"$FINAL_TIMES\"\n\n# 候选时间点表：候选名 → 时间\nCAND_TIMES=\"$TMP_DIR/cand_times.txt\"\n: > \"$CAND_TIMES\"\nIDX=0\nwhile read -r T; do\n    printf \"c%03d %s\\n\" \"$IDX\" \"$T\" >> \"$CAND_TIMES\"\n    IDX=$(( IDX + 1 ))\ndone < <(gen_candidates \"$CAND_N\")\n\nFINAL_IDX=0\nwhile read -r NAME; do\n    FNAME=$(printf \"f%02d\" \"$FINAL_IDX\")\n    mv \"$TMP_DIR/$NAME.jpg\" \"$TMP_DIR/$FNAME.jpg\" 2>/dev/null || cp \"$TMP_DIR/$NAME.jpg\" \"$TMP_DIR/$FNAME.jpg\"\n    echo \"$FNAME\" >> \"$FINAL_LIST\"\n\n    # 找这一帧对应的时间点\n    RT=$(awk -v n=\"$NAME\" '$1 == n { print $2; exit }' \"$CAND_TIMES\")\n    echo \"${RT:-0}\" >> \"$FINAL_TIMES\"\n\n    if [ \"$WANT_FRAMES\" -eq 1 ]; then\n        cp \"$TMP_DIR/$FNAME.jpg\" \"$FRAMES_DIR/$FNAME.jpg\"\n    fi\n    FINAL_IDX=$(( FINAL_IDX + 1 ))\ndone < \"$SELECTED_LIST\"\n\ncp \"$FINAL_LIST\" \"$FRAME_LIST\"\ncp \"$FINAL_TIMES\" \"$TIMES_FILE\"\nFRAME_COUNT=$(wc -l < \"$FRAME_LIST\" | tr -d ' ')\n\n\n# ---------------------------------------------------------------- 时间戳标注\n\nif [ \"$WANT_STAMPS\" -eq 1 ]; then\n    FONT=$(find /usr/share/fonts -name 'DejaVuSans-Bold.ttf' 2>/dev/null | head -1 || true)\n    if [ -z \"$FONT\" ]; then\n        # 优先找中文字体（系统里没有 DejaVu 时用这个）\n        FONT=$(find /usr/share/fonts -name 'cjk.ttf' 2>/dev/null | head -1)\n    fi\n    if [ -z \"$FONT\" ]; then\n        FONT=$(find /usr/share/fonts -name '*.ttf' 2>/dev/null | head -1)\n    fi\n\n    if [ -n \"$FONT\" ]; then\n        IDX=0\n        while read -r NAME; do\n            T=$(sed -n \"$((IDX + 1))p\" \"$TIMES_FILE\")\n            STAMP=$(fmt_time \"$(awk -v t=\"$T\" 'BEGIN{printf \"%d\", t}')\")\n            # ffmpeg 的 filter 解析需要两个反斜杠：drawtext 层吃掉一个，filter 层吃掉一个。\n            # 这里生成 \"00\\\\:01\" 这样的形态（字面上是两个反斜杠）。\n            STAMP_ESC=$(printf '%s' \"$STAMP\" | awk '{ gsub(/:/, \"\\\\\\\\:\"); print }')\n            # 半透明黑底 + 白字，放左下角（右下常见水印位）\n            ffmpeg -y -loglevel error -i \"$TMP_DIR/$NAME.jpg\" \\\n                -vf \"drawtext=fontfile=$FONT:text=${STAMP_ESC}:fontcolor=white:fontsize=28:box=1:boxcolor=black@0.6:boxborderw=6:x=12:y=h-th-12\" \\\n                -frames:v 1 -q:v \"$QUALITY\" \\\n                \"$STAMPS_DIR/$NAME.jpg\" 2>/dev/null || cp \"$TMP_DIR/$NAME.jpg\" \"$STAMPS_DIR/$NAME.jpg\"\n            IDX=$(( IDX + 1 ))\n        done < \"$FRAME_LIST\"\n    else\n        WANT_STAMPS=0\n    fi\nfi\n\n# ---------------------------------------------------------------- 拼图\n\nSHEET=\"$OUT_DIR/sheet.jpg\"\n\n# 网格自适应：让格子正好填满，避免右下留黑块。\n# 帧数除不尽原网格时，挑一个能整除的列数（8 帧 → 4x2，比 3x3 好）；\n# 实在除不开（比如 7 帧）就把最后一帧重复填满。\nFIT_COLS=$COLS\nFIT_ROWS=$ROWS\n\nif [ $(( FRAME_COUNT % COLS )) -ne 0 ]; then\n    for c in $COLS 4 5 6 3 2; do\n        if [ \"$FRAME_COUNT\" -ge \"$c\" ] && [ $(( FRAME_COUNT % c )) -eq 0 ]; then\n            FIT_COLS=$c\n            FIT_ROWS=$(( FRAME_COUNT / c ))\n            break\n        fi\n    done\nfi\n\nif [ $(( FRAME_COUNT % FIT_COLS )) -ne 0 ]; then\n    FIT_ROWS=$(( (FRAME_COUNT + FIT_COLS - 1) / FIT_COLS ))\n    NEED=$(( FIT_ROWS * FIT_COLS - FRAME_COUNT ))\n    LAST=$(( FRAME_COUNT - 1 ))\n    for (( p = 0; p < NEED; p++ )); do\n        cp \"$TMP_DIR/f$(printf '%02d' \"$LAST\").jpg\" \"$TMP_DIR/f$(printf '%02d' \"$FRAME_COUNT\").jpg\"\n        FRAME_COUNT=$(( FRAME_COUNT + 1 ))\n    done\nfi\n\nffmpeg -y -loglevel error -i \"$TMP_DIR/f%02d.jpg\" \\\n    -vf \"scale=${TILE}:-1,format=yuvj420p,tile=${FIT_COLS}x${FIT_ROWS}\" \\\n    -frames:v 1 \"$SHEET\" 2>/dev/null || true\n\nif [ ! -f \"$SHEET\" ] || [ ! -s \"$SHEET\" ]; then\n    echo \"九宫格拼图失败\" >&2\n    rm -rf \"$TMP_DIR\"\n    exit 5\nfi\n\n# ---------------------------------------------------------------- 字幕条\n\nSUBS=\"\"\nif [ \"$WANT_SUBS\" -eq 1 ]; then\n    SUBS=\"$OUT_DIR/subs.jpg\"\n    # 裁底部字幕带 → 放大到 1280 宽 → 竖着拼\n    ffmpeg -y -loglevel error -i \"$TMP_DIR/f%02d.jpg\" \\\n        -vf \"crop=iw:ih*${SUBS_RATIO}:0:ih*(1-${SUBS_RATIO}),scale=1280:-1,format=yuvj420p,tile=1x${FRAME_COUNT}\" \\\n        -frames:v 1 \"$SUBS\" 2>/dev/null || true\n    if [ ! -f \"$SUBS\" ] || [ ! -s \"$SUBS\" ]; then\n        SUBS=\"\"\n    fi\nfi\n\n# ---------------------------------------------------------------- 清理\n\nrm -rf \"$TMP_DIR\"\n\n# ---------------------------------------------------------------- 输出\n\nSHEET_SIZE=$(stat -c %s \"$SHEET\" 2>/dev/null || echo 0)\n\nif [ \"$JSON_OUT\" -eq 1 ]; then\n    cat <<EOF\n{\n  \"ok\": true,\n  \"video\": \"$VIDEO\",\n  \"duration\": $DURATION_INT,\n  \"range\": { \"from\": $START, \"to\": $END, \"span\": $SPAN },\n  \"grid\": \"$GRID\",\n  \"frames\": $FRAME_COUNT,\n  \"tile\": $TILE,\n  \"how\": \"$HOW\",\n  \"out_dir\": \"$OUT_DIR\",\n  \"sheet\": \"$SHEET\",\n  \"subs\": \"${SUBS:-null}\",\n  \"stamps_dir\": $( [ \"$WANT_STAMPS\" -eq 1 ] && echo \"\\\"$STAMPS_DIR\\\"\" || echo \"null\" ),\n  \"frames_dir\": $( [ \"$WANT_FRAMES\" -eq 1 ] && echo \"\\\"$FRAMES_DIR\\\"\" || echo \"null\" )\n}\nEOF\nelse\n    echo \"视频   : $(basename \"$VIDEO\")\"\n    echo \"时长   : ${DURATION_INT}s   区间: $(fmt_time \"$START\") ~ $(fmt_time \"$END\") (${SPAN}s)\"\n    echo \"取帧   : $HOW\"\n    echo \"帧数   : $FRAME_COUNT / $N 格 (${GRID})\"\n    echo \"单格   : ${TILE}px\"\n    echo \"\"\n    echo \"输出   : $OUT_DIR\"\n    echo \"  SHEET  $SHEET  ($(awk -v b=\"$SHEET_SIZE\" 'BEGIN{printf \"%.0f\", b/1024}') KB)\"\n    if [ -n \"$SUBS\" ]; then\n        echo \"  SUBS   $SUBS\"\n    fi\n    if [ \"$WANT_FRAMES\" -eq 1 ]; then\n        echo \"  FRAMES $FRAMES_DIR/  ($FRAME_COUNT 张原分辨率)\"\n    fi\n    if [ \"$WANT_STAMPS\" -eq 1 ]; then\n        echo \"  STAMPS $STAMPS_DIR/  ($FRAME_COUNT 张带时间码)\"\n    fi\nfi\n",
    "screencap.sh": "#!/bin/bash\n# ============================================================================\n# screencap.sh —— 屏幕变化采集与拼图\n#\n# 给一个「连续截屏目录」，按变化量筛帧、拼成一张图。\n# 思路来自 dsh-see-now：先判断值不值得看，再决定传不传。\n#\n# 用法：\n#   ./screencap.sh <截图目录> [选项]\n#\n# 选项：\n#   --grid 3x3        网格\n#   --tile 720        单格宽度\n#   --threshold 12    变化分阈值（0-255），越大越不敏感\n#   --out FILE        输出图片路径\n#   --json            输出 JSON\n#   --keep            保留中间文件（调试用）\n#\n# 依赖：ffmpeg\n# ============================================================================\n\nset -euo pipefail\n\nSHOT_DIR=\"\"\nGRID=\"3x3\"\nTILE=720\nTHRESHOLD=12\nOUT_FILE=\"\"\nJSON_OUT=0\nKEEP=0\n\nwhile [ $# -gt 0 ]; do\n    case \"$1\" in\n        --grid)        GRID=\"$2\"; shift 2 ;;\n        --tile)        TILE=\"$2\"; shift 2 ;;\n        --threshold)   THRESHOLD=\"$2\"; shift 2 ;;\n        --out)         OUT_FILE=\"$2\"; shift 2 ;;\n        --json)        JSON_OUT=1; shift ;;\n        --keep)        KEEP=1; shift ;;
        -h|--help)     sed -n '2,30p' \"$0\" | sed 's/^# \\?//'; exit 0 ;;\n        -*)            echo \"未知选项: $1\" >&2; exit 2 ;;\n        *)             SHOT_DIR=\"$1\"; shift ;;\n    esac\ndone\n\nif [ -z \"$SHOT_DIR\" ] || [ ! -d \"$SHOT_DIR\" ]; then\n    echo \"用法: $0 <截图目录> [选项]\" >&2\n    exit 2\nfi\n\nif [ -z \"$OUT_FILE\" ]; then\n    OUT_FILE=\"/sdcard/Download/vprobe_out/screen_$(date +%s).jpg\"\nfi\n\n# 输出文件必须落在 /sdcard 下\ncase \"$OUT_FILE\" in\n    /sdcard/*) ;;\n    *)\n        echo \"输出文件必须在 /sdcard 下：$OUT_FILE\" >&2\n        exit 2\n        ;;\nesac\ncase \"$OUT_FILE\" in\n    *..*)\n        echo \"输出路径不能包含 ..：$OUT_FILE\" >&2\n        exit 2\n        ;;\nesac\n\nmkdir -p \"$(dirname \"$OUT_FILE\")\"\n\nTMP_DIR=\"$(dirname \"$OUT_FILE\")/.screen_tmp\"\nrm -rf \"$TMP_DIR\"\nmkdir -p \"$TMP_DIR\"\n\n# ---------------------------------------------------------------- 变化检测\n\n# 缩到 64x36 灰度算 YAVG，两帧 blend difference 后取平均\n# 返回 0-255 的差异分\ndiff_score() {\n    local a=\"$1\"\n    local b=\"$2\"\n    ffmpeg -v error -i \"$a\" -i \"$b\" \\\n        -filter_complex \"[0:v]scale=64:36,format=gray[x];[1:v]scale=64:36,format=gray[y];[x][y]blend=all_mode=difference,format=gray\" \\\n        -f rawvideo - 2>/dev/null \\\n    | od -An -tu1 -v \\\n    | awk '{ for (i=1;i<=NF;i++) { s+=$i; n++ } } END { if (n>0) printf \"%d\\n\", s/n; else print 0 }'\n}\n\nSHOTS=($(ls -1 \"$SHOT_DIR\"/g*.png 2>/dev/null | sort))\nTOTAL=${#SHOTS[@]}\n\nif [ \"$TOTAL\" -eq 0 ]; then\n    echo \"截图目录里没有 g*.png\" >&2\n    exit 3\nfi\n\nKEPT_LIST=\"$TMP_DIR/kept.txt\"\n: > \"$KEPT_LIST\"\n\n# 第一张永远留（作为基准）\necho \"${SHOTS[0]}\" >> \"$KEPT_LIST\"\n\nCUT=0\nINTEGRAL=0\nIDX=1\nwhile [ $IDX -lt $TOTAL ]; do\n    PREV=${SHOTS[$((IDX - 1))]}\n    CUR=${SHOTS[$IDX]}\n    SCORE=$(diff_score \"$PREV\" \"$CUR\")\n\n    if [ \"$SCORE\" -ge \"$THRESHOLD\" ]; then\n        echo \"$CUR\" >> \"$KEPT_LIST\"\n        CUT=$(( CUT + 1 ))\n    fi\n\n    IDX=$(( IDX + 1 ))\ndone\n\nKEPT=$(wc -l < \"$KEPT_LIST\" | tr -d ' ')\nDROPPED=$(( TOTAL - KEPT ))\n\n# ---------------------------------------------------------------- 拼图\n\nCOLS=$(echo \"$GRID\" | cut -dx -f1)\nROWS=$(echo \"$GRID\" | cut -dx -f2)\n\n# 帧数少时不硬凑网格\nif [ \"$KEPT\" -le 3 ]; then\n    FIT_COLS=1\n    FIT_ROWS=$KEPT\nelif [ \"$KEPT\" -le \"$(( COLS * ROWS ))\" ]; then\n    FIT_COLS=$COLS\n    FIT_ROWS=$(( (KEPT + COLS - 1) / COLS ))\nelse\n    FIT_COLS=$COLS\n    FIT_ROWS=$ROWS\nfi\n\nIDX=0\nwhile read -r f; do\n    cp \"$f\" \"$TMP_DIR/s$(printf '%03d' \"$IDX\").png\"\n    IDX=$(( IDX + 1 ))\ndone < \"$KEPT_LIST\"\n\nffmpeg -y -loglevel error -i \"$TMP_DIR/s%03d.png\" \\\n    -vf \"scale=${TILE}:-1,format=yuvj420p,tile=${FIT_COLS}x${FIT_ROWS}\" \\\n    -frames:v 1 \"$OUT_FILE\" 2>/dev/null || true\n\nif [ ! -f \"$OUT_FILE\" ] || [ ! -s \"$OUT_FILE\" ]; then\n    echo \"拼图失败\" >&2\n    rm -rf \"$TMP_DIR\"\n    exit 4\nfi\n\n# 元数据\nMETA=\"$OUT_FILE.meta.json\"\ncat > \"$META\" <<EOF\n{\n  \"total\": $TOTAL,\n  \"kept\": $KEPT,\n  \"dropped\": $DROPPED,\n  \"cut\": $CUT,\n  \"integral\": $INTEGRAL,\n  \"grid\": \"$GRID\",\n  \"threshold\": $THRESHOLD\n}\nEOF\n\nif [ \"$KEEP\" -eq 0 ]; then\n    rm -rf \"$TMP_DIR\"\nfi\n\nif [ \"$JSON_OUT\" -eq 1 ]; then\n    cat <<EOF\n{\n  \"ok\": true,\n  \"out\": \"$OUT_FILE\",\n  \"meta\": \"$META\",\n  \"total\": $TOTAL,\n  \"kept\": $KEPT,\n  \"dropped\": $DROPPED,\n  \"grid\": \"$GRID\",\n  \"threshold\": $THRESHOLD\n}\nEOF\nelse\n    echo \"总截图 : $TOTAL\"\n    echo \"保留   : $KEPT\"\n    echo \"丢弃   : $DROPPED\"\n    echo \"输出   : $OUT_FILE\"\nfi\n",
    "cleanup.sh": "#!/bin/bash\n# ============================================================================\n# cleanup.sh —— 产物与缓存清理\n#\n# 设计原则：\n#   · 不常驻、不驻留后台、不开定时器\n#   · 只在调用时跑一次，跑完退出\n#   · 不频繁写盘：只在需要删的时候才删，不做无意义的 touch\n#   · 默认 dry-run，要 --run 才真删\n#\n# 清理对象：\n#   /sdcard/Download/vprobe_out/     产物（按天数）\n#   /sdcard/Download/vprobe_shots/   截图临时目录（全清，都是中间产物）\n#   /tmp/vprobe_cache/               下载的视频缓存（按天数）\n#\n# 用法：\n#   ./cleanup.sh                 # 只看不删（默认）\n#   ./cleanup.sh --run           # 真的删\n#   ./cleanup.sh --run --days 7  # 删 7 天前的\n#\n# 选项：\n#   --run           真删（不加就是 dry-run）\n#   --days N        保留最近 N 天的产物，默认 3\n#   --cache-days N  保留最近 N 天的下载缓存，默认 1\n#   --keep-shots    不清理截图临时目录\n#   --all           清空所有产物（不管几天）\n#   --json          输出 JSON\n# ============================================================================\n\nset -euo pipefail\n\nRUN=0\nKEEP_DAYS=3\nCACHE_DAYS=1\nKEEP_SHOTS=0\nALL=0\nJSON_OUT=0\n\nwhile [ $# -gt 0 ]; do\n    case \"$1\" in\n        --run)          RUN=1; shift ;;\n        --days)         KEEP_DAYS=\"$2\"; shift 2 ;;\n        --cache-days)   CACHE_DAYS=\"$2\"; shift 2 ;;\n        --keep-shots)   KEEP_SHOTS=1; shift ;;\n        --all)          ALL=1; shift ;;\n        --json)         JSON_OUT=1; shift ;;\n        -h|--help)      sed -n '2,30p' \"$0\" | sed 's/^# \\?//'; exit 0 ;;\n        *)              echo \"未知选项: $1\" >&2; exit 2 ;;\n    esac\ndone\n\n# --days / --cache-days 必须是非负整数\nif ! [[ \"$KEEP_DAYS\" =~ ^[0-9]+$ ]]; then\n    echo \"--days 必须是非负整数，收到：$KEEP_DAYS\" >&2\n    exit 2\nfi\nif ! [[ \"$CACHE_DAYS\" =~ ^[0-9]+$ ]]; then\n    echo \"--cache-days 必须是非负整数，收到：$CACHE_DAYS\" >&2\n    exit 2\nfi\n\n# --all：清空所有，不管几天\nif [ \"$ALL\" -eq 1 ]; then\n    KEEP_DAYS=0\n    CACHE_DAYS=0\nfi\n\nOUT_DIR=\"/sdcard/Download/vprobe_out\"\nSHOTS_DIR=\"/sdcard/Download/vprobe_shots\"\nCACHE_DIR=\"${VPROBE_CACHE:-/tmp/vprobe_cache}\"\n\nDELETED=0\nSKIPPED=0\nFREED_KB=0\n\ndir_kb() {\n    du -sk \"$1\" 2>/dev/null | awk '{print $1}'\n}\n\n# 检查目录里有没有活跃任务（.tmp 里有文件说明正在跑）\nis_active() {\n    local d=\"$1\"\n    if [ -d \"$d/.tmp\" ]; then\n        local n\n        n=$(ls -1A \"$d/.tmp\" 2>/dev/null | wc -l | tr -d ' ')\n        if [ \"$n\" -gt 0 ]; then\n            return 0\n        fi\n    fi\n    return 1\n}\n\n# 清理一个目录下的子目录（按 mtime 天数）\nclean_by_age() {\n    local base=\"$1\"\n    local days=\"$2\"\n    local label=\"$3\"\n\n    [ -d \"$base\" ] || return 0\n\n    echo \"=== $label ===\"\n    for d in \"$base\"/*/; do\n        [ -d \"$d\" ] || continue\n        local name\n        name=$(basename \"$d\")\n\n        if is_active \"$d\"; then\n            echo \"  跳过（正在使用）: $name\"\n            SKIPPED=$(( SKIPPED + 1 ))\n            continue\n        fi\n\n        local mtime now age\n        mtime=$(stat -c %Y \"$d\" 2>/dev/null || echo 0)\n        now=$(date +%s)\n        age=$(( now - mtime ))\n\n        if [ \"$days\" -eq 0 ] || [ \"$age\" -ge $(( days * 86400 )) ]; then\n            local kb\n            kb=$(dir_kb \"$d\")\n            FREED_KB=$(( FREED_KB + kb ))\n\n            local days_ago\n            days_ago=$(( age / 86400 ))\n\n            if [ \"$RUN\" -eq 1 ]; then\n                rm -rf \"$d\"\n                echo \"  已删: $name  ($(( kb / 1024 )) MB, ${days_ago}天前)\"\n            else\n                echo \"  可删: $name  ($(( kb / 1024 )) MB, ${days_ago}天前)\"\n            fi\n            DELETED=$(( DELETED + 1 ))\n        fi\n    done\n}\n\nif [ \"$JSON_OUT\" -eq 0 ]; then\n    if [ \"$RUN\" -eq 1 ]; then\n        echo \"=== 产物清理（保留 $KEEP_DAYS 天）===\"\n    else\n        echo \"=== 产物清理预览（dry-run，加 --run 才真删）===\"\n    fi\nfi\n\nclean_by_age \"$OUT_DIR\" \"$KEEP_DAYS\" \"产物目录\" 2>/dev/null | grep -v '^=== 产物目录' || true\n\n# 截图临时目录：全是中间产物，直接全清\nif [ \"$KEEP_SHOTS\" -eq 0 ] && [ -d \"$SHOTS_DIR\" ]; then\n    [ \"$JSON_OUT\" -eq 0 ] && echo \"=== 截图临时目录 ===\"\n    for d in \"$SHOTS_DIR\"/shots_*/; do\n        [ -d \"$d\" ] || continue\n        local_kb=$(dir_kb \"$d\")\n        FREED_KB=$(( FREED_KB + local_kb ))\n        if [ \"$RUN\" -eq 1 ]; then\n            rm -rf \"$d\"\n        fi\n        DELETED=$(( DELETED + 1 ))\n    done\nfi\n\nclean_by_age \"$CACHE_DIR\" \"$CACHE_DAYS\" \"下载缓存\" 2>/dev/null | grep -v '^=== 下载缓存' || true\n\nFREED_MB=$(awk -v kb=\"$FREED_KB\" 'BEGIN{printf \"%.1f\", kb/1024}')\n\nif [ \"$JSON_OUT\" -eq 1 ]; then\n    cat <<EOF\n{\n  \"ok\": true,\n  \"dry_run\": $( [ \"$RUN\" -eq 1 ] && echo false || echo true ),\n  \"deleted\": $DELETED,\n  \"skipped\": $SKIPPED,\n  \"freed_mb\": $FREED_MB\n}\nEOF\nelse\n    echo \"\"\n    if [ \"$RUN\" -eq 1 ]; then\n        echo \"删了 $DELETED 项，释放 $FREED_MB MB\"\n    else\n        echo \"可删 $DELETED 项，可释放 $FREED_MB MB（dry-run，加 --run 真删）\"\n    fi\nfi\n",
};

const EMBED_DIR = "/sdcard/Download/video_core";
const SCRIPT_VERSION = "0.2.0";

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

/**
 * 找到 vprobe.sh 所在目录。
 * 顺序：环境变量 → 常见位置 → 当前工作目录。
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

    // 5. 都没找到，把自带的脚本释放出来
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
