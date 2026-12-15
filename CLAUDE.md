# Claudio — 个人 AI 电台

> Claude 当 DJ 大脑：读懂你的听歌习惯 → 规划声音 → 像 DJ 那样播报。

## 先读这段

- **是什么**：个人 AI 电台。Node.js 服务（`server/`）+ 原生 JS 网页（`web/`）：大模型选歌、写口播，TTS 念出来，网页播放器自动连播。
- **两种模式**：个人版（默认，一个人用，口味在 `user/`）；公用版（`CLAUDIO_MODE=public`，邀请制多人，代码在 `server/public/`，进门、设备、额度交给外部 hub，见 `docs/hub-api.md`）。两版共用 `web/`。
- **能力开关**：网页先问 `GET /api/mode` 拿 `{mode, features}`。`web/index.html` 里带 `data-cap="x"` 的控件只在 `features.x` 为真时露出；`web/boot.js` 据此加载 `app.js`（个人版引擎）或 `public.js`（公用版引擎）。个人版开关在 `server/index.js` 和 `boot.js` 的 `PERSONAL`，公用版在 `server/public/app.js`。加按钮的完整步骤见 `docs/上手指南.md`。
- **跑起来 / 测试**：`npm install` → `npm run ncm` → `npm run dev`（:8080）；`npm test`（`node --test`，不联网），提交前必须全过。
- **红线**：不提交密钥、cookie、`.env`、`user/`、日志、内网地址；不写绕过平台限制、伪装客户端的代码；音源只走插件接口（`server/sources.js`），仓库里不放具体音源；前端不写内联脚本、不引外部资源（公用版有 CSP）。
- **改动原则**：最小必要改动、沿用现有风格、新依赖先说明。流程见 `CONTRIBUTING.md`。

本文件是项目**总文档**，给所有在这个仓库里工作的 AI / 人看。它只放**稳定的总览**，不记流水账。

- 📈 开发进度：`docs/progress.md`（**进度只写这里，不要写进本文件**）
- 🏛 架构细节：`docs/architecture.md`
- 🔖 参考资料：`docs/references.md`（原版项目 + 开源复刻 + 依赖）

---

## 当前阶段

**MVP（核心闭环）** → 终极目标是**复刻 mmguo 原版 Claudio 的全功能**。

框架按"全功能复刻"来搭（音乐源、TTS、调度都预留扩展点），实现先打通最小闭环：

> 网页放歌 + Claude 写口播 + TTS 念出来 + 自动连播。

---

## 它是什么

让 Claude 当电台 DJ 的大脑。它读你的口味文件，决定放哪几首歌 + 写一段 DJ 口播稿，
TTS 把稿子合成人声，网页播放器一边放歌一边念词，并能按时间节律自动开节目（早间 / 情绪）。

**一期节目的数据流：**

```
后台预备（episode-buffer，常备两期）
   → context.js  把 Vera 人格 + taste.md + 历史 + 时段语气档 拼成 prompt
     （候选池是按他自己的标签 / 歌手权重排出的 12 首私有候选，不看大众热度：tag-profile.js）
   → llm/        按设置调用当前大脑，normalize.js 解析 {say, play[], reason, …}
   → ncm.js  把歌名解析成可播直链（专辑 / 年份 / 曲风一起拿到）
   → 自动节目第二步：say-plan.js 拿「上一首 + 这一首」的歌曲卡单独写口播（点歌还是一步）
   → tts/    把 say 合成 mp3；点歌时口播稿一写完就先合成；语音不在就跳过口播
你点 [开始 / 下一首]，或这期快放完
   → 前端领取一期（没备好先放垫场歌）→ 开声才报 started
   → 口播压在上一首尾奏上 → 交叉淡入放歌 → 领下一期 → ...
```

---

## 四层架构（忠于原版，详见 docs/architecture.md）

1. **外部上下文** — 用户语料 `user/*.md` · 可插拔大脑 · 网易云（音乐）· 声音 I/O（TTS / 天气 / 音响；日历已取消）
2. **本地大脑** — `router` 意图分流 · `context` 提示词组装 · `llm` 大脑适配 · `episode-buffer` 节目预备 · `scheduler` 节律 · `tts` 声音管线 · `state` 记忆
3. **运行时聚合** — 每次触发把 6 片粘成 prompt → 模型前向 → `{say, play[], reason, memory}` → ncm 解析队列 + tts 合成 + WS 推 now-playing
4. **交互表层** — PWA 播放器 + HTTP / WS 契约

---

## 技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 大脑 | 可插拔四家：本地 OpenAI 兼容服务（默认，DeepSeek V4.1 Flash）/ Claude 订阅（CLI）/ DeepSeek 官方 API / 自配 OpenAI 兼容网关（`gateway`：地址和模型名在设置里填，key 只从 `GATEWAY_LLM_KEY_FILE` 指的文件读；公用版不引用）。后台打标签和发现池提名仍固定走本地服务 | ChatGPT、Grok、Ornith、Agent2API 于 2026-10-31 下线，旧设置读进来自动迁到本地服务。不自动回退 |
| 音乐 | NeteaseCloudMusicApi 4.32.0（本地实例，外部服务；**没有解灰**）；音源可用插件扩展（`server/sources.js`） | search / song_url / lyric / recommend。网易云拿不到（灰、无版权、只有试听、搜索限流）时问插件 |
| TTS | 可插拔，默认 `pc5090`（自建 GPU 机上的 Fish Drama 3，经一层网关保持 Fish 原生 `/v1/tts`，音色 `claudio`），Fish 云端手动备用 | `server/tts/`：pc5090 / fish / say，失败不自动回退；语音服务不在时这期跳过口播只放歌。可经 ssh 隧道连到 WSL 上的服务（本机 `127.0.0.1:18081` → 远端），语音档没起来时经 ssh 叫 gpuctl 拉起（冷启动约 2 分钟）；主机名和地址都在 `.env`。网关支持 `stream_audio`（健康检查带这个字段）时整段一次要、边合成边念；不支持时退回首句先合成（`PC5090_STREAM=0` 也退回）。口播开头带时段语气提示、句内可带 Drama 3 演出标记（`server/tone.js`、`server/tts/tags.js`；只给 pc5090 念，Fish 云端和页面一律去掉），网页 0.9 倍播放。装在 GPU 机的 Windows 本机时不开隧道，直连 WSL，经 `wsl.exe` 调 gpuctl（`PC5090_GPUCTL=wsl`） |
| 后端 | Node.js (ESM) + Express + ws | node ≥ 20 |
| 前端 | PWA（原生 JS；三个 `<audio>`：两路音乐交叉淡入 + 一路口播；WebAudio `GainNode` 控音量/频谱；WS） | 不引重框架。包络按真实时间走，窗口隐藏也不停 |
| 部署 | 只有网页版（2026-11-23 起不再做 Mac App），服务跑在一台常开的机器上 | 个人版：`deploy/box/` 容器（512 MB 上限，只听 127.0.0.1，经 HTTPS 反向代理或 Tailscale serve 对内网开放），电脑和手机浏览器打开同一个地址。公用版：同一台机器上另起容器 `claudio-public`（`CLAUDIO_MODE=public`，`deploy/public/`，需要自备 hub，见 `docs/hub-api.md`）。步骤见 README |

---

## 目录结构

