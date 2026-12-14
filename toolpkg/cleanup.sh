#!/bin/bash
# ============================================================================
# cleanup.sh —— 产物与缓存清理
#
# 设计原则：
#   · 不常驻、不驻留后台、不开定时器
#   · 只在调用时跑一次，跑完退出
#   · 不频繁写盘：只在需要删的时候才删，不做无意义的 touch
#   · 先扫描再动手，默认 dry-run
#
# 用法：
#   ./cleanup.sh                 # 只看不删（默认）
#   ./cleanup.sh --run           # 真的删
#   ./cleanup.sh --run --days 7  # 删 7 天前的
#
# 选项：
#   --run           真删（不加就是 dry-run）
#   --days N        保留最近 N 天的产物，默认 3
#   --cache-days N  保留最近 N 天的下载缓存，默认 1
#   --keep-shots    不清理截图临时目录
#   --all           清空所有产物（不管几天）
#   --json          输出 JSON
#
# 清理对象：
#   /sdcard/Download/vprobe_out/     产物（按天数）
#   /sdcard/Download/vprobe_shots/   截图临时目录（全清，都是中间产物）
#   /tmp/vprobe_cache/               下载的视频缓存（按天数）
#
# 不动的东西：
#   · 正在运行的任务（.tmp 目录里有活跃文件时跳过）
#   · 任何非本工具生成的目录
# ============================================================================

set -euo pipefail

RUN=0
KEEP_DAYS=3
CACHE_DAYS=1
KEEP_SHOTS=0
JSON_OUT=0
ALL=0

while [ $# -gt 0 ]; do
    case "$1" in
        --run)          RUN=1; shift ;;
        --days)         KEEP_DAYS="$2"; shift 2 ;;
        --cache-days)   CACHE_DAYS="$2"; shift 2 ;;
        --keep-shots)   KEEP_SHOTS=1; shift ;;
        --all)          ALL=1; shift ;;
        --json)         JSON_OUT=1; shift ;;
        -h|--help)      sed -n '2,32p' "$0" | sed 's/^# \?//'; exit 0 ;;
        *)              echo "未知选项: $1" >&2; exit 2 ;;
    esac
done

# --days / --cache-days 必须是非负整数
if ! [[ "$KEEP_DAYS" =~ ^[0-9]+$ ]]; then
    echo "--days 必须是非负整数，收到：$KEEP_DAYS" >&2
    exit 2
fi
if ! [[ "$CACHE_DAYS" =~ ^[0-9]+$ ]]; then
    echo "--cache-days 必须是非负整数，收到：$CACHE_DAYS" >&2
    exit 2
fi

# --all：清空所有，不管几天
if [ "$ALL" -eq 1 ]; then
    KEEP_DAYS=0
    CACHE_DAYS=0
fi

OUT_DIR="/sdcard/Download/vprobe_out"
SHOTS_DIR="/sdcard/Download/vprobe_shots"
CACHE_DIR="${VPROBE_CACHE:-/tmp/vprobe_cache}"

# 归属判定：靠内容而不是名字，避免误删别人的目录。
# 我们的产物目录里一定有 sheet.jpg（拼图），这是插件写的。
# 屏幕模式的产物是 screen_<时间戳>.jpg。
is_ours_out() {
    local p="$1"
    local n
    n=$(basename "$p")

    if [ -d "$p" ]; then
        # 只认带 sheet.jpg 的目录 —— 那是本插件独有的产物结构
        [ -f "$p/sheet.jpg" ] && return 0
        # 正在写但还没到拼图阶段（有 .tmp 且有帧），也算我们的
        [ -d "$p/.tmp" ] && [ -f "$p/.tmp/framelist.txt" ] && return 0
        return 1
    fi

    case "$n" in
        screen_*.jpg|screen_*.jpg.meta.json) return 0 ;;
    esac
    return 1
}

