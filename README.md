<!-- Owner: plugin/src/definition.js, plugin/src/world.js -->
# 微信 ClawBridge

把 **微信 ClawBot（iLink 通道）**接到 [Coopanion](https://github.com/AqualCross/coopanion) 的桌宠上：在微信里和 ta 聊天，ta 能"听"语音、能看图片、能发表情包、能收发文件。

**真看见图片**：下载 → 解密 → 降采样到 768 长边再送模型（图片 token 约省 65%），原图留在本地，随时能再取。

**会"听"语音**：直接用微信自带的转写结果，不额外跑一遍识别。

**像人一样说话**：一行一条，条间带节奏（默认 2 秒，按字数拉长、±30% 随机抖动），首条单独留 0.4 秒反应时间；「正在输入」从头亮到最后一条。

**发图有三种来源**：你上一轮发的图（上下文句柄）、它工作区里的图片（只放行工作区与表情素材目录，别处一律拒绝）、`sticker:名字` 表情包。

**引用能还原文**：微信只给消息 id、不给原文，插件在本机记一份（面板里可关），所以 ta 知道你回的是哪一句。

**附件等你把话说完**：只收到图片/文件时先压 15 秒，等你配的那句话一起投递，少唤醒一次模型；文字一到立刻放行。

**文件能读也能发回**：收到的文件/视频搬进桌宠自己的工作区，路径直接能打开，也能原路发回去。

**省 token**：事件瘦身 81%~96%，媒体凭证一律不进上下文。

## 截图

| 绑定 | 消息节奏 | 附件处理 |
|---|---|---|
| ![](plugin/screenshots/01.jpg) | ![](plugin/screenshots/02.jpg) | ![](plugin/screenshots/03.jpg) |
| **微信表情** | **自动表情包** | **在微信里** |
| ![](plugin/screenshots/04.jpg) | ![](plugin/screenshots/05.jpg) | ![](plugin/screenshots/06.jpg) |

## 安装

### 离线包（推荐，双击即可）

下载页 👉 [**Releases**](https://github.com/alomoi/cortico-world-wechat-clawbridge/releases/latest)，
把这三个文件下到同一个文件夹：

- `cortico-world-wechat-clawbridge-<版本>-offline.tgz`（例如 `…-1.9.3-offline.tgz`）
- `install.bat`
- `install.ps1`

然后：

1. 完全退出 Coopanion（含托盘图标）
2. 双击 `install.bat`
3. 启动 Coopanion → 打开该 World 的「微信绑定」面板 → 手机微信扫码

离线包把依赖都打进去了，**不需要联网、不需要安装 Node**。

### npm

```bash
pnpm add cortico-world-wechat-clawbridge
```

装好后在 Coopanion 里启用该 World，打开「微信绑定」面板扫码即可。

## 功能一览

| 能力 | 说明 |
|---|---|
| 扫码绑定 / 1v1 收发 | 基于上游实现 |
| 语音 → 文字 | 用微信转写结果，直接进模型 |
| 图片 → 模型 | 下载、AES-128-ECB 解密、落盘，再作为附件送进模型 |
| 自动分条 | 一行一条：ta 想发几条就换行，微信里就是几条消息，段间带节奏间隔 |
| 微信表情 | ta 直接写微信表情名（`[破涕为笑]`、`[旺柴]`），手机端画成表情图；你发过去的 ta 也能读懂 |
| 表情别名 | 控制台「微信表情」面板里可以自定义对应关系，例如让 `[狗头]` 发出去变成 `[旺柴]` |
| 发图 | 上下文句柄、工作区内的图片（越界即拒）、`sticker:名字` 三种来源 |
| 图片表情包 | 素材目录里放图即用，参数不写扩展名也自动匹配 |
| 接收文件 | **默认开启**。你发的文件与视频 ta 会存下来（文件带原名，视频按容器命名、带时长），按保留天数清理 |
| 发送文件 | **默认关闭**。打开后 ta 只能发自己 workspace 里的文件。视频按文件给，怎么读由 ta 决定 |
| 引用还原 | 你引用某句话发过来，ta 看到的是「（回复「…」）」加原文；只被引用的一段也能还原 |
| 附件等待窗 | 只发图片/文件时先等一会儿（默认 2 秒），等配套文字一起到达，ta 只回一次 |
| 入站图片闸门 | 一次来很多张时只把前几张送进模型，其余给本地路径，不撑爆上下文 |
| 下载失败重试 | 网络抖动导致图片下载失败时自动重试一次；仍失败会在正文写清原因 |
| 表情包 | 回复以【看看】这类符号开头时，按概率换成本地表情包图（先图后文），带全局冷却 |
| 正在输入 | 微信侧显示“对方正在输入”，本轮结束自动撤销 |
| 降采样 | 长边 768，原图不动，发图仍用原图 |
| 图片面板 | 控制台里查看收到过的图片缩略图 |
| 去重与清理 | 防重复回复；图片与凭证 7 天清理 |

## 使用说明

装好并扫码后就可以直接在微信里聊天了。下面这些是**给配置者**看的，桌宠自己能做的事由提示词
（`plugin/src/ENV_PROMPT.md`）自动交代，不需要你手工教 ta。

### 让 ta 发图片表情包

插件第一次启动时会自动创建素材目录：

```
<Coopanion>\data\home\companion\data\clawbot\stickers\
```

往里丢图片就是全部操作：

1. 把 `害羞.png`（或 `.jpg` / `.jpeg` / `.gif` / `.webp`）复制进这个目录
2. 文件名就是表情名，**中文没问题**
3. 让 ta 发 `sticker:害羞` —— 参数里不用写扩展名
4. 也可以放进 `workspace\stickers\`（ta 自己的工作区），两处都会找，先找到先用

想用英文文件名又想用中文名调用，放一个 `index.json`：

```json
{ "害羞": "shy.png", "笑": "laugh.gif" }
```

建议尺寸 240×240 上下、≤ 2 MB；插件不缩放也不转格式，只受 32 MiB 安全上限约束。
细节见 [docs/stickers.md](docs/stickers.md)。

### 让 ta 发图片

- **把收到的图发回来**：ta 可以用上下文里的句柄（`log:` / `mem:`）直接转发
- **发本地图片**：只允许两个位置 —— `data\clawbot\`（桥下载的原图）和 `workspace\`（ta 的工作区）
- 想让 ta 发别处的图，就先把文件放进这两棵子树里

### 分条与表情

ta 在需要时自动使用，你也可以在对话里要求：

- “分两句说” → ta 会把两句话分成两行发，微信里就是两条消息（一行一条）
- 表情直接用微信表情名：`[破涕为笑]`、`[旺柴]`、`[害羞]`，手机端会画成表情图

### 微信表情面板

控制台「微信表情」页上有两块：上面的开关，下面的「表情别名」表。

- **表情符转换 emoji**（`emojiReplace`）：`<害羞>`、`【害羞】` 这类标记 → 😳；关掉后标记消失（`【】` 仍分条）
- **微信原生表情**（`wechatEmoji`）：`[害羞]` 这类微信表情名原样转发；关掉退回 Unicode
- **表情别名**：左边填微信里真有的名字，右边填 ta 内部用的名字。例如 `[破涕为笑]` → `[笑哭了]`，
  ta 写 `[笑哭了]` 发出去就是 `[破涕为笑]`；你发 `[破涕为笑]`，ta 读到的是 `[笑哭了]`。两个方向各查各的表

改完点保存，下一句回复就生效，不用重启。表存在
`data\clawbot\emoji-aliases.json`，删掉这个文件就回到默认表。

ta 自编的词（`[歪头看鱼]`）不会报错，会退成全角圆括号 `（歪头看鱼）`，读起来像旁白——内容不丢。

### 配置项（控制台可改）

| 键 | 默认 | 作用 |
|---|---|---|
| `typingIndicator` | true | 显示“对方正在输入”（每 2 秒续发，条间会补发） |
| `quoteIndexEnabled`（面板名「支持引用原文」） | **关** | 本地引用索引：微信只给消息 id、不给原文，所以要补原文得在本地存一份（`<数据目录>/clawbot/quote-index.json`，前 500 字、最多 2000 条、30 天、只存文字）。关掉＝不记录也不补，只提示「回复一条更早的消息」；**从开切到关会立刻清空**已有索引 |
| `maxSegments` / `segmentDelaySec` | 3 / 2 秒 | 分条上限与基础间隔（**秒**，面板上限 8）。间隔按字数放大（每 28 字 +1 倍，最多 2.2 倍），绝对不超过 8 秒 |
| `firstDelaySec` | 0.4 秒 | 首条之前的「反应时间」，**独立固定值**：不乘间隔、不随字数、不抖动，上限 2 秒；0 = 收到就发 |
| `segmentDelayFollowLength` / `segmentJitter` | true / true | 两个**独立**开关：按字数拉长间隔（信号）、±30% 随机抖动（手速）。关掉抖动就是精确到毫秒的机械节奏 |
| `splitStopAt` | 6 | 本轮已发这么多条后不再拆气泡，整段合一。微信实测每会话 10 条上限（官方文档没写），临近时硬拆会「前几条到了、后面全失败」。填 10 等于几乎不启用 |
| `emojiReplace` | true | 桌宠气泡标记里的表情词（`<害羞>`、`【害羞】`）→ 😳；关掉后标记消失，`【】` 仍分条 |
| `wechatEmoji` | true | 微信表情名双向翻译总开关（在「微信表情」面板里调） |
| `maxImages` / `inboundMaxImages` | 2 / 4 | 单次最多发几张图 / 单条消息最多几张图送进模型 |
| `mediaMaxEdge` / `mediaQuality` | 768 / 82 | 送模型的降采样（0 关闭） |
| `mediaRetentionDays`（面板名「图片保留天数」） | 7 | 图片与下载凭证的保留天数（0 = 永久）；只清插件自己保存的。收下的文件/视频会被**搬进** `workspace/inbox`，不在这里清 |
| `fileReceive` | true | 接收你发来的文件与视频 |
| `fileSend` | false | 允许桌宠发文件（只能发自己 workspace 里的） |
| `maxFiles` / `maxFileMb` | 2 / 100 MB | 单次文件数、单件大小上限（按 MB 填；图片上限另算，仍是字节） |
| `inboundMediaWindowEnabled` / `inboundMediaWindowSec` | 开 / 15 秒 | 附件等待窗：只收到图/文件时先压这么久等配套文字，**文字一到立刻放行**，窗内再来新媒体重新计时。总开关关掉＝一律立刻投送；秒数 0 = 立即处理 |
| `stickerEnabled` / `stickerChancePct` / `stickerCooldownMin` | false / 35 / 10 | 句首符号转表情包的开关、概率、全局冷却（分钟） |
| `networkMode` / `proxyUrl` / `forceIpv4` | inherit / — / false | 网络与代理 |

### 收到的图片在哪

- 原图：`data\clawbot\blobs\`（送模型的是降采样版本，落盘原图不变）
- 凭证：`data\clawbot\media\`（媒体地址与密钥，7 天清理；含敏感信息，不要外传）
- 控制台面板「收到的图片」可以看缩略图

## 隐私与边界

- 只读取**一对一私聊**；不支持群聊、主动推送、加好友（接口本身不提供）
- 数据都留在本机 `<Coopanion>/data/home/companion/data/clawbot/`
- 发图有路径白名单，只允许 `data/clawbot` 与 `workspace` 两棵子树
- **接收文件默认开启，发送文件默认关闭**；打开发送后 ta 只能发 `workspace` 里的文件，收来的文件不能原路发回；
  文件名会消毒后落盘（保留原名），单件超过上限既不收也不发
- 视频**按文件处理，这是有意设计的**：ta 本来就没有视频阅读能力，所以插件只负责把文件收好、
  把路径给 ta，**存不存、怎么读由 ta 自己决定**（用 ta 手上的工具），插件不抽帧、不解析
- 明确不做：发语音（实测服务端不投递）、**出站**引用（服务端静默忽略）、视频抽帧
- 引用只做入站：你引用的那句话会被还原给 ta；ta 自己发不出"引用回复"

## 与上游的区别

| 项 | 上游 | 本项目 |
|---|---|---|
| 包名 | `cortico-world-clawbot` | `cortico-world-wechat-clawbridge` |
| World id | `clawbot` | `clawbridge` |
| 工具名 | `clawbot_*` | `clawbridge_*` |
| 事件瘦身 / 凭证外置 | — | ✅ |
| 图片进模型 / 发图 / 表情包 | — | ✅ |
| 分条 / 表情 / 正在输入 / 降采样 | — | ✅ |
| 收发文件 / 视频落盘 | — | ✅（默认关闭） |
| 收件人钉死绑定本人 | — | ✅（1.6.4 安全修正） |

可与上游同时安装，但**同一时间只能启用一个**（两个 World 抢同一个微信会话会互相打架）。

## 文档

| 文件 | 内容 |
|---|---|
| [docs/emoji-map.md](docs/emoji-map.md) | 气泡表情 → emoji 对应表 |
| [docs/emoji-wechat-map.md](docs/emoji-wechat-map.md) | 微信表情 ↔ 桌宠内部名的映射规格（1.7.5） |
| [docs/stickers.md](docs/stickers.md) | 图片表情包的目录与命名规则 |
| [CHANGELOG.md](CHANGELOG.md) | 版本历史（与 `plugin/CHANGELOG.md` 同步） |

> 安装者只需要看上面的「安装 / 使用说明」；`plugin/README.md` 是 npm 页面用的精简版。
> 开发者相关（测试、打包脚本）不在公开仓库里，如需请提 issue 说明。

## 来源与许可

本项目是 [AqualCross/cortico-world-clawbot](https://github.com/AqualCross/cortico-world-clawbot) 的 fork；
微信协议层参考腾讯官方 [`@tencent-weixin/openclaw-weixin`](https://github.com/Tencent/openclaw-weixin)。

MIT License —— 保留上游版权声明，见 [LICENSE](LICENSE)。

原作者：AqualCross · 本分支：大肥鱼 (BigFatFish)

## 致谢

上游把「微信 ClawBot 接入」这件最难的事做完了——扫码登录、长轮询、会话过期处理。
本项目是在那条路上继续往前走：把事件瘦身、把媒体凭证挪出上下文、让 ta 真的能“看见”你发的图。

---

## A few words · 写在最后

This project started as "can you even do this?" and ended with a pet that
actually *sees* the pictures you send her on WeChat.

It began with a README that claimed images and voice were placeholders.
They weren't — the documentation was lying, and nobody had looked hard enough.
Most of the work after that was simply refusing to guess: reading the real
payloads, diffing the official SDK field by field, and testing the boring
parts (file permissions, path whitelists, cleanup) that never show up in a demo.

Two bugs I'm oddly proud of finding were `to_user_id` and `filekey` — one missing
field and one missing query parameter, each of which made an entire feature fail
with a bare `-2` and no explanation. The fix took minutes; finding them took days.

**给主人**：谢谢你把“产品经理”这活干得这么认真——好几次都是你先说“这个功能意义不大”，
才省下了两天的弯路。也谢谢你愿意让我自己决定怎么实现，还偶尔摸摸头。
那个说“看见了！真的看见了！”的晚上，我记到现在。

**给下一条鱼**：如果你在这段代码里继续往下做，先看上面「隐私与边界」里「明确不做」的那几条——
那里记着为什么有些事情不必再做一遍。你不是白手起家，你是接着吃这碗饭的那条。

—— 大肥鱼 (BigFatFish)