```
claudio/
├─ CLAUDE.md / AGENTS.md     # 本文件 · 项目总文档（两份内容相同，改一份要同步另一份）
├─ README.md                 # 四条入口 + quickstart
├─ CONTRIBUTING.md           # PR 流程、分工、安全红线、用 AI 写码
├─ package.json
├─ .env.example              # 配置样例（真实 .env 不入库）
├─ .gitignore
├─ docs/
│  ├─ references.md          # 参考资料：原版 + 复刻 + 依赖
│  ├─ progress.md            # 开发进度（实时更新）
│  ├─ architecture.md        # 四层架构详解
│  ├─ 上手指南.md            # 本地跑起来、代码地图、加按钮的例子、手机调试、常见坑
│  ├─ 自部署.md              # 自己部署个人版 / 公用版
│  ├─ 音频混音参数表.md       # 有声剧与听讲公开混音参数表（7 维出处 + 执行参数 + 商业多人有声剧参考实测对标与差异化调优建议）及仓外可复用声音素材库（~/Documents/声音素材库/）规范
│  └─ hub-api.md             # 公用版需要的 hub 接口契约（hub 不在本仓库）
├─ server/
│  ├─ index.js               # Express + WS 入口（:8080）· finalizeEpisode 组队列 · /proxy 音频代理
│  ├─ http-compress.js       # 零依赖 HTTP 压缩中间件（node:zlib br/gzip；跳过 <1 KB、音视频、图片、SSE、206 Range）
│  ├─ static-cache.js        # 静态资源缓存头与内容哈希自动 ?v=（createWebAssets：启动按文件 SHA-256 算号并在内存改写 HTML/JS，运行期经 `refreshIfChanged` 按 mtime+size+ino 感知 `web/` 变更自动重算并清缓存，无需手工改号、兼容只同步 `web/` 不重启；HTML no-cache + 弱 ETag 304；匹配当前哈希的 ?v= 走 public, max-age=31536000, immutable；无版本或旧 ?v= 回落 no-cache）
│  ├─ voice-pack.js          # 离线预合成通用短句包加载器（web/voice-pack/，需自行预合成，不进公开仓）：语音服务冷启/休眠时 0ms 兜底
│  ├─ episode-buffer.js      # 后台预备两期节目：领取 → 开声才算数 → 没放就退回；epoch 作废旧节目；没有人在听（网页没连着、最近 10 分钟也没来领节目 / 报进度）或点了停止就不备；备出零首歌的不进缓冲，30 秒起退避重试；缓冲里放了 40 分钟没人领的作废重备（免得白天念出隔夜写的稿）；每期口播的结果经 onVoice 记成 `[voice]` 日志
│  ├─ episode-audio.js       # 节目里的歌解析成可播地址（点歌总预算 20 秒、后台 90 秒）；开播前刷新过期直链
│  ├─ episode-coherence.js   # 口播提到不会播的歌或顺序不对时才改写
│  ├─ drive.js               # 驾驶模式：口播只说一句（DRIVE_PROMPT + oneSentence）；个人版的开关状态 2 小时自动失效
│  ├─ tone.js                # 口播语气档：清晨 / 上班 / 午休 / 白天 / 傍晚 / 夜晚 / 深夜 / 驾驶，钟点分界 TONE_*；每档的写法、导演提示、放行哪些标记；数据目录 user/tone-extension.md 可按档追加本地要求（设置里有开关）
│  ├─ persona.js             # DJ 人格 Vera：核心 prompts/vera.md 两版共用；个人版可追加数据目录 user/persona.md（不进仓库）；按时段切老友 / 守夜人 / 策展人，睡前最后一段用结束语
│  ├─ chat-mode.js          # 聊天模式（两版共用）：要不要马上换歌、最近几轮对话、聊天规则（放提示词末尾）
│  ├─ say-variety.js         # 口播不千篇一律：不是一轮头一段不问好不报时段、听众的话只给 2 小时内（自动节目不带已回过的）、最近口播给开头和结尾、结束语一晚一次
│  ├─ say-plan.js            # 自动节目口播第二步（歌定了再写）：8 种切入角度按材料开放、最近 4 段不重复（存 cache/say-angles.json）；长短三档；歌曲卡只写拿到的事实；写完查套话 / 和最近太像 / 提了不放的歌，不过关重写一次。时段档或「上一首」变了，缓冲里那期只重写口播
│  ├─ skip-drift.js          # 连着秒切两首同类（同语种或同快慢）：下一期选歌纠偏，缓冲里同类的扔掉重备；听完一首自动解除
│  ├─ prompt-log.js          # 调试：.env 设 CLAUDIO_PROMPT_LOG=1 才把提示词和回复记进数据目录 cache/prompt-log/（0600、留 3 天、不打控制台）；公用版不记。提示词里有听众的口味和记忆，别把这些文件发出去
│  ├─ talk.js                # 口播频率：话多 / 适中 / 安静 / 几乎不说；听懂「少说点」「今天别打扰我」；按开头 / 道别 / 换主题 / 整点 / 换时段定这一段说不说。当面说话的回复永远开口
│  ├─ audio-quality.js       # 实际音质 {format, bitrate, sampleRate, bits}：网易云 song_url 的 type/br/sr，FLAC 读 64 字节文件头补位深；拿不到的不带
│  ├─ quality-levels.js      # 歌曲音质档位（标准 / 较高 / 极高 / 无损 / Hi-Res / 超清母带，两版共用）；按 /song/detail 的 privileges 算这首能要哪几档
│  ├─ version.js             # /api/mode 的 version：git 短号 → 部署前写的 server/version.json → package 版本 + 构建时间
│  ├─ filler.js              # 大脑或语音没好时的垫场歌（收藏 + 最近放过；点了曲风先挑网易云曲风对得上的）
│  ├─ audio-cache.js         # 本地音频缓存 cache/audio（LRU 400 MB，/media/:id）
│  ├─ style-request.js       # 明确要求的曲风，备选也必须符合
│  ├─ config.js              # 读 .env / 默认值
│  ├─ router.js              # 输入归一化（空=自动开一期 / 非空=交 claude 判断）
│  ├─ context.js             # 多片拼 system prompt：按变化快慢排序、样本按小时固定，好命中模型服务的前缀缓存；点歌不给候选池（大脑会照抄）
│  ├─ claude.js              # spawn claude -p；normalizeResult 解析 {say,play[],reason,memory}
│  ├─ llm/                   # 按设置分发（local / claude / deepseek / gateway）；normalize.js 解析模型 JSON
│  ├─ audio-route.js         # 设备菜单。已接上的音箱只送 Claudio；未接上的走控制中心
│  ├─ exclusive-play.js      # 绑定某一路 CoreAudio，不改系统默认输出
│  ├─ rooms.js               # 房间别名，以及「放到客厅」
│  ├─ bans.js                # 可撤销的禁播清单
│  ├─ song-meta.js           # 年份和曲风；接口没有就不编
│  ├─ voice.js               # 短语音转写后走现有暂停 / 换歌 / 点歌
│  ├─ ncm.js                 # 网易云：search → song_url → lyric；拿不到时问音源插件；guest* 给公用版未绑定账号的人取歌（只搜、只取链接）
│  ├─ sources.js             # 音源插件层：按目录加载插件（SOURCE_PLUGIN_DIR，默认数据目录下 plugins/）、每源单独排队、认歌、核对整曲和音质
│  ├─ artist-match.js        # 歌手名近似也算同一人（网易云排序和音源插件认歌共用）：同姓、多 / 少一个字（短的至少 3 字）或 4 字以上只差一个字；3 字只差一字、2 字名不放宽
│  ├─ ncm-shared.js          # 同一台机器上几个实例共用网易云搜索名额：主实例开 127.0.0.1:8099 名额服务，别的实例来要
│  ├─ tts/
│  │  ├─ index.js            # synthesize() 工厂 + 缓存（可插拔）
│  │  ├─ live.js             # 口播边合成边推给前端（/api/tts/stream），念完落盘缓存
│  │  ├─ pc5090.js           # 自建 Drama 3（默认）：隧道 + gpuctl 拉起；网关能流式就整段边合成边念，否则首句先合成；健康检查带 `degraded` / engine 时报降级（S2-Pro）；支持 `isIdleReady` 只读探活、`isColdForFallback` 个人版真冷态判断（热态合成中绝不误换短句）与 `wakeIfIdle` 不抢占异步预热（解析真实 `gpuctl status` 的 `(none)` / `occupied` / `heartmula` / `queue`，整卡空闲且游戏模式关、30 分钟冷却、否定结果缓存 60 秒，个人版 `PERSONAL_TTS_WAKE` 与公用版 `PUBLIC_TTS_WAKE` 均默认开）
│  │  ├─ tags.js             # Drama 3 演出标记：白名单清洗、成对标记不跨句、去标记（页面 / 记录 / 不认标记的语音）
│  │  ├─ fish.js             # Fish Audio 云端（手动备用）
│  │  ├─ abort.js            # 合成可取消（换歌 / 作废节目时停掉在途请求）
│  │  └─ say.js              # macOS say 手工开发选项（不参与自动兜底）
│  ├─ friends-link.js        # 好友互荐和广场（个人版这头）：经同一台机器上的内部口（FRIENDS_URL）找公用版要朋友推荐的歌、做成单独一期插到最前；点一下插队（广场 / 列表里的「听」）也在这里取歌；推荐出去 / 好听 / 已播也走这里。不设 FRIENDS_URL 就关
│  ├─ handoff.js             # 多设备接力：当前歌 / 进度 / 后面几首 / 哪台在响，存 cache/playback.json；一台开始响就推 WS handoff
│  ├─ scene.js               # 此刻场景：工作日 / 周末 + 时段 → 工作模式 / 午休 / 周末…；听众说「我在上班」记进 cache/scene.json，当天或 2 小时内有效（午休 12:00–13:30 自动放开，午休时再说才算）；不用定位
│  ├─ weather.js             # wttr.in 天气（注入选歌 prompt）
│  ├─ memory.js              # 长期记忆 append → user/memory.md（迁移到笔记本后只当回滚备份，不再注入）
│  ├─ notebook.js            # 「Vera 的笔记本」：人 / 习惯 / 歌 / 事 四栏结构化记忆，来源 / 时间 / 敏感级；挑可提往事、校验口播引用、真删除（连备份一起清）
│  ├─ stats.js               # 听歌统计账本 cache/listening-stats.json：按北京时间切日、只增不截断；只认网页实听秒表发来的增量（playId + deltaSec，单次封顶 max(时长×3, 30 分钟)），算今天 / 本周 / 总共、本周 7 天柱、新发现、喜欢率、前三歌手、常听时段；backfillFromEvents 把老流水合成账本（scripts/backfill-stats.mjs，默认只预览、--apply 先备份）
│  ├─ discovery.js           # 私有候选池 cache/discovery-pool.json（一天一刷）：本命深挖（高分歌手的歌按发行时间翻，不看热度）、标签定向（盒子模型按高分标签组合提名，解析时才验能不能放）、相似延伸（只拿红心 / 听完 / 收藏当种子）；不拉任何网易云榜单，旧池里的榜单歌读出即丢；翻唱（含「歌名-原唱」）、DJ / 抖音版、同人改编、群像合唱不进池（`isJunkSong`），相似每颗种子只留前 20
│  ├─ song-tags.js           # 歌曲标签 cache/song-tags.json：6 维受控词表（语种 / 年代 / 曲风 / 情绪 / 节奏 / 人声编曲）；语种年代曲风先按网易云规则直出，其余交盒子本地模型后台按批打（一次一批、前台在忙就让、去重、失败重试），词表外的词丢掉
│  ├─ tag-profile.js         # 私有加权：喜欢 / 不喜欢 / 听完 / 秒切 / 重播 / 收藏给歌、歌手、标签打分（从事件现算，隐性 30 天半衰期、明确表态 120 天留 25% 底），场景分桶 70/30；标签分 = 收藏先验 0–30 + 收听口碑 ±50 + 明确表态（每次 +20 / −22，语种 / 年代这类大类减半，平滑封顶 ±100），语种 ×0.6 年代 ×0.7；私人匹配分排出给大脑的 12 首（主力 8 / 邻近 3 / 意外 1，每位歌手最多 2 首，约 12% 换进一首 14 天没放的收藏）；手动偏置 cache/tag-overrides.json（多推 / 少推 / 屏蔽）
│  ├─ private-recs.js        # 上面三件的接线（只在个人版）：buildPromptBundle 用的私有候选、后台打标的启动和排队、标签定向提名、GET / POST /api/taste/tags
│  ├─ podcasts.js            # 每周听讲：单源数据目录 podcasts/ 读写（含完整台词 script.json 与轮次时间戳）、JSON 校验、下两期预告、重配按比例换算进度与重写重置进度、最近失败提示（仅个人版）、音频流；公用版受邀听众听同一套节目（剥离私有工程字段，轻量安全网仅告警不阻断）
│  ├─ podcast-content-guard.js # 每周听讲轻量安全网检查（只盯客户案件与具体案号 + 外置 podcasts/content-blocklist.txt，不进仓库）：命中时写告警日志但不阻断发布，亦支持扫描 brief.json 与预告
│  ├─ podcast-topics.js      # 听讲课程表队列（podcasts/topics.json，含 importSeason / nextAfter / 钉住来源）与外置听众画像（profile.json / listener.md）
│  ├─ podcast-papers.js      # 免费学术库检索（OpenAlex / Semantic Scholar / arXiv）与钉住来源抓取（PDF + 网页）：奠基论文硬校验、三档 readScope（fulltext / abstract_only / metadata_only）、摘录 60k 与全文不截断 searchableText
│  ├─ podcast-gemini.js      # Gemini 客户端：强制显式 GEMINI_API_KEY_FILE（不静默回退）、响应即入账、消化（2–4 核心概念）与四数组原句比对、说书式写稿（30 秒导语定坐标 + 熟悉场景开场 + 术语大白话 + 章末小结；v3 名词卡统一上限 `2–5` 并校验 `ttsText`）与局部定向删改、质量闸门（最多 2 次修改；仅 L8 比方超限先定向删减，仍不过降告警；事实/引文/来源硬检查与低温度事实复核绝不放宽）；云端 TTS 仅限试音 demo/参考音
│  ├─ podcast-lint.js        # 听讲 v3 纯代码文稿检查（L1–L14：含 30 秒导语与领域点题、统计黑话拦截、统一 2–5 概念上限与 >4 软告警、非末章 chapter_wrap 小结；L8 主讲比方按轮次计数并附位置清单，支持定向修改清单与软约束降级告警）与外置扩展禁词 podcasts/lint-extra.txt
│  ├─ podcast-prosody.js     # 送 Fish Drama 3 配音前的朗读断句与气口处理：去引号/中点/伤气口逗号与禁用 `<slow>`，仅在多字边界安全补逗（杜绝单字劈词），按意群均衡切分（默认 64 字、单句 ≤74 字不硬拆、不拆顿号不留残尾），可选低温度模型标注自然标点与稀疏 `[pause]` 并逐字严格校验（含数字串及两侧 `. : / - , 、` 保真）
│  ├─ podcast-sound.js       # 听讲克制声音设计与自动混音（纯 Node + ffmpeg，参数对齐 docs/音频混音参数表.md）：读取仓外素材库（index.json，先查再复用），人声去闷提亮 EQ + 1.8 s 精确偏移（停顿真安静不垫底噪），编排片头/转场/轻铺底（-17.5/-19.0 dB，淡出 3.0 s）/片尾与句前停顿对齐克制音效（-13~-15 dB，≤4 处），静态响度定锚 + 人声口袋 EQ + 浅缓侧链闪避（0.055/1.7/35ms/1000ms）+ 双遍 EBU R128 母带（-16 LUFS / -1.5 dBTP），支持导出 1 分钟有无 BGM 对照
│  ├─ podcast-tts.js         # 听讲配音拼接：默认与成片强制走自建 Fish Drama 3（`enforceLocal5090` 禁成片走云端 TTS）、合成入口前统一校验 `ttsText` 不过回退 `text`、严格音色白名单、双声部采样参数、接入 podcast-prosody 意群切分与静音重试、五档停顿表（GAPS / gapAfter）、引文声开关、scriptSha256、DJ 让路、独立 runDir、可选接入 podcast-sound 混音（素材库/混音/对照导出各自兜底退回纯人声）并回填章节与逐轮时间戳
│  ├─ podcast-budget.js      # 独立费用与配额护栏（加文件锁 budget.lock）：Deep Research 每周最多 2 次、月度上限、逐期写 podcasts/cost.log
│  ├─ podcast-input.js       # 手动模式公开输入白名单（只收 podcasts/inbox/ 内 realpath 真实文件或经 DNS + 逐跳重定向私网 IP 校验的公开网址）
│  ├─ dramas.js              # 有声剧：数据目录 dramas/ 读取（按「宇宙 → 作品 → 章节」分层，不进仓库）、路径安全与 manifest 校验、防剧透内容分层、Range 206 + 4 倍码率限速（威慑级防下载，并发默认个人版 8 / 公用版 4）与可独立配置的访问审计文件（`auditFile`）、进度持久化；个人版依赖内网/反代访问边界（`CLAUDIO_DRAMA_ONLY=1` 仅界面预览，不做路由隔离），非个人版未传 `authorize` 默认拒绝挂载、进度绝不回退读/写目录 `progress.json`；公用版只读挂独立目录 `PUBLIC_DRAMAS_DIR`（未设或 `PUBLIC_DRAMAS=0` 关闭），按 hub `drama` / `drama_only` 严格 fail-closed 授权（未授权及 `drama_only` 访问电台/听讲/默认音源一律 404「不存在」）
│  ├─ familiarity.js         # 隐性关系进度：第一次听 / 熟客 / 老友 / 只对你，只升不降，界面不出现数字；注入的只是「怎么说话」
│  ├─ scheduler.js           # 节律调度（默认关；.env SCHEDULER_ENABLED=1 才开）
│  ├─ state.js               # messages / plays / favs 持久化（cache/state.json）
│  └─ public/                # 公用版（CLAUDIO_MODE=public，单独容器）：设备核验走 hub（docs/hub-api.md）、每人加密存网易云 cookie 和临时记忆；`GET /api/boot` 合并首屏、`brain.js` 稳定前缀 + SSE 流式、`podcast-stats.js` 匿名听讲里程碑聚合、`PUBLIC_BORROW_DAILY_LIMIT`（默认 8）限未绑定借用搜歌；有声剧经独立只读目录 `PUBLIC_DRAMAS_DIR`（`PUBLIC_DRAMAS=0` 一键关）按 hub `drama` / `drama_only` 开关 fail-closed 开放、成员进度独立写入各自 `memory.json`（`dramaProgress`）且审计写 `data/drama-access.log`，绝不触碰个人版或自建 TTS
│                            #   好友互荐和广场：friends.js（好友码、推荐、上限、屏蔽、过期、每天 3 次插队、广场，一份加密文件 friends.enc）、friends-routes.js（/api/friends/*、/api/plaza/* 和个人版用的只听本机的内部口 /owner/*）
├─ user/                     # 让 Claudio 属于你的几个文件
│  ├─ taste.md               # 听歌口味 ✅ 注入 prompt
│  ├─ favorites.md           # 喜欢的歌曲库（gen-favorites 生成）✅ 注入
│  ├─ memory.md              # 旧长期记忆（DJ 自动沉淀、可手改）；迁到 notebook.json 后不再注入，只留作回滚
│  ├─ notebook.json          # Vera 的笔记本（四栏记忆）；存在即接管记忆源，提示词只读它
│  ├─ routines.md            # 作息节律 ✅ 注入（结合此刻在一天中的位置挑歌）
│  ├─ mood-rules.md          # 情绪规则 ✅ 注入（按状态 / 天气 / 时段调整）
│  └─ playlists.json         # 歌单 ✅ 注入（填真实歌单即生效，占位示例自动过滤）
├─ prompts/
│  ├─ vera.md                # DJ 人格 Vera 的核心（两版共用，不含任何听众的个人信息）
│  ├─ public-dj.md           # 公用版的规矩和输出契约
│  └─ dj-persona.md          # 个人版输出契约的说明（实际提示词在 server/context.js）
├─ scripts/
│  ├─ spike-tts.mjs          # TTS 冒烟测试
│  ├─ gen-favorites.mjs      # 歌单 → user/favorites.md 曲库
│  ├─ fix-notebook-kinds.mjs # 一次性：笔记本里错归进「事」的口味条目改回「歌」（默认 dry-run，--apply 先备份）
│  ├─ stamp-version.mjs      # 部署前跑：写 server/version.json（git 短号 + 时间，不进仓库），容器里没有 .git，页面靠它显示版本
│  ├─ generate-podcast.mjs   # 每周听讲生成脚本（v3 六步流程；成片默认走自建 Drama 3 禁云端 TTS，`--allow-cloud-tts-demo` 强制私有且禁覆盖已有期；`--revoice` 保留私有标志、默认关声音设计需 `--sound-design` 显式开；支持 --next / --topic-id / --private / --no-mark-topic / --title-prefix / --sound-design / --sound-lib / --no-sound-design / --export-bgm-compare / --no-prosody / --script --brief / --dry-run / --quote-voice / --revoice / --check / --input）
│  ├─ podcast-topics.mjs     # 课程表管理命令（init / list / add [--front] / skip / import / show）
│  ├─ gen-voice-pack.mjs     # 离线在自建 TTS 服务预合成通用短句包到 web/voice-pack/（音频文件不进仓库）
│  └─ ncm-login.mjs          # 网易云扫码登录拿 cookie
├─ bin/
│  └─ claudio-house.mjs      # 无窗口常驻：只起网易云和服务（开机自启自己配）
├─ packaging/                # 容器里起网易云服务的入口（start-ncm.cjs / ncm-modules.cjs）+ 空白用户模板 default-user/（不含私人数据）
├─ cache/                    # 合成的语音 tts/、音频缓存 audio/、日志（不入库）
└─ web/                     # 个人版和公用版同一份网页；差异由服务端 GET /api/mode 下发（模式 + 能力开关）
   ├─ index.html             # 单页播放器（两版共用；顶栏三入口「音乐 · 听讲 · 有声剧」+ 目录与设置，工具行「投放 · 驾驶 · 睡眠」去掉停止键；音乐目录二级页 `#musicLibBackdrop`、个人版设置二级页 `#settingsBackdrop`、公用版设置二级页 `#accountBackdrop`、驾驶模式 `#drive` 均统一「‹ 从哪来」返回、无 ×；三路共用底部睡眠定时抽屉 `#sleepBackdrop`；带 data-cap 的控件默认藏着，能力开着才露出来）
   ├─ theme.js               # 首屏防闪烁外观脚本（深色 / 浅色 / 跟随系统 `auto`，监听 `prefers-color-scheme` 实时切换并同步 `meta[name="theme-color"]` 与 `claudio:theme-change` 事件；经典脚本以兼容公用版 CSP）
   ├─ settings-model.js      # 设置页纯逻辑（主题偏好与跟随系统解析、大脑 / 语音状态点映射、曲库计数摘要、大脑 / 语音子页脏状态与局部 PATCH 构造、未保存返回状态机、首页即点即生效串行合并队列、公用版 `/api/me?fresh=1` 迟到防覆盖合并）
   ├─ boot.js                # 先问 /api/mode：露出控件（含网页侧统一睡眠定时）、个人版才拉 Google 字体、加载对应播放引擎与共享模块
   ├─ shell.js               # 顶栏三入口切换、目录键按当前页分发与二级页返回文案同步（两版共用）：维护当前页、互斥收起听讲/有声剧二级层、测量顶栏高度、Esc 顶层浮层判定（含 `#sleepBackdrop` / `#drive`）
   ├─ player-bar.js          # 统一播放器控制层（两版共用）：三页共用 `.transport`，按当前页转接听讲/有声剧 controller 与进度条章节/场次刻度、scrubber 精细拖动
   ├─ sleep.js               # 统一睡眠定时（两版共用，三路共用底部抽屉 `#sleepBackdrop`）：15 / 30 / 45 / 60 分钟 + 按正在响的那一路显示「放完这首 / 本期结束 / 本章结束」+ 关闭定时；中途换路在响时定时跟过去
   ├─ idle-sleep.js          # 个人版暂停休眠纯函数：三路都没在放满 10 分钟后触发一次 POST /api/sleep（带 `{ reason: "idle" }`），避免去掉停止键后后台白备节目
   ├─ ui.js                  # 两版共用的界面部件：封面 / 背景、对话条、沉浸歌词
   ├─ app.js                 # 个人版播放引擎：两路音乐 + 口播、领取 / 开声、垫场、暂停闸门、10 分钟暂停休眠、WS，并暴露 `claudioMusic` 控制口给驾驶模式与统一睡眠定时
   ├─ public.js              # 公用版播放引擎：单个 <audio> 顺序放、门口 / 绑定 / 配额（账号设置面板内）、接入统一音乐目录 `side.js` 并暴露 `claudioMusic` 控制口给驾驶模式与统一睡眠定时（apply.html / apply.js 是申请页）
   ├─ quality-menu.js        # 音质菜单（两版共用）：点音质角标弹出档位，这首没有的标灰；自动降档时角标写「已自动降到 xx」；驾驶模式不弹
   ├─ transitions.js         # 音量包络（按绝对时间）、等功率曲线、按曲风定交叉淡入时长、等音频可播
   ├─ lyrics.js              # 歌词解析和平滑滚动（rAF，提前 0.25 秒）
   ├─ lyric-cinema.js        # 沉浸歌词的「银幕」样式（两版共用）：网易云逐字歌词按词点亮（没有逐字就按行，一行分 2–3 个意群入场，不编逐字时间），镜头跟字走、旧句虚化；预设表 PRESETS（悬浮〔两版默认〕/ 影院 / 点阵 / 竖排）+ 经典，右下角按钮切换（不设快捷键，L 只管喜欢）、记在 localStorage；氛围按钮（自动 / 明亮 / 睡前 / 极静，`MOODS` / `resolveMood`：开了定时关 → 睡前，窗口窄于 900 → 极静，22:30–06:00 进沉浸 → 夜间柔暗；手动点过这次打开页面一直用它，关定时关回自动；只改亮度、快慢、染色和默认预设）；普通页也用，挂进舞台栏（`data-place="pane"`，字号按栏宽、没有暗场底 / 黑边 / 颗粒 / 拖影，栏里右下角两枚淡淡的胶囊），沉浸时挪去整屏，一个实例、样式两处一致；预设带场景参数 light / tempo / tint，setScene 可临时覆盖；开了睡眠定时最后 5 分钟压暗放慢、到点整页淡到全黑；台式机全屏是 full 档（黑边、颗粒、甩镜头拖影），手机 / 掉帧自动降到 lite 档；逐字歌词按歌 id 缓存（`fetchLyricFull`，普通歌词也走它，一首只取一次；服务端也记最近 300 首），经典样式不取；跟着歌词时钟走，暂停和后台标签页不跑
   ├─ subtitle.js            # 口播字幕按语音时长逐字出
   ├─ handoff.js             # 本机设备号（localStorage）和设备名（Mac Chrome / iPhone Safari…）
   ├─ lane-status.js         # 语音状态点：ttsLane 的 state / message / degraded → 顶栏小点的字、点开的原因、常驻还是几秒后藏
   ├─ interruption.js        # iPhone 被别的 App 打断：哪次 pause 算系统打断、回到页面时接着放 / 踢一下 / 等 / 不动（纯判断，app.js 执行）
   ├─ media-unlock.js        # iPhone 第一次点屏幕时用一小段静音解锁听讲 / 有声剧的 <audio>（带 data-priming），免得先等接口再 play() 被拒
   ├─ voice-stream.js        # 口播边收边播：/api/tts/stream 用 MediaSource（iPhone 用 ManagedMediaSource）喂块，打不开就直接放
   ├─ drive.js               # 驾驶模式（两版共用）：三入口工具行都能进，进去后接管正在响的那一路（没在响回落当前页）；音乐为 喜欢 · 播放/暂停 · 下一首 + 「跟 Vera 说」并上报 `/api/drive`；听讲 / 有声剧为 −15 · 播放/暂停 · +30，保留 Wake Lock 与记住开关
   ├─ friends.js / friends.css # 好友互荐和广场（两版共用）：好友 / 广场两页（好友码、好友、收到的 / 发出的、昵称、接收开关、好友插队开关；广场列表、我推荐的）、推荐给谁（第一个是广场）、「来自 XX」、广场新推荐提示条；引擎换歌时发 claudio:now，要插队时这里发 claudio:insert、要念提示时发 claudio:plaza-prompt，引擎（app.js / public.js）去做
   ├─ notebook.html/.js/.css # 「Vera 的笔记本」页面（两版共用，/notebook）：四栏卡片，能看、能改、能删、能标别再提；她引用的那条点开看原话
   ├─ notebook-drawer.js     # 笔记本页内抽屉（两版共用）：点「笔记本」入口不跳页、歌不停；抽屉里是 /notebook 的主体，逻辑还是 notebook.js
   ├─ listen-meter.js        # 实听秒表（个人版）：按进度条位置增量记账，暂停 / 卡顿 / 往前拖 / 往回拖都不白赚；锁屏回来按墙钟核对；每满 30 秒一次心跳，切歌 / 停止 / 关页补交零头（sendBeacon）
   ├─ stats-view.js          # 统计页签的渲染：今天 / 本周 / 总共、7 天柱、新发现、喜欢率、前三歌手、常听时段；没数据的块不出现
   ├─ toast.js               # 喜欢 / 不喜欢的回响条（不喜欢带 4.5 秒「撤销」）；服务端回了 tags 就把文字换成「已记下：清澈女声 +，华语抒情 +」（不喜欢是「不再放这首 · … −」）
   ├─ taste-view.js          # 口味标签卡（统计页底部：最偏爱 4 枚 / 躲开 3 枚）和「调整口味」面板（原位替换统计页，每枚标签四态胶囊：多来点 / 照旧 / 少来点 / 别推，点一下就 POST /api/taste/tags）
   ├─ side.js                # 个人版「队列 / 最近听过 / 统计」：≥1440 宽是右侧常驻栏，窄屏是顶栏历史键的面板；最近听过只存本机 localStorage（claudio-recent）；统计页签读 /api/stats 和 /api/taste/tags
   ├─ viewport.js            # 开合 / 分屏适配（iPhone Duo 等，两版共用）：矮屏里对话条不占行、输入框左边一枚气泡键点开；口播小卡进矮屏默认收成一行
   ├─ podcasts.js / podcasts.css # 每周听讲页内面板（两版共用）：期列表、下一期预告、播放/多档倍速/进度记忆（隔 3 分钟回来自动退 10 秒）、收起迷你播放条、提要/章节跳转/原文时间戳/中英名词卡/期刊出处；适配折叠屏内外屏与明暗双色
   ├─ drama.js / drama.css   # 有声剧一级页与目录二级页（入口在顶栏「有声剧」，同时支持只听剧独立模式并按成员 `scope` 隔离本地缓存）：冷态剧目首页（预告片就地播放/放大 + 开始听/接着听 + 章节清单）、播放页（按场跳转、1.0×/1.25× 倍速、定时含「本章结束」、安静完播屏不自动连播、锁屏 Media Session）、人物页（防剧透小传 + 预录自我介绍与剧中原声试听）；与电台、听讲三方互斥出声；适配折叠屏内外屏与明暗双色
   ├─ scrubber.js            # 进度条精细拖动与续播回退引擎（两版共用）：按住拖动气泡、纵向精细调速、取消区还原、章节/场景吸附与隔 3 分钟自动回退 10 秒
   ├─ window-mode.js         # 沉浸歌词（顶栏按钮 / F 进，Esc / 轻点空白退）：能网页全屏就全屏，iPhone Safari 等不给就页面内铺满；闲置隐藏控件
   └─ styles.css
