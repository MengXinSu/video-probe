#!/bin/bash
# ============================================================================
# screencap.sh —— 屏幕变化采集与拼图
#
# 给一个「连续截屏目录」，按变化量筛帧、拼成一张图。
# 思路来自 dsh-see-now：先判断值不值得看，再决定传不传。
#
# 用法：
#   ./screencap.sh <截屏目录> [选项]
#
# 选项：
#   --grid 3x3        网格，默认 3x3
#   --tile 720        单格宽度
#   --threshold 12    变化分阈值（0-255），越大越不敏感
#   --out FILE        输出图片路径
#   --json            输出 JSON
#   --keep            保留中间文件（调试用）
#
# 输出：
#   <out>             拼好的图（只含变化够大的帧）
#   <out>.meta.json   每帧的时间、变化分、来源文件名
#
# 依赖：ffmpeg（proot Alpine: apk add ffmpeg）
# ============================================================================

set -euo pipefail

SRC_DIR=""
GRID="3x3"
TILE=720
THRESHOLD=12
OUT_FILE=""
JSON_OUT=0
KEEP=0

while [ $# -gt 0 ]; do
    case "$1" in
        --grid)       GRID="$2"; shift 2 ;;
        --tile)       TILE="$2"; shift 2 ;;
        --threshold)  THRESHOLD="$2"; shift 2 ;;
        --out)        OUT_FILE="$2"; shift 2 ;;
        --json)       JSON_OUT=1; shift ;;
        --keep)       KEEP=1; shift ;;
        -h|--help)    sed -n '2,28p' "$0" | sed 's/^# \?//'; exit 0 ;;
        -*)           echo "未知选项: $1" >&2; exit 2 ;;
        *)            SRC_DIR="$1"; shift ;;
    esac
done

if [ -z "$SRC_DIR" ] || [ ! -d "$SRC_DIR" ]; then
    echo "用法: $0 <截屏目录> [选项]" >&2
    exit 2
fi

COLS=$(echo "$GRID" | cut -dx -f1)
ROWS=$(echo "$GRID" | cut -dx -f2)
if ! [[ "$COLS" =~ ^[0-9]+$ ]] || ! [[ "$ROWS" =~ ^[0-9]+$ ]]; then
    echo "网格格式错误" >&2
    exit 2
