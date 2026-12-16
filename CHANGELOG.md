# Changelog

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 2.3.3 — 2026-12-16

顶栏那个方框现在就是**「启用」**：三个平台各一个，关掉 = 不出现在模型选择器里、请求也不再转发。

### 为什么又改了一次

2.3.2 把方框标成「账号池」，把可见性开关挪进了「模型」页签。语义是对的，但用户找不到——
他要的是"关掉码道"，而顶栏那个方框看上去仍然是干这个的。两次反馈都指向同一件事：
**顶栏的方框必须就是平台开关**。既然如此，就把它做成那个开关。

账号池开关不丢：「账号」页签里本来就有「启用账号池」这个带文字的开关，顶栏那格原本是它的
重复入口。现在职责不再重叠：

| | 在哪 | 关掉的效果 |
|---|---|---|
| 平台「启用」 | 顶栏每一格 | 整组模型从选择器消失 + 请求不再转发（账号/凭证/勾选全保留） |
| 账号池 | 账号页签 | 只用单账号、不轮转；模型照样可选、请求照样发 |

### 改法

- `shim.mjs` 新增 `platformEnabled(platform)`：在 `/models` 与 `/chat/completions` 之前
  拦截，回 **400 `platform_disabled`**（不是 403/503——那两类到宿主会被判成凭证问题，
  界面上显示「API 密钥无效」，与真实原因无关），文案里写清是哪个平台、怎么恢复。
  守卫在取号之前，所以关闭的平台连 `accounts()` 都不会被问一次。
- 客户端：顶栏复选框 `checked = row.visible`，标签「启用」；
  移除「模型」页签里 2.3.2 加的那个重复开关（同一件事两个入口迟早不同步），
  改成平台关闭时的一行说明；`tab.switchPool` / `tab.poolLabel` / `models.visible*` 等
  已无引用的文案键一并删掉，2.3.2 的死 CSS 也删掉。
- 服务端原本就有：`hiddenPlatforms` 偏好、`POST /platform-visibility`、adapter 的
  `isVisible` ——2.3.3 只是把它们接到用户真正会点的那个方框上。

### 验收

- `test/platform-disabled-shim.mjs`（新增，真起 shim 打随机端口）：关闭平台 400 +
  错误码 + 文案可照做 + 连取号都不发生；开着的平台 200；未知路径 404；缺 Bearer 401；
- 全量 14 个测试文件全过。

## 2.3.2 — 2026-12-16

「码道都没勾选，会话的模型选择器里怎么还有码道」——**顶栏那个方框不是"启用平台"，是账号池开关**，
而当时根本没有"平台可见性"这件事。

### 现象与实测

用户取消勾选码道那一格的方框（`prefs.json` 里 `poolEnabled` 只剩
`["officeace","deveco"]`，确实关掉了），会话的模型选择器里码道仍然列着
`GLM-5.3-Flash`、`DeepSeek-V4.1-Flash-1017`、`Kimi-K3.1-Pro` 三条。

核对真实目录与偏好吧：码道目录共 **9** 个模型（`catalog.json`），选择器里只出现 **3** 个，
而这 3 个恰好是 `enabledModels.codearts` 里还活着的三条（第四个 `Qwen3-VL-235B` 早已不在目录）。
也就是说过滤是好的、实时的——**错的不是过滤，是那个复选框承担了用户没想到的语义**。

### 改法

1. **新增「在模型选择器里显示该平台」总开关**（每条 provider 独立，默认显示）。
   关掉 = 整组模型从 DSH 的模型选择器里消失；provider 不撤销注册（卡片是它自己的入口），
   账号、凭证、逐模型勾选、积分读数全部保留，随时能再打开。
   存储是 `hiddenPlatforms: string[]`（存"隐藏清单"，新增平台默认可见）。
   adapter 的 `buildModels()` 拿到 `isVisible()` 为假时直接交空目录——与 `hasAccount`
   是两条独立的理由，一个"发不出去"，一个"用户就不要它"。
2. **账号池那个方框补上可见文字标签「账号池」**。之前只有一个方框 + `title` 悬停提示，
   又正好长在平台名右边，几乎一定被读成"启用这个平台"。
3. **修掉「全不选」按钮与汇总行的语义倒错**（2.2.3 改成三态时漏改的文案）：
   - 按钮写着「不限（全部开放）」，实际写入 `[]`，而 `[]` 现在是"一个都不选"——
     名字与行为正好相反。改成「全不选」。
   - 汇总行把 `[]` 印成「不限制：该平台全部模型都开放」，与"一行都没勾、选择器里也一个不出"
     正好相反。改成「一个都没选：该平台的模型不会出现在选择器里」。
   - 计数改成只数**目录里真实存在**的模型：清单里留着已下线的 id 时，以前会显示
     "已勾选 4 个"配着 3 行模型。

### 验收

- `test/platform-visibility.mjs`（新增）：默认全可见、只认真平台 id、去重、不动模型三态；
- 全量 13 个测试文件全过；
- 卡片上「模型」页签切到码道，关掉总开关 → 选择器里码道整组消失（无需重启，adapter
  每次 `listModels` 重算）；再打开 → 原样回来。

### 涉及文件

`lib/prefs.mjs`（`hiddenPlatforms`）、`lib/adapter.mjs`（`isVisible`）、
`lib/index.mjs`（`platformVisible`、`POST /platform-visibility`、status 的 `visible`）、
`lib/client/index.js`（顶栏标签、模型页总开关、三处文案）、`test/platform-visibility.mjs`。

## 2.3.1 — 2026-12-16

修「果办客户端里是 1453，插件卡片停在 2294」——**卡片显示的是三天前的缓存快照**。

### 根因（三层，叠在一起）

1. **客户端只在"缺数字"时补刷 live**。2.2.1 加的 `creditsMissing()` 判断的是
   `credits === undefined`，而缓存里**永远有**上次的数字（这里是 12-13 16:54 读到的
   2293.63）。于是打开页面、60 秒轮询都只拿到旧缓存，从来不触发刷新。
   实测同一时刻云端是 `1452.81 / 4550`，与果办客户端显示的 1453 完全一致——
   解析没错，是**没有去读**。