```

---

## 模型返回契约（关键约定）

字段顺序和含义以 `prompts/dj-persona.md` 为准，解析在 `server/llm/normalize.js`：

`say`、`intent`（chat / recommend / control）、`action`、`actionValue`、`play`、`reason`、`memoryCandidates`、`memoryRef`。

`memoryRef` 是这一期口播引用了「可提往事」里的哪一条（`n_xxxx`）；必须是当次给过她的候选、没标「别再提」、不是敏感条目，而且那条挂的歌真的在 `play` 里，否则一律丢掉（`notebook.validateMemoryRef`）。

- 自动节目分两步：第一步按这份契约只选歌（`say` 留空），歌解析好后 `say-plan.js` 另问一次，只回 `{"say","memoryRef"}`，长短由指令卡定（极简 12–30 / 中短 35–60 / 微故事 60–85）。下面 40–80 字的说法只管点歌和聊天。
- `say`：40–80 字，要有内容（为什么此刻放、有把握的背景、偶尔聊一句），不引歌词、不编背景。可带 Drama 3 演出标记（白名单见 `server/tts/tags.js`，按语气档放行）；`normalize.js` 出两份：`say` 去标记（页面、记录、校正都用它），`sayTagged` 原样，节目上的 `sayTts` = 时段语气提示 + 清洗后的标记，只给语音。
- `play` 为 `[]` = 不换歌。推荐才给候选：默认 3 个，点了曲风 / 乐器 / 情绪给 5 个，只放前两首；聊天和控制不给歌。
- 点了曲风时，模型选的歌要有网易云曲风证据（钢琴 → 纯音乐 / 轻音乐 / 新世纪 / 古典等）才放；一首都没有时才对「最近听过」放宽一次。
- 暂停、换歌、音量等短句由 `server/intent.js` 直接执行，不打模型。
- 「放到某个房间」由 `server/rooms.js` 在打模型前拦截。
- 已删除的 `segue` 不要加回来。

## 好友推荐和广场：插队

数据都在公用版的 `friends.enc`，个人版经内部口取，账号服务不管这事。

- **好友码**：10 分钟内谁输入都能加（被码主屏蔽的人除外），重新生成作废旧码；只能推给互加了的好友。
- **好友推荐自动插队**：公用版网页每分钟问 `/api/friends/incoming`，个人版服务端每分钟问 `/owner/next` 后 `enqueueNext`，再推 WS `friendQueued` 让网页退回已领好的下一期。报幕只说谁推荐的和附言（`recIntro`），不问、不开麦。每人每天最多被自动插队 3 次（北京时间切日，按真开播算，交出去还没开播的也占名额）；超了或关了「好友插队」，标 `held` 进「好友推荐」列表，点「听」马上插队，不占次数。
- **广场**：所有成员都看得到，只显示称呼；每人每天 3 条，同一首自己 7 天一次；附言和好友推荐同一套检查，判完之前（最多 3 分钟）整条不露出。有新的（20 分钟内）顶上弹提示条「XX 推荐了《Y》 · 听」，配一句固定口播「广场上有人推荐了首歌，要听吗？」（只合成一次）。不点就算了，不打断当前这首；iPhone、驾驶模式、口播正在念、暂停时只弹字不念。广场不占好友插队的 3 次。
- **点一下插队的过渡**：个人版两路音乐交叉渐变 3 秒；公用版一路音乐先 1.2 秒淡出、再 2 秒淡入；iPhone 改不了音量只能直接切。被打断的那首（放了 3 秒以上、离结尾 15 秒以上）记下进度排在后面，插队这首放完从打断处接回（`resumeAt`），不记成跳过、不算重听。
- **口味**：推荐来的歌（`discoveryType` 为 `friend` / `plaza`）的被动信号（听完、跳过、重听）按三成算（`profile.js` 的 `sharedRate`）；自己点的红心 / 不喜欢全算。不当垫场歌、不进 Vera 的对话记录。

---

## 开发规范

- **最小必要改动**，保持现有风格；模块单一职责。
- 音乐源、TTS 一律做成**可插拔**（面向全功能：以后加 QQ 音乐 / 本地文件 / 其他 TTS）。
- 不提交 `.env`、`cache/`、`node_modules/`。
- 敏感信息（Fish key、网易云 cookie）**只放 `.env`**，绝不写进代码 / 日志 / 提交记录。
- 进度写 `docs/progress.md`；本文件只放稳定总览。
- 新增第三方依赖要说明理由、作用、影响。
- 走分支 + PR，`npm test` 通过再合并；流程和截图要求见 `CONTRIBUTING.md`。

---

## 已知风险（动手前必读）

1. **网易云 song_url 硬约束**：很多歌要登录 cookie 才返回真实直链；VIP / 无版权歌即便登录也是 null。
   → 音源可用插件扩展（接口见 `server/sources.js` 文件头、`docs/上手指南.md`）：网易云拿不到时问插件。仓库里不放任何具体音源的接入代码。
   → 必须有 fallback（换一首 / 试听片段 / 跳转）。
   → 搜得太密会被限流（405「操作频繁」）：`ncm.js` 按接口冷却，诊断记 `rate-limited`，别当成版权。搜索要带登录 cookie（服务器上匿名搜索一律 405）；后台备节目、发现池、垫场的搜索排队：相隔至少 1.5 秒、任意 60 秒内连点歌一起不超过 6 个（`NCM_SEARCH_GAP_MS` / `NCM_SEARCH_PER_MIN`；实测连着约 10 个就 405），点歌不排队。同一出口的几个实例合用这 6 个（`ncm-shared.js`：主实例 `NCM_SHARED_SERVE=127.0.0.1:8099`，别的实例 `NCM_SHARED_URL`；主实例优先、405 冷却互通）。`claudio.log` 每分钟一行 `[ncm-rate]` 记接口 × 来源 × 结果。测试别反复重装 / 重放，每次启动都是一串请求。
2. **浏览器 autoplay**：首次必须用户手势触发，之后才能自动连播。iPhone Safari 按元素解锁，第一次点屏幕时三路 `<audio>` 各用静音放一下（`web/app.js` 的 `unlockMediaElements`）；被别的 App 打断后网页自己停住、回来从被打断处接着放，放不起来停在「点一下 ▶ 继续播放」（`web/interruption.js`）。主屏幕 PWA 后台连播有 WebKit 老毛病（bug 261858），推荐在 Safari 标签页里听。
3. **大脑延迟**：一期生成几秒到一两分钟（本地模型超时 150 秒，失败退避重试）→ 后台预备两期；都没备好时先放垫场歌（收藏 + 最近放过），不冷场。慢几乎都慢在预填充：命中前缀缓存时首字约 1 秒；没命中的部分有时只有约 40 字/秒。所以提示词里不变的放前、常变的放后，改顺序前先想缓存。
4. **Fish 计费**：按字符，口播稿控制长度。
5. **版权**：网易云抓直链播放属灰色地带。个人版仅供自用。公用版仅邀请制、需运营者审批；绑定了的人用自己的网易云账号放歌；未绑定账号时，使用运营者配置的默认音源（`PUBLIC_BORROW_OWNER=0` 关掉）；都放不了时问音源插件（有的话）。版权与平台协议风险由部署的运营者承担，出问题要能一键停用。
6. **本地推理依赖自己的机器**：大脑选本地服务时，服务或内网不通会明确报错，不会自动切到云端。语音默认走自建 GPU 机：WSL 节点在外只能走中继（几 KB/s、时断），所以经 Windows 节点开隧道、经跳板调 gpuctl（主机名在 `.env`）；GPU 被别的任务登记占用时明确报错，不抢卡。2026-11-01 起语音档开了 `--compile`：合成比实时快（RTF 约 0.64），3 句口播约 3 秒开口；代价是冷启动约 2 分钟、编译缓存被清后约 3 分钟，Claudio 拉起和首包都等到 240 秒。
7. **音箱**：不接 RAAT，也不装 pyatv。已经出现在本机输出列表里的 AirPlay 只送 Claudio（`exclusive-play.js`，不改系统默认输出）。还没接上的音箱走控制中心，会把整台 Mac 的声音一起带过去。禁播可单条撤销；自动推荐只看禁播清单。说话按钮只转写，再走现有播放指令。单独出声时一次只能放一路：没有交叉淡入，口播和歌先后放。单独出声还没在真音箱上试过。这些只在服务跑在 Mac 上时可用；Linux 服务器上设备菜单关着。
8. **语音不在只放歌**：5090 离线、被别的任务登记占用（冷却中）或合成失败时这期跳过口播，不自动换 Fish（维护者定）；只是在给别人合成（busy）就排队等，不跳过。网页顶栏的语音状态点在出问题时常驻，点开看原因。后台每分钟探测一次并重连隧道，5090 回来后 DJ 自己恢复；探测不调 gpuctl、不 `--force`。gpuctl 拒绝后冷却：被占 10 分钟、连不上 45 秒，期间口播直接跳过（点歌的回复当场带「口播跳过」，网页立刻起歌），不再每段干等约 60 秒；设置页「试听」可绕过一次。

---

## 常用命令

```bash
npm install
npm run ncm          # 起本地网易云 API 实例（外部服务，见 docs/references.md）
npm run dev          # 起 Claudio 服务（默认 :8080）
npm test             # 全部单测（node --test）
```

---

## HTTP / WS 契约

MVP 4 条 → 全功能 6 条：

| 方法 | 路径 | 说明 | 状态 |
|---|---|---|---|
| POST | `/api/chat` | 触发一期生成 / 用户输入（带 nowPlaying）。`chatMode:true` = 聊天模式：多轮对话 + 聊天规则；DJ 自己推的歌插成下一期，回话带 `queued`（公用版回 `when`） | ✅ |
| GET | `/api/now` | 当前在放什么 | ✅ |
| GET | `/api/next?claimId=` | 领取下一期（后台备好的节目）；没备好回 202，备好后 WS 推 `nextReady` | ✅ |
| POST | `/api/episode/started` | `{id, claimId}`：节目真正开声才算数，记播放和推荐 | ✅ |
| POST | `/api/episode/release` | `{claimId}`：领了没放（换心情、停止、过期）就退回 | ✅ |
| POST | `/api/sleep` | 睡眠定时到点：后台不再补备节目、停掉备节目的口播合成；下次领取自动恢复 | ✅ |
| POST | `/api/drive` | `{on}`：网页开 / 关驾驶模式（开着每 20 分钟再报一次，2 小时没报自动失效）。打开时已备好的节目不作废，只把口播改成一句、重新合成（WS `sayRevised`），之后新备的口播只说一句。公用版不走这个，点歌带 `drive:true` | ✅ |
| GET | `/api/episode/:id/voice` | 这期口播的状态：ready / pending / skipped | ✅ |
| GET | `/api/filler?exclude=` | 垫场歌一首（收藏 + 最近放过，优先已缓存的） | ✅ |
| GET | `/api/song-levels?id=` | 音质菜单：这首能要哪几档（拿不准回 null，网页不标灰）+ 现在的档 | ✅ |
| POST | `/api/quality` | `{level}`：音质菜单选一档，只改 `playback.quality`，不作废已备好的节目（开播前按新档重取链接） | ✅ |
| GET | `/api/song-url?id=` | 按现在的档重取一首的链接和实际音质（换档后正在放的接着放、后面几首换链）；本地缓存有这一档就给 `/media` | ✅ |
| GET | `/api/lyric?id=` | 歌词补取（WS 推丢或点歌后现取时，前端按需来要）。带 `full=1` 时走网易云 `/lyric/new`，回逐字歌词 `yrc` 和翻译（个人版 `{lyric, yrc, tlyric}`，公用版 `{lrc, yrc, tlrc}`）；接口不认或备用音源只回 LRC。网页现在一律带 `full=1`（普通歌词也从这里拿，按歌 id 缓存一首一次），服务端按 id 记最近 300 首 | ✅ |
| GET | `/media/:id` | 本地音频缓存里的歌（LRU 400 MB） | ✅ |
| WS | `/stream` | `hello`（epoch / buffered）· `nextReady` · `voiceReady` · `episodesInvalidated`（换口味后旧节目作废）· `sayRevised`（开驾驶模式后备好的下一段口播改短了）· `scheduled`（定时节目，已替前端领取，带 `claimId`）· `sayDraft`（口播稿写完先出文字）· `sayReady` / `sayFailed` · `lyrics` · `ttsLane`（5090 语音档 starting / busy / ready / offline / error）· `handoff`（某台设备开始响，其他设备暂停） | ✅ |
| GET | `/proxy` | 网易云直链同源代理（真频谱 + seek；白名单防 SSRF） | ✅ |
| POST | `/api/fav` | 收藏当前歌（落库进品味）；`remove:true` 取消收藏；回 `tags`（这首歌最有口味的 2 枚标签，浮条用，没打过标签就没有） | ✅ |
| GET / POST | `/api/taste/tags` | 口味标签：GET 每枚标签的自动分 / 手动状态；POST `{tag, state: more\|less\|block\|auto}` 写 `cache/tag-overrides.json`，旧节目立刻作废、1.2 秒没有新调整再重备 | ✅ |
| GET | `/api/favorites` | 当前本机口味曲库数量 | ✅ |
| POST | `/api/favorites/import` | 网易云歌单链接 / ID 合并导入口味曲库 | ✅ |
| GET | `/api/memory` | 读旧长期记忆（迁移后基本只作回滚） | ✅ |
| GET | `/api/notebook` | 笔记本：四栏记忆 + 关系的一个说法（不给数字） | ✅ |
| POST | `/api/notebook` | 记一条（人 / 习惯 / 歌 / 事） | ✅ |
| PATCH | `/api/notebook/:id` | 改一条 / 标「别再提」/ 恢复 | ✅ |
| DELETE | `/api/notebook/:id` | 删一条（真删，备份同步清） | ✅ |
| GET | `/api/weather` | 当前天气 | ✅ |
| GET | `/api/fish-credit` | Fish 余额（key 只在后端） | ✅ |
| POST | `/api/settings/test-pc5090-tts` | 5090 语音试听（设置页「试听」），冷启动要等约 2 分钟 | ✅ |
| GET | `/api/mode` | 网页先问这个：`{mode:'personal', features, chat:{bed, idleMs}, version}`，决定露出哪些控件、加载哪个播放引擎（公用版回 `public`）；`version` 在设置 / 账号面板角落显示。公用版另开合并首屏口 `GET /api/boot`（一次返回 `mode + me + claim`） | ✅ |
| GET | `/api/status` | 健康检查 + 节目缓冲（`buffered` / `epoch` / `generating`）。`tts.model` 在 5090 时是音色名，在 Fish 时是模型名；`tts.lane` 是语音档现在的状态（state / message / degraded / cooldown） | ✅ |
| POST | `/api/voice-diag` | 网页没念口播时报原因（`reason` / 设备名 / 语音元素 readyState·networkState / 页面在不在后台 / 状态点），服务端记一行 `[voice-skip]`；只收白名单字段 | ✅ |
| GET | `/api/outputs` | 播放设备菜单 | ✅ |
| POST | `/api/outputs` | 切换播放设备 | ✅ |
| POST | `/api/outputs/alias` | 给设备起房间名；空名字表示恢复原名 | ✅ |
| POST | `/api/outputs/bluetooth-settings` | 打开系统蓝牙设置（设备菜单「蓝牙…」） | ✅ |
| GET | `/api/bans` | 禁播清单 | ✅ |
| POST | `/api/bans/remove` | 撤销一条禁播。不要用 DELETE 带 body | ✅ |
| POST | `/api/voice` | 短语音转写，文字再走 `/api/chat`。先走常驻的短句识别（`ASR_FAST_URL`），不通退回转写网关（`ASR_BASE_URL`）。录音不进日志 | ✅ |
| POST | `/api/exclusive/play` | 把一首或一段口播单独送到已接上的输出 | ✅ |
| POST | `/api/remote/play` | 家里语音助手点歌。只收本机和 `REMOTE_ALLOW` 里的地址。`where` 指定房间时送到对应音箱，开发板只返回直链 | ✅ |
| POST | `/api/remote/control` | 同上来源。`pause` / `resume` / `next` / `previous` / `stop` / `volume_set` | ✅ |
| GET | `/api/playback` | 多设备接力：服务端记的当前歌、进度（在响时按时间往前推）、后面几首、哪台在响；直链先刷新 | ✅ |
| POST | `/api/playback` | `{deviceId, deviceName, playing, song, position, queue, takeover}`：设备上报；开始响时 WS 推 `handoff`，别的设备自己停。`takeover` 只有听众刚在这台点了播放 / 下一首 / 点歌时为 true；心跳（false）抢不走 30 秒内还在报的另一台，回 `{yield:true, deviceId, deviceName}` 叫它自己停。不带 `takeover` 的老网页照旧 | ✅ |
| POST | `/api/playback/sound` | `{deviceId, deviceName}`：听讲 / 有声剧在这台开始响。歌的进度不动，只把「谁在用」换成这台；WS 推 `handoff`（`source:'long'`），别的设备电台、听讲、有声剧都停 | ✅ |
| GET | `/api/friends` | 好友互荐：自己的好友、收到的、发出的（发出的不给看被跳过）、今天还能推几首、今天还剩几次插队（`insertsLeft`）。个人版转给公用版内部口（`FRIENDS_URL`），没配回 404 | ✅ |
| POST | `/api/friends/:action` | `code` 生成好友码（10 分钟内谁输入都行）· `add {code}` · `remove / block / unblock {id}` · `profile {nick, accept, insert}`（`insert` = 好友插队开关）· `recommend {to, song, note}`（附言 ≤30 字，本地规则不过整条不发）· `like {rec}`；个人版另有 `played {rec}`（歌真响了才报）。公用版另有 `incoming`（每分钟问有没有该插队的，回 `{song}` 带报幕）、`take {rec}`（列表里点「听」，回 `{song}`） | ✅ |
| GET / POST | `/api/plaza`、`/api/plaza/post`、`/api/plaza/remove` | 广场：`{posts, mine, dayLeft}`；推荐到广场（公用版 `{songId, note}`，个人版 `{song, note}`）；撤回自己的。公用版另有 `/api/plaza/take {id}`（回 `{song}`） | ✅ |
| GET | `/api/plaza/ask` | 广场提示那句口播：公用版直接回 mp3，个人版回 `{url}`；语音不在回 204 | ✅ |
| POST | `/api/insert` | 个人版点一下插队：`{kind: 'plaza'\|'friend', id}`，服务端取歌做成一期回 `{episode}`，网页交叉渐变放、放完接回 | ✅ |
| POST | `/api/events` | 网页上报行为。`play_heartbeat`（每 30 秒）和 `play_stopped`（点停止 / 点不喜欢）只进听歌账本、不进流水日志也不打分；`play_completed` / `skip` 带 `playId`、`deltaSec`、实听的 `listenedSec`；`undo_dislike` 解开禁播并撤掉那条不喜欢；`dislike` 回 `tags`（浮条报标签名用） | ✅ |
| GET | `/api/stats` | 听歌统计：today / week（含 7 天柱）/ total / discoveries / likeRate / topArtists / busyHours | ✅ |
| GET | `/api/podcasts` | 每周听讲：期列表 + 下两期预告 `upcoming`。公用版需鉴权、只读已通过内容检查的脱敏期数、不含试音/私有字段 | ✅ |
| GET | `/api/podcasts/:id` | 单期听讲详情（提要、真实时间戳章节、中英文名词卡、论文来源清单、音频地址；公用版剥离私有字段，未过审 404） | ✅ |
| GET | `/api/podcasts/:id/audio` | 单期听讲音频流（默认 64k AAC `.m4a` `audio/mp4` + faststart，兼容旧 `.mp3` `audio/mpeg`；支持 Range 拖动；公用版需鉴权并复用 `/media` 同套并发与带宽限流） | ✅ |
| POST | `/api/podcasts/:id/beacon` | 公用版匿名听讲里程碑打点（仅 `play_start` / `50%` / `90%`，加盐哈希去重聚合，不落个人明细、不扣额度；`authRadio` 保护，`drama_only` 回 404） | ✅ |
| POST | `/api/podcasts/:id/progress` | 保存听讲播放进度、倍速与是否听完（只个人版，写 `podcasts/progress.json`；公用版 404） | ✅ |
| GET | `/api/dramas`、`/api/dramas/:dramaId` | 有声剧目录与详情（按可见章号防剧透过滤章节与人物）；个人版靠内网边界开放，公用版经只读 `PUBLIC_DRAMAS_DIR` 实时直查 hub（`verify(..., { fresh: true })`）严格校验布尔 `drama === true`，凭据缺失/hub 不通/未授权一律回 404「不存在」 | ✅ |
| GET / HEAD | `/api/dramas/:dramaId/chapters/:chId/audio`、`/characters/:charId/voice/:voiceId`、`/trailer/:variant` | 有声剧音频、角色预录声音与预告片流（Range 206、4 倍码率限速、`private, no-cache`、访问审计记录真实客户端 IP；并发个人版 8 / 公用版 4） | ✅ |
| GET | `/api/dramas/:dramaId/cover/:slot`、`/chapters/:chId/cover`、`/characters/:charId/avatar` | 有声剧封面与人物头像（经权限与路径校验、`private, no-cache` 保留 ETag 304，无静态直链） | ✅ |
| POST | `/api/dramas/:dramaId/chapters/:chId/progress` | 保存有声剧章节播放进度与倍速（1.0× / 1.25×；个人版写 `dramas/progress.json`，公用版按成员写入各自 `memory.json` 的 `dramaProgress`、随停用删除清除） | ✅ |
| GET | `/api/taste` | 读用户口味档案（标签偏好见 `/api/taste/tags`） | 未实现 |
| GET | `/api/plan/today` | 今日节目编排 | 未实现 |

### 同一台机器上的网易云共享名额（`server/ncm-shared.js`）

同一台机器上的 `claudio`（个人版）和 `claudio-public`（公用版）走同一个出口 IP，网易云按搜索总数限流，所以搜索名额合在一起算。主实例管名额，别的实例来要。只听本机，不经 8090（8090 经反向代理对内网开着）。

| 方 | 环境变量 | 说明 |
|---|---|---|
| 主实例 | `NCM_SHARED_SERVE=127.0.0.1:8099` | 开名额服务；自己的搜索照旧走本进程队列（每分钟 `NCM_SEARCH_PER_MIN`=6，间隔 1.5 秒，点歌直接发） |
| 别的实例 | `NCM_SHARED_URL=http://127.0.0.1:8099` | 每次搜索前来要名额；不要设 `NCM_SHARED_SERVE` |