fi
# 十进制解析（10#），防止 08 这类前导零被当成八进制
COLS=$(( 10#$COLS ))
ROWS=$(( 10#$ROWS ))
N=$(( COLS * ROWS ))

if [ -z "$OUT_FILE" ]; then
    OUT_FILE="/sdcard/Download/vprobe_out/screen_$(date +%s).jpg"
fi

# 输出文件必须落在允许的目录下。
# 以前只允许 /sdcard，现在脚本本体搬到 proot 私有目录了，
# 所以额外允许 /root/.video_core/out（本机自测用）。
case "$OUT_FILE" in
    /sdcard/*|/root/.video_core/*) ;;
    *)
        echo "输出文件必须在 /sdcard 或 /root/.video_core 下：$OUT_FILE" >&2
        exit 2
        ;;
esac
case "$OUT_FILE" in
    *..*)
        echo "输出路径不能包含 ..：$OUT_FILE" >&2
        exit 2
        ;;
esac

# 网格每维上限，防止拿超大网格把内存打爆
if [ "$COLS" -lt 1 ] || [ "$ROWS" -lt 1 ] || [ $(( COLS * ROWS )) -gt 64 ]; then
    echo "网格超范围：各维至少 1，总数不超过 64" >&2
    exit 2
fi

# 阈值必须是非负整数
if ! [[ "$THRESHOLD" =~ ^[0-9]+$ ]]; then
    echo "阈值必须是非负整数，收到：$THRESHOLD" >&2
    exit 2
fi
THRESHOLD=$(( 10#$THRESHOLD ))

# 单格宽度范围
if ! [[ "$TILE" =~ ^[0-9]+$ ]]; then
    echo "单格宽度应在 240-1280 之间，收到：$TILE" >&2
    exit 2
fi
TILE=$(( 10#$TILE ))
if [ "$TILE" -lt 240 ] || [ "$TILE" -gt 1280 ]; then
    echo "单格宽度应在 240-1280 之间，收到：$TILE" >&2
    exit 2
fi

mkdir -p "$(dirname "$OUT_FILE")"

TMP_DIR="$(dirname "$OUT_FILE")/.screen_tmp"
rm -rf "$TMP_DIR"
mkdir -p "$TMP_DIR"

# ---------------------------------------------------------------- 变化分

# 计算两帧的差异分（0-255）
# 做法：缩到 64x36 灰度，逐像素算绝对差，取平均值
frame_diff() {
    local a="$1"
    local b="$2"

    # 两个缩略图逐像素差
    local score
    score=$(ffmpeg -nostdin -v error -i "$a" -i "$b" \
        -filter_complex "[0:v]scale=64:36,format=gray[x];[1:v]scale=64:36,format=gray[y];[x][y]blend=all_mode=difference,format=gray,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-" \
        -f null - 2>/dev/null \
        | grep -oE 'YAVG=[0-9.]+' | head -1 | cut -d= -f2 || echo "0")

    if [ -z "$score" ]; then
        score="0"
    fi

    # 输出整数
    awk -v s="$score" 'BEGIN { printf "%d", s + 0.5 }'
}

# ---------------------------------------------------------------- 筛帧

FRAMES=()
declare -a FRAME_FILES=()

# 收集所有截图，按文件名排序（通常带时间戳）
while IFS= read -r f; do
    FRAMES+=("$f")
done < <(find "$SRC_DIR" -maxdepth 1 -type f \( -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' \) | sort)

TOTAL=${#FRAMES[@]}
if [ "$TOTAL" -eq 0 ]; then
    echo "目录里没有截图: $SRC_DIR" >&2
    exit 3
fi

KEPT=0
DROPPED=0
SCORES_FILE="$TMP_DIR/scores.txt"
: > "$SCORES_FILE"

PREV=""
IDX=0
for f in "${FRAMES[@]}"; do
    if [ -z "$PREV" ]; then
        # 第一帧永远保留。必须转成真正的 JPEG，不能只改后缀。
        ffmpeg -nostdin -y -loglevel error -i "$f" -vf "format=yuvj420p" -q:v 2 "$TMP_DIR/k$(printf '%03d' "$KEPT").jpg" 2>/dev/null || continue
        echo "$IDX 0 $(basename "$f") keep" >> "$SCORES_FILE"
        KEPT=$(( KEPT + 1 ))
        PREV="$f"
        IDX=$(( IDX + 1 ))
        continue
    fi

    S=$(frame_diff "$PREV" "$f")

    if [ "$S" -ge "$THRESHOLD" ]; then
        ffmpeg -nostdin -y -loglevel error -i "$f" -vf "format=yuvj420p" -q:v 2 "$TMP_DIR/k$(printf '%03d' "$KEPT").jpg" 2>/dev/null || true
        if [ -f "$TMP_DIR/k$(printf '%03d' "$KEPT").jpg" ]; then
            echo "$IDX $S $(basename "$f") keep" >> "$SCORES_FILE"
            KEPT=$(( KEPT + 1 ))
            PREV="$f"
        fi
    else
        echo "$IDX $S $(basename "$f") drop" >> "$SCORES_FILE"
        DROPPED=$(( DROPPED + 1 ))
    fi
    IDX=$(( IDX + 1 ))
done

# 一帧都没留下（比如全是同一画面）→ 用最后一帧兜底
if [ "$KEPT" -eq 0 ]; then
    ffmpeg -nostdin -y -loglevel error -i "${FRAMES[$((TOTAL - 1))]}" -vf "format=yuvj420p" -q:v 2 "$TMP_DIR/k000.jpg" 2>/dev/null || true
    KEPT=1
fi

# 超过网格容量就均匀抽稀
if [ "$KEPT" -gt "$N" ]; then
    for (( k = 0; k < N; k++ )); do
        idx=$(awk -v k="$k" -v u="$KEPT" -v n="$N" 'BEGIN{ printf "%d", (k * u) / n }')
        cp "$TMP_DIR/k$(printf '%03d' "$idx").jpg" "$TMP_DIR/s$(printf '%03d' "$k").jpg"
    done
    FINAL_COUNT=$N
else
    for (( k = 0; k < KEPT; k++ )); do
        cp "$TMP_DIR/k$(printf '%03d' "$k").jpg" "$TMP_DIR/s$(printf '%03d' "$k").jpg"
    done
    FINAL_COUNT=$KEPT
fi

# ---------------------------------------------------------------- 拼图

# 网格自适应：让格子正好填满，避免右下留黑块。
# 优先用能整除的列数（8 帧 → 4x2 而不是 3x3），
# 实在除不开就把最后一帧重复填满。
FIT_COLS=$COLS
FIT_ROWS=$ROWS

if [ $(( FINAL_COUNT % COLS )) -ne 0 ]; then
    for c in $COLS 4 5 6 3 2; do
        if [ "$FINAL_COUNT" -ge "$c" ] && [ $(( FINAL_COUNT % c )) -eq 0 ]; then
            FIT_COLS=$c
            FIT_ROWS=$(( FINAL_COUNT / c ))
            break
        fi
    done
fi

# 还是除不开（比如 7 帧）→ 重复最后一帧补满
# 帧数太少时不要复制填充（会出重复画面），直接用小网格
if [ $(( FINAL_COUNT % FIT_COLS )) -ne 0 ]; then
    # 先试 1 列（竖排），再试其他组合
    if [ "$FINAL_COUNT" -le 3 ]; then
        FIT_COLS=1
        FIT_ROWS=$FINAL_COUNT
    else
        FIT_ROWS=$(( (FINAL_COUNT + FIT_COLS - 1) / FIT_COLS ))
        NEED=$(( FIT_ROWS * FIT_COLS - FINAL_COUNT ))
        LAST=$(( FINAL_COUNT - 1 ))
        for (( p = 0; p < NEED; p++ )); do
            cp "$TMP_DIR/s$(printf '%03d' "$LAST").jpg" "$TMP_DIR/s$(printf '%03d' "$FINAL_COUNT").jpg"
            FINAL_COUNT=$(( FINAL_COUNT + 1 ))
        done
    fi
fi

ffmpeg -nostdin -y -loglevel error -i "$TMP_DIR/s%03d.jpg" \
    -vf "scale=${TILE}:-1,format=yuvj420p,tile=${FIT_COLS}x${FIT_ROWS}" \
    -frames:v 1 "$OUT_FILE" 2>/dev/null || true

if [ ! -f "$OUT_FILE" ] || [ ! -s "$OUT_FILE" ]; then
    echo "拼图失败" >&2
    [ "$KEEP" -eq 0 ] && rm -rf "$TMP_DIR"
    exit 5
fi

# ---------------------------------------------------------------- 元数据

META="$OUT_FILE.meta.json"
{
    echo "{"
    echo "  \"total\": $TOTAL,"
    echo "  \"kept\": $FINAL_COUNT,"
    echo "  \"dropped\": $DROPPED,"
    echo "  \"threshold\": $THRESHOLD,"
    echo "  \"grid\": \"$GRID\","
    echo "  \"frames\": ["
    first=1
    while read -r i s name action; do
        [ "$action" = "keep" ] || continue
        if [ "$first" -eq 0 ]; then echo ","; fi
        first=0
        printf '    {"index": %s, "score": %s, "file": "%s"}' "$i" "$s" "$name"
    done < "$SCORES_FILE"
    echo ""
    echo "  ]"
    echo "}"
} > "$META"

[ "$KEEP" -eq 0 ] && rm -rf "$TMP_DIR"

# ---------------------------------------------------------------- 输出

SIZE=$(stat -c %s "$OUT_FILE" 2>/dev/null || echo 0)

if [ "$JSON_OUT" -eq 1 ]; then
    cat <<EOF
{
  "ok": true,
  "out": "$OUT_FILE",
  "meta": "$META",
  "total": $TOTAL,
  "kept": $FINAL_COUNT,
  "dropped": $DROPPED,
  "grid": "$GRID",
  "threshold": $THRESHOLD
}
EOF
else
    echo "截图总数 : $TOTAL"
    echo "保留     : $FINAL_COUNT（丢弃 $DROPPED）"
    echo "网格     : $GRID"
    echo "阈值     : $THRESHOLD"
    echo ""
    echo "输出     : $OUT_FILE  ($(awk -v b="$SIZE" 'BEGIN{printf "%.0f", b/1024}') KB)"
    echo "元数据   : $META"
fi