2. **三个平台的 live 读并发落盘互相覆盖**。各自"读盘 → 合并 → 写盘"，后写的那份
   带的是它启动时读到的旧快照，会把刚刷到的新值写回旧的；重启后又变回 2294。
3. **同一平台的 live 读会被三个入口同时触发**（`/status` 的后台踢、卡片打开的
   `/refresh-credits`、`/status?live=1`），同一份数据打上游多遍。

### 改法

- 客户端：`creditsMissing` → **`creditsStale`**，按 `creditsFetchedAt` 的年龄判断
  （`CREDITS_STALE_MS = 60s`）：首屏、每次 60 秒轮询、以及「同步登录态」之后，
  只要发现旧了或缺数字，就立刻 `POST /refresh-credits` 并更新状态（实测约 0.2s）。
- 输入框胶囊：同样按 `creditsFetchedAt` 判断，旧了就只补刷**自己所属的平台**。
- 服务端：所有积分落盘走同一条 Promise 队列（`persistCreditsCache`），读盘也发生在
  队列里，合并永远基于上一次的完整结果；同一平台的 live 读按 `liveCreditsInFlight`
  合并成一个 in-flight Promise。
- 每份读数统一盖 `fetchedAt`（Deveco 原本没有）；`/refresh-credits` 支持 `platform`
  参数只刷一个平台。
- 卡片积分列多一行「读取于 12/16 14:57」：积分是某时某刻的快照，标出来就不会再
  把缓存值当成实时值。

### 实测（真实账号，临时 profile 不改线上数据）

| 步骤 | 果办积分 | fetchedAt |
|---|---|---|
| `GET /status`（缓存，冷启动） | 2293.63 / 4550 | 12-13 16:54 |
| `POST /refresh-credits {platform:"officeace"}`（209ms） | **1452.81 / 4550** | 12-16 14:57 |
| 下一次 `GET /status`（缓存） | 1452.81 / 4550 | 12-16 14:57 |

与果办客户端同一时刻的 1453 / 4550 一致。3 个并发 live 刷新合计 96ms（合并成一次上游读）。
新增 `test/credits-freshness.mjs`，共 12 个测试全过。

## 2.3.0 — 2026-12-14

新增第三个平台 **Deveco Code**，与前两个同构（第三条 provider 路由、账号池、
逐模型勾选、图片输入能力、额度读数）。

### 它是怎么接进来的

Deveco 不像码道那样有独立的账号体系，也不像果办那样把凭证放 Windows 凭据管理器：
它的登录态由 **DevEco Code 官方客户端**持有，本插件**只读**，不写、不续期。

凭据是两个文件、两层 AES-256-GCM 加密：

```
~/.config/deveco/keys/kek-vN.bin   32 字节 KEK（明文）
~/.config/deveco/token.dek         用 KEK 加密的 DEK
~/.config/deveco/token.enc         用 DEK 加密的 JWT（1556 字符）
~/.local/share/deveco/auth.json    用 DEK 加密的 accessToken（136 字符）
```

### 三个实测踩出来的坑

这三个都不是"看文档能知道"的事，写在这里免得以后重踩：

1. **Bearer 必须用 accessToken，不能用 JWT。**
   登录态里 JWT 看着更像令牌（1556 字符、三段、带 claims），但拿它发请求得到
   `errorCode:5002 Request parameter error. authorization length is greater than 1000.`
   ——服务端对 `Authorization` 有 1000 字符硬上限。136 字符的 accessToken 才是给
   网关用的，JWT 只用于本地解析 userId。

2. **对话必须 `stream:true`。**
   传 `false` 会被拒：`Stream Chat request for Model Service error: argument stream is false`。
   所以 `openDevecoChat` 强制覆盖成 `true`，不管调用方传了什么。

3. **少了 `Chat-Id` / `Session-Id` 会被拒。**
   报错文案是 `SSE request missing header:X-DevEco-Task or Chat-Id`，但
   `X-DevEco-Task` 本身有长度限制（写长了报 `is too long`），`Chat-Id` 没有——
   用 `Chat-Id`（无横线 UUID）。

另外 `token.dek` 的密文字段叫 **`encryptedDek`** 而不是 `ciphertext`（官方客户端两个
不同编码函数产出的），复用同一个形状校验会让整个登录态被判成"没登录"。

### 额度

`POST /sse/codeGenie/queryUsageQuota` 返回按小时/周/月三档的配额，每档下面是
逐模型的 `{total, used, remaining}`。各模型给的是**同一份池子**的不同口径（实测
每个模型都是同一个数），所以整体取最大值而不是相加——相加会把 5 亿算成 100 亿。

Deveco 没有签到活动（额度按小时/天自动重置），所以 `checkInAccount` 对它直接返回
`skipped`，卡片上也不显示签到那一列。

### 联调阶段修掉的四个问题

合并前在真实 DSH 里逐个跑通时暴露出来的，都是"单测看不出来、只有真跑才现形"的：

1. **切到 Deveco 页就整页白屏。**
   `enabledSet` 可以是 `null`（= 不限制，全选），模型页却直接读 `enabledSet.size`。
   前两个平台的 prefs 里碰巧都存了具体清单，从没走到 `null` 分支；新平台第一次
   落地时的默认值恰好是 `null`，于是 `null.size` 抛 `TypeError`，React 卸载整棵树。
   这个 bug 在加 Deveco **之前就在**，只是没人踩到。

2. **积分那一格显示「—」。**
   `creditNumbers()` 只认 `{total:{…}}` 与 `{total,used,remain}` 两种形状，而
   Deveco 是 `{hourly, primary:{total,used,remaining}}`——字段叫 `remaining`
   而不是 `remain`。另外它的量级是 5 亿 token，直接打印会把表格撑变形，所以新增
   `formatCredits()`：过万缩写为「万/亿」，剩余用四位有效数字（`4.9995亿 / 5亿`），
   既不出格也能看出"几乎没消耗"。

