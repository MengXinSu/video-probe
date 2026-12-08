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

# 先抽「候选帧」：数量是目标格数的 2 倍，给去重留出挑选余地。
# 如果去重后不够，再降级用 1 倍重新走一遍。
CANDIDATE_FACTOR="${CANDIDATE_FACTOR:-2}"
CAND_N=$(( N * CANDIDATE_FACTOR ))
if [ "$CAND_N" -gt 128 ]; then CAND_N=128; fi

FRAME_LIST="$TMP_DIR/framelist.txt"
: > "$FRAME_LIST"

# 生成候选时间点：在等间隔骨架上再细分一层
gen_candidates() {
    local count="$1"
    awk -v n="$count" -v s="$START" -v e="$END" 'BEGIN {
        span = e - s
        for (i = 0; i < n; i++) printf "%.3f\n", s + ((i + 0.5) * span) / n
    }'
}

IDX=0
while read -r T; do
    NAME=$(printf "c%03d" "$IDX")
    SEEK=$(awk -v t="$T" 'BEGIN{ if (t < 0) t = 0; printf "%.3f", t }')

    GOT=0
    for adj in 0 0.3 0.6 1.0; do
        SEEKA=$(awk -v t="$SEEK" -v a="$adj" 'BEGIN{ x = t - a; if (x < 0) x = 0; printf "%.3f", x }')
        ffmpeg -y -loglevel error -ss "$SEEKA" -i "$VIDEO" \
            -frames:v 1 -vf "format=yuvj420p" -q:v "$QUALITY" \
            "$TMP_DIR/$NAME.jpg" 2>/dev/null || true
        if [ -f "$TMP_DIR/$NAME.jpg" ] && [ -s "$TMP_DIR/$NAME.jpg" ]; then
            GOT=1
            break
        fi
    done

    if [ "$GOT" -eq 1 ]; then
        echo "$NAME" >> "$FRAME_LIST"
    fi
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

if [ "$DEDUP" -eq 1 ]; then
    # 贪心挑选：按时间顺序走一遍，和已选的任一帧太像就跳过。
    # 因为候选是 2 倍密度，跳过重复帧后仍然能铺满时间轴。
    declare -a SEL_HASHES=()
    declare -a SEL_NAMES=()
    DROPPED=0

    while read -r NAME; do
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

    UNIQUE_COUNT=${#SEL_NAMES[@]}

    # 去重后太多：均匀抽稀到 N 个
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
    # 不去重：从候选里均匀取 N 个
    for (( k = 0; k < N; k++ )); do
        idx=$(awk -v k="$k" -v u="$FRAME_COUNT" -v n="$N" 'BEGIN{ printf "%d", (k * u) / n }')
        sed -n "$((idx + 1))p" "$FRAME_LIST" >> "$SELECTED_LIST"
    done
fi

# 用选中的帧替换列表，并按顺序重命名成 f00/f01/...
# 同时记录每帧的实际时间点（时间戳标注要用）
FINAL_LIST="$TMP_DIR/final.txt"
FINAL_TIMES="$TMP_DIR/final_times.txt"
: > "$FINAL_LIST"
: > "$FINAL_TIMES"

# 候选时间点表：候选名 → 时间
CAND_TIMES="$TMP_DIR/cand_times.txt"
: > "$CAND_TIMES"
IDX=0
while read -r T; do
    printf "c%03d %s\n" "$IDX" "$T" >> "$CAND_TIMES"
    IDX=$(( IDX + 1 ))
done < <(gen_candidates "$CAND_N")

FINAL_IDX=0
while read -r NAME; do
    FNAME=$(printf "f%02d" "$FINAL_IDX")
    mv "$TMP_DIR/$NAME.jpg" "$TMP_DIR/$FNAME.jpg" 2>/dev/null || cp "$TMP_DIR/$NAME.jpg" "$TMP_DIR/$FNAME.jpg"
    echo "$FNAME" >> "$FINAL_LIST"

    # 找这一帧对应的时间点
    RT=$(awk -v n="$NAME" '$1 == n { print $2; exit }' "$CAND_TIMES")
    echo "${RT:-0}" >> "$FINAL_TIMES"

    if [ "$WANT_FRAMES" -eq 1 ]; then
        cp "$TMP_DIR/$FNAME.jpg" "$FRAMES_DIR/$FNAME.jpg"
    fi
    FINAL_IDX=$(( FINAL_IDX + 1 ))
done < "$SELECTED_LIST"

cp "$FINAL_LIST" "$FRAME_LIST"
cp "$FINAL_TIMES" "$TIMES_FILE"
FRAME_COUNT=$(wc -l < "$FRAME_LIST" | tr -d ' ')


# ---------------------------------------------------------------- 时间戳标注

if [ "$WANT_STAMPS" -eq 1 ]; then
    FONT=$(find /usr/share/fonts -name 'DejaVuSans-Bold.ttf' 2>/dev/null | head -1 || true)
    if [ -z "$FONT" ]; then
        # 优先找中文字体（系统里没有 DejaVu 时用这个）
        FONT=$(find /usr/share/fonts -name 'cjk.ttf' 2>/dev/null | head -1)
    fi
    if [ -z "$FONT" ]; then
        FONT=$(find /usr/share/fonts -name '*.ttf' 2>/dev/null | head -1)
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

# 网格自适应：让格子正好填满，避免右下留黑块。
# 帧数除不尽原网格时，挑一个能整除的列数（8 帧 → 4x2，比 3x3 好）；
# 实在除不开（比如 7 帧）就把最后一帧重复填满。
FIT_COLS=$COLS
FIT_ROWS=$ROWS

if [ $(( FRAME_COUNT % COLS )) -ne 0 ]; then
    for c in $COLS 4 5 6 3 2; do
        if [ "$FRAME_COUNT" -ge "$c" ] && [ $(( FRAME_COUNT % c )) -eq 0 ]; then
            FIT_COLS=$c
            FIT_ROWS=$(( FRAME_COUNT / c ))
            break
        fi
    done
fi

if [ $(( FRAME_COUNT % FIT_COLS )) -ne 0 ]; then
    FIT_ROWS=$(( (FRAME_COUNT + FIT_COLS - 1) / FIT_COLS ))
    NEED=$(( FIT_ROWS * FIT_COLS - FRAME_COUNT ))
    LAST=$(( FRAME_COUNT - 1 ))
    for (( p = 0; p < NEED; p++ )); do
        cp "$TMP_DIR/f$(printf '%02d' "$LAST").jpg" "$TMP_DIR/f$(printf '%02d' "$FRAME_COUNT").jpg"
        FRAME_COUNT=$(( FRAME_COUNT + 1 ))
    done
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

rm -rf "$TMP_DIR"

# ---------------------------------------------------------------- 输出

SHEET_SIZE=$(stat -c %s "$SHEET" 2>/dev/null || echo 0)

if [ "$JSON_OUT" -eq 1 ]; then
    cat <<EOF
{
  "ok": true,
  "video": "$VIDEO",
  "duration": $DURATION_INT,
  "range": { "from": $START, "to": $END, "span": $SPAN },
  "grid": "$GRID",
  "frames": $FRAME_COUNT,
  "tile": $TILE,
  "how": "$HOW",
  "out_dir": "$OUT_DIR",
  "sheet": "$SHEET",
  "subs": "${SUBS:-null}",
  "stamps_dir": $( [ "$WANT_STAMPS" -eq 1 ] && echo "\"$STAMPS_DIR\"" || echo "null" ),
  "frames_dir": $( [ "$WANT_FRAMES" -eq 1 ] && echo "\"$FRAMES_DIR\"" || echo "null" )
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
