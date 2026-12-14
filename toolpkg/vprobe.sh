#!/bin/bash
# ============================================================================
# vprobe.sh —— 视频解码与拆分核心
#
# 只做一件事：给一个视频文件，吐出能让模型看懂的画面和文字。
# 不依赖任何平台，本地视频就能跑。平台接入是另一层的事。
#
# 输出四件套：
#   sheet.jpg      九宫格拼图（总览，看叙事线）
#   subs.jpg       字幕条版（裁底部放大，读字用）
#   frames/        原始单帧（原分辨率保留，要细节时调）
#   stamps/        时间戳标注单帧（叠了 mm:ss，方便定位）
#
# 用法：
#   ./vprobe.sh <视频路径> [选项]
#
# 选项：
#   --grid 3x3        网格，默认 3x3，最大 8x8=64 格
#   --tile 720        单格宽度，默认 720，范围 240-1280
#   --out DIR         输出目录，默认 /sdcard/Download/vprobe_out/<文件名>
#   --from 秒         只抽这一段（支持 12:34 / 1:02:03）
#   --to 秒
#   --uniform         纯等间隔，不做变化点吸附
#   --no-subs         不生成字幕条
#   --no-frames       不保留原始单帧
#   --no-stamps       不生成时间戳标注
#   --subs-ratio 0.17 字幕带高度占比，默认 0.17
#   --quality 2       JPEG 质量，默认 2（1-31，越小越好）
#   --json            输出 JSON 结果（给程序调用）
#
# 依赖：ffmpeg / ffprobe（proot Alpine: apk add ffmpeg font-dejavu）
# ============================================================================

set -euo pipefail

# ---------------------------------------------------------------- 默认值

GRID="3x3"
TILE=720
OUT_DIR=""
FROM_SEC=""
TO_SEC=""
UNIFORM=0
WANT_SUBS=1
WANT_FRAMES=1
WANT_STAMPS=1
SUBS_RATIO="0.17"
QUALITY=2
JSON_OUT=0
DEDUP=1
DUP_THRESHOLD=10
DEDUP_RELAX=1
RELAX_USED=0

VIDEO=""

# ---------------------------------------------------------------- 参数解析

# 把 12:34 / 1:02:03 / 90 统一转成秒
to_seconds() {
    local t="$1"
    if [[ "$t" == *:* ]]; then
        local IFS=':'
        local parts=($t)
        local n=${#parts[@]}
        local sec=0
        local i=0
        while [ $i -lt $n ]; do
            sec=$(( sec * 60 + ${parts[$i]} ))
            i=$(( i + 1 ))
        done
        echo "$sec"
    else
        echo "$t"
    fi
}

# 把任意字符串转成能安全放进 JSON 双引号里的形态。
# 路径里可能有反斜杠、双引号，直接拼会把 JSON 弄坏。
json_escape() {
    printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\012\015\011' '   '
}

while [ $# -gt 0 ]; do
    case "$1" in
        --grid)        GRID="$2"; shift 2 ;;
        --tile)        TILE="$2"; shift 2 ;;
        --out)         OUT_DIR="$2"; shift 2 ;;
        --from)        FROM_SEC=$(to_seconds "$2"); shift 2 ;;
        --to)          TO_SEC=$(to_seconds "$2"); shift 2 ;;
        --uniform)     UNIFORM=1; shift ;;
        --no-subs)     WANT_SUBS=0; shift ;;
        --no-frames)   WANT_FRAMES=0; shift ;;
        --no-stamps)   WANT_STAMPS=0; shift ;;
        --subs-ratio)  SUBS_RATIO="$2"; shift 2 ;;
        --quality)     QUALITY="$2"; shift 2 ;;
        --json)        JSON_OUT=1; shift ;;
        -h|--help)     sed -n '2,40p' "$0" | sed 's/^# \?//'; exit 0 ;;
        -*)            echo "未知选项: $1" >&2; exit 2 ;;
        *)             VIDEO="$1"; shift ;;
    esac
done

# ---------------------------------------------------------------- 平台解析

# 从链接里提取 BV 号
extract_bvid() {
    local input="$1"
    if [[ "$input" =~ ^BV[0-9A-Za-z]{10}$ ]]; then
        echo "$input"
        return 0
    fi
    if [[ "$input" =~ (BV[0-9A-Za-z]{10}) ]]; then
        echo "${BASH_REMATCH[1]}"
        return 0
    fi
    return 1
}