3. **对话报 `Stream ended without finish_reason`。**
   两个原因叠在一起：
   - **凭证形状**：shim 传给 `openDevecoChat` 的是 `account.deveco` 对象，而函数
     按字符串拼接头部，得到 `Bearer [object Object]`。上游对无效令牌返回的是
     **HTTP 200 + 错误 JSON**，旧代码只看 `response.ok` 就当"成功开流"，把一个
     空流透传给宿主。
   - **SSE 被"整理"坏了**：原来的透传逐行重组（跳过 `id:` 行、每行补 `\n\n`、
     末尾再补一个 `[DONE]`），把空行也当成事件吐出去。上游本身就是标准 OpenAI
     SSE，一个字节都不该改——现在改为与果办相同的原样字节透传。

   另外顺手让 `classifyDevecoFailure` 先剥离两种 200 错误壳
   （`{errorCode,errorMsg}` 与 `{error:{message}}`）再匹配，这样"令牌失效"
   会如实报成 401 而不是超时。

4. **错误边界没生效。**
   上一轮加的 `SafeCard` 只包了旧插件页，`settings.section` 注册的仍是裸
   `HuaweiCard`，所以真出问题时还是纯白屏（而不是我承诺的错误提示）。现在两条
   注册路径都走 `SafeCard`。

这四条都在真实链路上验证过：起真 shim + 用 OpenAI SDK 打它（DSH 走的就是这条
路），两个模型都能拿到 `finish_reason: stop` 与非空正文。

### 顺手做的两处收敛

- 三处散落的 `platform === 'codearts' ? A : B` 凭证判断收敛成 `hasCredentialOf()`。
  以前每加一个平台要在五六个地方各改一遍，漏一处就是"有账号却显示没有凭证"。
- 诊断面板的"上游主机"与"倍率来源"从三元表达式改成表（`PLATFORM_HOSTS`）。
  原来的写法会把第三个平台显示成"果办的主机"，一个纯展示错误却会误导排查方向。

### 测试

- `test/intro-and-order.mjs` 与 `test/settings-polish.mjs` 里两条断言原本写死了
  `['codearts', 'officeace']`，改成"码道在前且两份清单数量一致"。它们要守的是
  "宿主与客户端的平台清单不许漂移"，不是具体几个平台。
- 11 个测试全过。

### 已知限制

- **不续期**：accessToken 过期后需要重开 DevEco Code（它会自己续），本插件只读不写。
- **倍率永远是空**：上游额度接口只给总量/已用/剩余，没有 per-token 单价，所以
  卡片上不显示倍率——这不是"还没实现"，是"上游确实不给"。
- `Qwen3_5_397B_A17B_w8a8_single` 预置进黑名单：它的 `tool_call_mode` 是 `none`，
  而 DSH 每一轮都带工具，选它必然失败。

## 2.2.4 — 2026-12-13

把导航图标换成**单色线稿**，与设置页左侧其它图标（技能、WorkBuddy…）同一套视觉语言。

原来的图标是一张 128×128 的 data-URI 位图：蓝色圆角底板 + 两条白杠 + 绿色对勾。
在单色导航栏里它是唯一带底板的彩色块，而且图片是独立文档，**拿不到页面的
`currentColor`**——浅色主题下深色图标、深色主题下浅色图标这件事根本做不到，只能
二选一，换主题必有一半场景看不清。

改法：

- 字形**内联 `<svg>`**（`viewBox 0 0 24 24`），描边取 `currentColor`：颜色直接继承
  所在容器，导航项与卡片标题栏都能自动对上，两套主题都不用维护第二份资源；
- 造型沿用原来的语义——上方两条横杠是码道与果办两个平台，下方一点表示汇入同一条
  DSH 路由。去掉底板、去掉品牌蓝与对勾绿；
- 卡片标题栏用同一个字形（22px），不再单独维护一张位图；
- `icon.svg`（插件管理器列表用，宿主以 `<img>` 渲染，无法继承颜色）改成中性灰
  `#8a8f98` 的单色线稿，浅色与深色背景上都看得见。

新增 `test/icon-monochrome.mjs`：断言图标是内联字形、用 `currentColor`、不含
base64 位图与任何品牌色/渐变底板，共 10 个断言。测试总数 11 个，全过。

## 2.2.3 — 2026-12-13

修「果办保存模型后，选择器里还是把所有模型都列出来」。

### 三个原因，逐个修

1. **「全不选」被读成了「不限制」**。`enabledModels` 的旧语义里 `[]` 既表示"没限制"
   又表示"一个都不选"，于是卡片上点「全不选」再保存，选择器反而列出**全部**模型。
   现在改成三态：`null` = 不限制、`[]` = 一个都不选、数组 = 只这些。旧档（没有
   `enabledModelsVersion` 标记）里的空数组仍按"不限制"读，升级不会把选择器清空。

2. **未确认的内部变体混进了选择器**。果办目录里除了官方广场确认的 5 个模型 + 4 个
   预置档，还有网关 `/v2/models` 多报出来的 11 个内部变体（`glm-5.2-router`、
   `kimi-k3.1-pro`、`qwen3-32b`、`deepseek-v4.1-flash-qianfan`…）。卡片里它们本来
   就在「未确认」折叠组里，但"不限制"模式下适配器把它们一起交给了选择器——用户看到
   的就是截图里那批没有倍率的怪名字。现在**不限制时只列广场确认过的模型**；只有用户
   显式勾选了某个未确认模型，它才会出现在选择器里。

3. **同一个模型出现两次（大小写重复）**。广场给 `GLM-5.4`、网关给 `glm-5.4`，合并后
   是两个条目。`ModelCatalog.replace()` 现在按 id **忽略大小写**去重，保留先到的那个。

### 实测（临时 profile，真实插件 + 真实目录）

| 保存的值 | 选择器里的果办模型 |
|---|---|
| `null`（默认/不限制） | 9 个：5 确认模型 + 4 预置档，**没有** `-router` 之类的变体 |
| `[]`（全不选） | 0 个 |
| `["glm-5.3","kimi-k3"]` | 正好 2 个 |

新增 `test/enabled-semantics.mjs` 锁住三态与旧档迁移，共 10 个测试。

## 2.2.2 — 2026-12-13

修两个果办显示问题：**同一个账号被记成两条**、**积分只算套餐没算赠送**。

### 1. 一个账号显示成两个

现象：卡片上果办出现两个账号，一个正常（`newshawn2025`，有积分），另一个是
`HSTA46JGQLR5O47OV09O` 这种大写串、积分永远是 `—`，但用户只登录过一次果办。