is_ours_shot() {
    local n
    n=$(basename "$1")
    case "$n" in
        shots_*) return 0 ;;
        last_watch.log) return 0 ;;
    esac
    return 1
}

is_ours_cache() {
    local n
    n=$(basename "$1")
    # 缓存只会有：BV 号 mp4、dy_<id>.mp4、expand.js
    case "$n" in
        BV*.mp4|dy_*.mp4|expand.js) return 0 ;;
    esac
    return 1
}

FREED_KB=0
DELETED=0
SKIPPED=0

# ---------------------------------------------------------------- 工具函数

# 目录的修改时间（秒），取不到就返回 0
dir_age_seconds() {
    local d="$1"
    local mtime
    mtime=$(stat -c %Y "$d" 2>/dev/null || echo 0)
    local now
    now=$(date +%s)
    echo $(( now - mtime ))
}

# 目录是否正在被使用（有 .tmp 且里面还有文件）
is_active() {
    local d="$1"
    if [ -d "$d/.tmp" ]; then
        local n
        n=$(find "$d/.tmp" -type f 2>/dev/null | head -1)
        if [ -n "$n" ]; then
            return 0
        fi
    fi
    return 1
}

# 算目录大小（KB）
dir_kb() {
    du -sk "$1" 2>/dev/null | awk '{print $1}' || echo 0
}

# ---------------------------------------------------------------- 扫产物

scan_out() {
    [ -d "$OUT_DIR" ] || return 0

    local threshold_sec=$(( KEEP_DAYS * 86400 ))

    for d in "$OUT_DIR"/*/; do
        [ -d "$d" ] || continue
        local name
        name=$(basename "$d")

        # 只处理本插件生成的产物目录，其他目录一概不碰
        if ! is_ours_out "$d"; then
            continue
        fi

        # 跳过正在跑的
        if is_active "$d"; then
            echo "  跳过（正在使用）: $name"
            SKIPPED=$(( SKIPPED + 1 ))
            continue
        fi

        local age
        age=$(dir_age_seconds "$d")
        if [ "$age" -lt "$threshold_sec" ]; then
            continue
        fi

        local kb
        kb=$(dir_kb "$d")
        local days
        days=$(( age / 86400 ))

        if [ "$RUN" -eq 1 ]; then
            rm -rf "$d"
            echo "  已删: $name  ($(( kb / 1024 )) MB, ${days}天前)"
        else
            echo "  可删: $name  ($(( kb / 1024 )) MB, ${days}天前)"
        fi

        FREED_KB=$(( FREED_KB + kb ))
        DELETED=$(( DELETED + 1 ))
    done

    # 顺手清理孤立文件（不在子目录里的散图）
    # 只认 screen_<时间戳>.jpg，不碰其他任何 jpg
    for f in "$OUT_DIR"/screen_*.jpg "$OUT_DIR"/screen_*.jpg.meta.json; do
        [ -f "$f" ] || continue
        local age
        age=$(dir_age_seconds "$f")
        if [ "$age" -lt "$threshold_sec" ]; then
            continue
        fi
        local kb
        kb=$(dir_kb "$f")
        if [ "$RUN" -eq 1 ]; then
            rm -f "$f"
            echo "  已删: $(basename "$f")"
        else
            echo "  可删: $(basename "$f")"
        fi
        FREED_KB=$(( FREED_KB + kb ))
        DELETED=$(( DELETED + 1 ))
    done
}

# ---------------------------------------------------------------- 扫截图

scan_shots() {
    [ "$KEEP_SHOTS" -eq 1 ] && return 0
    [ -d "$SHOTS_DIR" ] || return 0

    local threshold_sec=$(( KEEP_DAYS * 86400 ))

    for d in "$SHOTS_DIR"/*/; do
        [ -d "$d" ] || continue
        # 只认 shots_<时间戳> 这种本插件建的目录
        if ! is_ours_shot "$d"; then
            continue
        fi

        local age
        age=$(dir_age_seconds "$d")
        if [ "$age" -lt "$threshold_sec" ]; then
            continue
        fi

        local kb
        kb=$(dir_kb "$d")
        if [ "$RUN" -eq 1 ]; then
            rm -rf "$d"
            echo "  已删截图: $(basename "$d")  ($(( kb / 1024 )) MB)"
        else
            echo "  可删截图: $(basename "$d")  ($(( kb / 1024 )) MB)"
        fi
        FREED_KB=$(( FREED_KB + kb ))
        DELETED=$(( DELETED + 1 ))
    done
}