# B站：BV号/链接 → 本地文件（下载到临时目录）
resolve_bilibili() {
    local bvid="$1"
    local cache_dir="${VPROBE_CACHE:-/tmp/vprobe_cache}"
    mkdir -p "$cache_dir"

    local cached="$cache_dir/${bvid}.mp4"

    # 已经下过就直接用（同一 BV 只下一次）
    if [ -f "$cached" ] && [ -s "$cached" ]; then
        echo "$cached"
        return 0
    fi

    local info
    info=$(node -e "
        fetch('https://api.bilibili.com/x/web-interface/view?bvid=$bvid', {
            headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/' }
        }).then(r => r.json()).then(d => {
            if (d.code !== 0) { console.error('API ' + d.code + ' ' + d.message); process.exit(1) }
            const v = d.data;
            const cid = v.pages && v.pages[0] ? v.pages[0].cid : v.cid;
            console.log(JSON.stringify({ cid, title: v.title, duration: v.duration }));
        }).catch(e => { console.error(e.message); process.exit(1) })
    " 2>&1)

    if [ $? -ne 0 ] || [ -z "$info" ]; then
        echo "拿不到视频信息: $info" >&2
        return 1
    fi

    local cid title
    cid=$(echo "$info" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).cid)}catch(e){process.exit(1)}})" 2>/dev/null)
    title=$(echo "$info" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).title)}catch(e){process.exit(1)}})" 2>/dev/null)

    if [ -z "$cid" ]; then
        echo "拿不到 cid" >&2
        return 1
    fi

    echo "B站: ${title:-未知标题}" >&2

    local url
    url=$(node -e "
        fetch('https://api.bilibili.com/x/player/playurl?bvid=$bvid&cid=$cid&qn=80&fnval=1&platform=pc&high_quality=1', {
            headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/' }
        }).then(r => r.json()).then(d => {
            if (d.code !== 0) { console.error('playurl ' + d.code); process.exit(1) }
            const u = d.data && d.data.durl && d.data.durl[0];
            if (!u) { console.error('没有直链（可能需要登录或只有 dash 流）'); process.exit(1) }
            console.log(u.url);
        }).catch(e => { console.error(e.message); process.exit(1) })
    " 2>&1)

    if [ $? -ne 0 ] || [ -z "$url" ]; then
        echo "拿不到直链: $url" >&2
        return 1
    fi

    echo "下载中..." >&2
    # ffmpeg 直连会被 403，必须用 wget
    # 注意：wget 常因网络中断只下一部分，必须校验完整性
    local attempt=0
    local ok=0
    while [ $attempt -lt 3 ] && [ $ok -eq 0 ]; do
        attempt=$(( attempt + 1 ))
        rm -f "$cached"

        # 拿远端大小（Content-Length）用于校验
        local remote_size
        remote_size=$(node -e "
            fetch('$url', { method: 'HEAD', headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/' } })
                .then(r => { const n = r.headers.get('content-length'); if (n) console.log(n) })
                .catch(() => {})
        " 2>/dev/null || true)

        wget -q --header='Referer: https://www.bilibili.com/' \
             --header='User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \
             -O "$cached" "$url" 2>/dev/null || true

        if [ ! -s "$cached" ]; then
            echo "  第 ${attempt} 次下载：文件为空" >&2
            continue
        fi

        local local_size
        local_size=$(stat -c %s "$cached")

        # 有远端大小就精确比对，没有就至少确认能读到时长
        if [ -n "$remote_size" ] && [ "$remote_size" -gt 0 ]; then
            if [ "$local_size" -ge "$remote_size" ]; then
                ok=1
            else
                local pct
                pct=$(awk -v a="$local_size" -v b="$remote_size" 'BEGIN{printf "%.1f", a*100/b}')
                echo "  第 ${attempt} 次下载：不完整 ${pct}% (${local_size}/${remote_size})" >&2
            fi
        else
            # 没有 Content-Length，用 ffprobe 确认能读到时长
            if ffprobe -v error -show_entries format=duration -of csv=p=0 "$cached" 2>/dev/null | grep -qE '^[0-9]'; then
                ok=1
            else
                echo "  第 ${attempt} 次下载：文件损坏" >&2
            fi
        fi
    done

    if [ $ok -eq 0 ]; then
        echo "下载失败（重试 ${attempt} 次仍不完整）" >&2
        rm -f "$cached"
        return 1
    fi

    local mb
    mb=$(awk -v b="$(stat -c %s "$cached")" 'BEGIN{printf "%.1f", b/1048576}')
    echo "已下载: ${mb} MB" >&2
    echo "$cached"
    return 0
}

# ---------------------------------------------------------------- 校验

if [ -z "$VIDEO" ]; then
    echo "用法: $0 <视频路径|B站链接|BV号> [选项]" >&2
    echo "      $0 --help 看完整说明" >&2
    exit 2
fi

# 输入不是本地文件时，尝试按平台解析
if [ ! -f "$VIDEO" ]; then
    BVID=$(extract_bvid "$VIDEO" 2>/dev/null || true)
    if [ -n "$BVID" ]; then
        echo "识别为 B站视频: $BVID" >&2
        RESOLVED=$(resolve_bilibili "$BVID")
        if [ $? -ne 0 ] || [ -z "$RESOLVED" ]; then
            echo "B站视频解析失败" >&2
            exit 2
        fi
        VIDEO="$RESOLVED"
    else
        echo "文件不存在，也不是可识别的视频链接: $VIDEO" >&2
        exit 2
    fi
fi

# 网格校验：NxM，各 1-8，总数 <= 64
COLS=$(echo "$GRID" | cut -dx -f1)
ROWS=$(echo "$GRID" | cut -dx -f2)
if ! [[ "$COLS" =~ ^[0-9]+$ ]] || ! [[ "$ROWS" =~ ^[0-9]+$ ]]; then
    echo "网格格式错误，应形如 3x3" >&2
    exit 2
fi
if [ "$COLS" -lt 1 ] || [ "$ROWS" -lt 1 ] || [ $(( COLS * ROWS )) -gt 64 ]; then
    echo "网格超范围：各维至少 1，总数不超过 64" >&2
    exit 2
fi
N=$(( COLS * ROWS ))

# 单格宽度校验
if [ "$TILE" -lt 240 ] || [ "$TILE" -gt 1280 ]; then
    echo "单格宽度应在 240-1280 之间" >&2
    exit 2
fi

# ---------------------------------------------------------------- 探测视频

DURATION=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$VIDEO" 2>/dev/null || echo "")
if [ -z "$DURATION" ] || [ "$DURATION" = "N/A" ]; then
    echo "读不到视频时长，可能不是有效的媒体文件" >&2
    exit 3
fi
# 取整（awk 处理小数）
DURATION_INT=$(awk -v d="$DURATION" 'BEGIN { printf "%d", (d + 0.5) }')

# 是否有视频轨
HAS_VIDEO=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_type -of csv=p=0 "$VIDEO" 2>/dev/null | head -1)
if [ -z "$HAS_VIDEO" ]; then
    echo "这个文件没有视频轨（纯音频），不抽帧" >&2
    exit 3
fi

# 起点终点
START=${FROM_SEC:-0}
if [ -n "$TO_SEC" ]; then
    END=$TO_SEC
else
    END=$DURATION_INT
fi
if [ "$END" -gt "$DURATION_INT" ]; then
    END=$DURATION_INT
fi
SPAN=$(( END - START ))
if [ "$SPAN" -le 0 ]; then
    echo "时间段无效：from=$START to=$END" >&2
    exit 3
fi

# ---------------------------------------------------------------- 输出目录

if [ -z "$OUT_DIR" ]; then
    BASE=$(basename "$VIDEO")
    BASE="${BASE%.*}"
    OUT_DIR="/sdcard/Download/vprobe_out/${BASE}_${COLS}x${ROWS}"
fi

# 输出目录必须落在 /sdcard 下，防止写到系统目录
case "$OUT_DIR" in
    /sdcard/*) ;;
    *)
        echo "输出目录必须在 /sdcard 下：$OUT_DIR" >&2
        exit 2
        ;;
esac

# 拒绝 .. 路径穿越
case "$OUT_DIR" in
    *..*)
        echo "输出目录不能包含 ..：$OUT_DIR" >&2
        exit 2
        ;;
esac

FRAMES_DIR="$OUT_DIR/frames"
STAMPS_DIR="$OUT_DIR/stamps"
TMP_DIR="$OUT_DIR/.tmp"
mkdir -p "$OUT_DIR" "$TMP_DIR"
if [ "$WANT_FRAMES" -eq 1 ]; then mkdir -p "$FRAMES_DIR"; fi
if [ "$WANT_STAMPS" -eq 1 ]; then mkdir -p "$STAMPS_DIR"; fi

# ---------------------------------------------------------------- 选帧

# 格式化为 mm:ss 或 hh:mm:ss
fmt_time() {
    local s=$1
    local h=$(( s / 3600 ))
    local m=$(( (s % 3600) / 60 ))
    local sec=$(( s % 60 ))
    if [ $h -gt 0 ]; then
        printf "%d:%02d:%02d" $h $m $sec
    else
        printf "%02d:%02d" $m $sec
    fi
}

# 场景变化点（返回每行一个秒数）
scene_times() {
    local file="$1"
    local th="$2"
    ffmpeg -hide_banner -i "$file" \
        -vf "select='gt(scene,${th})',metadata=print:file=-" \
        -an -f null - 2>/dev/null \
        | grep -oE 'pts_time:[0-9.]+' \
        | cut -d: -f2 \
        | awk -v s="$START" -v e="$END" '$1 > s && $1 < e' \
        || true
}

# 生成 N 个等间隔骨架点
gen_uniform() {
    awk -v n="$N" -v s="$START" -v e="$END" 'BEGIN {
        span = e - s
        for (i = 0; i < n; i++) {
            printf "%.3f\n", s + ((i + 0.5) * span) / n
        }
    }'
}

TIMES_FILE="$TMP_DIR/times.txt"
HOW=""

if [ "$UNIFORM" -eq 1 ]; then
    gen_uniform > "$TIMES_FILE"
    HOW="纯等间隔 ${N} 帧（每 $(awk -v s="$SPAN" -v n="$N" 'BEGIN{printf "%.1f", s/n}') 秒一帧）"
else
    # 阈值阶梯：0.3 → 0.15 → 0.08，检出数够 N 就停
    SCENE_FILE="$TMP_DIR/scenes.txt"
    : > "$SCENE_FILE"
    USED_TH=0.3
    for th in 0.3 0.15 0.08; do
        USED_TH=$th
        scene_times "$VIDEO" "$th" > "$SCENE_FILE"
        CNT=$(wc -l < "$SCENE_FILE" | tr -d ' ')
        if [ "$CNT" -ge "$N" ]; then break; fi
    done
    SCENE_CNT=$(wc -l < "$SCENE_FILE" | tr -d ' ')

    if [ "$SCENE_CNT" -eq 0 ]; then
        gen_uniform > "$TIMES_FILE"
        HOW="纯等间隔 ${N} 帧（阈值 0.08 也未检出变化，每 $(awk -v s="$SPAN" -v n="$N" 'BEGIN{printf "%.1f", s/n}') 秒一帧）"
    else
        # 等间隔骨架 + 吸附到 ±半格内最近的变化点
        # 吸附后做去重：两帧靠得太近就退回等间隔位置，保证 N 个位置互不重叠
        awk -v n="$N" -v s="$START" -v e="$END" -v half="$(awk -v sp="$SPAN" -v n="$N" 'BEGIN{printf "%.3f", sp/n/2}')" -v mingap="$(awk -v sp="$SPAN" -v n="$N" 'BEGIN{g = sp/n*0.6; if (g < 0.5) g = 0.5; printf "%.3f", g}')" '
            BEGIN {
                i = 0
                while ((getline line < "'"$SCENE_FILE"'") > 0) {
                    if (line != "") { scenes[i++] = line + 0 }
                }
                sc = i
                snapped = 0
                span = e - s
                picked = 0
                for (k = 0; k < n; k++) {
                    u = s + ((k + 0.5) * span) / n
                    best = -1
                    bestd = 999999
                    for (j = 0; j < sc; j++) {
                        d = scenes[j] - u
                        if (d < 0) d = -d
                        if (d <= half && d < bestd) { bestd = d; best = scenes[j] }
                    }
                    t = (best >= 0) ? best : u
                    # 去重：和已选的任一帧距离小于 mingap 就退回等间隔
                    if (best >= 0) {
                        tooClose = 0
                        for (m = 0; m < picked; m++) {
                            dd = t - chosen[m]
                            if (dd < 0) dd = -dd
                            if (dd < mingap) { tooClose = 1; break }
                        }
                        if (tooClose) { t = u }
                    }
                    chosen[picked++] = t
                    if (t != u) snapped++
                    printf "%.3f\n", t
                }
                printf "%d\n", snapped > "/dev/stderr"
            }
        ' > "$TIMES_FILE" 2> "$TMP_DIR/snapped.txt"
        SNAPPED=$(cat "$TMP_DIR/snapped.txt" 2>/dev/null | tail -1)
        HOW="等间隔骨架 + 吸附变化点 ${N} 帧（阈值 ${USED_TH} 检出 ${SCENE_CNT} 处；${SNAPPED}/${N} 帧吸到）"
    fi
fi

# ---------------------------------------------------------------- 抽帧

# 两个候选池：
#   A 池 = 选帧阶段算出的关键点（TIMES_FILE，正好 N 个，已含变化点吸附）
#   B 池 = 等间隔细密点（2 倍密度），只在 A 池因去重掉帧时用来补空
#
# 关键修复：以前这里直接 gen_candidates 生成纯等间隔点，
# 把选帧阶段辛苦算出的变化点整个丢掉，HOW 里报的「N/M 帧吸到」纯属空话。
CANDIDATE_FACTOR="${CANDIDATE_FACTOR:-2}"
CAND_N=$(( N * CANDIDATE_FACTOR ))
if [ "$CAND_N" -gt 128 ]; then CAND_N=128; fi

gen_candidates() {
    local count="$1"
    awk -v n="$count" -v s="$START" -v e="$END" 'BEGIN {
        span = e - s
        for (i = 0; i < n; i++) printf "%.3f\n", s + ((i + 0.5) * span) / n
    }'
}

# 名 → 时间 的对照表，后面标注时间码要用
TIME_MAP="$TMP_DIR/time_map.txt"
: > "$TIME_MAP"

FRAME_LIST="$TMP_DIR/framelist.txt"
: > "$FRAME_LIST"

# 抽一帧，成功就写进 FRAME_LIST，返回 0/1
grab_frame() {
    local name="$1"
    local t="$2"
    local seek got=0 adj seeka

    seek=$(awk -v v="$t" 'BEGIN{ if (v < 0) v = 0; printf "%.3f", v }')
    # 关键帧附近抽不到时往前退一点重试（有些容器 seek 精度差）
    for adj in 0 0.3 0.6 1.0; do
        seeka=$(awk -v v="$seek" -v a="$adj" 'BEGIN{ x = v - a; if (x < 0) x = 0; printf "%.3f", x }')
        ffmpeg -y -loglevel error -ss "$seeka" -i "$VIDEO" \
            -frames:v 1 -vf "format=yuvj420p" -q:v "$QUALITY" \
            "$TMP_DIR/$name.jpg" 2>/dev/null || true
        if [ -f "$TMP_DIR/$name.jpg" ] && [ -s "$TMP_DIR/$name.jpg" ]; then
            got=1
            break
        fi
    done

    if [ "$got" -eq 1 ]; then
        echo "$name" >> "$FRAME_LIST"
        printf '%s %s\n' "$name" "$t" >> "$TIME_MAP"
        return 0
    fi
    return 1
}

# A 池：选帧阶段算出的关键点，正好 N 个
# 注意：set -e 下函数返回非零会直接终止脚本，
# 所以 grab_frame 的返回值必须用 `|| true` 兜住。
A_COUNT=0
IDX=0
while read -r T; do
    [ -n "$T" ] || continue
    NAME=$(printf "a%03d" "$IDX")
    if grab_frame "$NAME" "$T"; then
        A_COUNT=$(( A_COUNT + 1 ))
    fi
    IDX=$(( IDX + 1 ))
done < "$TIMES_FILE"

# B 池：等间隔细密点，只在 A 池被去重掉帧时用来补空
IDX=0
while read -r T; do
    [ -n "$T" ] || continue
    NAME=$(printf "b%03d" "$IDX")
    grab_frame "$NAME" "$T" || true
    IDX=$(( IDX + 1 ))
done < <(gen_candidates "$CAND_N")

FRAME_COUNT=$(wc -l < "$FRAME_LIST" | tr -d ' ')
if [ "$FRAME_COUNT" -eq 0 ]; then
    echo "一帧都没抽到" >&2
    rm -rf "$TMP_DIR"
    exit 4
fi

# ---------------------------------------------------------------- 去重挑选

# dHash：缩到 9x8 灰度，比较相邻像素，得 64 位指纹。
frame_hash() {
    ffmpeg -v error -i "$1" -vf "scale=9:8,format=gray" -f rawvideo - 2>/dev/null \
    | od -An -tu1 -v \
    | awk '
        { for (i = 1; i <= NF; i++) px[n++] = $i }
        END {
            if (n < 72) { print "0000000000000000"; exit }
            bits = ""
            for (row = 0; row < 8; row++) {
                base = row * 9
                for (col = 0; col < 8; col++) {
                    bits = bits ((px[base + col] > px[base + col + 1]) ? "1" : "0")
                }
            }
            out = ""
            for (i = 0; i < 64; i += 4) {
                v = 0
                for (j = 0; j < 4; j++) v = v * 2 + substr(bits, i + j + 1, 1)
                out = out sprintf("%x", v)
            }
            print out
        }
    '
}

hash_distance() {
    awk -v x="$1" -v y="$2" 'BEGIN {
        dist = 0
        for (i = 1; i <= length(x); i++) {
            n1 = index("0123456789abcdef", tolower(substr(x, i, 1))) - 1
            n2 = index("0123456789abcdef", tolower(substr(y, i, 1))) - 1
            if (n1 < 0) n1 = 0
            if (n2 < 0) n2 = 0
            v = xor(n1, n2)
            while (v > 0) { dist += v % 2; v = int(v / 2) }
        }
        print dist
    }'
}

SELECTED_LIST="$TMP_DIR/selected.txt"
: > "$SELECTED_LIST"

# 顺序很重要：先吃 A 池（选帧阶段算出的关键点），A 池不够再用 B 池补。
# 这样吸附到变化点的那几帧一定进最终结果，不会被等间隔点挤掉。
if [ "$DEDUP" -eq 1 ]; then
    declare -a SEL_HASHES=()
    declare -a SEL_NAMES=()
    DROPPED=0

    # ---- 第一轮：只吃 A 池 ----
    while read -r NAME; do
        case "$NAME" in a*) ;; *) continue ;; esac
        [ -f "$TMP_DIR/$NAME.jpg" ] || continue
        H=$(frame_hash "$TMP_DIR/$NAME.jpg")
        IS_DUP=0
        for OLD in "${SEL_HASHES[@]}"; do
            D=$(hash_distance "$H" "$OLD")
            if [ "$D" -le "$DUP_THRESHOLD" ]; then
                IS_DUP=1
                break
            fi
        done
        if [ "$IS_DUP" -eq 0 ]; then
            SEL_NAMES+=("$NAME")
            SEL_HASHES+=("$H")
        else
            DROPPED=$(( DROPPED + 1 ))
        fi
    done < "$FRAME_LIST"

    # ---- 第二轮：A 池不够 N 个，用 B 池补空 ----
    if [ "${#SEL_NAMES[@]}" -lt "$N" ]; then
        while read -r NAME; do
            case "$NAME" in b*) ;; *) continue ;; esac
            [ "${#SEL_NAMES[@]}" -ge "$N" ] && break
            [ -f "$TMP_DIR/$NAME.jpg" ] || continue
            H=$(frame_hash "$TMP_DIR/$NAME.jpg")
            IS_DUP=0
            for OLD in "${SEL_HASHES[@]}"; do
                D=$(hash_distance "$H" "$OLD")
                if [ "$D" -le "$DUP_THRESHOLD" ]; then
                    IS_DUP=1
                    break
                fi
            done
            if [ "$IS_DUP" -eq 0 ]; then
                SEL_NAMES+=("$NAME")
                SEL_HASHES+=("$H")
            else
                DROPPED=$(( DROPPED + 1 ))
            fi
        done < "$FRAME_LIST"
    fi

    UNIQUE_COUNT=${#SEL_NAMES[@]}

    # ---- 第三轮：去重太狠，帧数不够 ----
    # 纯色/静止画面（比如固定机位、纯背景）会被 dHash 判成全部重复，
    # 结果只剩 1 帧，网格被重复帧填满，等于没看。
    # 这时候逐步放宽阈值重选，宁可接受相似帧也要把网格铺满。
    if [ "$UNIQUE_COUNT" -lt "$N" ] && [ "$DEDUP_RELAX" -eq 1 ]; then
        for th in $(( DUP_THRESHOLD / 2 )) $(( DUP_THRESHOLD / 4 )) 0; do
            [ "$UNIQUE_COUNT" -ge "$N" ] && break
            SEL_NAMES=()
            SEL_HASHES=()
            while read -r NAME; do
                [ "${#SEL_NAMES[@]}" -ge "$N" ] && break
                [ -f "$TMP_DIR/$NAME.jpg" ] || continue
                H=$(frame_hash "$TMP_DIR/$NAME.jpg")
                IS_DUP=0
                for OLD in "${SEL_HASHES[@]}"; do
                    D=$(hash_distance "$H" "$OLD")
                    if [ "$D" -le "$th" ]; then
                        IS_DUP=1
                        break
                    fi
                done
                if [ "$IS_DUP" -eq 0 ]; then
                    SEL_NAMES+=("$NAME")
                    SEL_HASHES+=("$H")
                fi
            done < "$FRAME_LIST"
            UNIQUE_COUNT=${#SEL_NAMES[@]}
            RELAX_USED=$th
        done
        if [ "$UNIQUE_COUNT" -lt "$N" ]; then
            HOW="$HOW；画面重复度高，放宽去重到 ${RELAX_USED}"
        fi
    fi

    # 还是太多：按顺序均匀抽稀到 N 个
    if [ "$UNIQUE_COUNT" -gt "$N" ]; then
        for (( k = 0; k < N; k++ )); do
            idx=$(awk -v k="$k" -v u="$UNIQUE_COUNT" -v n="$N" 'BEGIN{ printf "%d", (k * u) / n }')
            echo "${SEL_NAMES[$idx]}" >> "$SELECTED_LIST"
        done
    else
        for name in "${SEL_NAMES[@]}"; do
            echo "$name" >> "$SELECTED_LIST"
        done
    fi
else
    # 不去重：A 池优先，不够再从 B 池补
    while read -r NAME; do
        case "$NAME" in a*) echo "$NAME" >> "$SELECTED_LIST" ;; esac
    done < "$FRAME_LIST"
    while read -r NAME; do
        case "$NAME" in b*) ;; *) continue ;; esac
        [ "$(wc -l < "$SELECTED_LIST" | tr -d ' ')" -ge "$N" ] && break
        echo "$NAME" >> "$SELECTED_LIST"
    done < "$FRAME_LIST"
fi

# 按时间排序后重命名成 f00/f01/...，同时记录每帧时间点
SORTED_LIST="$TMP_DIR/sorted.txt"
: > "$SORTED_LIST"
while read -r NAME; do
    T=$(awk -v n="$NAME" '$1 == n { print $2; exit }' "$TIME_MAP")
    printf '%s %s\n' "${T:-0}" "$NAME" >> "$SORTED_LIST"
done < "$SELECTED_LIST"
sort -n -k1,1 "$SORTED_LIST" -o "$SORTED_LIST"

FINAL_LIST="$TMP_DIR/final.txt"
FINAL_TIMES="$TMP_DIR/final_times.txt"
: > "$FINAL_LIST"
: > "$FINAL_TIMES"

FINAL_IDX=0
while read -r T NAME; do
    [ -n "$NAME" ] || continue
    FNAME=$(printf "f%02d" "$FINAL_IDX")
    mv "$TMP_DIR/$NAME.jpg" "$TMP_DIR/$FNAME.jpg" 2>/dev/null || cp "$TMP_DIR/$NAME.jpg" "$TMP_DIR/$FNAME.jpg"
    echo "$FNAME" >> "$FINAL_LIST"
    echo "${T:-0}" >> "$FINAL_TIMES"

    if [ "$WANT_FRAMES" -eq 1 ]; then
        cp "$TMP_DIR/$FNAME.jpg" "$FRAMES_DIR/$FNAME.jpg"
    fi
    FINAL_IDX=$(( FINAL_IDX + 1 ))
done < "$SORTED_LIST"

cp "$FINAL_LIST" "$FRAME_LIST"
cp "$FINAL_TIMES" "$TIMES_FILE"
FRAME_COUNT=$(wc -l < "$FRAME_LIST" | tr -d ' ')


# ---------------------------------------------------------------- 时间戳标注

if [ "$WANT_STAMPS" -eq 1 ]; then
    # 字体可能一个都没有（精简的 proot 里 /usr/share/fonts 根本不存在）。
    # 注意：set -e 下 `find 不存在的目录` 会返回非零并直接终止脚本，
    # 所以每一处 find 都必须带 || true，否则没装字体的设备会整条链路静默失败。
    FONT=""
    if [ -d /usr/share/fonts ]; then
        FONT=$(find /usr/share/fonts -name 'DejaVuSans-Bold.ttf' 2>/dev/null | head -1 || true)
        if [ -z "$FONT" ]; then
            FONT=$(find /usr/share/fonts -name 'cjk.ttf' 2>/dev/null | head -1 || true)
        fi
        if [ -z "$FONT" ]; then
            FONT=$(find /usr/share/fonts -name '*.ttf' 2>/dev/null | head -1 || true)
        fi
    fi

    if [ -n "$FONT" ]; then
        IDX=0
        while read -r NAME; do
            T=$(sed -n "$((IDX + 1))p" "$TIMES_FILE")
            STAMP=$(fmt_time "$(awk -v t="$T" 'BEGIN{printf "%d", t}')")
            # ffmpeg 的 filter 解析需要两个反斜杠：drawtext 层吃掉一个，filter 层吃掉一个。
            # 这里生成 "00\\:01" 这样的形态（字面上是两个反斜杠）。
            STAMP_ESC=$(printf '%s' "$STAMP" | awk '{ gsub(/:/, "\\\\\\\\:"); print }')
            # 半透明黑底 + 白字，放左下角（右下常见水印位）
            ffmpeg -y -loglevel error -i "$TMP_DIR/$NAME.jpg" \
                -vf "drawtext=fontfile=$FONT:text=${STAMP_ESC}:fontcolor=white:fontsize=28:box=1:boxcolor=black@0.6:boxborderw=6:x=12:y=h-th-12" \
                -frames:v 1 -q:v "$QUALITY" \
                "$STAMPS_DIR/$NAME.jpg" 2>/dev/null || cp "$TMP_DIR/$NAME.jpg" "$STAMPS_DIR/$NAME.jpg"
            IDX=$(( IDX + 1 ))
        done < "$FRAME_LIST"
    else
        WANT_STAMPS=0
    fi
fi

# ---------------------------------------------------------------- 拼图

SHEET="$OUT_DIR/sheet.jpg"

# 网格自适应：让格子正好填满，避免右下留黑块或重复画面。
#
# 优先级：
#   1. 帧数正好等于用户要的格数 → 按用户网格排
#   2. 帧数少 → 挑能整除的列数（8 帧 → 4x2，7 帧 → 7x1 竖排）
#   3. 实在除不开 → 重复最后一帧补齐（这是最后的兜底）
#
# 早期版本直接重复填充，导致纯色视频只有 1 帧却拼出 4 格同样的图，
# 模型会以为画面一直没变。现在先尽量用真实帧铺满。
FIT_COLS=$COLS
FIT_ROWS=$ROWS

# 帧数少于格数时，别硬撑用户网格，改成紧凑排布
if [ "$FRAME_COUNT" -lt "$N" ]; then
    if [ "$FRAME_COUNT" -le 3 ]; then
        # 1-3 帧竖排，不复制
        FIT_COLS=1
        FIT_ROWS=$FRAME_COUNT
    else
        # 找最大的能整除的列数（不超过用户列数）
        BEST_C=0
        for c in $COLS 6 5 4 3 2; do
            [ "$c" -le "$COLS" ] || continue
            if [ "$FRAME_COUNT" -ge "$c" ] && [ $(( FRAME_COUNT % c )) -eq 0 ]; then
                BEST_C=$c
                break
            fi
        done
        if [ "$BEST_C" -gt 0 ]; then
            FIT_COLS=$BEST_C
            FIT_ROWS=$(( FRAME_COUNT / BEST_C ))
        else
            # 质数帧数（7、11…）→ 竖排，不复制
            FIT_COLS=1
            FIT_ROWS=$FRAME_COUNT
        fi
    fi
elif [ $(( FRAME_COUNT % COLS )) -ne 0 ]; then
    # 帧数够但除不尽：挑能整除的列数
    for c in $COLS 4 5 6 3 2; do
        if [ "$FRAME_COUNT" -ge "$c" ] && [ $(( FRAME_COUNT % c )) -eq 0 ]; then
            FIT_COLS=$c
            FIT_ROWS=$(( FRAME_COUNT / c ))
            break
        fi
    done
fi

# 最后兜底：还是除不开就重复补齐（这种情况应该很少了）
if [ $(( FRAME_COUNT % FIT_COLS )) -ne 0 ]; then
    FIT_ROWS=$(( (FRAME_COUNT + FIT_COLS - 1) / FIT_COLS ))
    NEED=$(( FIT_ROWS * FIT_COLS - FRAME_COUNT ))
    LAST=$(( FRAME_COUNT - 1 ))
    for (( p = 0; p < NEED; p++ )); do
        cp "$TMP_DIR/f$(printf '%02d' "$LAST").jpg" "$TMP_DIR/f$(printf '%02d' "$FRAME_COUNT").jpg"
        FRAME_COUNT=$(( FRAME_COUNT + 1 ))
    done
    HOW="$HOW；末尾 ${NEED} 格重复填充"
fi

ffmpeg -y -loglevel error -i "$TMP_DIR/f%02d.jpg" \
    -vf "scale=${TILE}:-1,format=yuvj420p,tile=${FIT_COLS}x${FIT_ROWS}" \
    -frames:v 1 "$SHEET" 2>/dev/null || true

if [ ! -f "$SHEET" ] || [ ! -s "$SHEET" ]; then
    echo "九宫格拼图失败" >&2
    rm -rf "$TMP_DIR"
    exit 5
fi

# ---------------------------------------------------------------- 字幕条

SUBS=""
if [ "$WANT_SUBS" -eq 1 ]; then
    SUBS="$OUT_DIR/subs.jpg"
    # 裁底部字幕带 → 放大到 1280 宽 → 竖着拼
    ffmpeg -y -loglevel error -i "$TMP_DIR/f%02d.jpg" \
        -vf "crop=iw:ih*${SUBS_RATIO}:0:ih*(1-${SUBS_RATIO}),scale=1280:-1,format=yuvj420p,tile=1x${FRAME_COUNT}" \
        -frames:v 1 "$SUBS" 2>/dev/null || true
    if [ ! -f "$SUBS" ] || [ ! -s "$SUBS" ]; then
        SUBS=""
    fi
fi

# ---------------------------------------------------------------- 清理

# 把每帧的时间点拼成 JSON 数组，输出前先算好（tmp 目录马上要删）
TIMES_JSON="["
_first=1
while read -r T; do
    [ -n "$T" ] || continue
    if [ "$_first" -eq 0 ]; then TIMES_JSON="$TIMES_JSON, "; fi
    _first=0
    TIMES_JSON="$TIMES_JSON$T"
done < "$TIMES_FILE"
TIMES_JSON="$TIMES_JSON]"

rm -rf "$TMP_DIR"

# ---------------------------------------------------------------- 输出

SHEET_SIZE=$(stat -c %s "$SHEET" 2>/dev/null || echo 0)

if [ "$JSON_OUT" -eq 1 ]; then
    cat <<EOF
{
  "ok": true,
  "video": "$(json_escape "$VIDEO")",
  "duration": $DURATION_INT,
  "range": { "from": $START, "to": $END, "span": $SPAN },
  "grid": "$GRID",
  "frames": $FRAME_COUNT,
  "tile": $TILE,
  "how": "$(json_escape "$HOW")",
  "times": $TIMES_JSON,
  "out_dir": "$(json_escape "$OUT_DIR")",
  "sheet": "$(json_escape "$SHEET")",
  "subs": $( [ -n "$SUBS" ] && printf '"%s"' "$(json_escape "$SUBS")" || echo "null" ),
  "stamps_dir": $( [ "$WANT_STAMPS" -eq 1 ] && printf '"%s"' "$(json_escape "$STAMPS_DIR")" || echo "null" ),
  "frames_dir": $( [ "$WANT_FRAMES" -eq 1 ] && printf '"%s"' "$(json_escape "$FRAMES_DIR")" || echo "null" )
}
EOF
else
    echo "视频   : $(basename "$VIDEO")"
    echo "时长   : ${DURATION_INT}s   区间: $(fmt_time "$START") ~ $(fmt_time "$END") (${SPAN}s)"
    echo "取帧   : $HOW"
    echo "帧数   : $FRAME_COUNT / $N 格 (${GRID})"
    echo "单格   : ${TILE}px"
    echo ""
    echo "输出   : $OUT_DIR"
    echo "  SHEET  $SHEET  ($(awk -v b="$SHEET_SIZE" 'BEGIN{printf "%.0f", b/1024}') KB)"
    if [ -n "$SUBS" ]; then
        echo "  SUBS   $SUBS"
    fi
    if [ "$WANT_FRAMES" -eq 1 ]; then
        echo "  FRAMES $FRAMES_DIR/  ($FRAME_COUNT 张原分辨率)"
    fi
    if [ "$WANT_STAMPS" -eq 1 ]; then
        echo "  STAMPS $STAMPS_DIR/  ($FRAME_COUNT 张带时间码)"
    fi
fi