根因有两条，叠在一起：

1. **身份 id 取法不一致**。桌面端「同步登录态」写下的 providerState 有 `user_id`
   （`6ef3ef4…`），而扫码登录换来的 STS **没有** `user_id`，旧代码于是退到用 AK
   派生 id（`HSTA…`）。同一个账号因此被记成两条记录。
2. **`refreshOfficeAceGateway()` 用替换而不是合并**写回 `officeAce` 字段，把同步时
   抄下来的 `iam` / `refresh` 抹掉了——于是扫码登录过来的那条永远读不到云端额度。

改法：

- `resolveIdentity('officeace')` 改为**先问云端**（`/v1/subscription/resources` 的
  `subscriber_user_id`，与 providerState 的 `user_id` 同值），拿不到才退回 AK；
- `refreshOfficeAceGateway()` 改成合并写，保留 `iam` / `refresh`；
- 新增 `reconcileOfficeAceAccounts()`：启动同步后与每次登录成功后各跑一次，用
  OAuth 凭证把 AK 键的记录问出真实 `subscriber_user_id`，若已存在同名记录就合并
  （凭证互补：OAuth 续期凭证、网关、IAM 全带过去），然后删掉多余那条，并顺手清掉
  `credits.json` 里失效 id 的缓存条目。

### 2. 积分显示 500，实际 2902.18

根因：`/v1/subscription` 的 `skus[].quotas` 只是**套餐**额度（体验版 500），而账号
真实余额还包含赠送积分（新用户福利 4000、每日签到 50…），它们放在 `bonus_skus` 里。

并且 `bonus_skus[].current_value` 的语义是「**已消耗**」，不是「已领取」：
实测新用户福利 `points=4000`、`current_value=1597.82`，官方客户端显示剩余 2902.18
= `(4000 − 1597.82) + (500 − 0)`。所以：

```
total = Σ quota.sku_value      + Σ bonus.points
used  = Σ quota.current_value  + Σ bonus.current_value
```

现在卡片显示 `2902.18 / 4550`，与官方客户端一致；额度分组里也多了一条「赠送积分」，
余额构成看得见。

顺带修掉签到误判：以前用 `current_value >= points` 判断"今天签过没有"，而领了但还
没用掉的记录 `current_value` 是 0，会误判成没签、接着重复领取（上游回
`OfficeAce.11020001 内部服务器错误`）。现在以 `bonus` 记录的 `effective_time` 是否
落在今天为准，并把 `11020001` 当作"已领"处理。

## 2.2.1 — 2026-12-13

只做性能：**打开设置页不再转圈，点每一个按钮不再等好几秒**。

### 根因（两条，都是结构问题）

1. **写路由同步等一份"完整状态"**。`/enabled-models`、`/images`、`/pool`、`/save`、
   `/checkin`… 十几条写路由的返回值里都带 `status: await statusSnapshot()`，
   而 `statusSnapshot()` 里的 `creditsForPlatform()` 是**逐账号打上游**读积分
   （云端一次 300~500ms，失败还要退回本机控制面再试一次），且当时是 `for … await`
   串行。于是"改一个勾选"要等全部账号的积分重拉一遍。
2. **读一次凭据要 16 秒**。果办的 provider-state 在 Windows 凭据管理器里是
   "索引 + N 个 chunk"分块存的，`readChunkedCredential()` 原来**逐条**起
   PowerShell 读，每条 1.5~2 秒；实测 8 条 = **16.3 秒**。STS 过期后每次补证都会
   踩到（自动签到、同步登录态、任何一次 live 读数）。

### 修法

| 改动 | 效果（真实 HTTP 计时，插件真跑起来） |
|---|---|
| `statusSnapshot()` 默认走 `creditsMode: 'cache'`：只用内存/磁盘快照，**零网络** | `/status` 打开页面：**4 ms**（冷启首次 135 ms） |
| 所有写路由改为返回缓存快照 | 每次点击（勾选/图片/pool/自动签到/成员）：**4~7 ms** |
| live 读只留给 `/status?live=1`、新增的 `/refresh-credits`、后台刷新 | 显式刷新：**310 ms** |
| 后台刷新带 120s TTL + 同平台单飞 + 并发读（`Promise.allSettled`） | 轮询不再每次都打上游 |
| `readChunkedCredential()` 改为**一次** PowerShell 读全部 chunk | 凭据重读 **16.3s → 4.2s**（并非常态触发） |
| STS 过期优先走 OAuth 续期（HTTPS，约 0.3s），失败才读凭据管理器，且带 5 分钟冷却 | 不会每次请求都去等 4 秒 |
| `AccountStore.load()` 记忆化；客户端首屏先拿缓存快照，缺积分再单独补刷一次 | 不再每次快照都读 7KB 文件；页面不会因为等积分而卡在骨架 |

`test/no-blocking-status.mjs` 把这条约定钉住了：以后谁再写回无参
`statusSnapshot()`、或在缓存分支里加网络/起 PowerShell，测试先红。

## 2.2.0 — 2026-12-13

三件事：**果办不用打开桌面端也能读到额度**、**两个平台都能签到且能自动签到**、
**果办倍率改走云端全量口径**。

### 1. 果办：云端直连（不再依赖桌面端在跑）

2.1.0 之前，果办的额度/签到/倍率/活动全部走**本机**控制面
（`https://127.0.0.1:3004` + `oc_sid` cookie）。代价是必须开着果办桌面端：一关掉，
卡片上的果办积分就只剩上一次的磁盘快照，签到按钮也点不动。

桌面端自己也是调云端，日志（`~/.office-claw/runtime/data/logs/api/`）把上游地址
原样记着。现在的做法是：从 `providerState`（本来就会读的 Windows 凭据管理器条目）
里取出 IAM 凭证（`credential` / `credentialV3` 的 access / secret / sts_token /
project_id），**用同一套签名直接调云端**：

| 用途 | 端点 | 算法 |
|---|---|---|
| 额度 + 套餐 + bonus（**签到状态**） | `{modelgw}/v1/subscription` | `V11-HMAC-SHA256` |
| 倍率（含时段折扣规则） | `{modelgw}/v1/model-token-rates` | `V11-HMAC-SHA256` |
| 活动清单 | `{modelgw}/v1/subscription/activity-detail` | `V11-HMAC-SHA256` |
| 领取当日签到 | `POST {modelgw}/v1/subscription/bonus/claim` | `V11-HMAC-SHA256` |
| 订阅资源（倒计时口径） | `agentarts.{region}.myhuaweicloud.com/v1/subscription/resources` | `SDK-HMAC-SHA256` |

