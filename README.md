# video-probe

![License](https://img.shields.io/badge/license-MIT-blue)
![Platform](https://img.shields.io/badge/platform-Android%20%7C%20Operit2-green)
![Shell](https://img.shields.io/badge/shell-bash-lightgrey)

把视频和屏幕拆成模型能看懂的画面。

给一个视频链接或本地文件，输出网格总览、字幕条、带时间码单帧、原分辨率帧——都是能直接喂给多模态模型的图片。

也能连续截屏、只保留变化大的帧，拼成一张图——让 AI 看到"刚才发生了什么"。

支持本地文件、B站、抖音、屏幕。

---

## 它解决什么问题

多模态模型能看图，但看不了视频。想让它"看"一段 3 分钟的视频，要么手动截几十张图，要么把视频转成文字（丢掉画面信息）。

这个工具做的是中间那步：**自动挑出值得看的帧，拼成几张图**。模型拿到的不是 180 秒的视频，是 9~16 张覆盖全片关键画面的拼图。

屏幕模式同理：不是录屏，是**只留变化的那几帧**。静止的画面只留 1 张，操作过程中会留更多。

---

## 两种模式

### 视频模式

```
输入：视频路径 / B站链接 / 抖音口令
  ↓
ffmpeg 抽帧（等间隔骨架 + 吸附画面变化点）
  ↓
dHash 去重（去掉重复画面，用省下的位置补抽别的时刻）
  ↓
输出四类图片
```

**四种产物：**

| 文件 | 用途 | 什么时候读 |
|---|---|---|
| `sheet.jpg` | 网格总览，看整体叙事线 | **先读这个**，建立整体印象 |
| `subs.jpg` | 字幕条，裁底部放大 | 画面里的字看不清时 |
| `frames/` | 原分辨率单帧 | 需要细节时 |
| `stamps/` | 带 `mm:ss` 时间码的单帧 | 想定位到具体时间点时 |

四类产物是互补的，不是重复：`sheet` 给你全局，`subs` 解决字小，`frames` 解决细节，`stamps` 解决定位。

### 屏幕模式

```
连续截屏
  ↓
每张和前一帧比差异（64×36 灰度，算 YAVG）
  ↓
超过阈值才留
  ↓
拼成一张图
```

静止的屏幕只留 1～2 帧，操作中会留更多。

> 思路来自 [dsh-see-now](https://github.com/SAOS-3624/dsh-see-now)：先判断这一帧值不值得看，再决定传不传。
> 桌面端能做到 12fps，Android 的 `screencap` 约 600ms/张，所以这里靠"拉长观察窗口"而不是"提高帧率"来覆盖时间。

---

## 环境要求

**Android + Operit2**（这个工具跑在 Operit 的 ToolPkg 运行时里）

**proot Alpine 环境需要 ffmpeg：**

```bash
apk add ffmpeg
```

**字体（时间码标注用，可选）：**

```bash
# 方式一：从系统复制（推荐，支持中文）
# 字体名各机型不同，先用 ls /system/fonts/ 找带 Fallback 或 CJK 的那个
mkdir -p /usr/share/fonts/local
cp /system/fonts/DroidSansFallback.ttf /usr/share/fonts/local/cjk.ttf

# 方式二：装 DejaVu（apk 可能卡住，见下方「已知问题」）
apk add font-dejavu
```

> `apk add font-dejavu` 有时会下载完不解压、进程挂住占锁。遇到这种情况杀掉 apk 进程、删掉 `/lib/apk/db/lock`，改用方式一。
>
> 没有字体也不影响主流程，只是 `stamps/` 那组图不带时间码文字。

---

## 安装

### 1. 脚本：不用手动放

三个脚本（`vprobe.sh` / `screencap.sh` / `cleanup.sh`）和 `bili_helper.js` 已经内嵌在插件里。
**首次调用 probe 时自动释放**到 `/root/.video_core/`（proot 私有目录），装完就能用。

为什么放这里：

`/root` 在 proot 内，物理位置落在 Operit 的 App 私有空间里，
**其他应用没有写权限**，所以不会被塞同名脚本。

共享存储（`/sdcard/...`）**不再作为执行源**。早期版本会优先跑
`/sdcard/Download/video_core/` 里的脚本，那是个真实的安全隐患：
任何应用都能往那儿写文件，插件却会直接 `bash` 它。

释放逻辑：

- 目录里没有脚本 → 写进去
- 版本号（`.vprobe_version`）和插件一致 → 跳过
- 版本不一致 → 重写

**每次执行前校验 sha256**：三个脚本 + `bili_helper.js` 的哈希在构建时写死在代码里，
每次调用都重新校验（不缓存解析结果），对不上就拒绝运行。目录被人换过文件时能立刻发现。

脚本只能从 `/root/.video_core/` 执行：不接受 `VPROBE_DIR` 之类的目录覆盖，
共享存储里的同名文件也不会被执行。

### 2. 构建并安装

```bash
python3 build.py
```

构建做两件事：

1. 把 `toolpkg/` 下的脚本（三个 `.sh` + `bili_helper.js`）内嵌进 `src/video_probe.src.js`，生成 `src/video_probe.js`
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

### 基本调用

```js
// B站 BV 号
probe(source="BV1xx411c7mD")

// B站短链（自动展开）
probe(source="https://b23.tv/xxxxx")

// B站完整链接
probe(source="https://www.bilibili.com/video/BV1xx411c7mD")

// 抖音分享口令（整段粘进来，不用手动提取链接）
probe(source="5.89 复制打开抖音... https://v.douyin.com/xxx/")

// 本地文件
probe(source="/sdcard/DCIM/Camera/xxx.mp4")

// 屏幕模式
probe(source="screen", duration=20)
```

### 参数完整说明

#### 通用参数

| 参数 | 类型 | 默认 | 范围 | 说明 |
|---|---|---|---|---|
| `source` | string | 必填 | - | 视频来源，或特殊值 `screen` / `cleanup` |
| `grid` | string | `3x3` | `1x1` ~ `8x8` | 网格，最大 64 格 |
| `tile` | number | `720` | 240–1280 | 单格宽度像素 |
| `from` | string | 无 | - | 起始时间，`90` / `1:30` / `1:02:03` |
| `to` | string | 无 | - | 结束时间，格式同上 |
| `no_subs` | boolean | `false` | - | 设为 true 不生成字幕条 |

#### 屏幕模式参数

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `duration` | number | `20` | **总观察时长**（秒），不是帧数 |
| `interval` | number | `1.2` | **两次截屏之间的间隔**（秒），不是采样周期 |
| `threshold` | number | `12` | 变化分阈值（0–255），越大越不敏感 |

#### 清理参数

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `cleanup` | number | 无 | 传天数，清理 N 天前的产物；传 `0` 清空全部 |

### ⚠️ 屏幕模式的真实速度

这是最容易误解的地方，单独说清楚：

**`interval` 是间隔，不是周期。**

每张截屏的实际耗时：

```
截屏 (~600ms) + 复制到目录 + 校验 + sleep(interval) ≈ 2 秒/张
```

所以：

| 参数 | 理论张数 | 实际张数（实测） |
|---|---|---|
| `duration=20, interval=1.2` | 16 | 约 10 张 |
| `duration=8, interval=1.2` | 6 | 3 张 |
| `duration=60, interval=1.5` | 40 | 约 20 张 |

真实采样率约 **0.5 fps**。

**为什么这么慢**：Android 的 `screencap` 单张约 600ms，这是系统硬限制，换任何实现都绕不开。

**所以设计上不追帧率，而是拉长观察窗口**，用「变化够大才留」控制最终数量。

### 屏幕模式场景推荐

| 场景 | 推荐参数 |
|---|---|
| 看某个操作流程 | `duration=20`（默认） |
| 看一段短视频播放 | `duration=60, interval=1.5` |
| 抓瞬间变化（弹窗、报错） | `duration=15, interval=0.4, threshold=8` |
| 长时间监控（>2分钟） | `duration=120, interval=2, threshold=20` |

> `interval` 调小能减少等待，但截屏本身还是 600ms，理论上限约 1.6 fps。
> 间隔太短还有个副作用：相邻帧差异变小，变化检测反而更难判断。

### 网格怎么选

| 视频长度 | 推荐 grid | 帧数 | 说明 |
|---|---|---|---|
| < 30 秒 | `2x2` | 4 | 短内容不需要太多格 |
| 30 秒 – 2 分钟 | `3x3` | 9 | 默认，够用 |
| 2 – 10 分钟 | `4x4` | 16 | 长内容需要更多覆盖 |
| > 10 分钟 | `4x4` + `from/to` | 16 | 建议先切片段，不要整片 |

**格数不是越多越好**：64 格（8x8）时单格只有 240px 宽，字基本看不清。

### 只看某一段

```js
// 只看 1:30 到 3:00
probe(source="BV1xxx", from="1:30", to="3:00")

// 只看前 90 秒
probe(source="BV1xxx", to="90")
```

适合长视频只关心某一段的情况，避免整片抽帧。

### 输出位置

```
/sdcard/Download/vprobe_out/<名字>_<网格>/
```

例如 `BV1xx411c7mD_3x3/sheet.jpg`。

---

## 单独用脚本

不想装插件也能直接用（B站解析需要同目录的 `bili_helper.js`）：

```bash
bash vprobe.sh BV1xx411c7mD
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
--no-stamps         不生成时间戳标注
--json              输出 JSON（给程序调用）
```

环境变量：

```bash
DEDUP=0             关掉去重
DUP_THRESHOLD=15    去重阈值（越大越激进，默认 10）
VPROBE_CACHE        下载缓存目录（默认 /tmp/vprobe_cache）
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

阈值用阶梯而不是固定值，是因为不同视频的变化密度差很多：慢节奏的访谈用 0.3 一个都检不出，快剪的 MV 用 0.08 会检出几百个。

### dHash 去重

```
1. 抽 2 倍候选帧（4x4 → 抽 32 帧）
2. 算 dHash（9x8 灰度 → 64 位指纹）
3. 贪心挑选：和已选帧汉明距离 ≤ 阈值就跳过
4. 多于 N 个就均匀抽稀，少于 N 个就全留
```

**为什么先抽 2 倍**：给去重留挑选余地。如果直接抽 N 个，去掉重复后就不够数了。

dHash 实现（纯 shell + awk，不依赖图像库）：

```bash
ffmpeg -i frame.jpg -vf "scale=9:8,format=gray" -f rawvideo - | od -An -tu1
# 72 字节 → 每行比较相邻像素 → 64 位指纹
```

### 网格自适应

帧数除不尽原网格时，挑一个能整除的列数（8 帧 → 4x2，比 3x3 好）。实在除不开（比如 7 帧）就把最后一帧重复填满，避免右下角留黑块。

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

**关于隐私（重要）**：这里用的是宿主浏览器当前的会话。
如果你在同一个浏览器里登录过抖音，请求会带上你的登录状态。
插件本身不读取、不存储、不上传任何账号信息，但它确实借用了浏览器已有的 Cookie。
只想看本地视频或 B 站的话，完全不会走到这条路径。

短链跳转要等 3 秒左右；读不到 URL 时从 DOM 里搜 `/video/(\d{15,})` 兜底。

### 屏幕

截屏走宿主的 `capture_screenshot` 工具（proot 里跑不了 Android 的 `screencap`，动态链接器不兼容）。

> `copy_file` 只认 VFS 路径，`/virtual/android/sdcard/...` 对应 proot 的 `/sdcard/...`。插件里要同时维护两套路径。

---

## 安全设计

### 一、链接来源校验（v0.3.0 重点修复）

**问题**：早期版本判断「文本里出现过 douyin.com」就算抖音。攻击者构造
`https://attacker.com/douyin.com` 就能骗过判定，插件会把浏览器导航过去，
然后在页面内请求 `/aweme/v1/web/aweme/detail/`（相对路径，打到攻击者的服务器），
攻击者返回一份伪造 JSON 就能完全控制下载地址，最后拼进 `wget` 命令执行。

**修复**：现在用 `URL` 解析取 hostname，只做精确/子域名匹配，不做字符串包含。

```js
function hostAllowed(host, list) {
    // 只允许「等于」或「以 .域名 结尾」
    // 拒绝 notdouyin.com、douyin.com.evil.net
}
```

抖音链路现在有六道关卡：

| 关卡 | 挡住什么 |
|---|---|
| ① URL 解析 + https 校验 | `http://` 明文、畸形链接 |
| ② host 白名单 | `attacker.com/douyin.com` 这类伪造 |
| ③ **跳转后二次校验** `location.href` | 短链 302 到第三方站点 |
| ④ 详情接口用绝对 URL `https://www.douyin.com/...` | 请求打到当前站点（原本的致命点） |
| ⑤ 播放地址域名白名单 | 接口返回任意 URL |
| ⑥ `shellQuote(url)` + 本地生成文件名 | 命令注入 |

第 ③④⑤ 条是这次新加的。其中第 ④ 条最关键 —— 它才是原来那个
「第三方站点可以控制终端执行的命令」的真正入口。

### 二、脚本执行位置（v0.3.0 重点修复）

**问题**：早期版本把 `/sdcard/Download/video_core/` 排在自动释放之前，
只 `test -f` 检查文件存在就直接 `bash` 它。任何应用往共享存储写个同名脚本，
插件就会执行。

**修复**：

- 脚本释放到 `/root/.video_core/`（App 私有空间，其他应用无写权限）
- 共享存储不再作为候选路径
- **每次执行前校验 sha256**，构建时写死在代码里，对不上直接拒绝
- 不再有目录覆盖入口（`VPROBE_DIR` 已移除）

**v0.3.1 复审再修**：

- 每次调用都重新做 sha256 校验（不再缓存「已校验」结果），覆盖全部 4 个文件
- 调用脚本一律用全路径（`bash '/root/.video_core/xxx.sh'`）
- B 站请求改成固定程序 `bili_helper.js`，`bvid` / `cid` / 播放地址只走 argv；`vprobe.sh` 里已无 `node -e` 内联代码
- `cleanup.sh` 不再 `find -empty -delete` 删空目录
- 屏幕模式用 `try/finally` 保证本轮临时截图一定被删
- `to_seconds` 按十进制解析，修 `1:08` / `1:09` 在 Bash 算术里报错
- 用自写 `urlParts()` 替代 `new URL()`（插件运行时没有 URL，0.3.0 里所有链接输入都会误报「认不出这个来源」）
- 所有 `ffmpeg` 加 `-nostdin`：之前在 `while read` 里跑 ffmpeg 会抢 stdin，把后续时间戳/文件名吃掉几个字符（时间会变成 `.600`、`250` 这种，JSON 也会坏）

### 三、命令注入防护

所有用户输入进 shell 前都过一遍校验：

| 函数 | 作用 |
|---|---|
| `shellQuote()` | 单引号包裹，内部 `'` 转义为 `'\''` |
| `safeNumber()` | `isFinite` 校验，非法值返回 fallback |
| `safeGrid()` | 只允许 `/^[1-8]x[1-8]$/` |
| `safeTime()` | 只允许 `/^[0-9]+(:[0-9]{1,2}){0,2}$/` |

本地路径额外拒绝 shell 元字符：

```js
if (/[`$;|&<>(){}\[\]!*?~#\n\r]/.test(text)) {
    return { kind: "unsafe_path", raw: text };
}
```

### 四、脚本层防护

- `vprobe.sh` / `screencap.sh`：`--out` 必须在 `/sdcard` 或 `/root/.video_core` 下，拒绝 `..`
- `screencap.sh`：`--grid` 各维 1-8 且总数 ≤64；`--threshold` / `--tile` 必须是非负整数
- `cleanup.sh`：`--days` / `--cache-days` 必须是非负整数
- `cleanup.sh`：**只删本插件生成的文件**（靠 `sheet.jpg` 结构判定产物目录，靠文件名模式判定缓存）

### 五、清理归属判定（v0.3.0 修复）

**问题**：早期 `cleanup.sh` 对 `$CACHE_DIR/*` 下所有普通文件按 mtime 删，
不判断归属。用户把 `VPROBE_CACHE` 指到自己目录时，那里所有文件都会被当成缓存删掉。
`--cache-days 0` 时尤其危险。

**修复**：只认三种文件名 —— `BV*.mp4` / `dy_*.mp4` / `expand.js`。
产物目录只认带 `sheet.jpg` 的（那是本插件独有的结构）。
其他一律不碰。

### 实测

| 攻击向量 | 结果 |
|---|---|
| `source="https://attacker.com/douyin.com"` | host 白名单拒绝 |
| 短链跳转到第三方站点 | 二次校验中止 |
| 接口返回 `urls: ["https://evil.com/x.mp4"]` | CDN 白名单拒绝 |
| `source="/tmp/x.mp4"; rm -rf /tmp/canary; echo "` | 拦截，canary 存活 |
| `grid="3x3; rm -rf /tmp/canary"` | safeGrid 拦下 |
| `--out /tmp/evil` | 脚本拒绝 |
| `--out /sdcard/../etc` | 脚本拒绝 |
| `--threshold "12; id"` | 脚本拒绝 |
| `cleanup --days -1` | 脚本拒绝 |
| 自定义 cache 目录含无关文件 | 无关文件全部保留 |
| 篡改 `/root/.video_core/vprobe.sh` | sha256 校验拒绝执行 |

自动化测试：`test_security.js`（43 项）+ `test_douyin.js`（9 项），全部通过。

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
| `cleanup=0` 被当成 falsy | 想清空却清了 3 天 | 用 `isNaN` 判断，不用 `\|\|` |
| 文件名带 BV 号被误判 | 本地 `/tmp/BV1xx.mp4` 被当成 B 站视频重下 | 本地路径判断前置到 BV 正则之前 |
| `write_file` 不认 `/sdcard` | 脚本释放报错 | 传 VFS 路径 `/virtual/android/sdcard/...` |
| 屏幕模式以为 1.2 秒一张 | 实际约 2 秒一张 | `interval` 是间隔不是周期，见上方说明 |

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

| 场景 | 参数 | 采帧 | 留帧 |
|---|---|---|---|
| 静止锁屏 | `duration=6` | 4 | 2 |
| 常规操作 | `duration=8` | 3 | 3 |

Android 的 `screencap` 约 600ms/张，实际采样率约 0.5 fps。

### 清理

清空全部产物和缓存：释放 **89.8 MB**（15 项）。

---

## 文件结构

```
.
├── README.md
├── LICENSE
├── build.py               构建脚本（内嵌脚本 + 打包）
├── verify_embed.py        验证脚本释放与 sha256
├── test_security.js       安全单测（43 项）
├── test_douyin.js         抖音链路单测（9 项）
├── test_real_cdn.js       CDN 白名单回归（9 项）
├── src/
│   ├── manifest.json      插件清单
│   ├── main.js            插件入口
│   ├── resources/         图标等资源
│   └── video_probe.src.js 插件逻辑（唯一源文件，改这个）
└── toolpkg/
    ├── vprobe.sh          视频抽帧核心
    ├── screencap.sh       屏幕筛选拼图
    ├── cleanup.sh         产物与缓存清理
    └── bili_helper.js     B站请求助手（固定 Node 程序，argv 传参）
```

`src/video_probe.js`（内嵌脚本的成品）由 `build.py` 生成，不入库。

### 跑测试

```bash
node test_security.js     # 43 项：host 白名单、shellQuote、参数校验
node test_douyin.js       # 9 项：抖音六道关（mock）
node test_real_cdn.js     # 9 项：真实 CDN host 放行 + 恶意变体拦截
python3 verify_embed.py   # 释放脚本后逐字节校验 sha256
```

---

## 致谢

抽帧思路参考了这几个项目的公开文档：

- [dsh-media-caption](https://github.com/CleranceWang/dsh-media-caption) — 「只交素材，不做判断」的设计哲学、队列幂等
- [dsh-bilibili](https://github.com/CZX2244/dsh-bilibili) — 两段式工作流、清晰帧优选
- [dsh-bili-whale](https://github.com/Alterssss/dsh-bili-whale) — 参数化网格、SUBS 字幕条、分段直取
- [dsh-see-now](https://github.com/SAOS-3624/dsh-see-now) — 屏幕模式的核心判断：先判断值不值得看，再决定传不传

---

## License

MIT
