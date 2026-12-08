# 视频理解插件 video_probe

> 从「调研」一路干到「能用的插件」。
> 最后更新：2026-12-06

---

## 是什么

给一个视频，吐出能让模型看懂的画面。四个入口，四种产物。

```js
probe(source="BV1xx411c7mD")                    // B站 BV 号
probe(source="https://b23.tv/xxxxxxx")      // B站短链，自动展开
probe(source="5.89 复制打开抖音... https://v.douyin.com/xxx/")  // 抖音口令
probe(source="/sdcard/DCIM/Camera/xxx.mp4")      // 本地文件
```

---

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `source` | 必填 | 视频来源 |
| `grid` | `3x3` | 网格，最大 `8x8`=64 格 |
| `tile` | `720` | 单格宽度，240–1280 |
| `from` | 无 | 起始时间，`90` / `1:30` / `1:02:03` |
| `to` | 无 | 结束时间 |
| `no_subs` | `false` | 不生成字幕条 |

---

## 四种产物

```
/sdcard/Download/vprobe_out/<名字>_<网格>/
├── sheet.jpg      网格总览（看叙事线）
├── subs.jpg       字幕条（底部 17% 裁切放大，字小时读字用）
├── frames/        原分辨率单帧（要细节时调）
└── stamps/        带 mm:ss 时间码的单帧（定位用）
```

实测：**4×4 / 720px，字幕已经能直接读清**，subs 是备选。

---

## 三个平台怎么拿视频

### 本地文件
直接读。

### B站
```
API view 拿 cid → playurl 拿直链 → wget 下载 → 抽帧
```
- 不需要登录
- 参数：`qn=80&fnval=1&platform=pc&high_quality=1`（拿 720P）
- **ffmpeg 直接读直链会 403，必须用 wget 下**
- 缓存 `/tmp/vprobe_cache/<BV>.mp4`，同一视频只下一次
- 短链（b23.tv / bili2233.cn）会 302 跳到带 BV 的地址，自动展开

### 抖音
```
browser:goto 分享页 → browser:run_code 读 URL 拿 ID
→ 页面内 fetch /aweme/v1/web/aweme/detail/ → play_addr → wget
```
- **抖音有 Argus 风控**，Node 直接请求报 `Blocked by ArgusSecurityPlugin Uifid Not Found`
- 现成的 `douyin_download` 插件已坏（抖音改了页面，`_ROUTER_DATA` 没了）
- 必须真实浏览器打开页面、在页面内 fetch，才有 Cookie 和设备指纹
- 短链跳转要等 3 秒，读不到 URL 时从 DOM 搜 `/video/(\d{15,})` 兜底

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

**为什么这样：**
- 只按变化点挑 → 转场全挤在开头，中段几十秒一帧没有，叙事线断
- 只按等间隔 → 漏掉「只闪一两秒的关键画面」
- 两者结合：等间隔保覆盖，吸附抓重点

### 去重挑选

```
1. 抽 2 倍候选帧（4x4 → 抽 32 帧）
2. 算 dHash（9x8 灰度 → 64 位指纹）
3. 贪心挑选：和已选帧汉明距离 ≤10 就跳过
4. 多于 N 个就均匀抽稀，少于 N 个就全留
```

dHash 实现：
```bash
ffmpeg -i frame.jpg -vf "scale=9:8,format=gray" -f rawvideo - | od -An -tu1
# 72 字节 → 每行比较相邻像素 → 64 位指纹
```

可调：
```bash
DUP_THRESHOLD=15   # 阈值，越大越激进
DEDUP=0            # 关掉去重
```

**实测效果**（Basalt 0.7.0 那个 PPT 视频）：
- 改进前：16 格里 6 格是重复封面
- 改进后：3 格封面，多出 10 项技术参数

剩下的 3 格封面不是算法问题——它们是同一张幻灯片的不同讲解阶段（带不同标签和字幕），dHash 判断确实不同。

---

## 踩过的坑

| 坑 | 现象 | 解法 |
|---|---|---|
| 缺 `format=yuvj420p` | `Non full-range YUV is non-standard` | 抽帧和拼图都加 |
| drawtext 冒号 | `No option name near '01:...'` | **要两个反斜杠**：`00\\:01` |
| 最后一屏留黑块 | 右下黑格 | `rows = ceil(帧数/3)` 动态算 |
| wget 悄悄截断 | 视频只到 176 秒，后面抽帧全失败 | HEAD 拿 Content-Length 比对，不够重下 3 次 |
| apk 装字体卡死 | 下载完不解压，占锁 | 用系统字体 `/system/fonts/DroidSansFallbackBBK.ttf` |
| `Tools.System.hiddenExec` 不存在 | 报 not a function | 用 `toolCall("execute_hidden_terminal_command", ...)` |
| 插件里没有 `btoa` | `btoa is not defined` | 手写 base64 编码 |
| `DEDUP` 没声明 | `set -u` 报错，去重静默失效 | 参数区显式声明 |
| 时间戳对不上 | 帧重命名后顺序乱了 | 边选边记录真实时间到 `final_times.txt` |

---

## 环境依赖

**proot Alpine 3.23 aarch64：**
```bash
apk add ffmpeg          # 8.0.1，已装
# 字体：从 /system/fonts 复制，不用 apk
```

**插件 API：**
```js
toolCall("execute_hidden_terminal_command", { command, timeoutMs })  // 跑 shell
toolCall("browser:goto", { url })                                     // 开页面
toolCall("browser:run_code", { code })                                // 页面内执行
```

---

## 文件

```
/sdcard/Download/video_core/
├── vprobe.sh          核心脚本（696 行）
├── video_probe.js     插件源码（19 KB）
├── framestat.sh       帧统计工具（dHash 调试用）
├── dy_resolve.sh      抖音解析说明（实际在插件里）
├── manifest.json      插件清单
└── main.js            插件入口
```

插件包：`/sdcard/Download/video_probe.toolpkg`（7.6 KB）

---

## 还能做什么

- **B站字幕提取**：有官方 CC 字幕的话，直接拿文字比抽帧更准
- **抖音图文**：抖音有图文模式，不是视频
- **产物清理**：缓存视频和图片会占空间
- **上市场**：要处理 ffmpeg 依赖的用户引导
- **PPT 型视频优化**：降 scene 阈值到 0.03，或改用直方图差异检测页面切换