**两个地址面认不同算法**，这是本次最容易踩空的地方：用错算法时上游的报错不是
"算法不对"，而是 `APIG.0624 Unsupported signature algorithm` 或
`APIGW.0301 failed parse aksk format`。`lib/sign.mjs` 新增的
`signHuaweiRequestV11()` 是逐字节对着官方客户端实现校准出来的（V11 的 canonical
request 有四处与常见文档不同：换行连接、每组 header 后补换行导致连续两个换行、
path 每段 encode 且补尾斜杠、派生密钥是"AK 当 key、SK 当数据"的两步 HMAC）。

本机控制面保留为兜底：STS 一天一换，过期而桌面端还开着时仍能立刻读数。

### 2. 签到：两个平台都有，且能自动签

**码道也有签到**（2.1.0 的注释"码道没有对应概念"是错的）。它不是独立接口，而是
`/v1/ops/*` 里的一条活动：

```
GET  /v1/ops/delivery?channel=IDE   -> items[] 里 extra.triggerEvent === 'user.login'
POST /v1/ops/claim                  -> { campaignId, idempotentKey, channel:'IDE' }
```

识别键用 `triggerEvent`，**不写死 campaignId**（活动编号会换）。这两个端点
**不签名**，只带 `x-auth-token`（官方 IDE 就是这么发的）；本插件先按官方形状发，
被拒 401/403 再补一次 AK/SK 签名重试，以兼容两种网关配置。

**自动签到**（默认开，卡片「每日签到」块右侧开关 + 今日进度）：

- 本地日切（不是 UTC）：两个平台都按用户本地午夜重置；
- 逐账号 done 集：一批里成功一半，下次只补失败的；
- 退避 30s→60s→120s→300s→900s，然后 30 分钟尾态；全做完后转 30 分钟心跳
  （定时器一旦停就再也没东西能发现"日期翻页"）；
- 状态落盘 `~/.dsh/.dsh-connect-huawei/auto-checkin.json`，重启不重复领；
- 手动签到与自动签到共用同一个执行函数，所以"点过"和"自动跑过"是同一份事实；
- 关掉后后台只保留心跳，**不发任何领取请求**。

### 3. 模型与倍率：果办倍率改云端全量

果办倍率现在优先取云端 `/v1/model-token-rates`（12 条，含 `credit_cost_rules`
时段折扣），比本地 `maas-models`（实测漏 2 个模型）更全。模型清单仍以官方广场为准
（网关 `/v2/models` 会列出 11 个点进去就 404 的内部变体）。

**码道仍然没有倍率**：上游 `/v1/model/builtin` 只给 id/名称/描述/图片能力，
没有任何价格字段。这是上游的事实，不是没实现。

### 已知限制

- **码道需要重新扫码登录一次**。本次联调时刷新过一次 STS 但没有把轮换后的
  refresh_token 写回（直接调了 `refreshCredential` 而不是走账号池），上游的
  refresh_token 是单次有效的，所以现在 `~/.dsh/.dsh-connect-huawei/accounts.json`
  里那条已经失效。插件自身的续期路径（`AccountPool.ensureFresh` →
  `store.saveRefreshed`）会写回，不受影响。
- 果办云端凭证（STS）有效期约一天。过期后：桌面端开着 → 本地控制面兜底；
  否则卡片会提示"果办云端读数失败"，重新点一次「同步登录态」即可刷新
  （同步会重读 providerState 里的新凭证）。
- 码道签到的 `POST /v1/ops/claim` 响应形状取自官方 IDE 代码（`status === 'SUCCESS'`），
  本机日志里没有真实的领取记录可比对——所以这条在第一次真领之前属于"按文档实现"。

## 2.1.0 — 2026-12-13

这一版只做一件事：**跟上 DSH 0.3.0-rc.1**。2.0.0 的版本门槛写着
`<0.3.0-0`，DSH 升级后 bundle 直接被判 `incompatible-version` 整包不加载
（宿主日志形态：`dsh: skipping profile bundle "dsh-connect-huawei"`）。

### 门槛

| 声明 | 2.0.0 | 2.1.0 |
|---|---|---|
| `engines.dsh` | `>=0.2.0-0 <0.3.0-0` | `>=0.3.0-rc.1 <0.4.0-0` |
| `engines.node` | `^22.19.0 \|\| >=24.0.0` | `^24.22.3 \|\| >=26.13.1`（跟随 DSH 0.3.0） |
| `peerDependencies` 的 DSH 包 | `<0.3.0-0` | `<0.4.0-0` |
| `react` peer | `^18.2.0` | `^18.2.0 \|\| ^19.0.0`（0.3.0 客户端跑 React 19） |
| `@earendil-works/pi-ai` peer | `>=0.85 <0.88 \|\| >=1.0.0-0 <2.0.0` | `>=1.0.0-0 <2.0.0`（0.3.0 带的是 1.9.0） |

下界写成 `0.3.0-rc.1` 而不是 `^0.3.0`：SemVer 不允许一个预发布版本去满足
`^0.3.0`，写成后者会连**当前**这个能被加载的版本一起拒绝。要留在 0.2.x 的
人装 2.0.0。

### 修：图片预算字段在 0.3.0 换了名字

这是本次唯一一处真正的代码改动，也是唯一一处**不修也不会在启动时暴露**的问题。

本插件自己构造 `ResolvedPiAiProviderProfile`（不经过 dsh-llm-pi-ai 的解算器），
所以必须按**解算后的**字段名交账。0.3.0 里：

- 单图上限从 `requestImageMaxBytes` 变成 `maxImageBytes`；
- 新增 `requestImageBudgetCount`：单图额度 =
  `maxRequestImageBytes / requestImageBudgetCount`，缺它那次除法得 `NaN`；
- 新增 `maxRequestImages` / `imageOffloadCountQuantum`（张数上限与省略步长）。