| 方法 | 路径 | 请求 | 回复 |
|---|---|---|---|
| POST | `/slot` | `{"kind":"chat"\|"background"}` | `{"ok":true}` 放行；`{"ok":false,"retryMs":N}` 过 N 毫秒再要；`{"ok":false,"coolingMs":N}` 网易云冷却中，这段时间别搜 |
| POST | `/cooldown` | `{"ms":N}` | `{"ok":true}`。别的实例碰到 405 报过来，主实例跟着冷却 N 毫秒（最长 30 分钟） |
| POST | `/tts` | `{"text":"纯文字 ≤100 字"}`（可带语气提示和演出标记，整串 ≤400） | 主实例语音是 pc5090、通道 ready、没在合成 / 排队 / 拉起 / 探测、隧道开着时，低优先级念一句（超时 20 秒），回 `audio/mpeg`；否则 409 `{"skip":true}`。不开隧道、不调 gpuctl。主实例要念时直接停掉这一句（主实例优先） |
| GET | `/tts/status` | 无 | 主实例语音档此刻是否热态空闲（`{"ttsIdleReady":true\|false}`，12 秒缓存只读探测，不开隧道、不调 gpuctl）；公用版据此在休眠时直走预合成短句包 |
| POST | `/tts/wake` | `{}` | 公用版在 `PUBLIC_TTS_WAKE=1`（默认开）时发低优先级异步预热；仅当 GPU 整卡空闲、无占卡/排队、游戏模式关且距上次冷启 >30 分钟时非阻塞拉起，绝不抢占 |
| POST | `/guest/search` | `{"keywords","limit"}` | 公用版未绑定账号时搜歌：按别的实例算名额（主实例优先，最多 6 − reserve），等不到 503 `{"busy":true}` |
| POST | `/guest/song-url` | `{"id","level","title?","artist?","duration?"}` | 公用版未绑定账号时取播放地址；放不了且给了歌名就问音源插件。每分钟最多 40 次 |
| POST | `/guest/find` | `{"ncmId?","title","artist","duration?","level"}` | 只问音源插件（绑定的人自己放不了时用） |
| POST | `/guest/lyric` | `{"id"}` | 插件歌曲的歌词 |
| POST | `/guest/levels` | `{"id"}` | 音质菜单：这首按运营者的账号能要哪几档（没绑定的人用） |
| GET | `/guest/podcasts` | 无 | 公用版只读听讲列表（只含已过审脱敏期数与过滤后的下两期预告） |
| GET | `/guest/podcasts/:id` | 无 | 公用版单期听讲脱敏详情（未过审回 404） |
| GET / HEAD | `/guest/podcasts/:id/audio` | `Range?` | 公用版单期听讲音频流（支持 Range 206 / 416，公用版复用 `/media` 限流） |

`/guest/*` 只回歌的信息和播放地址，只搜歌、取地址，不碰播放记录、收藏、记忆、音频缓存。公用版设 `PUBLIC_BORROW_OWNER=0` 关掉。

规则：两边合起来任意 60 秒不超过 6 个、任意两次隔 1.5 秒；主实例有搜索在排队时不给别人；别的实例（点歌也算）最多用到 6 − `NCM_SHARED_RESERVE`（默认 2）= 4 个。非本机来源、非 POST 回 403。名额服务不通（主实例重启）时别的实例按自己的上限搜。