# ---------------------------------------------------------------- 扫缓存

scan_cache() {
    [ -d "$CACHE_DIR" ] || return 0

    local threshold_sec=$(( CACHE_DAYS * 86400 ))

    for f in "$CACHE_DIR"/*; do
        [ -f "$f" ] || continue
        # 只删本插件下载/生成的文件（BV*.mp4 / dy_*.mp4 / expand.js）
        if ! is_ours_cache "$f"; then
            continue
        fi

        local age
        age=$(dir_age_seconds "$f")
        if [ "$age" -lt "$threshold_sec" ]; then
            continue
        fi

        local kb
        kb=$(dir_kb "$f")
        if [ "$RUN" -eq 1 ]; then
            rm -f "$f"
            echo "  已删缓存: $(basename "$f")  ($(( kb / 1024 )) MB)"
        else
            echo "  可删缓存: $(basename "$f")  ($(( kb / 1024 )) MB)"
        fi
        FREED_KB=$(( FREED_KB + kb ))
        DELETED=$(( DELETED + 1 ))
    done
}

# ---------------------------------------------------------------- 执行

echo "=== 产物清理（保留 ${KEEP_DAYS} 天）==="
scan_out

echo "=== 截图临时目录 ==="
scan_shots

echo "=== 下载缓存（保留 ${CACHE_DAYS} 天）==="
scan_cache

echo ""

# 空目录顺手删掉（不占空间，但看着乱）
if [ "$RUN" -eq 1 ]; then
    find "$OUT_DIR" -maxdepth 1 -type d -empty -delete 2>/dev/null || true
    find "$SHOTS_DIR" -maxdepth 1 -type d -empty -delete 2>/dev/null || true
fi

# 全清（--days 0）时把空壳目录一起收掉，但只在确认是自己的目录时动手
if [ "$RUN" -eq 1 ] && [ "$KEEP_DAYS" -eq 0 ]; then
    if [ -d "$OUT_DIR" ] && [ -z "$(find "$OUT_DIR" -maxdepth 1 -mindepth 1 2>/dev/null | head -1)" ]; then
        rmdir "$OUT_DIR" 2>/dev/null || true
    fi
    if [ -d "$SHOTS_DIR" ] && [ -z "$(find "$SHOTS_DIR" -maxdepth 1 -mindepth 1 2>/dev/null | head -1)" ]; then
        rmdir "$SHOTS_DIR" 2>/dev/null || true
    fi
fi

FREED_MB=$(awk -v k="$FREED_KB" 'BEGIN{printf "%.1f", k/1024}')

if [ "$JSON_OUT" -eq 1 ]; then
    cat <<EOF
{
  "ok": true,
  "dry_run": $( [ "$RUN" -eq 1 ] && echo "false" || echo "true" ),
  "deleted": $DELETED,
  "skipped": $SKIPPED,
  "freed_mb": $FREED_MB
}
EOF
else
    if [ "$RUN" -eq 1 ]; then
        echo "已清理 ${DELETED} 项，释放 ${FREED_MB} MB"
    else
        echo "可清理 ${DELETED} 项，共 ${FREED_MB} MB"
        echo ""
        echo "（这是 dry-run，加 --run 才真删）"
    fi
    if [ "$SKIPPED" -gt 0 ]; then
        echo "跳过 ${SKIPPED} 项（正在使用中）"
    fi
fi