少了 `requestImageBudgetCount` 的后果不是报错，而是 `resolveImageRequestBudget()`
返回一个 `maxImageBytes: NaN`，图片请求在 resize 阶段拿到 `NaN` 字节上限——
文本对话全好，只有发图才炸，且错误现场离原因很远。`test/image-input-contract.mjs`
现在把这两条字段（以及宿主的除法位置）都锁住了。

预算数值的语义没变：单图 1 MiB（base64）、单请求合计 20 MiB、单图像素总量
4 Mi 像素；`20 × (1 MiB / 20)` 仍然等于原来的 1 MiB，换版本不改变实际画质档位。

### 核对过、但代码不用改的接口

逐条对着 0.3.0 的包源码核过，签名与语义都还在（列出来是为了下次升级知道该查哪）：

| 接口 | 0.3.0 状态 |
|---|---|
| `ctx.llm.registerAdapter(providers, adapter)` | 在；`LlmAdapter` 的方法集与插件实现的那 8 个一致 |
| `ctx.llm.registerConfigurableProviders(entries)` | 在；`LlmConfigurableProvider` 字段（provider / displayName / settingsNs / settingsPath / declared）未变 |
| `PiAiAdapter`（`@deepseek-ai/dsh-llm-pi-ai`） | 在；`profiles` / `auth` / `resolveApiKey` / `resolveAttachments` / `resolveImageAccess` 五个选项未变 |
| `createProvider`、`@earendil-works/pi-ai/api/openai-completions.lazy` | 在；pi-ai 1.9.0 的导出路径与形状未变 |
| `dshLlm.resolveRetryPolicy` / `resolveImageAttachmentAccess` | 在 |
| `webServer.register({ kind, path, handler })` | 在（`auth` 缺省仍是 required，见下） |
| `settings.section` / `settings.section.icon` | 在；仍是 list 槽位，图标仍收 `size` / `active` |
| `conversation.input.right` | 在（声明方是 `@deepseek-ai/dsh-client-ui-conversation`） |
| `ctx.locale.register(ns, dicts)` / `ctx.locale.bind(ns)` | 在 |

### 已知行为：`/status` 用 curl 直接查会 401

Web 路由默认要求认证是 **0.2.2-rc.2 就有的**变化（不是这次引入的）：插件的
`webServer.register` 没写 `auth`，所以缺省 `required`，而桌面端的凭据是浏览器
Cookie。卡片的 `fetch` 带着 Cookie，页面里一切正常；纯 `curl` 没有 Cookie，
拿到 401。要命令行核对就带一份 Cookie（浏览器 DevTools 里复制 `Cookie` 请求头），
或者干脆在页面里看。`verify-after-restart.md` 已改成这个口径。

## 2.0.0 — 2026-12-06

这一版的主题是**把 dsh-connect-workbuddy 的能力与页面逐条对齐**，以及修掉一个此前
写在文档里却与事实相反的前提："华为两个平台都不提供倍率"。

### 修正：果办其实提供倍率，而且有两个来源

1.4.0 的 `rates.mjs` 是一张空表，注释里写着"两个平台的上游目录都不提供倍率"。
那句话对码道成立，对果办**不成立**——实测（2026-12-06）果办有两条独立来源：

| 来源 | 接口 | 给什么 |
|---|---|---|
| 官方模型广场 | `GET /api/maas-models`（需桌面端运行） | 中文显示名、倍率、**时段折扣规则**、上下文、推理档、图片能力 |
| 计费口径 | `GET /api/subscription/model-token-rates` | 全量系数（比广场多 2 个模型，如 `kimi-k3.1-pro-highspeed` 3.25、`openpangu-2.1-pro` 0.07） |

两条都给同一个模型时**必须相等**，不等就把分歧标在卡片上（`倍率不一致`），保留
官方客户端正在用的那一条，而不是悄悄挑一个看起来合理的数字。

倍率现在是**时刻的函数**：`glm-5.2` 日间 0.70、夜间 0.49，`deepseek-v4.1-flash`
日间 0.18、夜间 0.12。求值在 host 做，卡片只负责画，所以不会出现"晚上存的日间价
第二天早上还挂在徽章上"。落盘存的是**规则**而不是求值结果，冷启动恢复后夜间价仍对。

顺带修掉三个形状问题（都是实测出来的，不是推测）：

- **预置档位不是模型**。`auto/fast/balanced/extreme` 在广场里是"档位"，网关直接发
  `{"model":"auto"}` 会得到 `ModelArts.81009 ... does not exist`。官方客户端是在自己
  进程里翻成具体模型再发出去的，映射表在前端 bundle 里。本版照抄那张表，在 shim
  出站前翻译，于是这四个档位在 DSH 里**真的能用**，而不是显示成不可用。
- **网关 `/models` 不是可用表**。它列的是上游部署的全量，含 `-router`/`-a3`/`-bnt`/
  `-test` 等内部变体，实测其中 11 个调用直接 404/403。可用性白名单改取官方广场
  （13 条逐个实测全部 200），网关只用来补上下文这类元数据；广场没列的标成
  `未在官方模型广场确认`，默认折叠。
- **倍率是字符串**。上游把 `creditCostCoefficient` 发成 `"0.79"` 而不是 `0.79`，
  按数字读会全部落空。

### 新增：与 workbuddy 对齐的模型行

- **倍率与促销徽章**：`GLM-5.3 · x0.79`，当前时段确实比基准便宜时才挂徽章
  （`夜间折扣` 这类），来源是上游的 `creditCostRules`。
- **默认推理档位**（真的会下发）：只列**这个模型自己声明**的档位，三级回退
  （用户选过 > 上游 `defaultReasoningLevel` > 声明档位里的中间那一档）。1.4.0 的
  `thinkingLevelMap` 写死成 `low/high`，于是 `glm-5.2`（只声明 `high/max`）在卡片上
  会有一个它其实不认的 `low`。
- **可关闭思考**开关：只在 `supportsDisableReasoning === true` 时可点，其余显示
  「不支持」而不是给一个什么都不做的勾选框。
- **测试**：真的发一次 `max_tokens: 1` 的最小请求（几乎不消耗额度），而不是
  1.4.0 那样只重拉一次目录——那个验证的是"这个 id 还在清单里"，不是"能用"。
