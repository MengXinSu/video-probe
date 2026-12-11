# video-probe

![License](https://img.shields.io/badge/license-MIT-blue)
![Platform](https://img.shields.io/badge/platform-Android%20%7C%20Operit2-green)
![Shell](https://img.shields.io/badge/shell-bash-lightgrey)

把视频和屏幕拆成模型能看懂的画面。

给一个视频链接或本地文件，输出网格总览、字幕条、带时间码单帧、原分辨率帧——都是能直接喂给多模态模型的图片。

也能连续截屏、只保留变化大的帧，拼成一张图——让 AI 看到"刚才发生了什么"。

支持本地文件、B站、抖音、屏幕。

---

## 它做什么

### 视频模式

```
输入：一个视频
  ↓
ffmpeg 抽帧（等间隔骨架 + 吸附画面变化点）
  ↓
dHash 去重（去掉重复画面，用省下的位置补抽别的时刻）
  ↓
输出四类图片
```

**四种产物：**

| 文件 | 用途 |
|---|---|
| `sheet.jpg` | 网格总览，看整体叙事线 |
| `subs.jpg` | 字幕条，裁底部放大，字小的时候读字用 |
| `frames/` | 原分辨率单帧，要细节时调 |
| `stamps/` | 带 `mm:ss` 时间码的单帧，方便定位 |

### 屏幕模式

```
连续截屏（约 600ms/张）
  ↓
每张和前一帧比差异（64×36 灰度）
  ↓
超过阈值才留
  ↓
拼成一张图
```

静止的屏幕只留 1～2 帧，操作中会留更多。

> 思路来自 [dsh-see-now](https://github.com/SAOS-3624/dsh-see-now)：先判断这一帧值不值得看，再决定传不传。
> 桌面端能做到 12fps，Android 的 `screencap` 约 600ms/张（0.8fps），所以这里靠"拉长观察窗口"而不是"提高帧率"来覆盖时间。

---

## 环境要求

**Android + Operit2**（这个工具跑在 Operit 的 ToolPkg 运行时里）

**proot Alpine 环境需要 ffmpeg：**

```bash
apk add ffmpeg
```

**字体（时间码标注用）：**

```bash
# 方式一：从系统复制（推荐，支持中文）
# 字体名各机型不同，先用 ls /system/fonts/ 找带 Fallback 或 CJK 的那个
mkdir -p /usr/share/fonts/local
cp /system/fonts/DroidSansFallback.ttf /usr/share/fonts/local/cjk.ttf

# 方式二：装 DejaVu（apk 可能卡住，见下方「已知问题」）
apk add font-dejavu
```

> `apk add font-dejavu` 有时会下载完不解压、进程挂住占锁。遇到这种情况杀掉 apk 进程、删掉 `/lib/apk/db/lock`，改用方式一。

---

## 安装

### 1. 脚本：不用手动放

三个脚本（`vprobe.sh` / `screencap.sh` / `cleanup.sh`）已经内嵌在插件里。
**首次调用 probe 时自动释放**到 `/sdcard/Download/video_core/`，装完就能用。

释放逻辑：

- 目录里没有脚本 → 写进去
- 版本号（`.vprobe_version`）和插件一致 → 跳过，不覆盖你的改动
- 版本不一致 → 重写

想用自己改过的版本，把脚本放到下面任一位置，会优先于自动释放的目录：

```
/sdcard/Download/video_core/
/sdcard/video_core/
```

或设环境变量指向任意目录：

```bash
export VPROBE_DIR=/your/path/to/video_core
```

### 2. 构建并安装

```bash
python3 build.py
```

构建做两件事：

1. 把 `toolpkg/*.sh` 内嵌进 `src/video_probe.src.js`，生成 `src/video_probe.js`
2. 打包成 `video_probe.toolpkg`

**改脚本请改 `toolpkg/*.sh`，改逻辑请改 `src/video_probe.src.js`。**
`src/video_probe.js` 是构建产物，手改会在下次构建时被覆盖。

然后在 Operit 里导入：

```
package import /sdcard/Download/video_probe.toolpkg
package enable com.videoprobe.video_probe
package enable video_probe
```

> 容器和子包默认都是 disabled，要分别 enable 两次。

---

## 用法

```js
// B站 BV 号
probe(source="BV1PHCTzWEmJ")

// B站短链（自动展开）
probe(source="https://b23.tv/xxxxx")

// 抖音分享口令（整段粘进来）
probe(source="5.89 复制打开抖音... https://v.douyin.com/xxx/")

// 本地文件
probe(source="/sdcard/DCIM/Camera/xxx.mp4")

// 想看得更细
probe(source="BV1xxx", grid="4x4")

// 只看中间一段
probe(source="BV1xxx", from="1:30", to="3:00")
```

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `source` | 必填 | 视频来源 |
| `grid` | `3x3` | 网格，最大 `8x8` = 64 格 |
| `tile` | `720` | 单格宽度像素，240–1280 |
| `from` | 无 | 起始时间，`90` / `1:30` / `1:02:03` |
| `to` | 无 | 结束时间 |
| `no_subs` | `false` | 不生成字幕条 |
| `duration` | `20` | 屏幕模式：观察时长（秒） |
| `interval` | `1.2` | 屏幕模式：截屏间隔（秒） |
| `threshold` | `12` | 屏幕模式：变化分阈值（0-255），越大越不敏感 |
| `cleanup` | 无 | 清理旧产物。传天数，0 = 清空全部 |

### 屏幕模式用法

```js
// 观察屏幕 20 秒
probe(source="screen", duration=20)

// 观察 30 秒，1.5 秒截一张，输出 4x4 网格
probe(source="screen", duration=30, interval=1.5, grid="4x4")

// 只关心大变化（阈值调高）
probe(source="screen", duration=60, threshold=25)
```

### 输出位置

```
/sdcard/Download/vprobe_out/<名字>_<网格>/
```

---

## 单独用脚本

不想装插件也能直接用：

```bash
bash vprobe.sh BV1PHCTzWEmJ
bash vprobe.sh "https://v.douyin.com/xxx/"
bash vprobe.sh /sdcard/DCIM/Camera/xxx.mp4

# 更多选项
bash vprobe.sh --help
```

常用选项：

```bash
--grid 4x4          网格
--tile 1080         单格宽度
--from 1:30         起始
--to 3:00           结束
--uniform           纯等间隔，不做变化点吸附
--no-subs           不生成字幕条
--no-frames         不保留原分辨率帧
--json              输出 JSON（给程序调用）
```

环境变量：

```bash
DEDUP=0             关掉去重
DUP_THRESHOLD=15    去重阈值（越大越激进，默认 10）
```

---

## 清理

产物和缓存会累积，需要主动清理。**不会自动跑**——没有定时器，没有后台进程。

```js
// 清 3 天前的（默认）
probe(source="cleanup")

// 清空全部
probe(source="cleanup", cleanup=0)

// 清 7 天前的
probe(source="cleanup", cleanup=7)
```

清理对象：

| 目录 | 说明 |
|---|---|
| `vprobe_out/` | 抽帧产物 |
| `vprobe_shots/` | 截图临时目录 |
| `/tmp/vprobe_cache/` | 下载的视频（比产物早 2 天清） |

**保护措施：**

- 脚本默认 dry-run，要 `--run` 才真删
- 正在使用的目录会跳过（检查 `.tmp` 里有没有活跃文件）
- 不常驻、不定时器、不自动跑

单独用脚本：

```bash
bash cleanup.sh                 # 只看不删
bash cleanup.sh --run           # 真删
bash cleanup.sh --run --days 7  # 删 7 天前的
bash cleanup.sh --all --run     # 清空全部
```

---

## 选帧算法

### 骨架 + 吸附

```
阈值阶梯 0.3 → 0.15 → 0.08（检出够 N 个就停）
  ↓
等间隔骨架（保证时间覆盖）
  ↓
每帧吸附到 ±半格内最近的变化点
  ↓
吸不到就保持等间隔
```

**为什么这么设计：**

- 只按变化点挑 → 转场全挤在开头，中段几十秒一帧没有，叙事线断
- 只按等间隔 → 漏掉「只闪一两秒的关键画面」
- 两者结合：等间隔保覆盖，吸附抓重点

### dHash 去重

```
1. 抽 2 倍候选帧（4x4 → 抽 32 帧）
2. 算 dHash（9x8 灰度 → 64 位指纹）
3. 贪心挑选：和已选帧汉明距离 ≤ 阈值就跳过
4. 多于 N 个就均匀抽稀，少于 N 个就全留
```

dHash 实现（纯 shell + awk，不依赖图像库）：

```bash
ffmpeg -i frame.jpg -vf "scale=9:8,format=gray" -f rawvideo - | od -An -tu1
# 72 字节 → 每行比较相邻像素 → 64 位指纹
```

---

## 平台接入

### B站

```
API view 拿 cid → playurl 拿直链 → wget 下载 → 抽帧
```

- 不需要登录
- 画质参数：`qn=80&fnval=1&platform=pc&high_quality=1`（拿 720P）
- **ffmpeg 直接读直链会 403，必须用 wget 下**
- 短链（`b23.tv` / `bili2233.cn`）会 302 跳到带 BV 的地址，自动展开

### 抖音

```
browser:goto 分享页 → 页面内读 URL 拿 ID
→ 页面内 fetch /aweme/v1/web/aweme/detail/ → play_addr → wget
```

抖音有 Argus 风控，普通 HTTP 请求会返回：

```
Blocked by ArgusSecurityPlugin Uifid Not Found
```

必须让真实浏览器先打开分享页，再在页面内发起 fetch——这样才能带上 Cookie 和设备指纹。

短链跳转要等 3 秒左右；读不到 URL 时从 DOM 里搜 `/video/(\d{15,})` 兜底。

### 屏幕

截屏走宿主的 `capture_screenshot` 工具（proot 里跑不了 Android 的 `screencap`，动态链接器不兼容）。

> `copy_file` 只认 VFS 路径，`/virtual/android/sdcard/...` 对应 proot 的 `/sdcard/...`。插件里要同时维护两套路径。

---

## 已知问题

| 问题 | 现象 | 处理 |
|---|---|---|
| 缺 `format=yuvj420p` | `Non full-range YUV is non-standard` | 脚本里已经加上 |
| drawtext 冒号 | `No option name near '01:...'` | 需要两个反斜杠 `00\\:01` |
| `apk add font-dejavu` 卡住 | 下载完不解压，占锁 | 杀掉 apk 进程、删 `/lib/apk/db/lock`，改用系统字体 |
| wget 截断 | 视频后半段抽帧全失败 | 用 `Content-Length` 校验，不够就重下（最多 3 次） |
| 重复画面占位 | 网格里多格是同一张幻灯片 | 已用 dHash 去重，阈值可调 |
| `copy_file` 报 Permission denied | 目标路径不是 VFS 格式 | 用 `/virtual/android/sdcard/...`，不能用 `/tmp` |
| 同名包导入不覆盖 | 报「已存在」但 enable 又说找不到 | 要同时改 `toolpkg_id`、子包 `id`、入口文件名 |
| `cleanup=0` 被当成 falsy | 想清空却清了 3 天 | 用 `isNaN` 判断，不用 `||` |
| 文件名带 BV 号被误判 | 本地 `/tmp/BV1xx.mp4` 被当成 B 站视频重下 | 本地路径判断前置到 BV 正则之前 |
| `write_file` 不认 `/sdcard` | 脚本释放报错 | 传 VFS 路径 `/virtual/android/sdcard/...` |

---

## 实测数据

### 视频模式

| 视频 | 时长 | 网格 | 变化点 | 吸附 | 帧数 |
|---|---|---|---|---|---|
| B站 MV | 212s | 3x3 | 62 | 8/9 | 9 |
| B站 技术讲解 | 120s | 4x4 | 7 | 7/16 | 16 |
| 抖音 动漫剪辑 | 205s | 4x4 | 121 | 15/16 | 16 |
| 抖音 短片 | 43s | 4x4 | 16 | 10/16 | 16 |

**4×4 网格 + 720px 单格，字幕已经能直接读清**，`subs.jpg` 是字更小时的备选。

### 屏幕模式

| 场景 | 采帧 | 留帧 |
|---|---|---|
| 静止锁屏（6s） | 4 | 2 |

Android 的 `screencap` 约 600ms/张，所以采样率上限约 0.8fps。

### 清理

清空全部产物和缓存：释放 **89.8 MB**（15 项）。

---

## 文件结构

```
.
├── README.md
├── LICENSE
├── build.py               构建脚本（内嵌脚本 + 打包）
├── src/
│   ├── manifest.json      插件清单
│   ├── main.js            插件入口
│   └── video_probe.src.js 插件逻辑（唯一源文件，改这个）
└── toolpkg/
    ├── vprobe.sh          视频抽帧核心
    ├── screencap.sh       屏幕筛选拼图
    └── cleanup.sh         产物与缓存清理
```

`src/video_probe.js`（内嵌脚本的成品）由 `build.py` 生成，不入库。

---

## 致谢

抽帧思路参考了这几个项目的公开文档：

- [dsh-media-caption](https://github.com/CleranceWang/dsh-media-caption) — 「只交素材，不做判断」的设计哲学、队列幂等
- [dsh-bilibili](https://github.com/CZX2244/dsh-bilibili) — 两段式工作流、清晰帧优选
- [dsh-bili-whale](https://github.com/Alterssss/dsh-bili-whale) — 参数化网格、SUBS 字幕条、分段直取
- [dsh-see-now](https://github.com/SAOS-3624/dsh-see-now) — 屏幕模式的核心思路：先判断值不值得看，再决定传不传

---

## License

MIT
