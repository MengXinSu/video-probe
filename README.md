# video-probe

![License](https://img.shields.io/badge/license-MIT-blue)
![Platform](https://img.shields.io/badge/platform-Android%20%7C%20Operit2-green)
![Shell](https://img.shields.io/badge/shell-bash-lightgrey)

把视频拆成模型能看懂的画面。

给一个视频链接或本地文件，输出网格总览、字幕条、带时间码单帧、原分辨率帧——都是能直接喂给多模态模型的图片。

支持本地文件、B站、抖音。

---

## 它做什么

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
mkdir -p /usr/share/fonts/local
cp /system/fonts/DroidSansFallbackBBK.ttf /usr/share/fonts/local/cjk.ttf

# 方式二：装 DejaVu（apk 可能卡住，见下方「已知问题」）
apk add font-dejavu
```

> `apk add font-dejavu` 有时会下载完不解压、进程挂住占锁。遇到这种情况杀掉 apk 进程、删掉 `/lib/apk/db/lock`，改用方式一。

---

## 安装

### 1. 放脚本

把 `toolpkg/vprobe.sh` 放到下面任一位置：

```
/sdcard/Download/video_core/
/sdcard/video_core/
```

或者放在任意目录，设置环境变量：

```bash
export VPROBE_DIR=/your/path/to/video_core
```

### 2. 装插件

把 `src/` 打成 toolpkg：

```bash
cd src
mkdir -p dist packages
cp main.js dist/main.js
cp video_probe.js packages/video_probe.js

python3 -c "
import zipfile
z = zipfile.ZipFile('video_probe.toolpkg', 'w', zipfile.ZIP_DEFLATED)
for f in ['manifest.json', 'dist/main.js', 'packages/video_probe.js']:
    z.write(f, f)
z.close()
"
```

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

---

## 已知问题

| 问题 | 现象 | 处理 |
|---|---|---|
| 缺 `format=yuvj420p` | `Non full-range YUV is non-standard` | 脚本里已经加上 |
| drawtext 冒号 | `No option name near '01:...'` | 需要两个反斜杠 `00\\:01` |
| `apk add font-dejavu` 卡住 | 下载完不解压，占锁 | 杀掉 apk 进程、删 `/lib/apk/db/lock`，改用系统字体 |
| wget 截断 | 视频后半段抽帧全失败 | 用 `Content-Length` 校验，不够就重下（最多 3 次） |
| 重复画面占位 | 网格里多格是同一张幻灯片 | 已用 dHash 去重，阈值可调 |

---

## 实测数据

| 视频 | 时长 | 网格 | 变化点 | 吸附 | 帧数 |
|---|---|---|---|---|---|
| B站 MV | 212s | 3x3 | 62 | 8/9 | 9 |
| B站 技术讲解 | 120s | 4x4 | 7 | 7/16 | 16 |
| 抖音 动漫剪辑 | 205s | 4x4 | 121 | 15/16 | 16 |
| 抖音 短片 | 43s | 4x4 | 16 | 10/16 | 16 |

**4×4 网格 + 720px 单格，字幕已经能直接读清**，`subs.jpg` 是字更小时的备选。

---

## 文件结构

```
.
├── README.md
├── LICENSE
├── src/
│   ├── manifest.json      插件清单
│   ├── main.js            插件入口
│   └── video_probe.js     插件逻辑
└── toolpkg/
    └── vprobe.sh          核心脚本
```

---

## 致谢

抽帧思路参考了这几个项目的公开文档：

- [dsh-media-caption](https://github.com/CleranceWang/dsh-media-caption) — 「只交素材，不做判断」的设计哲学、队列幂等
- [dsh-bilibili](https://github.com/CZX2244/dsh-bilibili) — 两段式工作流、清晰帧优选
- [dsh-bili-whale](https://github.com/Alterssss/dsh-bili-whale) — 参数化网格、SUBS 字幕条、分段直取

---

## License

MIT