- **测速**：首字节延迟 + 吐字速度。样本太短时不报速度（分母太小会被噪声主导）。
  两个按钮都走**本地 shim**，与真实对话是同一条链路（含账号池换号、凭证续期、
  码道并发闸门）。
- **签到**：果办的每日签到现在能在卡片上看到状态并手动领取。**不自动领**——
  官方客户端会在整点自己调一次，插件替用户按这个按钮等于替他做决定。

### 变更

- 版本升到 2.0.0：偏好文件新增 `defaultEfforts`，模型目录落盘格式 `version: 2`
  （多了 `rates` 与 `officeAceDisabled`）。旧档能直接读（缺的字段取默认）。
- 推荐配置从 `200K/500K/1M/默认` 四档不变，但"默认"现在可能是上游给的真实窗口
  （果办 `glm-5.2` 是 198000、`openpangu-2.1-pro` 是 512000），不再是恒定的 262144。
- 诊断面板分平台说明倍率：码道那栏讲"上游不提供倍率字段"，果办讲来源与交叉验证结果。

### 新增

- `test/model-rates.mjs`：16 项断言，覆盖预置档位、显示名、unlisted 分组、字符串倍率、
  交叉验证、时段求值（含跨零点）、落盘恢复、签到状态。用**真实响应形状**做样本——
  这一轮的三个 bug 全是"形状与想当然不同"造成的，编出来的样本会把它们一起编掉。
- 该测试在写完后立刻抓到一处真实顺序错误：预置档位被加进 `byId` 的过程发生在
  models 数组构建之后，于是它们在卡片上一个都不出现。

## 1.4.0 — 2026-11-13

### 新增：设置页顶部介绍区

设置页此前**没有**任何说明文字。`card.desc` 只在旧插件页的折叠标题栏里渲染，
而 DSH 0.2.x 的 shell 拿走了标题栏，于是"这是什么、第一次该点哪里"整段消失——
用户进入这一页，第一眼就是两个平台开关。

现在顶部补回一段介绍（仅设置页渲染，旧插件页已有自己的标题栏）：

1. **一句话说明接进来了什么**：两个平台的模型会出现在 DSH 模型选择器里，与内置
   模型并列；
2. **一步可照做的动作**：先点「同步登录态」，没有桌面端就用「扫码登录」，
   拿到账号后「模型」页才列出可选模型；
3. **一条前置条件**：果办读积分需要桌面端在运行，码道不需要。

不复述面板结构（tab 自己会说），只点名真正的入口一次。视觉上用标题 / 正文 /
带左侧强调的步骤 / 次级色注解四级区分，不套第二层卡片背景。

### 变更：码道排在果办前面

两个平台的左右顺序对调，码道在左。**顺序在两个文件里各有一份**，必须同时改：

- `lib/index.mjs` 的 `PLATFORMS` —— 决定 status 里 `platforms` 的顺序；
- `lib/client/index.js` 的 `PLATFORM_ORDER` —— 决定首帧骨架的顺序。

只改一处会出现「骨架先画果办、数据一到变成码道」的位置互换，用户正要点的那一格
会跳走。

### 修复

- **暂时性死区导致的渲染崩溃**。介绍区引用了 `settingsSurface`，而这个 `const`
  原本定义在函数末尾（紧挨外壳分支），引用发生在定义之前，抛
  `Cannot access 'settingsSurface' before initialization`。
  语法检查（`node --check`）查不出来——它只检查语法，不检查运行期的 TDZ——
  必须真正渲染才会暴露。已提升到组件开头。

### 新增

- `test/intro-and-order.mjs`：断言两边平台顺序一致且码道在前、介绍区文案中英齐全、
  介绍区排在顶栏之前、只在设置页渲染，以及 `settingsSurface` 定义早于使用。
  已用变异测试验证：对调宿主顺序 + 删掉介绍区后 5 项失败。

## 1.3.0 — 2026-11-13

### 设置页体验

- **导航名改为「华为双平台」**。原来直接拿卡片标题「接入使用华为双平台」当导航
  标签，而设置面板左侧那一栏宽度有限，会截成「接入使用华为双...」。现在导航
  用短名（`nav.panel`），卡片内仍保留完整长标题——两者用途不同，不该共用一条
  文案。

- **去掉设置页最外层边框**。设置面板的 shell 已经给了页面容器，卡片再画一圈
  就是双框。这条**此前是坏的**，且不易发现：`CARD_CSS` 里 `.dsm-hwc-card`
  有两条重复定义，后一条（特异性相同、位置靠后）把
  `.dsm-hwc-card-surface-settings{border:0}` 盖掉了。光看源码"我写了 border:0"
  看不出来，必须做层叠模拟。
  修法：删掉重复定义；同时把设置页规则提升为
  `.dsm-hwc-card.dsm-hwc-card-surface-settings`（特异性 20 > 10），从此不依赖
  书写顺序。

- **分段渲染：先骨架，后数据**。此前 `status` 未就绪时 `platforms` 是空数组，
  顶栏、panel 标签、四个面板全部返回 `null`——首帧是一片空白，数据到达后内容
  "啪"地长出来，正在看的位置被推走。

  现在区分**布局**与**值**：平台数量、名称、顺序都是静态已知的（新增
  `PLATFORM_ORDER` / `PLATFORM_LABELS`，与宿主一一对应），所以首帧就画出完整
  骨架——顶栏两个格子带平台名、四个 panel 标签、内容区一组占位条。数据到达
  只是把占位换成数字，不产生位移。
  - 顶栏格子新增 `pending` 态：名称照常，圆点与开关淡下去且**开关禁用**
    （背后没有真实状态，点它只会产生假象）。
  - 骨架动画极轻（透明度呼吸），并在 `prefers-reduced-motion: reduce` 时停掉。
  - 无数据时默认选中第一个平台，而不是留空导致四栏全空。

### 新增

- `test/settings-polish.mjs`：锁住这三件事。其中「设置页无外框」不是断言源码
  里写着 `border:0`——那条断言在修复前同样会通过——而是按选择器特异性做一次
  真实的层叠模拟，算出最终生效值。另含选择器卫生检查（同一复合选择器内重复
  class 视为批量替换残留）。已用变异测试验证：注入 3 处回归后对应 3 项失败。

## 1.2.0 — 2026-11-13

### 适配 DSH `0.2.2-rc.2`

- **修复图片输入（升级后必现的回归）**。`@deepseek-ai/dsh-llm-pi-ai` 在 0.2.x
  改了带图请求的前置条件：适配器转换消息时会调 `config.resolveAttachments()`，
  **拿不到就抛** `UNSUPPORTED_CONTENT`
  （`pi-ai image input requires the durable attachment service`）。

  它不是"把图丢掉继续发"，而是整条请求直接失败。所以这个缺陷只在**用户真发图**
  时暴露：文本对话全部正常，图片全部报错。1.1.0 及更早版本没有传这两个回调，
  在 0.2.2 上图片功能整体不可用。

  修复：
  - 新增 `resolveAttachments: () => attachments?.current?.()`，把宿主的
    `attachments` 服务交给适配器；
  - 新增 `resolveImageAccess`，走宿主的 `resolveImageAttachmentAccess`
    （从 `@deepseek-ai/dsh-llm` 取），把依附件的宿主路径映射成进程可读路径。
    自己拼路径会漏掉未映射的附件，所以必须用宿主这个函数。
  - 两者都用**惰性取值**（`ctx.get(...)`）而不是构造期快照：宿主服务由 fiber
    装配顺序决定，可能比适配器就绪更晚，构造期取值会永久拿到 `undefined`。
  - `@deepseek-ai/dsh-llm` 改为命名空间导入。用命名导入取一个旧版本不存在的
    符号会在 ESM 链接阶段直接失败，整个 provider 都起不来；命名空间导入 +
    可选调用则退化成"图片不可用、文本仍可用"。

- **`engines.dsh` 抬到 `>=0.2.0-0`**。1.1.0 声明 `>=0.1.7-rc.1`，但
  `settings.section` 是 0.2.x 才有的槽位，0.1.x 上装这个版本只能得到一张
  不显示的卡片。声明一个装不上的下限比声明得保守更诚实。

### 新增

- `test/image-input-contract.mjs`：直接读安装目录里 `dsh-llm-pi-ai` 的源码，
  断言"图片必须有耐用附件服务"这个契约仍然成立，再断言我们确实交出了两个回调、
  且都是惰性读取。已用变异测试验证——删掉两个回调后 4 项失败。

## 1.1.0 — 2026-11-06

### 适配 DSH 0.2.x（实测 `0.2.1-rc.5`）

- **配置页迁到 `settings.section`**。DSH 0.2.x 把插件的配置页从插件页里的
  `plugins.bundle.config` 迁到了设置面板。后者是 **list 槽位，id 由插件自己拥有**，
  不再需要拿包名去和插件管理器的 inventory 做精确字符串比较。

  旧方案的问题：`plugins.bundle.config` 是 **keyed** 槽位，插件页用
  `entryKey: pkg.name` 派发、并用 `ledger.bundles.has(pkg.name)` 门控；而部署
  可以把同一份代码挂在不同的 Loader entry id 下（本例是
  `include:dsh-connect-huawei`）。对不上时**整块不渲染**——没有小节、没有占位、
  也没有任何报错。此前为了覆盖两种拼写，同时注册了 `dsh-connect-huawei` 和
  `include:dsh-connect-huawei` 两个 key，属于碰运气。

- **修复卡片重复渲染**。两个 key 同时命中时那张卡会渲染两遍。现在主入口按 id 注册
  一次；旧哨位只保留裸包名一个 key，供未升级的宿主使用。

- **导航图标**。新增 `settings.section.icon` 注册，与设置页同 id（shell 用
  `{ only: row.id }` 渲染，id 不一致就永远不显示）。

- **设置页下自弃外壳**。引入 `surface: 'settings'`：shell 已经提供标题栏、关闭按钮
  和滚动容器，卡片不再重复画标题与折叠箭头，根节点也从 `<li>` 改为 `<div>`
  （`<li>` 在设置页的 DOM 里是非法结构）。

### 修复

- **「最大上下文」显示的是目录默认值，而非生效值**。底部那行渲染的是
  `model.contextWindow`（恒为保守默认 262144），所以选了 1M 之后仍显示
  「最大上下文 256K」——看起来像选择没生效。现在渲染**真正生效的档位**，
  并在选了非默认档时把默认值作为参考缀在后面：`最大上下文 1M（默认 256K）`。
  适配器一直是对的（`toPiModel` 用 budget 覆盖 `contextWindow`），只是显示层没跟上。

- **底部保存栏不再固定**。`.dsm-hwc-pool-save-bar` 原为
  `position:sticky;bottom:0;z-index:2` + 不透明底色，等于永远钉在卡片底边，
  模型一多就悬在列表上方挡住最后一行。改为正常文档流，滚到底才见到。

- **「默认」档文案**。单选里的「原生」改为「默认（256K）」，`budgetHint` 同步改口径：
  上游并不提供真实窗口，`256K` 是本插件自己选的保守声明值，不是物理上限。

### 新增

- `test/modelrow-display.mjs`：从源码抽取 `compactTokens` / `ModelRow` 原文，
  用假 React 渲染，断言各档预算下的文案。已用变异测试验证它能抓住修复前的行为。
- `test/settings-surface.mjs`：断言 settings 模式下的外壳形态（无 `<li>`、
  无重复标题、无折叠箭头），并保护旧插件页形态不被改坏。

### 说明

- 码道与果办的**最大输出**是两个平台各自的实测硬上限，与上下文档位无关：
  码道 65536（64K，65537 立刻 400）、果办 131072（128K，200000 被拒）。
  码道的 `openpangu-2.0-pro` / `flash` 更低，为 8192。
- 1M 是**可选档位**，不代表上游一定吃满。实测约 62.5 万 token 仍 200，
  约 125 万会撞网关 504（超时，不是拒绝）。大输入会明显变慢，这是保留
  「默认 256K」这一档的原因。

## 1.0.0

首个版本：码道 CodeArts 与果办 OfficeAce 两条 provider 路由、账号池与自动换号、
按账号读取积分余量、逐模型勾选与图片输入开关、码道并发会话闸门、
输入框积分胶囊。页面沿用 `dsh-connect-workbuddy` 的卡片样式。
