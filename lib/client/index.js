/**
 * dsh-connect-huawei 浏览器半边：设置卡片 + 输入框积分胶囊。
 *
 * ## 页面结构（沿用 dsh-connect-workbuddy 的卡片语言）
 *
 *   [ 码道 CodeArts ⏻ ] [ 果办 OfficeAce ⏻ ]     ← 顶栏：两个供应商各一格，右侧开关 = 账号池
 *   账号 | 模型 | 能力 | 诊断                     ← 面板 tab
 *
 * 为什么照抄这套结构而不是自己设计：
 *
 *   1. 用户很可能两个连接器插件都装着。顶栏两格 + 面板 tab 这套骨架已经在那台机器上
 *      出现过，肌肉记忆是有效的；换一套骨架只会让"同一件事在两个插件里长得不一样"。
 *   2. 顶栏的格子本身就是"供应商切换 + 该供应商的账号池开关"的载体——workbuddy 用它
 *      表示区域启用，这里表示账号池启用。位置一样、含义同层（这一栏的整体行为），
 *      不需要在卡片里再造一个开关。
 *   3. 面板 tab 把"账号 / 模型 / 能力 / 诊断"分开，是因为这四件事的**更新频率**不同：
 *      账号几乎不变、模型偶尔变、能力（图片开关、并发槽）随时变、诊断只在出问题时看。
 *      挤在一列里滚动，等于让最常看的那条被最少看的那条推走。
 *
 * 与 workbuddy 的差异（都是华为这两条链路的真实约束，不是风格偏好）：
 *
 *   - **积分按账号读**：workbuddy 每个区域一份积分；华为是每个账号一份，而账号池换号
 *     的依据就是"谁还有额度"，所以积分必须落在表格的账号行上。
 *   - **并发槽**：码道每账号 3 个并发会话、每个占用约 1 分钟。表格里单开一列把它画出来，
 *     用户看到"3 个都占着"就能理解刚才为什么要等。
 *   - **图片开关逐模型**：两个平台都会把真能出图的多模态模型标成不可用或干脆不给字段，
 *     所以开关必须能覆盖上游的说法。
 *
 * 只依赖槽位、主题 token 与 locale——不导入任何 Harness Client 包。
 *
 * @module dsh-connect-huawei/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-connect-huawei',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** 宿主侧路由前缀（与 lib/index.mjs 的 ROUTE_PREFIX 一致）。 */
    const ROUTE = '/plugins/dsh-connect-huawei'
    /**
     * 积分读数超过这个年龄就算"旧了"，要立刻拉一次 live。
     *
     * 与服务端的 `CREDITS_REFRESH_TTL_MS`（120s）同量级但更短：用户在页面上
     * 看到的就是实时余额，而不是上次缓存的快照。每次 live 读都会带上
     * `fetchedAt`，所以打开页面、每 60 秒轮询时都能判断出旧不旧。
     */
    const CREDITS_STALE_MS = 60_000

    /**
     * 平台清单与显示名，**在客户端也要有一份**。
     *
     * 这两样是静态已知的（与 lib/index.mjs 的 PLATFORMS / PLATFORM_DISPLAY_NAMES
     * 一一对应），不需要等宿主回 status。备一份在这里，是为了在 status 到达之前
     * 就能画出顶栏骨架：平台数量、名称、位置都不依赖网络，只有积分和目录才依赖。
     *
     * 顺序即顶栏顺序（与宿主 PLATFORMS 一致）。
     */
    const PLATFORM_ORDER = ['codearts', 'officeace', 'deveco']
    const PLATFORM_LABELS = {
      officeace: '果办 OfficeAce',
      codearts: '码道 CodeArts',
      deveco: 'Deveco Code',
    }

    /**
     * 诊断面板上"上游主机"那一行。
     *
     * 以前是一串 `platform === 'codearts' ? A : B` 的三元——加第三个平台时它会把
     * deveco 显示成"果办的主机"，一个纯展示错误却会误导排查方向。改成表。
     */
    const PLATFORM_HOSTS = {
      codearts: 'snap-access.cn-north-4.myhuaweicloud.com',
      officeace: 'versatile.cn-north-4.myhuaweicloud.com',
      deveco: 'cn.devecostudio.huawei.com',
    }

/**
 * 设置面板里这一页的 id。
 *
 * 这个字符串是**我们自己拥有**的，不与插件管理器清单里的包名做任何比对——
 * 见 apply() 里 settings.section 注册处的说明。它同时是导航图标的地址，
 * 因为 shell 用 `{ only: row.id }` 渲染 `settings.section.icon`。
 * 跨部署必须保持不变，所以取裸包名而不是某个 Loader entry id。
 */
const SETTINGS_SECTION_ID = 'dsh-connect-huawei'
    /** 卡片 CSS 的 id：两个连接器插件各插一份，靠这个属性区分。 */
    const CSS_ID = 'dsh-connect-huawei/client.css'

    // ---- 文案 ----
    const ZH = {
      'card.title': '接入使用华为模型',
      // 设置面板左侧导航栏很窄，卡片标题那串长名会被截断。
      // 导航用短名，卡片内仍用完整标题。
      // 名字不写死平台个数：「双平台」在加了 Deveco 之后就不准了，
      // 而「华为模型接入」不管以后几个平台都成立。
      'nav.panel': '华为模型接入',
      'card.desc': '码道 CodeArts、果办 OfficeAce 与 Deveco Code 的模型一起接进 DSH：官方模型广场的显示名与倍率、逐模型图片与推理档开关、按账号读积分、账号池自动换号，码道并发会话单独计数。',
      /**
       * 设置页顶部的介绍区。
       *
       * 为什么设置页需要单独一段：`card.desc` 只在**旧插件页**（带折叠标题栏的
       * 那张卡）里渲染。DSH 0.2.x 把配置搬进设置面板后，shell 自己提供标题栏，
       * 卡片不再画自己的标题与描述——于是这段最关键的"这是什么、怎么开始用"
       * 在设置页里彻底消失了，用户进来看到的第一个东西直接就是两个平台开关。
       *
       * 文案只讲**能做什么**与**第一次该点哪里**，不复述下面的面板结构
       * （那是 tab 自己会说的）。
       */
      'intro.title': '把华为的模型接进 DSH',
      'intro.body': '码道 CodeArts（编码）、果办 OfficeAce（办公）与 Deveco Code（鸿蒙开发）的模型会出现在 DSH 的模型选择器里，和内置模型并列可选。果办的模型名与倍率取自官方模型广场，并与计费口径交叉验证；按账号读积分余量，逐模型勾选要开放哪些，账号池负责在失败时自动换号。',
      'intro.stepSync': '第一次使用：先点下面的「同步登录态」从本机桌面端读一份账号；没有桌面端就用「扫码登录」。Deveco 的登录态由 DevEco Code 官方客户端持有，装好并登录一次后点「同步登录态」即可。拿到账号后，「模型」页才会列出可选模型。',
      'intro.note': '果办的积分与模型广场读取需要桌面端在运行；码道与 Deveco 不需要。码道与 Deveco 的上游都不提供倍率，所以那两栏的模型名后面没有倍率。',
      'card.expand': '展开',
      'card.collapse': '收起',
      'tab.switchPool': '该平台启用账号池',
      'tab.poolLabel': '账号池',

      'panel.accounts': '账号',
      'panel.models': '模型',
      'panel.caps': '能力',
      'panel.diag': '诊断',

      'pool.title': '账号池',
      'pool.enabled': '账号池已启用',
      'pool.disabled': '单账号模式',
      'pool.hint': '默认只用一个账号、不做轮转。启用后才会在多个账号之间按健康度挑号——配了两个以上账号才值得开。',
      'pool.enabledHint': '开启：由账号池为每次请求挑号；只有可换号的失败才换下一个——请求本身不合法、模型不存在、转发层拒收这三类不换（换号只会为同一个拒绝白烧一次配额）。关闭：你选的账号服务每一次请求，失败如实报错。',
      'pool.current': '当前使用：{account}',
      'pool.currentBadge': '当前使用',
      'pool.toggle': '启用账号池',
      'pool.toggleHint': '关闭时只用你选中的那一个账号服务每一次请求',
      'pool.modeAuto': '自动挑号',
      'pool.modeManual': '单账号',
      'pool.membersTitle': '本池包含的账号',
      'pool.membersHint': '只有勾选的账号参与轮换与测试。',
      'pool.selectAllHint': '清空成员限制 = 该平台的每个账号都参与轮转',
      'pool.selectNone': '全不选',
      'pool.selectNoneHint': '一个都不参与轮转（仍然保留在表格里）',
      'act.rescan': '重新检测账号',
      'act.export': '导出账号',
      'act.exportHint': '只导出平台、账号 id 与显示名；凭证永远不出本机',
      'act.exportDone': '已导出 {n} 条账号信息',
      'act.importHint': '导入请用「同步登录态」从本机桌面端读取',
      'pool.selectAll': '全选',
      'pool.selectAllHint': '清空成员限制 = 该平台的每个账号都参与轮转',
      'pool.selectedCount': '已选 {n} / {total}',
      'pool.columnAccount': '账号',
      'pool.columnCredits': '积分',
      // Deveco 消耗的是 token（按小时窗口重置），不是积分，表头分开叫。
      'pool.columnQuota': '额度',
      'pool.columnProbe': '状态',
      'pool.columnSlots': '并发槽',
      'pool.noAccount': '还没有账号。点「同步登录态」从本机桌面端读一份，或直接用「扫码登录」。',
      'pool.notMember': '不参与轮转',
      'pool.manual': '手动',
      'pool.auto': '自动',
      'pool.orderHint': '顺序就是回退顺序。',
      'pool.creditsNone': '—',
      'pool.creditsExpireAt': '最近积分包 {at} 过期',
      'pool.creditsReadAt': '读取于 {at}',

      'state.ready': '可用',
      'state.disabled': '需重新登录',
      'state.cooling': '冷却 {sec} 秒',
      'state.disabledFor': '停用 {min} 分钟',
      'state.testedAt': '测试于 {at}',

      'act.sync': '同步登录态',
      'act.syncing': '正在同步…',
      'act.refreshModels': '刷新模型',
      'act.refreshing': '正在刷新…',
      'act.login': '扫码登录',
      'act.loggingIn': '等待浏览器完成授权…',
      'act.loginHint': '会打开浏览器让你在华为云登录，凭证自动落到本插件。',
      'act.remove': '移除',
      'act.save': '保存',
      'act.saving': '保存中…',
      'act.saved': '已保存',
      'act.discard': '放弃修改',
      'act.test': '测试',
      'act.probeOk': '{account} 可用，凭证已通过鉴权。',
      'act.probeFailed': '{account} 探测失败：{message}',
      'act.up': '上移',
      'act.down': '下移',

      'models.title': '模型',
      'models.total': '目录 {n} 个',
      'models.unrestricted': '不限制：该平台全部模型都开放',
      'models.none': '一个都没选：该平台的模型不会出现在选择器里',
      'models.chosen': '已勾选 {n} 个',
      'models.search': '按名称或 id 搜索…',
      'models.filterAll': '全部',
      'models.filterOn': '已启用',
      'models.filterImage': '可看图',
      'models.empty': '还没有模型目录，点「刷新模型」。',
      'models.sourceUpstream': '上游实时',
      'models.sourceCache': '上次缓存',
      'models.sourceSeed': '内置种子',
      'models.images': '图片',
      'models.context': '上下文 {n}',
      'models.output': '输出 {n}',
      'models.selectAll': '全部勾选',
      'models.selectNone': '全不选',
      'models.enableHint': '勾上 = 出现在 DSH 的模型选择器里',
      'models.visible': '在模型选择器里显示该平台',
      'models.visibleOn': '显示中',
      'models.visibleOff': '已隐藏',
      'models.visibleHint': '关掉 = 该平台整组模型从 DSH 的模型选择器里消失；账号、凭证与这里的勾选全部保留，随时可再打开。它与「账号池」是两件事：账号池只决定用单个号还是多账号轮转。',
      'models.visibleNoticeOn': '已让该平台出现在模型选择器里',
      'models.visibleNoticeOff': '已让该平台从模型选择器里消失',
      'models.textOnly': '纯文本',
      'models.probeHint': '刷新目录，确认这个模型上游仍在',
      'models.probeRunning': '正在核对 {model}…',
      'models.probeOk': '{model} 上游仍可用。',
      'models.probeGone': '{model} 已从上游目录消失。',
      'models.probeOkReal': '{model} 可用，{ms} ms 内返回了内容。',
      'models.probeFailed': '{model} 不可用：{message}',
      'models.speedFirst': '首字节 {ms} ms（样本太短，未计吐字速度）',
      'models.speedBoth': '首字节 {ms} ms · 约 {tps} tok/s',
      'models.maxContext': '最大上下文',
      'models.maxOutput': '最大输出',
      'models.budgetDefault': '默认（{n}）',
      'models.contextDefaultSuffix': '（默认 {n}）',
      'models.budgetHint': '上下文预算：越小，DSH 越早压缩对话。选「默认」= 用插件的保守窗口，其余档位直接覆盖声明值。',
      'models.noAccount': '{platform} 还没有账号，所以不列出模型。',
      'models.noAccountHint': '先在「账号」栏点「同步登录态」或「扫码登录」；拿到账号后这里会自动出现模型。',
      'models.hint': '这里的勾选只作用于当前这一栏的平台；一个都不勾 = 该平台不限制（全部开放）。',
      'models.imageHint': '图片开关覆盖上游的说法：勾上后请求里的图会原样发给该模型，取消则发请求前换成占位文本。',
      'models.promoHint': '当前时段正在生效的折扣（来自上游的分时定价规则）',
      'models.rateConflict': '倍率不一致',
      'models.rateConflictHint': '官方客户端报 {control}，计费口径报 {cloud}；已按前者显示。',
      'models.effortLabel': '默认推理',
      'models.effortDefault': '用上游默认',
      'models.effortHint': '调用时不指定推理档位时用这一档。只列出该模型自己声明的档位。',
      'models.effortStrength': '推理强度：',
      'models.effortNone': '推理强度：上游不提供档位',
      'models.disableThinking': '可关闭思考',
      'models.disableThinkingHint': '勾上 = 这个模型支持把思考过程关掉',
      'models.disableThinkingUnsupported': '上游没声明这个模型可以关闭思考',
      'models.unsupported': '不支持',
      'models.probing': '测试中…',
      'models.speeding': '测速中…',
      'models.probeHint': '真的发一次最小请求（max_tokens 1，几乎不消耗额度），确认这个模型此刻能用',
      'models.speedHint': '测首字节延迟与吐字速度：要它数 1 到 20，量出开始出字多快、之后多流畅',
      'models.presetTarget': '实际调用 {id}',
      'models.unlisted': '未在官方模型广场确认',
      'models.unlistedHint': '这些模型只在网关清单里出现，官方广场没列它们。实测其中多数调用会 404，仅作参考。',
      'models.disabledTitle': '上游已停用',
      'models.disabledHint': '这些模型在官方广场里被标成不可用，不会出现在选择器里。',
      'act.speed': '测速',
      'effort.minimal': '最少',
      'effort.low': '轻量',
      'effort.medium': '中等',
      'effort.high': '增强',
      'effort.xhigh': '更强',
      'effort.max': '深度',
      'effort.off': '关闭',
      'checkin.title': '每日签到',
      'checkin.claim': '立即签到',
      'checkin.claiming': '领取中…',
      'checkin.claimed': '今天已领 {n} 积分',
      'checkin.available': '今天还没领，可领 {n} 积分',
      'checkin.done': '已领取',
      'checkin.failed': '领取失败：{message}',
      'checkin.unavailable': '读不到签到状态（缺凭证，或上游这次没给）',
      'checkin.auto': '自动签到',
      'checkin.autoHint': '每天为每个有凭证的账号各领一次；关掉后后台不发任何领取请求。',
      'checkin.autoToday': '今日：已签 {done}/{total}',
      'checkin.autoAll': '今日：{total} 个全部已签',
      'checkin.autoPending': '待重试 {n} 个',
      'checkin.autoOff': '自动签到已关闭',
      'checkin.autoLastError': '上次失败：{message}',
      'pool.creditsTitle': '积分概览',

      'caps.slotsTitle': '码道并发会话',
      'caps.slotsBody': '码道对每个账号只开 3 个并发会话，每个会话要占用约 1 分钟——中途停止也不减免。撞上时本插件原地排队等待（最多 90 秒），而不是把错误甩给你。',
      'caps.slotsNow': '当前占用：{used} / {limit}',
      'caps.slotsBusy': '三个槽都占着——下一个请求会等其中一个会话释放。再登录一个账号可以把容量翻倍。',
      'caps.mediaTitle': '自主生图 / 视频',
      'caps.mediaBody': '本插件只接模型，不提供自主生图或视频工具；需要那类工具请装对应的连接器插件。',
      'caps.proxyTitle': '转发层',
      'caps.proxyBody': '码道请求使用 SDK-HMAC-SHA256 签名。若本机有会重写请求体的转发层（如 billion-context），需要让它原样放行签名请求，否则每个回合都会失败。',

      'diag.region': '平台',
      'diag.host': '上游域名',
      'diag.shim': '本地转发',
      'diag.shimDown': '未启动（provider 未注册）',
      'diag.active': '当前服务账号',
      'diag.token': '登录有效期至',
      'diag.models': '目录中的模型',
      'diag.enabled': '已启用的模型',
      'diag.rates': '倍率已知',
      'diag.ratesNone': '上游未提供（果办桌面端可能没在运行）',
      'diag.ratesUpstreamNone': '码道上游不提供倍率字段',
      'diag.ratesCount': '{n} 个模型有倍率',
      'diag.ratesSource.none': '无来源',
      'diag.ratesSource.control+cloud': '官方广场 + 计费口径（已交叉验证）',
      'diag.ratesSource.control': '官方广场',
      'diag.ratesSource.cloud': '计费口径',
      'diag.ratesSource.cache': '上次缓存',
      'diag.ratesCross': '倍率交叉验证',
      'diag.ratesCrossOk': '两条来源一致',
      'diag.ratesCrossBad': '有分歧：{list}',
      'diag.pool': '账号池',
      'diag.poolOn': '开启 · {n} 个账号',
      'diag.poolOff': '关闭（单账号）',
      'diag.lastFailure': '最近一次失败',
      'diag.noFailure': '没有报错。',
      'diag.slots': '并发槽位',
      'diag.creditsAt': '积分读取于 {at}',
      'diag.creditsStale': '（上次读取）',
      'diag.hint': '这张卡片实际读到了什么，方便贴进问题反馈。这里没有任何会改动设置的控件。',

      'err.title': '出错了',
      'err.credits': '积分不可用：{message}',
      'err.loginFailed': '登录失败：{message}',
      'err.loginPartial': '登录成功，但还差一步：{message}',
      'err.loginTimeout': '登录超时，请重试。',
      'err.syncOk': '已同步 {n} 个账号',

      'dock.credits': '积分 {n}',
      'dock.total': '{total} 总额中剩余 {remain}',
      'time.justNow': '刚刚',
      'time.minutes': '{n} 分钟前',
      'time.hours': '{n} 小时前',
    }

    const EN = {
      'card.title': 'Connect Huawei models',
      'nav.panel': 'Huawei models',
      'card.desc': 'CodeArts (码道), OfficeAce (果办) and Deveco Code models in one card: display names and rates from the official model square, per-model image and reasoning-tier toggles, per-account credits, pool failover, and a separate CodeArts concurrency counter.',
      'intro.title': 'Connect Huawei models to DSH',
      'intro.body': 'Models from CodeArts (码道, coding), OfficeAce (果办, office) and Deveco Code (HarmonyOS development) appear in the DSH model picker alongside built-in models. Credits are read per account, model selection is per model, and the account pool switches accounts automatically when one fails.',
      'intro.stepSync': 'First time here: click “Sync sign-in” below to read an account from the desktop app, or use “Sign in” if you have no desktop app. Deveco reuses the DevEco Code desktop sign-in, so install and sign in once, then click “Sync sign-in”. Models are listed on the Models tab only after an account exists.',
      'intro.note': 'Reading OfficeAce credits requires its desktop app to be running; CodeArts and Deveco do not. Neither CodeArts nor Deveco publishes token rates, so their model names carry no rate suffix.',
      'card.expand': 'Expand',
      'card.collapse': 'Collapse',
      'tab.switchPool': 'Enable the account pool for this platform',
      'tab.poolLabel': 'pool',

      'panel.accounts': 'Accounts',
      'panel.models': 'Models',
      'panel.caps': 'Capabilities',
      'panel.diag': 'Diagnostics',

      'pool.title': 'Account pool',
      'pool.enabled': 'Pool enabled',
      'pool.disabled': 'Single account',
      'pool.hint': 'One account is used by default, with no rotation. The pool only kicks in once enabled — it picks among accounts by health, which is worth it only with two or more accounts.',
      'pool.enabledHint': 'On: the pool picks an account per request and only fails over on failures another account could fix — an invalid request, a missing model and a proxy refusal are not retried elsewhere. Off: the account you pick serves every request, and failures are reported as they are.',
      'pool.current': 'Using {account}',
      'pool.currentBadge': 'Current',
      'pool.toggle': 'Enable pool',
      'pool.toggleHint': 'When off, the single selected account serves every request',
      'pool.modeAuto': 'auto pick',
      'pool.modeManual': 'single account',
      'pool.membersTitle': 'Accounts in this pool',
      'pool.membersHint': 'Only checked accounts take part in rotation and testing.',
      'pool.selectAllHint': 'Clear the member limit so every account on this platform rotates',
      'pool.selectNone': 'None',
      'pool.selectNoneHint': 'No account rotates (all stay listed in the table)',
      'act.rescan': 'Rescan accounts',
      'act.export': 'Export',
      'act.exportHint': 'Exports platform, account id and display name only; credentials never leave this machine',
      'act.exportDone': 'Exported {n} account record(s)',
      'act.importHint': 'To import, use “Sync sign-in” to read from the desktop app',
      'pool.selectAll': 'All',
      'pool.selectAllHint': 'Clear the member limit so every account on this platform rotates',
      'pool.selectedCount': '{n} / {total} selected',
      'pool.columnAccount': 'Account',
      'pool.columnCredits': 'Credits',
      'pool.columnQuota': 'Quota',
      'pool.columnProbe': 'Status',
      'pool.columnSlots': 'Slots',
      'pool.noAccount': 'No account yet. Hit “Sync sign-in” to read one from the desktop app, or sign in below.',
      'pool.notMember': 'not rotating',
      'pool.manual': 'manual',
      'pool.auto': 'auto',
      'pool.orderHint': 'This order is the failover order.',
      'pool.creditsNone': '—',
      'pool.creditsExpireAt': 'nearest credit pack expires {at}',
      'pool.creditsReadAt': 'read at {at}',

      'state.ready': 'ready',
      'state.disabled': 'needs sign-in',
      'state.cooling': 'cooling {sec}s',
      'state.disabledFor': 'disabled {min}m',
      'state.testedAt': 'tested {at}',

      'act.sync': 'Sync sign-in',
      'act.syncing': 'Syncing…',
      'act.refreshModels': 'Refresh models',
      'act.refreshing': 'Refreshing…',
      'act.login': 'Sign in',
      'act.loggingIn': 'Waiting for browser sign-in…',
      'act.loginHint': 'A browser window opens for Huawei Cloud sign-in. The credential lands here automatically.',
      'act.remove': 'Remove',
      'act.save': 'Save',
      'act.saving': 'Saving…',
      'act.saved': 'Saved',
      'act.discard': 'Discard',
      'act.test': 'Test',
      'act.probeOk': '{account} is usable — the credential passed authentication.',
      'act.probeFailed': '{account} probe failed: {message}',
      'act.up': 'Move up',
      'act.down': 'Move down',

      'models.title': 'Models',
      'models.total': '{n} in catalog',
      'models.unrestricted': 'Unrestricted: every model on this platform is offered',
      'models.none': 'None selected: this platform offers no model in the picker',
      'models.chosen': '{n} checked',
      'models.search': 'Search by name or id…',
      'models.filterAll': 'All',
      'models.filterOn': 'Enabled',
      'models.filterImage': 'Image',
      'models.empty': 'No catalog yet — hit “Refresh models”.',
      'models.sourceUpstream': 'live',
      'models.sourceCache': 'cached',
      'models.sourceSeed': 'built-in',
      'models.images': 'Images',
      'models.context': 'context {n}',
      'models.output': 'output {n}',
      'models.selectAll': 'Check all',
      'models.selectNone': 'Uncheck all',
      'models.enableHint': 'Checked means this model appears in the DSH model picker',
      'models.visible': 'Show this platform in the model picker',
      'models.visibleOn': 'shown',
      'models.visibleOff': 'hidden',
      'models.visibleHint': 'Off hides this platform as a whole from the DSH model picker; accounts, credentials and the per-model checks stay put and can be restored any time. This is separate from the account pool, which only picks between a single account and rotation.',
      'models.visibleNoticeOn': 'This platform is back in the model picker',
      'models.visibleNoticeOff': 'This platform is now hidden from the model picker',
      'models.textOnly': 'text only',
      'models.probeHint': 'Refresh the catalog to confirm this model still exists upstream',
      'models.probeRunning': 'Checking {model}…',
      'models.probeOk': '{model} is still available upstream.',
      'models.probeGone': '{model} disappeared from the upstream catalog.',
      'models.probeOkReal': '{model} works — content came back in {ms} ms.',
      'models.probeFailed': '{model} is unavailable: {message}',
      'models.speedFirst': 'First byte {ms} ms (sample too short to rate throughput)',
      'models.speedBoth': 'First byte {ms} ms · about {tps} tok/s',
      'models.maxContext': 'Max context',
      'models.maxOutput': 'Max output',
      'models.budgetDefault': 'Default ({n})',
      'models.contextDefaultSuffix': ' (default {n})',
      'models.budgetHint': 'Context budget: smaller means DSH compacts earlier. “Default” uses the plugin’s conservative window; other tiers override the declared window.',
      'models.noAccount': '{platform} has no account, so no models are listed.',
      'models.noAccountHint': 'Use “Sync sign-in” or “Sign in” on the Accounts tab first; models appear here once an account exists.',
      'models.hint': 'This list applies only to the active platform tab. Nothing ticked means that platform is unrestricted.',
      'models.imageHint': 'The image toggle overrides the upstream claim: when ticked, images are sent to that model; when unticked, they are replaced with placeholder text before the request.',
      'models.promoHint': 'A discount that is in effect right now, from the upstream\'s time-based pricing rules',
      'models.rateConflict': 'rate mismatch',
      'models.rateConflictHint': 'The official client says {control}, the billing list says {cloud}; showing the former.',
      'models.effortLabel': 'Default effort',
      'models.effortDefault': 'Upstream default',
      'models.effortHint': 'Used when a caller names no reasoning tier. Only tiers this model itself declares are listed.',
      'models.effortStrength': 'Reasoning tiers:',
      'models.effortNone': 'Reasoning tiers: none offered upstream',
      'models.disableThinking': 'Thinking can be off',
      'models.disableThinkingHint': 'Ticked = this model supports turning its reasoning off',
      'models.disableThinkingUnsupported': 'The upstream does not declare that this model can turn reasoning off',
      'models.unsupported': 'n/a',
      'models.probing': 'Testing…',
      'models.speeding': 'Measuring…',
      'models.probeHint': 'Send one minimal request (max_tokens 1, almost no credits) to confirm this model works right now',
      'models.speedHint': 'Measure first-byte latency and throughput: ask it to count 1 to 20',
      'models.presetTarget': 'calls {id}',
      'models.unlisted': 'not confirmed in the official model square',
      'models.unlistedHint': 'These appear only in the gateway list, not in the official square. Most of them answer 404 — reference only.',
      'models.disabledTitle': 'Disabled upstream',
      'models.disabledHint': 'The official square marks these unavailable, so they never reach the picker.',
      'act.speed': 'Speed',
      'effort.minimal': 'minimal',
      'effort.low': 'light',
      'effort.medium': 'medium',
      'effort.high': 'enhanced',
      'effort.xhigh': 'extra',
      'effort.max': 'deep',
      'effort.off': 'off',
      'checkin.title': 'Daily check-in',
      'checkin.claim': 'Check in now',
      'checkin.claiming': 'Claiming…',
      'checkin.claimed': 'Claimed {n} credits today',
      'checkin.available': 'Not claimed yet — {n} credits available',
      'checkin.done': 'Claimed',
      'checkin.failed': 'Claim failed: {message}',
      'checkin.unavailable': 'Check-in state unavailable (missing credential, or upstream did not report it)',
      'checkin.auto': 'Auto check-in',
      'checkin.autoHint': 'Claims once per day for every account with a credential. When off, the background sends no claim requests.',
      'checkin.autoToday': 'Today: {done}/{total} claimed',
      'checkin.autoAll': 'Today: all {total} claimed',
      'checkin.autoPending': '{n} pending retry',
      'checkin.autoOff': 'Auto check-in is off',
      'checkin.autoLastError': 'Last failure: {message}',
      'pool.creditsTitle': 'Credit overview',

      'caps.slotsTitle': 'CodeArts concurrency',
      'caps.slotsBody': 'CodeArts allows 3 concurrent sessions per account, each held about a minute even after you stop. When that limit is hit this plugin queues and retries in place (up to 90s) instead of handing you an error.',
      'caps.slotsNow': '{used} / {limit} in use',
      'caps.slotsBusy': 'All three slots are busy — the next request waits for one to free. Sign in a second account to double the capacity.',
      'caps.mediaTitle': 'Image and video generation',
      'caps.mediaBody': 'This plugin only routes models; it registers no image or video tool. Install the connector that owns that capability if you need it.',
      'caps.proxyTitle': 'Forwarding layer',
      'caps.proxyBody': 'CodeArts requests are signed with SDK-HMAC-SHA256. A local forwarding layer that rewrites bodies (such as billion-context) must pass signed requests through untouched, otherwise every turn fails.',

      'diag.region': 'Platform',
      'diag.host': 'Upstream host',
      'diag.shim': 'Local relay',
      'diag.shimDown': 'not started (provider unregistered)',
      'diag.active': 'Serving account',
      'diag.token': 'Sign-in valid until',
      'diag.models': 'Models in catalog',
      'diag.enabled': 'Models enabled',
      'diag.rates': 'Rates known',
      'diag.ratesNone': 'not provided upstream (the OfficeAce app may not be running)',
      'diag.ratesUpstreamNone': 'the CodeArts upstream exposes no rate field',
      'diag.ratesCount': '{n} model(s) with a rate',
      'diag.ratesSource.none': 'no source',
      'diag.ratesSource.control+cloud': 'official square + billing list (cross-checked)',
      'diag.ratesSource.control': 'official square',
      'diag.ratesSource.cloud': 'billing list',
      'diag.ratesSource.cache': 'last cached',
      'diag.ratesCross': 'Rate cross-check',
      'diag.ratesCrossOk': 'both sources agree',
      'diag.ratesCrossBad': 'mismatches: {list}',
      'diag.pool': 'Account pool',
      'diag.poolOn': 'on · {n} accounts',
      'diag.poolOff': 'off (single account)',
      'diag.lastFailure': 'Last failure',
      'diag.noFailure': 'No errors.',
      'diag.slots': 'Session slots',
      'diag.creditsAt': 'credits read {at}',
      'diag.creditsStale': '(cached)',
      'diag.hint': 'What this card actually read, for pasting into a bug report. Nothing here changes any setting.',

      'err.title': 'Something failed',
      'err.credits': 'Credits unavailable: {message}',
      'err.loginFailed': 'Sign-in failed: {message}',
      'err.loginPartial': 'Signed in, but one step remains: {message}',
      'err.loginTimeout': 'Sign-in timed out — try again.',
      'err.syncOk': 'Synced {n} account(s)',

      'dock.credits': 'Credits {n}',
      'dock.total': '{remain} left of {total}',
      'time.justNow': 'just now',
      'time.minutes': '{n}m ago',
      'time.hours': '{n}h ago',
    }

    /**
     * 图标：**单色线稿**，与设置页左侧导航里宿主自己的图标同一套视觉语言。
     *
     * 为什么不再用 data-URI 图片：图片是独立文档，拿不到页面的 `currentColor`，
     * 于是"浅色主题下深色图标、深色主题下浅色图标"这件事做不到——只能二选一，
     * 换主题就有一半场景看不见。这里直接内联 `<svg>`，描边取 `currentColor`，
     * 颜色跟着所在容器走，导航栏与卡片标题栏都能自动对上。
     *
     * 造型：上方两条横杠代表接入的多个平台，下方一点表示汇入同一条 DSH 路由。
     */
    const iconGlyph = (size, strokeWidth) =>
      h(
        'svg',
        {
          xmlns: 'http://www.w3.org/2000/svg',
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: strokeWidth ?? 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('rect', { x: 2.5, y: 4, width: 19, height: 4.6, rx: 2.3 }),
        h('rect', { x: 5.5, y: 11.2, width: 13, height: 4.6, rx: 2.3 }),
        h('path', { d: 'M12 15.8v2.4' }),
        h('circle', { cx: 12, cy: 20.4, r: 1.9, fill: 'currentColor', stroke: 'none' }),
      )

    // ---- 卡片 CSS（由 dsh-connect-workbuddy 的样式表改名而来，见构建脚本说明） ----
    const CARD_CSS = `.dsm-hwc-card{border:1px solid var(--dsw-alias-border-l2,#36373b);background:var(--dsw-alias-bg-layer-3,#202126);border-radius:12px;list-style:none;transition:border-color .16s,background .16s}
.dsm-hwc-card:hover{border-color:var(--dsw-alias-label-dimmed,#777)}
.dsm-hwc-card-open{background:var(--dsw-alias-bg-layer-2,#25262b);border-color:var(--dsw-alias-label-dimmed,#777)}
.dsm-hwc-card-header{appearance:none;width:100%;font:inherit;color:inherit;text-align:left;cursor:pointer;background:transparent;border:0;border-radius:12px;align-items:center;gap:12px;padding:14px 16px;display:flex}
.dsm-hwc-card-header:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:-2px}
.dsm-hwc-card-head{flex-direction:column;flex:1;gap:4px;min-width:0;display:flex}
.dsm-hwc-card-title{color:var(--dsw-alias-label-primary,#e6e6e6);font-size:15px;font-weight:600;line-height:1.4}
.dsm-hwc-card-description{color:var(--dsw-alias-label-tertiary,#999);font-size:13px;line-height:1.5}
.dsm-hwc-card-chevron{color:var(--dsw-alias-label-tertiary,#999);flex:none;width:16px;height:16px;position:relative;transition:transform .16s}
.dsm-hwc-card-chevron::before{content:"";display:block;position:absolute;left:4px;top:5px;width:7px;height:7px;border-right:1.6px solid currentColor;border-bottom:1.6px solid currentColor;transform:rotate(45deg)}
.dsm-hwc-card-chevron-open{transform:rotate(180deg)}
/* ---- 分段渲染：数据未到时的骨架 ---- */
/* 骨架只占位、不发光乱动。动画极轻（透明度呼吸），避免和真正的内容抢注意力；
   系统开了「减少动态效果」时直接停掉。 */
.dsm-hwc-skeleton{display:flex;flex-direction:column;gap:10px;padding:4px 0 0}
.dsm-hwc-skeleton-title,.dsm-hwc-skeleton-row{display:block;border-radius:8px;background:var(--dsw-alias-bg-layer-4,rgba(127,127,127,.13))}
.dsm-hwc-skeleton-title{width:96px;height:18px;margin-bottom:2px}
.dsm-hwc-skeleton-row{height:40px}
.dsm-hwc-skeleton-row-wide{height:56px}
.dsm-hwc-skeleton-title,.dsm-hwc-skeleton-row{animation:dsm-hwc-breathe 1.5s ease-in-out infinite}
@keyframes dsm-hwc-breathe{0%,100%{opacity:.55}50%{opacity:.9}}
@media (prefers-reduced-motion:reduce){.dsm-hwc-skeleton-title,.dsm-hwc-skeleton-row{animation:none;opacity:.7}}
/* 顶栏某一格还在读数据：位置与名称已在，只有圆点和开关淡下去。 */
.dsm-hwc-tab-cell-pending .dsm-hwc-tab{color:var(--dsw-alias-label-tertiary,#999)}
.dsm-hwc-tab-cell-pending .dsm-hwc-tab-dot{opacity:.45}
.dsm-hwc-tab-cell-pending .dsm-hwc-tab-switch{opacity:.45}
.dsm-hwc-card-body{border-top:1px solid var(--dsw-alias-border-l2,#36373b);margin:0 16px;padding:0 0 8px}
/* 设置页里 shell 已经给了标题栏、边框和滚动容器：这里只留内容，不重复上边框和横向缩进。 */
.dsm-hwc-card.dsm-hwc-card-surface-settings{border:0;background:transparent;border-radius:0}
.dsm-hwc-card.dsm-hwc-card-surface-settings .dsm-hwc-card-body-flat{border-top:0;margin:0;padding:0}
/* 导航与卡片图标都是内联单色线稿，颜色随容器（currentColor），这里只管盒子。 */
.dsm-hwc-nav-icon{display:inline-flex;flex:none;align-items:center;justify-content:center}
.dsm-hwc-card-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:32px;height:32px;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-btn{appearance:none;font:inherit;cursor:pointer;border:1px solid transparent;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5}
.dsm-hwc-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-hwc-btn:disabled{opacity:.4;cursor:default}
.dsm-hwc-btn-outline{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:transparent;font-weight:500}
.dsm-hwc-btn-outline:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed);background:rgba(255,255,255,.04)}
.dsm-hwc-btn-primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}
.dsm-hwc-btn-primary:hover:not(:disabled){opacity:.9}
.dsm-hwc-usage{display:flex;flex-direction:column;gap:16px;margin:0;padding:16px 0 4px}
/* ---- 设置页顶部介绍区 ---- */
/* 与卡片内的正文区分层级：标题略大、正文用次级色、动作行给一点左边强调，
   让"该点什么"在扫读时能跳出来。不加面板底色——设置页已经有一层容器了，
   再套一层阴影就是"卡中卡"的老问题。 */
.dsm-hwc-intro{display:flex;flex-direction:column;gap:6px;padding:0 0 14px;margin:0 0 2px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24))}
.dsm-hwc-intro-title{margin:0;font-size:15px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-intro-body{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dsm-hwc-intro-step{position:relative;margin:2px 0 0;padding-left:12px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dsm-hwc-intro-step::before{content:"";position:absolute;left:0;top:6px;bottom:6px;width:2px;border-radius:2px;background:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-intro-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#999)}
.dsm-hwc-tabs{display:flex;gap:8px;align-items:stretch}
.dsm-hwc-tab-cell{display:flex;align-items:center;gap:4px;flex:1;min-width:0;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:10px;background:var(--dsw-alias-bg-layer-3,#2a2c33);transition:border-color .15s,background .15s}
.dsm-hwc-tab-cell:hover{border-color:var(--dsw-alias-label-dimmed,#777)}
.dsm-hwc-tab-cell:has(.dsm-hwc-tab-active){border-color:var(--dsw-alias-brand-primary,#5686fe);background:var(--dsw-alias-bg-layer-2,#232529)}
.dsm-hwc-tab{appearance:none;font:inherit;cursor:pointer;flex:1;min-width:0;border:0;border-radius:7px;padding:0;color:var(--dsw-alias-label-tertiary,#999);font-size:13px;font-weight:600;line-height:20px;text-align:left;background:transparent;transition:color .15s;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsm-hwc-tab:hover:not(:disabled):not(.dsm-hwc-tab-active){color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-hwc-tab-active{color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-tab-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;vertical-align:baseline}
.dsm-hwc-tab-switch{display:inline-flex;align-items:center;gap:6px;flex:none;margin-left:auto;padding-left:10px;border-left:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));cursor:pointer}
.dsm-hwc-tab-switch-label{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap}
.dsm-hwc-tab-switch input{margin:0;cursor:pointer;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-tab-switch input:disabled{cursor:default}
.dsm-hwc-panels{display:flex;align-items:stretch;gap:2px;margin:16px 0 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24))}
.dsm-hwc-panel-tab{appearance:none;font:inherit;cursor:pointer;border:0;background:transparent;padding:7px 11px;margin-bottom:-1px;border-bottom:2px solid transparent;color:var(--dsw-alias-label-tertiary,#999);font-size:13px;font-weight:600;line-height:20px;white-space:nowrap;transition:color .15s,border-color .15s}
.dsm-hwc-panel-tab:hover:not(.dsm-hwc-panel-tab-active){color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-panel-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-hwc-panel-tab-active{color:var(--dsw-alias-label-primary,#e6e6e6);border-bottom-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-panel{margin-top:12px}
.dsm-hwc-diag{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#232529)}
.dsm-hwc-diag-row{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:8px 12px}
.dsm-hwc-diag-row+.dsm-hwc-diag-row{border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24))}
.dsm-hwc-diag-label{flex:none;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dsm-hwc-diag-value{min-width:0;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:12px;line-height:18px;text-align:right;overflow-wrap:anywhere}
.dsm-hwc-diag-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.dsm-hwc-diag-bad{color:var(--dsw-alias-label-caution,#e8b34b)}
.dsm-hwc-diag-hint{margin:10px 0 0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dsm-hwc-prefs{display:flex;flex-direction:column;gap:14px;padding:2px 0 0}
.dsm-hwc-pref{display:flex;align-items:flex-start;gap:10px;font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0);cursor:pointer}
.dsm-hwc-pref input{flex:none;cursor:pointer;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-pref-check,.dsm-hwc-image-tool-check,.dsm-hwc-video-tool-check,.dsm-hwc-cli-bridge-check,.dsm-hwc-upstream-check,.dsm-hwc-channel-continue-check{inline-size:15px;block-size:15px;margin:3px 0 0}
.dsm-hwc-pref input:disabled{cursor:default}
.dsm-hwc-pref:has(input:disabled){opacity:.6;cursor:default}
.dsm-hwc-pref-copy{display:flex;flex-direction:column;gap:3px;min-width:0}
.dsm-hwc-pref-label{font-weight:500;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-pref-indent{padding-left:25px}
.dsm-hwc-pref-lead{display:flex;align-items:center;justify-content:flex-start;gap:10px;min-width:0}
.dsm-hwc-pref-lead .dsm-hwc-pref-label{flex:none}
.dsm-hwc-pref-hint{color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:17px}
.dsm-hwc-media{padding-left:25px}
.dsm-hwc-media-list{margin:2px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}
.dsm-hwc-media-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px;min-width:0}
.dsm-hwc-media-name{color:var(--dsw-alias-label-secondary,#b8bcc4);font-size:12px}
.dsm-hwc-media-id{color:var(--dsw-alias-label-tertiary,#8b8f98);font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
.dsm-hwc-media-tags{display:inline-flex;flex-wrap:wrap;gap:4px}
.dsm-hwc-media-tag{border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:0 6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8b8f98)}
.dsm-hwc-video-model-select{font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary,#b8bcc4);background:var(--dsw-alias-bg-l1,transparent);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:1px 6px;max-width:100%;min-width:0}
.dsm-hwc-video-model-select:disabled{opacity:.6}
.dsm-hwc-media-empty,.dsm-hwc-media-error{font-size:12px;line-height:17px}
.dsm-hwc-media-empty{color:var(--dsw-alias-label-tertiary,#8b8f98)}
.dsm-hwc-media-error{color:var(--dsw-alias-label-error,#e5675f)}
.dsm-hwc-credit-position{flex:none;max-width:none;margin-top:0;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:7px;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:12px;line-height:16px;cursor:pointer}
.dsm-hwc-credit-position:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dsm-hwc-credit-position:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-hwc-credit-position:disabled{opacity:.5;cursor:default}
.dsm-hwc-tab-off{opacity:.55}
.dsm-hwc-usage-account-actions{display:flex;gap:8px;margin:10px 0 0}
.dsm-hwc-tab-off-notice{color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px;margin:0 0 4px;padding:8px 10px;background:var(--dsw-alias-bg-layer-3,#2a2c33);border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:8px}
.dsm-hwc-usage-hint{padding-left:19px;color:var(--dsw-alias-label-tertiary,#9aa0a8);font-size:12px;line-height:18px}
.dsm-hwc-account-error{color:var(--dsw-alias-state-error-primary,#ef4444);font-size:12px;line-height:18px;white-space:pre-line}
.dsm-hwc-usage-select-wrap{position:relative}
.dsm-hwc-usage-select{appearance:none;width:100%;font:inherit;padding:10px 34px 10px 12px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:10px;color:var(--dsw-alias-label-primary,#e6e6e6);background:var(--dsw-alias-bg-layer-3,#2a2c33);cursor:pointer;transition:border-color .15s,box-shadow .15s}
.dsm-hwc-usage-select:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary,#5686fe);box-shadow:0 0 0 3px rgba(86,134,254,.22)}
.dsm-hwc-usage-select:disabled{opacity:.6;cursor:default}
.dsm-hwc-usage-select-wrap::after{content:"";position:absolute;top:50%;right:12px;width:7px;height:7px;transform:translateY(-65%) rotate(45deg);border-right:1.6px solid var(--dsw-alias-label-secondary,#c6c9d0);border-bottom:1.6px solid var(--dsw-alias-label-secondary,#c6c9d0);pointer-events:none}
.dsm-hwc-usage-text{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dsm-hwc-usage-error{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-hwc-usage-error-block{display:flex;flex-direction:column;align-items:flex-start;gap:10px;margin-top:12px}
.dsm-hwc-usage-dot{width:9px;height:9px;border-radius:50%;flex:0 0 auto}
.dsm-hwc-models{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l2,#36373b);padding-top:14px}
.dsm-hwc-models-fold{display:flex;flex-direction:column;gap:10px}
.dsm-hwc-models-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dsm-hwc-models-title-row{display:flex;align-items:center;gap:6px;min-width:0}
.dsm-hwc-models-title{margin:0;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:14px;font-weight:600;line-height:20px}
.dsm-hwc-models-dirty{margin-left:8px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-state-warn-primary,#f59e0b);color:#1b1d22;font-size:11px;font-weight:600;line-height:16px;vertical-align:1px;white-space:nowrap}
.dsm-hwc-models-summary{margin:2px 0 0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dsm-hwc-panel-note{margin:2px 0 0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dsm-hwc-models-sweep{white-space:nowrap}
.dsm-hwc-models-sweep-summary{margin:6px 0 0;font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-usage-cheer{display:inline-flex;align-items:center;gap:4px;flex:none;text-decoration:underline;text-underline-offset:2px;color:var(--dsw-alias-label-tertiary,#999);font-size:13px;line-height:1.5;transition:color .16s}
.dsm-hwc-usage-cheer-star{font-size:12px;line-height:1;display:inline-flex}
.dsm-hwc-usage-cheer:hover{color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-usage-cheer:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dsm-hwc-pool{display:flex;flex-direction:column;gap:12px;margin:0;padding:16px 0 4px;border-top:1px solid var(--dsw-alias-border-l2,#36373b)}
.dsm-hwc-pool-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsm-hwc-pool-current-badge{margin-left:auto;padding:2px 10px;border-radius:999px;background:var(--dsw-alias-state-success-primary,#22c55e);border:1px solid rgba(34,197,94,.55);color:#fff;font-size:12px;font-weight:600;line-height:18px;white-space:nowrap}
.dsm-hwc-pool-head-pick{margin-left:auto;display:flex;align-items:center;gap:8px;font-size:12px}
.dsm-hwc-pool-head-pick-label{color:var(--dsw-alias-label-secondary,#c6c9d0);white-space:nowrap}
.dsm-hwc-pool-account-select{min-width:200px}
.dsm-hwc-pool-title{margin:0;font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-pool-badge{flex:none;padding:2px 9px;border-radius:999px;font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-brand-primary,#5686fe);background:rgba(86,134,254,.12);border:1px solid rgba(86,134,254,.32)}
.dsm-hwc-pool-actions{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsm-hwc-pool-actions-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsm-hwc-pool-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-note{margin:0;font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-warn{margin:0;padding:9px 11px;border-radius:9px;font-size:12px;line-height:17px;color:var(--dsw-alias-state-warn-primary,#f59e0b);background:rgba(245,158,11,.09);border:1px solid rgba(245,158,11,.3)}
.dsm-hwc-pool-ghosts{display:flex;flex-direction:column;gap:6px}
.dsm-hwc-pool-ghost-list{display:flex;flex-wrap:wrap;gap:6px;margin:0;padding:0;list-style:none}
.dsm-hwc-pool-ghost{display:inline-flex;align-items:center;gap:4px;padding:2px 4px 2px 9px;border-radius:999px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary,#f59e0b);background:rgba(245,158,11,.09);border:1px solid rgba(245,158,11,.3)}
.dsm-hwc-pool-ghost-name{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-hwc-pool-ghost-remove{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:999px;font-size:11px;line-height:1;cursor:pointer;color:inherit;background:transparent}
.dsm-hwc-pool-ghost-remove:hover:not(:disabled){background:rgba(245,158,11,.2)}
.dsm-hwc-pool-ghost-remove:disabled{cursor:default;opacity:.5}
.dsm-hwc-pool-error{margin:0;font-size:12px;line-height:17px;color:var(--dsw-alias-state-error-primary,#ef4444);white-space:pre-line}
.dsm-hwc-pool-table{border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#24262c)}
.dsm-hwc-pool-row{display:grid;grid-template-columns:1.6fr 1fr 1.3fr .9fr .8fr;gap:10px;align-items:center;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);font-size:13px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-row:first-child{border-top:0}
.dsm-hwc-pool-row-head{padding:8px 14px;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-tertiary,#999);font-size:11px;font-weight:600;letter-spacing:.02em;text-transform:uppercase}
.dsm-hwc-pool-row-current{box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-pool-account{display:flex;align-items:center;gap:8px;min-width:0}
.dsm-hwc-pool-account-name{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
/* 账号名一行排：名字占满剩余宽度并省略号截断，徽章不参与压缩。
   华为的账号名是 iam::<uuid>:user:<name> 这种长串，不截断会把整行撑成两行。 */
.dsm-hwc-pool-name-row{display:flex;align-items:center;gap:6px;min-width:0}
.dsm-hwc-pool-account-name b{font-weight:500;color:var(--dsw-alias-label-primary,#e6e6e6);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
.dsm-hwc-pool-name-row .dsm-hwc-pool-current-tag,.dsm-hwc-pool-name-row .dsm-hwc-pool-not-member{flex:none}
/* 只给「手动/自动 + 时间」那一行上小字样式。用直接子选择器限定，否则这条规则会
   盖掉名字行里徽章自己的字号与颜色（徽章是 <span>，正好在匹配范围内）。 */
.dsm-hwc-pool-account-name>.dsm-hwc-pool-order{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999)}
.dsm-hwc-pool-account-name .dsm-hwc-pool-current-tag{align-self:flex-start;margin-top:2px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-state-success-primary,#22c55e);border:1px solid rgba(34,197,94,.55);color:#fff;font-size:11px;font-weight:600;line-height:16px;white-space:nowrap}
.dsm-hwc-pool-account-name .dsm-hwc-pool-order{display:flex;align-items:center;gap:6px;margin-top:2px;flex-wrap:wrap}
.dsm-hwc-pool-account-name .dsm-hwc-pool-rank{display:inline-flex;align-items:center;border-radius:999px;border:1px solid rgba(86,134,254,.32);background:rgba(86,134,254,.12);color:var(--dsw-alias-brand-primary,#5686fe);font-size:11px;font-weight:600;line-height:16px;padding:1px 6px;white-space:nowrap;cursor:default;font-variant-numeric:tabular-nums}
.dsm-hwc-pool-account-name .dsm-hwc-pool-rank-auto{border:1px dashed var(--dsw-alias-border-l1,#2c2d31);background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-account-name .dsm-hwc-pool-move{display:inline-flex;align-items:center;gap:2px}
.dsm-hwc-pool-account-name .dsm-hwc-pool-move-btn{width:18px;height:18px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#2c2d31);background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-secondary,#c6c9d0);font-size:11px;line-height:1;cursor:pointer}
.dsm-hwc-pool-account-name .dsm-hwc-pool-move-btn:disabled{opacity:.4;cursor:default}
.dsm-hwc-pool-account-name .dsm-hwc-pool-move-btn:not(:disabled):focus-visible{background:rgba(86,134,254,.16);border-color:rgba(86,134,254,.55);color:var(--dsw-alias-brand-primary,#5686fe);outline:2px solid rgba(86,134,254,.45);outline-offset:1px}
.dsm-hwc-pool-excluded{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-order-rules{border:1px solid var(--dsw-alias-border-l1,#2c2d31);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#232529);overflow:hidden}
.dsm-hwc-pool-order-rules-summary{padding:8px 12px;cursor:pointer;user-select:none;color:var(--dsw-alias-label-secondary,#c6c9d0);font-size:12px;font-weight:600;line-height:18px}
.dsm-hwc-pool-order-rules-summary:hover{color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-pool-order-rules-summary:focus-visible{outline:2px solid rgba(86,134,254,.55);outline-offset:-2px}
.dsm-hwc-pool-order-rules-body{display:flex;flex-direction:column;gap:8px;padding:0 12px 12px;border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);padding-top:10px}
.dsm-hwc-pool-order-rules-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-order-rules-list li{padding-left:2px}
.dsm-hwc-pool-order-rules-why{margin:0;padding:8px 10px;border-radius:8px;border-left:3px solid var(--dsw-alias-state-warn-primary,#f59e0b);background:rgba(245,158,11,.10);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-credits{display:flex;flex-direction:column;gap:1px;min-width:0;font-variant-numeric:tabular-nums}
.dsm-hwc-pool-credits b{color:var(--dsw-alias-label-primary,#e6e6e6);font-weight:600}
.dsm-hwc-pool-soon{font-size:11px;line-height:16px;color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-soon-plain{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999)}
.dsm-hwc-pool-benefits{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999);min-width:0}
.dsm-hwc-pool-benefit-tag{min-width:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dsm-hwc-pool-benefit{display:flex;flex-wrap:wrap;align-items:center;gap:2px 5px;min-width:0;max-width:100%}
.dsm-hwc-pool-benefit-urgent{color:var(--dsw-alias-state-warn-primary,#f59e0b);font-weight:600}
.dsm-hwc-pool-reason{font-size:11px;line-height:15px;color:var(--dsw-alias-state-warn-primary,#f59e0b);overflow-wrap:anywhere;white-space:normal}
.dsm-hwc-pool-probe,.dsm-hwc-pool-checkin{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999);min-width:0;overflow-wrap:anywhere}
.dsm-hwc-pool-probe{display:flex;flex-direction:column;gap:4px}
.dsm-hwc-pool-probe-main{color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-probe-prov{display:flex;align-items:center;gap:5px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,#999);min-width:0;flex-wrap:wrap}
.dsm-hwc-pool-prov-tag{padding:1px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-tertiary,#999);font-size:10px;font-weight:600;line-height:15px;white-space:nowrap}
.dsm-hwc-pool-prov-live{background:rgba(245,158,11,.16);color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-prov-unknown{background:var(--dsw-alias-bg-layer-3,#2a2c33);border:1px solid var(--dsw-alias-border-l1,#2c2d31);color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-prov-sep{color:var(--dsw-alias-label-dimmed,#9aa0a6);opacity:.7}
.dsm-hwc-pool-prov-age{color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap}
.dsm-hwc-pool-prov-model{color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:190px}
.dsm-hwc-pool-members{display:flex;flex-direction:column;gap:10px}
.dsm-hwc-pool-members-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsm-hwc-pool-members-title{margin:0 0 3px;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-pool-members-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsm-hwc-pool-small-btn{padding:3px 10px;font-size:12px}
.dsm-hwc-pool-check{display:inline-flex;align-items:center;flex:none;cursor:pointer}
.dsm-hwc-pool-check input{margin:0;cursor:pointer;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-pool-check input:disabled{cursor:default;opacity:.5}
.dsm-hwc-pool-checked{color:var(--dsw-alias-state-success-primary,#22a06b)}
.dsm-hwc-pool-unknown{color:var(--dsw-alias-label-dimmed,#9aa0a6)}
.dsm-hwc-pool-not-member{color:var(--dsw-alias-label-dimmed,#9aa0a6)}
.dsm-hwc-pool-settings-wrap{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l2,#36373b);padding-top:14px}
.dsm-hwc-pool-dirty{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-settings{display:flex;flex-direction:column;gap:1px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#24262c)}
.dsm-hwc-pool-modebar{padding:12px 14px;gap:8px;border-color:rgba(86,134,254,.36);background:linear-gradient(180deg,rgba(86,134,254,.10),rgba(86,134,254,.02)),var(--dsw-alias-bg-layer-2,#24262c)}
.dsm-hwc-pool-modebar-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsm-hwc-pool-modebar-label{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-pool-modebar-state{flex:none;padding:1px 9px;border-radius:999px;font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-brand-primary,#5686fe);background:rgba(86,134,254,.14);border:1px solid rgba(86,134,254,.3)}
.dsm-hwc-pool-modebar .dsm-hwc-pool-dirty{margin-left:auto}
.dsm-hwc-pool-modebar .dsm-hwc-pool-note{line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-serving-note{padding-left:10px;border-left:2px solid rgba(86,134,254,.5);color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-card-head{display:flex;align-items:center;gap:8px}
.dsm-hwc-pool-card-title{margin:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-tools{display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;justify-content:flex-start;gap:8px;border:1px dashed var(--dsw-alias-border-l2,#3a3d45);border-radius:12px;padding:6px 10px}
.dsm-hwc-pool-tools .dsm-hwc-bar{flex:0 1 auto;min-width:0;margin:0}
.dsm-hwc-pool-tools .dsm-hwc-bar-status{white-space:normal}
.dsm-hwc-pool-set{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:12px 14px;border-top:1px solid var(--dsw-alias-border-l1,#2c2d31)}
.dsm-hwc-pool-set:first-child{border-top:0}
.dsm-hwc-pool-set-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.dsm-hwc-pool-set-copy b{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-pool-set-copy span{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#999)}
.dsm-hwc-pool-set-ctl{flex:none;display:flex;align-items:center;gap:8px}
.dsm-hwc-pool-num{width:74px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:8px;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:13px;text-align:center;font-variant-numeric:tabular-nums}
.dsm-hwc-pool-select{max-width:260px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:8px;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:13px;cursor:pointer}
.dsm-hwc-pool-select:disabled,.dsm-hwc-pool-num:disabled{opacity:.5;cursor:default}
/* 底部操作栏走正常文档流：跟着内容滚，滚到底才看得见。
   之前是 position:sticky;bottom:0;z-index:2，等于永远钉在卡片底边——
   模型一多就悬在列表上方，挡住最后一行，还会让人以为"改完必须立刻点"。
   现在它就在内容的末尾，读到底自然遇到。 */
.dsm-hwc-pool-save-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-top:1px solid var(--dsw-alias-border-l2,#36373b);padding-top:12px;margin-top:4px;padding-bottom:0}
.dsm-hwc-pool-save-buttons{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex:none;margin-left:auto}
.dsm-hwc-pool-conflict{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:11px 13px;border-radius:10px;background:rgba(245,158,11,.08);border:1px solid var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-pending{flex:none;align-self:center;font-size:12px;line-height:17px;color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-conflict-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.dsm-hwc-pool-conflict-main b{font-size:12px;font-weight:600;color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-conflict-main span{font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-log{border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#24262c)}
.dsm-hwc-pool-log-head{display:flex;align-items:center;justify-content:space-between;padding:9px 14px;background:var(--dsw-alias-bg-layer-3,#2a2c33);border-bottom:1px solid var(--dsw-alias-border-l1,#2c2d31);font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-log-clear{padding:2px 10px;font-size:12px}
.dsm-hwc-pool-log-body{max-height:186px;overflow-y:auto}
.dsm-hwc-pool-log-row{display:flex;gap:10px;padding:7px 14px;border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);font-size:12px;line-height:18px}
.dsm-hwc-pool-log-row:first-child{border-top:0}
.dsm-hwc-pool-log-time{flex:none;color:var(--dsw-alias-label-tertiary,#999);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.dsm-hwc-pool-log-text{min-width:0;overflow-wrap:anywhere}
.dsm-hwc-pool-log-ok{color:var(--dsw-alias-state-success-primary,#22a06b)}
.dsm-hwc-pool-log-warn{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-pool-log-error{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-hwc-pool-log-info{color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-pool-log-empty{padding:14px;font-size:12px;color:var(--dsw-alias-label-tertiary,#999)}
.dsm-hwc-pool-row-actions{display:flex;gap:6px;align-items:center;justify-content:flex-end;flex:none}
.dsm-hwc-pool-row-actions .dsm-hwc-pool-small-btn{padding:2px 10px;font-size:12px}
.dsm-hwc-pool .sw{position:relative;display:inline-block;width:38px;height:22px;flex:none;cursor:pointer}
.dsm-hwc-pool .sw input{position:absolute;opacity:0;width:0;height:0}
.dsm-hwc-pool .sw-track{position:absolute;inset:0;border-radius:999px;background:var(--dsw-alias-border-l2,#3a3d45);transition:background .18s}
.dsm-hwc-pool .sw-track::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .18s;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.dsm-hwc-pool .sw input:checked+.sw-track{background:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-pool .sw input:checked+.sw-track::after{transform:translateX(16px)}
.dsm-hwc-pool .sw input:disabled+.sw-track{opacity:.4}
.dsm-hwc-pool .sw input:disabled{cursor:default}
.dsm-hwc-veil{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.32));backdrop-filter:var(--dsw-mask-blur);cursor:progress}
.dsm-hwc-veil-card{display:flex;flex-direction:column;align-items:center;gap:8px;max-width:min(340px,80vw);padding:16px 20px;border:1px solid var(--dsw-alias-border-l2,#0000001a);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:var(--dsw-elevation-prominent,0 8px 28px rgba(0,0,0,.35))}
.dsm-hwc-veil-text{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#0f1115);text-align:center}
.dsm-hwc-veil-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);text-align:center}
.dsm-hwc-veil-spinner{width:20px;height:20px;color:var(--dsw-alias-label-secondary,#61666b);animation:dsm-hwc-veil-spin 1.5s linear infinite}
.dsm-hwc-veil-spinner-track{opacity:.25}
.dsm-hwc-veil-spinner-arc{stroke-dasharray:12 150;animation:dsm-hwc-veil-dash 1.5s ease-in-out infinite}
@keyframes dsm-hwc-veil-spin{to{transform:rotate(360deg)}}
@keyframes dsm-hwc-veil-dash{0%{stroke-dasharray:12 150;stroke-dashoffset:0}50%{stroke-dasharray:24 150;stroke-dashoffset:-6}to{stroke-dasharray:12 150;stroke-dashoffset:0}}
.dsm-hwc-subtle-text{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}
/* 模型列表：不设高度上限、不出现滚动条。
   原来这里是 max-height:420px + overflow:auto，模型一多就变成内嵌滚动区，
   而它外层已经是设置页的滚动容器——两层滚动条叠在一起，用户要滚两次才看得到
   最后一个模型。workbuddy 的模型列表也是整列铺开，不内嵌滚动。 */
.dsm-hwc-model-scroll{display:flex;flex-direction:column;gap:0}
.dsm-hwc-search{flex:1;min-width:120px;font:inherit;padding:5px 10px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:8px;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-primary,#e6e6e6);font-size:12px}
.dsm-hwc-filter{display:flex;gap:6px;flex-wrap:wrap}
.dsm-hwc-credit-cell{display:flex;flex-direction:column;gap:1px;font-variant-numeric:tabular-nums}
.dsm-hwc-credit-big{color:var(--dsw-alias-label-primary,#e6e6e6);font-weight:600}
.dsm-hwc-link{color:var(--dsw-alias-brand-primary,#5686fe);text-decoration:underline;text-underline-offset:2px;cursor:pointer;background:none;border:0;font:inherit;padding:0}
/* ---- 模型行：结构与 dsh-connect-workbuddy 的模型面板一致（两段式行） ----
   类名前缀用 dsm-hwc-m-，避免与账号面板的 dsm-hwc-pool-* 混在一起。
   这些规则来自 workbuddy 的样式表（MIT, Copyright (c) 2026 LaoDing），
   只做类名替换，数值与 token 保持原样。 */
/* 模型面板的筛选 chip（全部/已启用/可看图）。workbuddy 没有这排筛选，
   所以这是本插件自己补的，视觉上沿用它的 meta-tag 语言。 */
.dsm-hwc-m-filter-chip{appearance:none;font:inherit;padding:1px 9px;border-radius:999px;font-size:11px;line-height:18px;background:rgba(174,179,187,.11);color:var(--dsw-alias-label-secondary,#c6c9d0);border:1px solid transparent;cursor:pointer;transition:border-color .15s,color .15s}
.dsm-hwc-m-filter-chip:hover{border-color:var(--dsw-alias-border-l2,#3a3d45)}
.dsm-hwc-m-filter-chip-on{color:var(--dsw-alias-brand-primary,#5686fe);background:rgba(86,134,254,.14);border-color:rgba(86,134,254,.32)}
/* 模型行右侧的开关组：图片 / 上下文预算 / 测试，全部水平排在名称右边。
   workbuddy 的同一位置就是这一组，间距与字号也照它取。 */
.dsm-hwc-m-model-switches{display:flex;align-items:center;gap:14px;flex:none;flex-wrap:wrap;justify-content:flex-end}
.dsm-hwc-m-budget{display:inline-flex;align-items:center;gap:10px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-m-budget-opt{display:inline-flex;align-items:center;gap:4px;cursor:default}
.dsm-hwc-m-budget-opt input{margin:0;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-m-model-list{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;overflow:hidden}
.dsm-hwc-m-model{display:grid;grid-template-columns:minmax(0,1fr);gap:7px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2,#232529);transition:opacity .16s}
.dsm-hwc-m-model-disabled{opacity:.55}
.dsm-hwc-m-model+.dsm-hwc-m-model{border-top:1px solid var(--dsw-alias-border-l2,#36373b)}
.dsm-hwc-m-model-head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.dsm-hwc-m-model-enabled{display:flex;align-items:center;gap:8px;min-width:0;cursor:pointer;flex:1}
.dsm-hwc-m-model-enabled input{margin:0;accent-color:var(--dsw-alias-brand-primary,#5686fe);flex:none}
.dsm-hwc-m-model-image{display:inline-flex;align-items:center;gap:5px;flex:none;cursor:pointer;color:var(--dsw-alias-label-secondary,#c6c9d0);font-size:11px;line-height:16px}
.dsm-hwc-m-model-image input{margin:0;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-m-model-copy{display:flex;align-items:baseline;gap:8px;min-width:0}
.dsm-hwc-m-model-name{display:inline-flex;align-items:baseline;gap:7px;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:13px;font-weight:500;line-height:19px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-hwc-m-model-name-rate{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;font-weight:400;line-height:16px;flex:none}
.dsm-hwc-m-model-id{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-hwc-m-model-desc{margin:0;color:var(--dsw-alias-label-tertiary,#9aa0a8);font-size:12px;line-height:18px}
.dsm-hwc-m-model-details{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.dsm-hwc-m-model-meta{display:flex;align-items:center;gap:7px 12px;flex-wrap:wrap;color:var(--dsw-alias-label-tertiary,#999);font-size:11px;line-height:16px}
.dsm-hwc-m-model-meta-tag{padding:1px 7px;border-radius:999px;font-size:11px;line-height:15px;background:rgba(174,179,187,.11);color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-m-models-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}
.dsm-hwc-m-models-head-actions .dsm-hwc-btn{white-space:nowrap}
/* 「在模型选择器里显示该平台」总开关：与账号页的 modebar 同一种视觉层级，
   但语义独立（不看池开关，也不受它 disable）。 */
.dsm-hwc-m-visibility{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:10px 0 0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:10px;background:var(--dsw-alias-bg-layer-3,#2a2c33)}
.dsm-hwc-m-visibility-label{font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-hwc-m-visibility-state{flex:none;padding:1px 9px;border-radius:999px;font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-state-success-primary,#22a06b);background:rgba(34,160,107,.14);border:1px solid rgba(34,160,107,.3)}
.dsm-hwc-m-visibility-state-off{color:var(--dsw-alias-label-tertiary,#999);background:rgba(127,127,127,.12);border-color:rgba(127,127,127,.32)}
.dsm-hwc-m-visibility .sw{position:relative;display:inline-block;width:38px;height:22px;flex:none;cursor:pointer}
.dsm-hwc-m-visibility .sw input{position:absolute;opacity:0;width:0;height:0}
.dsm-hwc-m-visibility .sw input:disabled{cursor:default}
.dsm-hwc-m-visibility .sw-track{position:absolute;inset:0;border-radius:999px;background:var(--dsw-alias-border-l2,#3a3d45);transition:background .18s}
.dsm-hwc-m-visibility .sw-track::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .18s;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.dsm-hwc-m-visibility .sw input:checked+.sw-track{background:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-m-visibility .sw input:checked+.sw-track::after{transform:translateX(16px)}
.dsm-hwc-m-visibility .sw input:disabled+.sw-track{opacity:.4}
.dsm-hwc-m-visibility .dsm-hwc-pool-note{margin:0;flex:1;min-width:160px;line-height:18px;color:var(--dsw-alias-label-tertiary,#999);font-size:12px}
.dsm-hwc-m-model-probe{flex:none;padding:3px 10px;font-size:11px;line-height:16px}
.dsm-hwc-m-model-probe-result{margin:0;font-size:12px;line-height:18px;word-break:break-word}
.dsm-hwc-m-model-probe-result-ok{color:var(--dsw-alias-state-success-primary,#22a06b)}
.dsm-hwc-m-model-probe-result-warn{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-hwc-m-model-probe-result-bad{color:var(--dsw-alias-state-error-primary,#ef4444)}
/* ---- 与 dsh-connect-workbuddy 逐条对齐的模型行细节 ---- */
/* 未勾选的模型整行淡下去，但**仍然可读**：用户要能看清自己关掉了哪些，
   而不是一排看不清的灰字。0.55 是 workbuddy 用的值。 */
.dsm-hwc-m-model-off{opacity:.55}
/* 促销徽章：胶囊形状 + 品牌色低透明度底。与 workbuddy 的 .dsm-workbuddy-model-promo 同形。 */
.dsm-hwc-m-model-promo{flex:none;display:inline-flex;align-items:center;padding:0 7px;border-radius:999px;font-size:10px;line-height:16px;font-weight:600;white-space:nowrap;color:var(--dsw-alias-brand-primary,#5686fe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#5686fe) 16%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#5686fe) 40%,transparent)}
/* 倍率不一致：用告警色而不是错误色——两条来源对不上不等于这个模型不能用。 */
.dsm-hwc-m-model-conflict{flex:none;display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;font-size:10px;line-height:16px;font-weight:600;white-space:nowrap;color:var(--dsw-alias-state-warn-primary,#f59e0b);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 45%,transparent)}
/* 「可关闭思考」开关：与图片开关同一套度量（11px、16px 行高）。 */
.dsm-hwc-m-model-off-think{display:inline-flex;align-items:center;gap:5px;flex:none;cursor:pointer;color:var(--dsw-alias-label-secondary,#c6c9d0);font-size:11px;line-height:16px}
.dsm-hwc-m-model-off-think input{margin:0;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-hwc-m-model-off-think-blocked{cursor:not-allowed;opacity:.75}
.dsm-hwc-m-model-flag{margin-left:2px;padding:0 4px;border-radius:4px;background:var(--dsw-alias-label-caution-background,#4a3a1f);color:var(--dsw-alias-label-caution,#e8b34b);font-size:10px;line-height:14px;white-space:nowrap}
/* 默认推理档：原生 select，因为档位是"从模型声明来的动态列表"，
   把它画成按钮组会在 3~6 个档位之间来回换高度。 */
.dsm-hwc-m-model-effort{display:inline-flex;align-items:center;gap:6px;flex:none;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dsm-hwc-m-model-effort-select{appearance:none;font:inherit;font-size:11px;line-height:16px;color:var(--dsw-alias-label-primary,#e6e6e6);background:var(--dsw-alias-bg-layer-3,#2a2c33);border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:6px;padding:2px 8px;cursor:pointer}
.dsm-hwc-m-model-effort-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-hwc-m-model-effort-select:disabled{opacity:.4;cursor:default}
/* 未在官方广场确认的模型分组：折叠头 + 说明。 */
.dsm-hwc-m-unlisted{display:flex;flex-direction:column;gap:8px;margin-top:12px}
.dsm-hwc-m-unlisted>summary{cursor:pointer;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0);list-style:none;display:flex;align-items:center;gap:6px}
.dsm-hwc-m-unlisted>summary::-webkit-details-marker{display:none}
.dsm-hwc-m-unlisted>summary::before{content:"";display:block;width:6px;height:6px;border-right:1.4px solid currentColor;border-bottom:1.4px solid currentColor;transform:rotate(-45deg);flex:none;transition:transform .16s}
.dsm-hwc-m-unlisted[open]>summary::before{transform:rotate(45deg)}
/* 签到卡片：与账号池开关框同形（同样的边框、圆角、内边距）。 */
.dsm-hwc-checkin{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 14px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#232529)}
.dsm-hwc-checkin-copy{display:flex;flex-direction:column;gap:3px;min-width:0}
.dsm-hwc-checkin-title{font-size:13px;font-weight:600;line-height:19px;color:var(--dsw-alias-label-primary,#e6e6e6)}
      .dsm-hwc-checkin-state{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999)}
      .dsm-hwc-checkin-state-ready{color:var(--dsw-alias-state-success-primary,#22a06b)}
      .dsm-hwc-checkin-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:0 0 auto}
      .dsm-hwc-checkin-auto{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap}

      /* 渲染异常时的兜底卡片：宁可显示一段能复制的错误，也不要整页空白。 */
      .dsm-hwc-crash{padding:16px;border:1px solid var(--dsw-alias-border-danger,#e5484d);border-radius:8px;background:var(--dsw-alias-bg-subtle,#fef2f2);color:var(--dsw-alias-label-primary,#111)}
      .dsm-hwc-crash b{display:block;margin-bottom:8px;font-size:13px}
      .dsm-hwc-crash p{margin:0 0 10px;font-size:12px;line-height:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all;white-space:pre-wrap}

`

    /** 插一份样式表；已存在则原地更新（HMR 与二次挂载都不会堆 style 标签）。 */
    function ensureStyle() {
      if (typeof document === 'undefined') return
      const existing = document.querySelector(`style[data-plugin-css="${CSS_ID}"]`)
      if (existing !== null) {
        if (existing.textContent !== CARD_CSS) existing.textContent = CARD_CSS
        return
      }
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-connect-huawei'
      tag.dataset.pluginCss = CSS_ID
      tag.textContent = CARD_CSS
      document.head.appendChild(tag)
    }

    // ---- 小工具 ----
    function formatNumber(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return value.toFixed(value >= 100 ? 0 : 2).replace(/\.00$/u, '')
    }

    /**
     * 额度数字的显示格式。
     *
     * 三个平台的量级差得太远，不能都用 `formatNumber`：
     *   码道   100            （积分）
     *   果办   2293           （积分）
     *   Deveco 499949356      （token，5 亿）
     *
     * 直接打印九位数会把"积分"那一列撑变形，而且用户也读不出量级。
     * 所以过万才缩写：`50万` / `5亿`，保留一位小数；一万以下原样。
     *
     * 注意这里用十进制（万=1e4、亿=1e8），与 `compactTokens` 的 1024 进制不同：
     * 那个用于上下文窗口（技术上按 1024 算），这个是用户看的额度数字（按中文习惯）。
     *
     * `precise` 用于"剩余"那一格：Deveco 的剩余与总量都在 5 亿附近，缩写到两位
     * 小数后两边都显示「5亿」，用户就看不出还剩多少。精确档给 `4.9995亿` 这种
     * 四位有效数字，既没长到撑破格子，也能看出"几乎没动"。
     */
    function formatCredits(value, precise = false) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (value < 10_000) return formatNumber(value)
      if (value < 100_000_000) {
        const wan = value / 10_000
        if (precise && wan < 100) return wan.toFixed(2).replace(/\.?0+$/u, '') + '万'
        return (wan >= 100 ? wan.toFixed(0) : wan.toFixed(1).replace(/\.0$/u, '')) + '万'
      }
      const yi = value / 100_000_000
      if (precise) return (yi >= 10 ? yi.toFixed(3) : yi.toFixed(4)).replace(/\.?0+$/u, '') + '亿'
      return (yi >= 100 ? yi.toFixed(0) : yi.toFixed(2).replace(/\.?0+$/u, '')) + '亿'
    }

    function compactTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
      if (value >= 1_048_576) return (value / 1_048_576).toFixed(value % 1_048_576 === 0 ? 0 : 1) + 'M'
      if (value >= 1024) return Math.round(value / 1024) + 'K'
      return String(value)
    }

    /**
     * 推理档位的中文说明。
     *
     * 上游只给 effort 标识（low/high/max），含义由它自己的 `reasoningLevels[].description`
     * 给（"轻量推理"/"增强推理"/"深度推理"）。这里优先用上游那句话，因为档位的
     * 语义在模型之间会变——glm-5.2 的 high 与 deepseek 的 high 不是同一件事。
     */
    function effortLabel(level, t) {
      const key = 'effort.' + level
      const text = t(key)
      return text === key ? level : text
    }

    function clockOf(timestamp) {
      if (typeof timestamp !== 'number' || timestamp <= 0) return '—'
      const date = new Date(timestamp)
      const month = String(date.getMonth() + 1).padStart(2, '0')
      const day = String(date.getDate()).padStart(2, '0')
      const hour = String(date.getHours()).padStart(2, '0')
      const minute = String(date.getMinutes()).padStart(2, '0')
      return month + '/' + day + ' ' + hour + ':' + minute
    }

    function relativeTime(timestamp, t) {
      if (typeof timestamp !== 'number' || timestamp <= 0) return '—'
      const delta = Date.now() - timestamp
      if (delta < 60_000) return t('time.justNow')
      if (delta < 3_600_000) return t('time.minutes', { n: Math.floor(delta / 60_000) })
      if (delta < 86_400_000) return t('time.hours', { n: Math.floor(delta / 3_600_000) })
      return clockOf(timestamp)
    }

    /**
     * 账号的**显示名**。
     *
     * 果办给的身份是 `iam::<domainId>:user:<name>` 这种长串，直接铺在表格里会把
     * 「当前使用」徽章和积分列一起挤走（实测截图里账号名占了半行）。这里只取
     * `user:` 之后的部分，没有这个形状就退回最后一个 `:` 之后。
     *
     * 注意这只改**显示**：账号 id 仍然是完整串，用于去重、排序与请求选号。
     */
    function displayNameOf(label) {
      const text = String(label ?? '').trim()
      if (text === '') return ''
      const afterUser = /:user:(.+)$/u.exec(text)
      if (afterUser !== null) return afterUser[1]
      const afterColon = /:([^:]+)$/u.exec(text)
      if (afterColon !== null && text.includes(':')) return afterColon[1]
      return text
    }

    /**
     * 把三个平台形状不同的积分口径归一成 { total, used, remain }。
     *
     *   码道：{ total: {total, used, remain}, bonus, basic, ... }
     *   果办：{ total: number, used: number, remain: number, groups: [...] }
     *   Deveco：{ hourly, weekly, monthly, primary: {total, used, remaining} }
     *           —— 字段叫 `remaining` 而不是 `remain`，且多包了一层 `primary`。
     */
    function creditNumbers(credits) {
      if (credits === undefined || credits === null) return undefined
      /**
       * Deveco 先判：它的 `total` 是数字（5 亿），会命中下面那条"数字口径"分支，
       * 但字段名是 `remaining`，取 `remain` 会得到 undefined → 卡片上显示「—」。
       * 所以必须在通用分支之前把它接住。
       */
      const primary = credits.primary
      if (primary !== undefined && primary !== null && typeof primary === 'object') {
        return { total: primary.total, used: primary.used, remain: primary.remaining }
      }
      const group = credits.total
      if (group !== undefined && group !== null && typeof group === 'object') {
        return { total: group.total, used: group.used, remain: group.remain }
      }
      if (typeof credits.total === 'number' || typeof credits.remain === 'number') {
        return { total: credits.total, used: credits.used, remain: credits.remain }
      }
      return undefined
    }

    /**
     * 最近一个过期时间。
     *
     * 三个平台的字段不同：码道给额度周期（periodEnd）与积分包到期，
     * 果办给订阅到期（expiresAt）与每个积分包自己的 expiresAt。
     * Deveco 给的是额度窗口的重置时刻（`primary.nextResetTime`），语义与前两者
     * 不同——不是"额度作废"，而是"用掉的量在这里归零"，但对用户是同一件事：
     * 什么时候能再用。所以一起参与取最近。
     * 取能解析出日期里最早的那个——用户想知道的是"什么时候会掉"，不是"最晚什么时候"。
     */
    function nearestExpiry(credits) {
      if (credits === undefined || credits === null) return undefined
      const candidates = []
      const push = (value) => {
        if (typeof value === 'string' && value.trim() !== '') candidates.push(value)
      }
      push(credits.expiresAt)
      push(credits.periodEnd)
      // Deveco：额度窗口重置时刻
      const primary = credits.primary
      if (primary !== undefined && primary !== null && typeof primary === 'object') {
        push(primary.nextResetTime)
      }
      for (const group of Array.isArray(credits.groups) ? credits.groups : []) push(group.expiresAt)
      if (candidates.length === 0) return undefined
      const sorted = candidates
        /**
         * Deveco 给的 `"2026-12-15 00:00:00"` 带空格分隔，`Date.parse` 在部分
         * 浏览器（尤其 Safari/WebKit）会返回 NaN。换成 ISO 的 `T` 再试一次，
         * 两次都不行就当"不可解析"，仍会把原文交给调用方显示。
         */
        .map((text) => {
          let at = Date.parse(text)
          if (!Number.isFinite(at) && text.includes(' ')) at = Date.parse(text.replace(' ', 'T'))
          return { text, at }
        })
        .filter((entry) => Number.isFinite(entry.at))
        .sort((a, b) => a.at - b.at)
      if (sorted.length === 0) return candidates[0]
      return sorted[0].text
    }

    /** 一个账号在卡片上的状态文案与色调。 */
    function accountState(account, t) {
      if (account.hasCredential === false) {
        return { text: t('state.disabled'), tone: 'bad', reason: account.syncError || '' }
      }
      if (account.disabled === true) {
        return {
          text: t('state.disabledFor', { min: Math.max(1, Math.ceil((account.disabledRemainingMs || 0) / 60_000)) }),
          tone: 'bad',
          reason: account.lastError || '',
        }
      }
      if (account.cooling === true) {
        return {
          text: t('state.cooling', { sec: Math.max(1, Math.ceil((account.cooldownRemainingMs || 0) / 1000)) }),
          tone: 'warn',
          reason: account.lastError || '',
        }
      }
      return { text: t('state.ready'), tone: 'ok', reason: '' }
    }

    // ---- 组件 ----
    function BusyOverlay(props) {
      return h(
        'div',
        { className: 'dsm-hwc-veil', role: 'status', 'aria-live': 'polite' },
        h(
          'div',
          { className: 'dsm-hwc-veil-card' },
          h('div', { className: 'dsm-hwc-veil-text' }, props.text),
          props.hint === undefined ? null : h('div', { className: 'dsm-hwc-veil-hint' }, props.hint),
        ),
      )
    }

    function DiagRow(props) {
      return h(
        'div',
        { className: 'dsm-hwc-diag-row' },
        h('span', { className: 'dsm-hwc-diag-label' }, props.label),
        h(
          'span',
          { className: 'dsm-hwc-diag-value' + (props.mono === true ? ' dsm-hwc-diag-mono' : '') + (props.bad === true ? ' dsm-hwc-diag-bad' : '') },
          props.children,
        ),
      )
    }

    function dotStyle(tone) {
      const color =
        tone === 'ok' ? 'var(--dsw-alias-state-success-primary,#22c55e)'
          : tone === 'warn' ? 'var(--dsw-alias-state-warn-primary,#f59e0b)'
            : tone === 'bad' ? 'var(--dsw-alias-state-error-primary,#ef4444)'
              : 'var(--dsw-alias-label-tertiary,#999)'
      return { background: color }
    }

    /** 顶栏一格：供应商名 + 该平台的账号池开关。 */
    function RegionCell(props) {
      const { label, active, tone, poolOn, onSelect, onTogglePool, pending, t, busy } = props
      /**
       * `pending` = 数据还没到，但这一格的位置与名称已经确定。
       *
       * 此时**只把值置空，不动布局**：平台名照常显示（它是静态的），开关置灰
       * 且不可点（后面没有真实状态可切），小圆点淡下去表示"正在读"。
       * 这样首帧就有一排稳定的格子，数据到达时只是颜色和勾选状态变了，
       * 不会有"整块内容突然长出来"的跳变。
       */
      return h(
        'div',
        { className: 'dsm-hwc-tab-cell' + (pending ? ' dsm-hwc-tab-cell-pending' : '') },
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': active,
            'aria-busy': pending === true,
            className: 'dsm-hwc-tab' + (active ? ' dsm-hwc-tab-active' : ''),
            onClick: onSelect,
            title: label,
          },
          h('span', { 'aria-hidden': 'true', className: 'dsm-hwc-tab-dot', style: dotStyle(tone) }),
          label,
        ),
        h(
          'label',
          { className: 'dsm-hwc-tab-switch', title: t('tab.switchPool') },
          /**
           * 可见的文字标签。
           *
           * 2.3.2 之前这里只有一个方框，靠 `title` 说明它是「账号池」。一个没有标签、
           * 又恰好在平台名旁边的复选框，几乎一定被读成"启用这个平台"——用户取消勾选
           * 码道、却发现模型选择器里码道那一整组还在，就是这么来的。
           */
          h('span', { className: 'dsm-hwc-tab-switch-label', 'aria-hidden': 'true' }, t('tab.poolLabel')),
          h('input', {
            type: 'checkbox',
            checked: poolOn,
            // pending 时禁用：开关背后没有真实状态，点它只会产生一个假象。
            disabled: pending === true || busy !== '',
            'aria-label': t('tab.switchPool') + ' — ' + label,
            onChange: (event) => onTogglePool(event.target.checked),
          }),
        ),
      )
    }

    /**
     * 数据未就绪时的面板骨架。
     *
     * 为什么不是"什么都不画"：`null` 让整块高度为零，内容到达时页面会突然长高，
     * 用户正在看的位置被推走。骨架占住**大致相同的高度**，只让里面的条形占位，
     * 到达时原地替换，不产生位移。
     *
     * 为什么不用转圈遮罩：遮罩暗示"你不能操作"，但此时面板本来就是空的、没有可
     * 操作的东西；而遮罩还会挡住顶栏，让人连"在读哪个平台"都看不到。
     */
    function PanelSkeleton(props) {
      const { rows } = props
      return h(
        'section',
        { className: 'dsm-hwc-skeleton', 'aria-hidden': 'true' },
        h('span', { className: 'dsm-hwc-skeleton-title' }),
        ...Array.from({ length: rows }, (_, index) =>
          h('span', { key: index, className: 'dsm-hwc-skeleton-row' + (index === 0 ? ' dsm-hwc-skeleton-row-wide' : '') }),
        ),
      )
    }

    /** 账号表格的一行。 */
    function AccountRow(props) {
      const { account, platform, checked, index, total, current, poolOn, slots, onToggle, onMove, onRemove, onTest, t, busy } = props
      const state = accountState(account, t)
      const numbers = creditNumbers(account.credits)
      const expiry = nearestExpiry(account.credits)
      const slot = Array.isArray(slots) ? slots.find((entry) => entry.accountId === account.id) : undefined
      return h(
        'div',
        { className: 'dsm-hwc-pool-row' + (current ? ' dsm-hwc-pool-row-current' : '') },
        h(
          'span',
          { className: 'dsm-hwc-pool-account' },
          h(
            'label',
            { className: 'dsm-hwc-pool-check' },
            h('input', {
              type: 'checkbox',
              checked,
              disabled: busy !== '' || !poolOn,
              title: poolOn ? '' : t('pool.disabled'),
              'aria-label': displayNameOf(account.label),
              onChange: (event) => onToggle(event.target.checked),
            }),
          ),
          h('span', { className: 'dsm-hwc-usage-dot', style: dotStyle(state.tone), 'aria-hidden': 'true' }),
          h(
            'span',
            { className: 'dsm-hwc-pool-account-name' },
            h(
              'span',
              { className: 'dsm-hwc-pool-name-row' },
              h('b', { title: account.label }, displayNameOf(account.label)),
              current ? h('span', { className: 'dsm-hwc-pool-current-tag' }, t('pool.currentBadge')) : null,
              checked ? null : h('span', { className: 'dsm-hwc-pool-not-member' }, t('pool.notMember')),
            ),
            h(
              'span',
              { className: 'dsm-hwc-pool-order' },
              h('span', { className: 'dsm-hwc-pool-rank dsm-hwc-pool-rank-auto' }, poolOn ? t('pool.auto') : t('pool.manual')),
              h(
                'span',
                { className: 'dsm-hwc-pool-move' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsm-hwc-pool-move-btn',
                    disabled: busy !== '' || index === 0,
                    title: t('act.up'),
                    'aria-label': t('act.up'),
                    onClick: () => onMove(-1),
                  },
                  '↑',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsm-hwc-pool-move-btn',
                    disabled: busy !== '' || index === total - 1,
                    title: t('act.down'),
                    'aria-label': t('act.down'),
                    onClick: () => onMove(1),
                  },
                  '↓',
                ),
              ),
              h(
                'span',
                { className: 'dsm-hwc-subtle-text' },
                account.syncedAt === undefined ? '' : t('state.testedAt', { at: clockOf(account.syncedAt) }),
              ),
            ),
          ),
        ),
        h(
          'span',
          { className: 'dsm-hwc-credit-cell' },
          numbers === undefined
            ? h('span', null, t('pool.creditsNone'))
            : h(
                'span',
                null,
                h('b', null, formatCredits(numbers.remain, true)),
                h('span', { className: 'dsm-hwc-subtle-text' }, ' / ' + formatCredits(numbers.total)),
              ),
          expiry === undefined ? null : h('span', { className: 'dsm-hwc-pool-soon-plain' }, t('pool.creditsExpireAt', { at: expiry })),
          // 读取时刻：积分是"某时某刻读到的快照"，不是实时推送。标出来，用户就能
          // 判断数字有多旧（以及是否刚刷新过），而不是疑惑"怎么和官方客户端不一样"。
          typeof account.credits?.fetchedAt === 'number'
            ? h(
                'span',
                { className: 'dsm-hwc-pool-soon-plain' },
                t('pool.creditsReadAt', { at: clockOf(account.credits.fetchedAt) }),
              )
            : null,
        ),
        h(
          'span',
          { className: 'dsm-hwc-pool-probe' },
          h('span', { className: 'dsm-hwc-pool-probe-main' }, state.text),
          // 原因完整显示（换行而非截断）：网关失败的 error_code 往往在后半句，
          // 截成 60 字就只剩"模型网关接口 401："，等于没说。
          state.reason === ''
            ? null
            : h('span', { className: 'dsm-hwc-pool-reason', title: state.reason }, state.reason),
        ),
        platform === 'codearts'
          ? h(
              'span',
              { className: 'dsm-hwc-pool-checkin' },
              slot === undefined ? '—' : t('caps.slotsNow', { used: slot.used, limit: slot.limit }),
            )
          : h('span', { className: 'dsm-hwc-pool-checkin' }, '—'),
        h(
          'span',
          { className: 'dsm-hwc-pool-row-actions' },
          h(
            'button',
            { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline dsm-hwc-pool-small-btn', disabled: busy !== '', onClick: onTest },
            t('act.test'),
          ),
          h(
            'button',
            { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline dsm-hwc-pool-small-btn', disabled: busy !== '', onClick: onRemove },
            t('act.remove'),
          ),
        ),
      )
    }

    /**
     * 一行模型：与 dsh-connect-workbuddy 的模型面板逐条对齐。
     *
     * 第一段（head）：[☑ 名字 · x倍率 促销徽章] ......... [□ 图片] [□ 可关闭思考] [默认推理 ▾] [测试] [测速]
     * 第二段（details）：最大上下文 …  最大输出 …  推理强度 low/high/max
     *
     * 为什么要两段：名称与它的开关属于"这是什么模型"，上下文/输出/推理档属于
     * "它怎么跑"。挤成一条网格时，名字一长就把后面的数字推到换行，整列读起来
     * 像一段散文。
     *
     * ## 与 1.4.0 的差别
     *
     * 1.4.0 的第二段只有"上下文/输出/纯文本"三样，推理档是**写死的文字**。
     * 现在推理档是真的可选：`defaultEfforts` 里存的选择会经 adapter 的
     * `defaultThinkingEffort` 下发，档位列表来自**这个模型自己声明的档位**。
     *
     * 促销徽章与倍率都由 host 算好（`model.rate`），卡片只负责画——时段判断
     * 在浏览器里再实现一遍必然与 host 漂移。
     */
    function ModelRow(props) {
      const { model, on, images, onToggle, onToggleImage, onTest, onSpeed, onBudget, budget, effort, onEffort, busy, mark, t } = props
      // displayName 由宿主算好（含倍率后缀），与选择器里显示的名字完全一致。
      const name = model.displayName || model.name || model.id
      const showId = model.name !== undefined && model.name !== model.id
      const rate = model.rate ?? null
      /**
       * 上下文预算档位。
       *
       * 四档：200K / 500K / 1M / 默认窗口。
       *
       * 这里**不按模型窗口过滤固定档**：目录里的窗口现在可能来自上游（果办广场
       * 给了 198000 / 512000 / 1000000），但上游也可能只给 null，那时是我们自己的
       * 保守默认值。用实现细节去否决用户的选择，等于把"上游可能超时"这件事
       * 替他决定了。
       */
      const native = model.contextWindow
      const FIXED_BUDGETS = [
        { key: 204800, label: '200K' },
        { key: 512000, label: '500K' },
        { key: 1048576, label: '1M' },
      ]
      const budgets = [
        ...FIXED_BUDGETS.filter((tier) => tier.key !== native),
        { key: native, label: t('models.budgetDefault', { n: compactTokens(native) }) },
      ]
      const activeBudget = typeof budget === 'number' && budget > 0 ? budget : native
      const effectiveContext = activeBudget
      const budgetCustomised = activeBudget !== native

      /** 这个模型自己声明的推理档位；一个都没有就整条控件不出现。 */
      const efforts = Array.isArray(model.reasoningLevels) ? model.reasoningLevels.map((level) => level.effort) : []
      const activeEffort = typeof effort === 'string' && efforts.includes(effort) ? effort : ''

      return h(
        'div',
        { className: 'dsm-hwc-m-model' + (on ? '' : ' dsm-hwc-m-model-off') },
        // ---- 第一段：名称 + 右侧开关组 ----
        h(
          'div',
          { className: 'dsm-hwc-m-model-head' },
          h(
            'label',
            { className: 'dsm-hwc-m-model-enabled', title: t('models.enableHint') },
            h('input', { type: 'checkbox', checked: on, onChange: (event) => onToggle(event.target.checked) }),
            h(
              'span',
              { className: 'dsm-hwc-m-model-copy' },
              h(
                'span',
                { className: 'dsm-hwc-m-model-name', title: model.id },
                name,
                // 促销徽章：只在"此刻确实比基准便宜"时出现，来源是上游的时段规则。
                rate !== null && rate.promo !== undefined
                  ? h('span', { className: 'dsm-hwc-m-model-promo', title: t('models.promoHint') }, rate.promo)
                  : null,
                // 倍率两条来源对不上时明确标出来，不挑一个看起来合理的数字。
                rate !== null && rate.conflict !== undefined
                  ? h(
                      'span',
                      {
                        className: 'dsm-hwc-m-model-conflict',
                        title: t('models.rateConflictHint', { control: rate.conflict.control, cloud: rate.conflict.cloud }),
                      },
                      t('models.rateConflict'),
                    )
                  : null,
              ),
              showId ? h('span', { className: 'dsm-hwc-m-model-name-rate' }, model.id) : null,
            ),
          ),
          h(
            'div',
            { className: 'dsm-hwc-m-model-switches' },
            h(
              'label',
              { className: 'dsm-hwc-m-model-image', title: t('models.imageHint') },
              h('input', { type: 'checkbox', checked: images, onChange: (event) => onToggleImage(event.target.checked) }),
              t('models.images'),
            ),
            /**
             * 「可关闭思考」开关。
             *
             * 只有上游明确说 supportsDisableReasoning 时才可点：其余模型即使勾了
             * 也没有对应的出站字段，勾选框会变成一个什么都不做的控件。
             */
            h(
              'label',
              {
                className: 'dsm-hwc-m-model-off-think' + (model.supportsDisableReasoning === true ? '' : ' dsm-hwc-m-model-off-think-blocked'),
                title: model.supportsDisableReasoning === true ? t('models.disableThinkingHint') : t('models.disableThinkingUnsupported'),
              },
              h('input', {
                type: 'checkbox',
                checked: false,
                disabled: model.supportsDisableReasoning !== true,
                onChange: (event) => onEffort(event.target.checked ? 'off' : ''),
              }),
              t('models.disableThinking'),
              model.supportsDisableReasoning !== true ? h('span', { className: 'dsm-hwc-m-model-flag' }, t('models.unsupported')) : null,
            ),
            // 默认推理档：只列模型自己声明的档位。
            efforts.length === 0
              ? null
              : h(
                  'label',
                  { className: 'dsm-hwc-m-model-effort', title: t('models.effortHint') },
                  t('models.effortLabel'),
                  h(
                    'select',
                    {
                      className: 'dsm-hwc-m-model-effort-select',
                      value: activeEffort,
                      disabled: busy !== '',
                      onChange: (event) => onEffort(event.target.value),
                    },
                    h('option', { value: '' }, t('models.effortDefault')),
                    ...efforts.map((level) =>
                      h('option', { key: level, value: level }, level + ' · ' + effortLabel(level, t)),
                    ),
                  ),
                ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsm-hwc-btn dsm-hwc-btn-outline dsm-hwc-m-model-probe',
                disabled: busy !== '',
                title: t('models.probeHint'),
                onClick: onTest,
              },
              busy !== '' && mark === 'probe' ? t('models.probing') : t('act.test'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsm-hwc-btn dsm-hwc-btn-outline dsm-hwc-m-model-probe',
                disabled: busy !== '',
                title: t('models.speedHint'),
                onClick: onSpeed,
              },
              busy !== '' && mark === 'speed' ? t('models.speeding') : t('act.speed'),
            ),
          ),
        ),
        // ---- 第二段：能力数字 ----
        h(
          'div',
          { className: 'dsm-hwc-m-model-details' },
          h(
            'span',
            { className: 'dsm-hwc-m-model-meta' },
            h(
              'span',
              null,
              t('models.maxContext') +
                ' ' +
                compactTokens(effectiveContext) +
                (budgetCustomised ? t('models.contextDefaultSuffix', { n: compactTokens(native) }) : ''),
            ),
            h('span', null, t('models.maxOutput') + ' ' + compactTokens(model.maxTokens)),
            // 推理强度如实写出来源：声明了就是上游给的，没声明就说明"不提供档位"。
            h(
              'span',
              null,
              efforts.length === 0
                ? t('models.effortNone')
                : t('models.effortStrength') + ' ' + efforts.join(' / '),
            ),
            images ? null : h('span', { className: 'dsm-hwc-m-model-id' }, t('models.textOnly')),
            model.presetTarget !== undefined
              ? h('span', { className: 'dsm-hwc-m-model-id' }, t('models.presetTarget', { id: model.presetTarget }))
              : null,
          ),
          // 上下文预算：四个单选，可点。选中值来自 status 的 contextBudgets。
          h(
            'span',
            { className: 'dsm-hwc-m-budget', title: t('models.budgetHint') },
            ...budgets.map((option) =>
              h(
                'label',
                { key: String(option.key), className: 'dsm-hwc-m-budget-opt' },
                h('input', {
                  type: 'radio',
                  name: 'budget-' + model.id,
                  checked: activeBudget === option.key,
                  disabled: busy !== '',
                  title: t('models.budgetHint'),
                  onChange: () => onBudget(option.key === native ? null : option.key),
                }),
                option.label,
              ),
            ),
          ),
        ),
        // ---- 第三段（可选）：这个模型上最近一次测试/测速的结果 ----
        model.probeResult === undefined
          ? null
          : h(
              'p',
              {
                className:
                  'dsm-hwc-m-model-probe-result dsm-hwc-m-model-probe-result-' + (model.probeResult.ok === true ? 'ok' : 'bad'),
              },
              model.probeResult.text,
            ),
      )
    }


    function HuaweiCard(props) {
      const { t } = props
      /**
       * 这一份是挂在设置面板里的一整页，还是旧插件页里的一张卡。
       *
       * 必须**在组件最开头**求值：下面的介绍区、顶栏文案、以及最后的外壳选择
       * 都要读它。之前它定义在函数末尾（紧挨着外壳分支），而介绍区在中间就
       * 引用了它，于是 `const` 处于暂时性死区，渲染直接抛
       * `Cannot access 'settingsSurface' before initialization`——
       * 语法检查查不出来，只有真正渲染才会炸。
       */
      const settingsSurface = props.surface === 'settings'

      const [status, setStatus] = useState(undefined)
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')
      const [tab, setTab] = useState('')
      const [panel, setPanel] = useState('accounts')
      /** 默认展开：这张卡的全部内容都是状态读数，折叠着就没有意义了。 */
      const [open, setOpen] = useState(true)
      const [drafts, setDrafts] = useState({})
      const [imageDrafts, setImageDrafts] = useState({})
      /**
       * 每个模型上最近一次「测试 / 测速」的结果，按模型 id 存。
       *
       * 放在这里而不是状态轮询里：它是**一次性**的诊断输出，60 秒一轮的状态刷新
       * 不该把它冲掉，用户看到的结论也不该在下一轮自动消失。
       */
      const [probeResults, setProbeResults] = useState({})
      const [search, setSearch] = useState('')
      const [filter, setFilter] = useState('all')
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = useCallback(async () => {
        try {
          const response = await fetch(ROUTE + '/status')
          if (!response.ok) throw new Error('status ' + response.status)
          const next = await response.json()
          if (!alive.current) return
          setStatus(next)
          setError('')
          // 没编辑过的栏目用宿主的值填充；改过但还没保存的草稿不被轮询覆盖。
          setDrafts((previous) => {
            const merged = { ...previous }
            for (const row of next.platforms ?? []) {
              if (merged[row.platform] === undefined) {
              merged[row.platform] = row.enabled === null ? null : Array.isArray(row.enabled) ? row.enabled : []
            }
            }
            return merged
          })
          setImageDrafts((previous) => {
            const merged = { ...previous }
            for (const row of next.platforms ?? []) {
              if (merged[row.platform] === undefined) merged[row.platform] = { ...(row.images ?? {}) }
            }
            return merged
          })
          return next
        } catch (cause) {
          if (alive.current) setError(String(cause))
          return undefined
        }
      }, [])

      const call = useCallback(async (path, body, method) => {
        const response = await fetch(path, {
          method: method ?? (body === undefined ? 'GET' : 'POST'),
          ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        })
        const payload = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(payload.error ?? 'HTTP ' + response.status)
        return payload
      }, [])

      /**
       * 首屏：先要一份**立即可得**的状态（宿主侧走缓存，零网络），
       * 再判断这份积分是不是旧的：缺数字、或者读取时刻已经超过 `CREDITS_STALE_MS`，
       * 就单独触发一次"只刷积分"的 live 读。
       *
       * 为什么不能只看"缺不缺数字"：缓存里永远有上次的数字（例：三天前的 2294），
       * 所以 2.2.1 那个 `credits === undefined` 的判断在"有旧缓存"时永远不成立——
       * 卡片一直停在旧值，和果办客户端里的实时余额对不上（2294 vs 1453）。
       * 现在按 `creditsFetchedAt` 的年龄判断：打开页面与每次 60 秒轮询时，
       * 只要发现旧了，就立刻拉一次 live 并更新状态。
       */
      const creditsStale = useCallback((snapshot) => {
        if (snapshot === undefined || snapshot === null) return false
        for (const row of snapshot.platforms ?? []) {
          const accounts = (row.accounts ?? []).filter((account) => account.hasCredential === true)
          if (accounts.length === 0) continue
          if (accounts.some((account) => account.credits === undefined)) return true
          const at = row.creditsFetchedAt
          if (typeof at !== 'number' || Date.now() - at > CREDITS_STALE_MS) return true
        }
        return false
      }, [])

      const refreshCreditsOnce = useCallback(async () => {
        try {
          const result = await call(ROUTE + '/refresh-credits', {})
          if (alive.current && result.status) setStatus(result.status)
        } catch {
          /* 积分刷新失败不弹错：下一次轮询会重试 */
        }
      }, [call])

      useEffect(() => {
        let cancelled = false
        let refreshing = false
        const tick = async () => {
          const snapshot = await load()
          if (cancelled || refreshing) return
          if (!creditsStale(snapshot)) return
          refreshing = true
          try {
            await refreshCreditsOnce()
          } finally {
            refreshing = false
          }
        }
        void tick()
        const timer = setInterval(() => void tick(), 60_000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [load, creditsStale, refreshCreditsOnce])

      const run = useCallback(
        async (key, work) => {
          setBusy(key)
          setNotice('')
          setError('')
          try {
            await work()
          } catch (cause) {
            setError(String(cause))
          } finally {
            setBusy('')
          }
        },
        [],
      )

      const onSync = useCallback(
        () =>
          run('sync', async () => {
            const result = await call(ROUTE + '/sync', {})
            if (result.status) setStatus(result.status)
            // 按 PLATFORM_ORDER 求和，而不是写死两个平台：加第三个平台时
            // 漏改这里会让"同步成功"的数字少算一个平台。
            const total = PLATFORM_ORDER.reduce((sum, p) => sum + (result[p]?.accounts ?? 0), 0)
            setNotice(t('err.syncOk', { n: total }))
            const snapshot = await load()
            // 同步换来的账号/凭证是新的，但积分还是旧缓存：顺手补一次 live 读。
            if (creditsStale(snapshot)) await refreshCreditsOnce()
          }),
        [call, load, refreshCreditsOnce, creditsStale, run, t],
      )

      const onRefreshModels = useCallback(
        () =>
          run('refresh', async () => {
            const result = await call(ROUTE + '/refresh-models', {})
            if (result.status) setStatus(result.status)
            setNotice(t('act.saved'))
          }),
        [call, run, t],
      )

      const onLogin = useCallback(
        (platform) =>
          run('login:' + platform, async () => {
            const started = await call(ROUTE + '/login', { platform })
            if (typeof window !== 'undefined' && started.authorizeUrl) {
              window.open(started.authorizeUrl, '_blank', 'noopener')
            }
            const deadline = Date.now() + 5 * 60 * 1000
            for (;;) {
              await new Promise((resolve) => setTimeout(resolve, 2000))
              const state = await call(ROUTE + '/login/status?platform=' + encodeURIComponent(platform))
              if (state.last && state.last.ok) {
                // 登录成功但差一步（果办的模型网关没取到）：如实报出来，
                // 否则用户看到"登录成功了"却依然用不了，只能反复重登。
                if (typeof state.last.warning === 'string' && state.last.warning !== '') {
                  setNotice(t('err.loginPartial', { message: state.last.warning }))
                } else {
                  setNotice(t('act.saved'))
                }
                await load()
                return
              }
              if (state.last && state.last.ok === false) {
                throw new Error(t('err.loginFailed', { message: state.last.message || '' }))
              }
              if (Date.now() > deadline) throw new Error(t('err.loginTimeout'))
            }
          }),
        [call, load, run, t],
      )

      const togglePool = useCallback(
        (platform, enabled) =>
          run('pool:' + platform, async () => {
            const result = await call(ROUTE + '/pool', { platform, enabled })
            if (result.status) setStatus(result.status)
            setNotice(enabled ? t('pool.enabled') : t('pool.disabled'))
          }),
        [call, run, t],
      )

      /**
       * 「在模型选择器里显示该平台」总开关。
       *
       * 立刻生效，不经过上面那个「保存」：它写的是 `hiddenPlatforms`，而 adapter 每次
       * `listModels` 都重算一遍目录，所以开关一动选择器就跟着变——不存在"点了保存却
       * 没生效"这一档。
       */
      const setPlatformVisible = useCallback(
        (platform, visible) =>
          run('visible:' + platform, async () => {
            const result = await call(ROUTE + '/platform-visibility', { platform, visible })
            if (result.status) setStatus(result.status)
            setNotice(visible ? t('models.visibleNoticeOn') : t('models.visibleNoticeOff'))
          }),
        [call, run, t],
      )

      const removeAccount = useCallback(
        (platform, id) =>
          run('remove:' + id, async () => {
            await call(ROUTE + '/accounts?platform=' + encodeURIComponent(platform) + '&id=' + encodeURIComponent(id), undefined, 'DELETE')
            await load()
          }),
        [call, load, run],
      )

      /** 账号池成员勾选：整份清单一起写，避免连点时后一次覆盖前一次。 */
      const setMembers = useCallback(
        (platform, members) =>
          run('members:' + platform, async () => {
            const result = await call(ROUTE + '/pool-members', { platform, members })
            if (result.status) setStatus(result.status)
          }),
        [call, run],
      )

      const toggleMember = useCallback(
        (platform, row, id, next) => {
          // 宿主的 poolMembers 有三种取值：null（不限制，全部参与）、数组（只这些）、
          // 空数组（一个都不参与）。null 要先展开成"当前全部账号"再改，否则第一次
          // 取消勾选会被当成"清单从 null 变成 [id]"，语义正好反过来。
          const all = (row?.accounts ?? []).map((account) => account.id)
          const declared = row?.poolMembers
          const current = Array.isArray(declared) ? declared : all
          const value = next ? [...current, id] : current.filter((entry) => entry !== id)
          void setMembers(platform, [...new Set(value)])
        },
        [setMembers],
      )

      /**
       * 上下文预算：**立即生效**，不走保存按钮。
       *
       * 理由：这个值决定 DSH 何时压缩对话，属于"运行时参数"而不是"目录草稿"。
       * 放进草稿态会让用户以为点了保存才生效，而实际上它影响的是下一次请求。
       * `null` = 回到原生窗口（宿主侧会删掉这一项，而不是写一个固定数字）。
       */
      const onBudget = useCallback(
        (platform, modelId, budget) =>
          run('budget:' + modelId, async () => {
            const result = await call(ROUTE + '/context-budget', { platform, model: modelId, budget })
            if (result.status) setStatus(result.status)
          }),
        [call, run],
      )

      /**
       * 默认推理档位。`effort === null` 表示回到上游默认（删掉这一项）。
       *
       * 立即生效、不进草稿：档位是"单选一个值"，没有"改了但没保存"的语义，
       * 而预算那一栏也是同样处理（同一个面板里的两个控件不该有两套保存逻辑）。
       */
      const onEffort = useCallback(
        (platform, modelId, effort) =>
          run('effort:' + modelId, async () => {
            const result = await call(ROUTE + '/default-effort', { platform, model: modelId, effort })
            if (result.status) setStatus(result.status)
          }),
        [call, run],
      )

      /**
       * 立即签到（按平台；两个平台都有签到，且这是唯一会改上游状态的按钮）。
       *
       * 只签当前 tab 的平台、且只签有凭证的账号（后端自己会跳过没有凭证的账号，
       * 但按钮的 disabled 已经在能判断的地方先挡一次）。
       */
      const onCheckIn = useCallback(
        (platform) =>
          run('checkin', async () => {
            const result = await call(ROUTE + '/checkin', { platform })
            if (result.status) setStatus(result.status)
            setNotice(t('checkin.done'))
          }),
        [call, run, t],
      )

      /** 自动签到开关。关掉后后台只保留日切心跳，不再发领取请求。 */
      const onAutoCheckin = useCallback(
        (enabled) =>
          run('auto-checkin', async () => {
            const result = await call(ROUTE + '/auto-checkin', { enabled })
            if (result.status) setStatus(result.status)
          }),
        [call, run],
      )

      /** 保存：模型勾选与图片开关一起写，切到另一栏再按保存也不丢改动。 */
      const onSave = useCallback(
        () =>
          run('save', async () => {
            const enabled = {}
            for (const row of status?.platforms ?? []) {
              enabled[row.platform] = drafts[row.platform] !== undefined ? drafts[row.platform] : row.enabled ?? null
            }
            await call(ROUTE + '/enabled-models', { enabled })
            for (const row of status?.platforms ?? []) {
              const platform = row.platform
              const draft = imageDrafts[platform] ?? {}
              const baseline = row.images ?? {}
              const ids = new Set([...Object.keys(draft), ...Object.keys(baseline)])
              for (const id of ids) {
                if (draft[id] === baseline[id]) continue
                if (draft[id] === undefined) continue
                await call(ROUTE + '/images', { platform, model: id, enabled: draft[id] === true })
              }
            }
            setNotice(t('act.saved'))
            await load()
          }),
        [call, drafts, imageDrafts, load, run, status, t],
      )

      const moveAccount = useCallback(
        (platform, index, delta) =>
          run('order:' + platform, async () => {
            const row = (status?.platforms ?? []).find((entry) => entry.platform === platform)
            const ids = (row?.accounts ?? []).map((account) => account.id)
            const target = index + delta
            if (target < 0 || target >= ids.length) return
            const next = [...ids]
            const [moved] = next.splice(index, 1)
            next.splice(target, 0, moved)
            const result = await call(ROUTE + '/account-order', { platform, order: next })
            if (result.status) setStatus(result.status)
          }),
        [call, run, status],
      )

      const platforms = status?.platforms ?? []
      /**
       * 选中的平台。**没有数据时也先选第一个**，而不是留空。
       *
       * 留空会让顶栏两个格子都不高亮、下面四个 panel 全部渲染 null——首帧就是
       * 一片空白。可"默认选第一个"本身不需要数据，它只依赖平台顺序（静态）。
       */
      const activeTab =
        tab !== '' && platforms.some((row) => row.platform === tab)
          ? tab
          : (platforms.length > 0 ? platforms[0].platform : PLATFORM_ORDER[0])
      const active = platforms.find((row) => row.platform === activeTab)
      /** 数据还没到（或这个平台还没出现在 status 里）。用来决定渲染骨架还是真值。 */
      const pending = active === undefined
      /**
       * 这个平台有没有可用账号。
       *
       * 与适配器的 hasAccount 是同一个判据（有凭证才算），因为两边必须一致：
       * 选择器里不列、卡片里却列，用户勾了也选不到；反过来卡片不列、选择器却列，
       * 就会出现"我从没勾过它，选择器里却有"。
       */
      const hasUsableAccount =
        active !== undefined && (active.accounts ?? []).some((account) => account.hasCredential !== false)
      const models = active?.models?.models ?? []
      /**
       * 这个平台此刻在不在模型选择器里。
       *
       * 默认 `true`：旧状态快照里没有这个字段，缺字段当"可见"读——把没见过的新字段
       * 当成"已隐藏"，会让升级后的第一帧把所有平台都标成藏起来了。
       */
      const platformVisibleOn = active?.visible !== false
      /**
       * 勾选草稿：**null = 不限制（全选）**，[] = 一个都不选，数组 = 只这些。
       * 以前 null 与 [] 都当"不限制"，于是「全不选」保存后选择器反而列出全部模型。
       */
      const enabledDraft =
        active === undefined
          ? []
          : drafts[active.platform] !== undefined
            ? drafts[active.platform]
            : active.enabled === undefined
              ? null
              : active.enabled
      const enabledSet = enabledDraft === null ? null : new Set(enabledDraft)
      /**
       * 汇总里的数字只数**目录里真实存在**的模型。
       *
       * 清单里可能还留着已经下线的 id（码道的 `Qwen3-VL-235B` 就是这样：上游目录
       * 里已经没有它，清单里那一条却一直留着）。按清单长度数会显示"已勾选 4 个"、
       * 下面只有 3 行，看上去像是勾选没生效。
       */
      const enabledCount = enabledSet === null ? 0 : models.filter((model) => enabledSet.has(model.id)).length
      const imagesDraft = active === undefined ? {} : imageDrafts[active.platform] ?? {}
      const imageOf = (model) => (typeof imagesDraft[model.id] === 'boolean' ? imagesDraft[model.id] : model.supportsImages === true)

      const filteredModels = useMemo(() => {
        const needle = search.trim().toLowerCase()
        return models.filter((model) => {
          if (filter === 'on' && enabledSet !== null && !enabledSet.has(model.id)) return false
          if (filter === 'image' && !imageOf(model)) return false
          if (needle === '') return true
          return (model.name || '').toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle)
        })
      }, [models, filter, search, enabledDraft, imagesDraft])

      /**
       * 一个模型行的渲染器。
       *
       * 抽成函数而不是内联进 map，是因为「正式清单」与「未确认清单」两处都要画
       * 完全一样的行——复制一份必然在下次改动时漂移（这正是 1.4.0 的模型行与
       * workbuddy 差开一截的原因之一）。
       */
      const renderModelRow = (model) =>
        h(ModelRow, {
          key: model.id,
          model: { ...model, probeResult: probeResults[model.id] },
          on: enabledSet === null ? true : enabledSet.has(model.id),
          images: imageOf(model),
          onToggle: (next) =>
            setDrafts((previous) => {
              // null = 不限制：切到"显式清单"时以"当前全部模型"为起点，否则
              // 第一次取消勾选会把清单从 null 变成 [除它以外的所有]？不——从空集开始
              // 更符合直觉：用户取消了一个模型，就该只剩"不是它"的那些。
              const base =
                previous[active.platform] !== undefined
                  ? previous[active.platform]
                  : active.enabled === undefined
                    ? null
                    : active.enabled
              const current = base === null ? models.map((entry) => entry.id) : Array.isArray(base) ? base : []
              const value = next ? [...current, model.id] : current.filter((entry) => entry !== model.id)
              return { ...previous, [active.platform]: [...new Set(value)] }
            }),
          onToggleImage: (next) =>
            setImageDrafts((previous) => ({
              ...previous,
              [active.platform]: { ...(previous[active.platform] ?? {}), [model.id]: next },
            })),
          /**
           * 「测试」：真的发一次最小请求。
           *
           * 1.4.0 这里调的是 `/refresh-models`（只重拉目录），所以它验证的是
           * "这个 id 还在清单里"，不是"这个模型能用"。用户点它想知道的是后者。
           */
          onTest: () =>
            void run('probe:' + model.id, async () => {
              setProbeResults((previous) => ({ ...previous, [model.id]: undefined }))
              const result = await call(ROUTE + '/probe-model', { platform: active.platform, model: model.id })
              setProbeResults((previous) => ({
                ...previous,
                [model.id]: {
                  ok: result.ok === true,
                  text:
                    result.ok === true
                      ? t('models.probeOkReal', { model: model.name || model.id, ms: result.elapsedMs })
                      : t('models.probeFailed', { model: model.name || model.id, message: result.message ?? '' }),
                },
              }))
            }),
          /** 「测速」：首字节 + 吐字速度。 */
          onSpeed: () =>
            void run('speed:' + model.id, async () => {
              setProbeResults((previous) => ({ ...previous, [model.id]: undefined }))
              const result = await call(ROUTE + '/speed-test', { platform: active.platform, model: model.id })
              setProbeResults((previous) => ({
                ...previous,
                [model.id]: {
                  ok: result.ok === true,
                  text:
                    result.ok === true
                      ? result.tokensPerSecond === undefined
                        ? t('models.speedFirst', { ms: result.firstByteMs })
                        : t('models.speedBoth', { ms: result.firstByteMs, tps: result.tokensPerSecond })
                      : t('models.probeFailed', { model: model.name || model.id, message: result.message ?? '' }),
                },
              }))
            }),
          budget: (active.contextBudgets ?? {})[model.id],
          onBudget: (next) => void onBudget(active.platform, model.id, next),
          // 默认推理档：'' 表示"用上游默认"（删掉这一项）。
          effort: (active.defaultEfforts ?? {})[model.id],
          onEffort: (next) => void onEffort(active.platform, model.id, next === '' ? null : next),
          busy,
          mark: busy === 'probe:' + model.id ? 'probe' : busy === 'speed:' + model.id ? 'speed' : '',
          t,
        })

      const toneOf = (row) => {
        if (row === undefined) return 'idle'
        if ((row.accounts ?? []).length === 0) return 'warn'
        if (row.creditsError !== undefined) return 'warn'
        const broken = (row.accounts ?? []).some((account) => account.hasCredential === false || account.disabled === true)
        return broken ? 'bad' : 'ok'
      }

      const busyText =
        busy === '' ? ''
          : busy === 'sync' ? t('act.syncing')
            : busy === 'refresh' ? t('act.refreshing')
              : busy === 'save' ? t('act.saving')
                : busy.startsWith('login:') ? t('act.loggingIn')
                  : t('act.saving')

      // ---- 顶栏 ----
      /**
       * 分两段渲染：**先骨架，后数据**。
       *
       * 之前这里直接 `platforms.map(...)`。`status` 还没到时 `platforms` 是空数组，
       * 于是整张卡在首帧是一片空白——标题栏、平台切换、panel 标签全都不存在，
       * 用户先看到一个高度为零的矩形，然后内容"啪"地跳出来。加载越慢越难受，
       * 而这里恰好要等宿主回 status（含积分、目录）才能填。
       *
       * 但"要等数据"的只是**值**，不是**布局**：平台名称与数量是静态已知的
       * （PLATFORMS / PLATFORM_DISPLAY_NAMES，客户端此刻就能算），所以先用它们
       * 画出完整的骨架，数据到了只替换里面的数字。首帧就有稳定结构，不会跳。
       */
      const skeletonRows = platforms.length > 0
        ? platforms
        : PLATFORM_ORDER.map((platform) => ({ platform, displayName: PLATFORM_LABELS[platform], pending: true }))

      /**
       * 顶部介绍区。
       *
       * 只在设置页（`surface: 'settings'`）渲染。旧插件页里这段信息由卡片自己的
       * 标题栏承担（图标 + 标题 + 描述），而设置页的 shell 拿走了标题栏，所以
       * 必须在这里补回来——否则用户进入这一页，第一眼看到的是两个平台开关，
       * 完全不知道这是干什么的、第一次该点哪里。
       *
       * 三段的结构是刻意的：
       *   1. 一遍话说明「接进来了什么」——回答"这是什么"；
       *   2. 一步可照做的动作——回答"我现在该做什么"；
       *   3. 一条前置条件——回答"为什么它没按预期工作"。
       * 不讲面板结构（tab 自己会说），也不重复下面的按钮名，只点名一次
       * 「同步登录态」，因为那是真正的入口。
       */
      const intro = settingsSurface
        ? h(
            'section',
            { className: 'dsm-hwc-intro' },
            h('h2', { className: 'dsm-hwc-intro-title' }, t('intro.title')),
            h('p', { className: 'dsm-hwc-intro-body' }, t('intro.body')),
            h('p', { className: 'dsm-hwc-intro-step' }, t('intro.stepSync')),
            h('p', { className: 'dsm-hwc-intro-note' }, t('intro.note')),
          )
        : null

      const header = h(
        'div',
        { className: 'dsm-hwc-tabs', role: 'tablist', 'aria-label': t('card.title') },
        ...skeletonRows.map((row) =>
          h(RegionCell, {
            key: row.platform,
            label: row.displayName,
            active: row.platform === activeTab,
            tone: toneOf(row),
            poolOn: row.poolEnabled === true,
            onSelect: () => setTab(row.platform),
            onTogglePool: (enabled) => void togglePool(row.platform, enabled),
            pending: row.pending === true,
            t,
            busy,
          }),
        ),
      )

      // ---- 面板 tab ----
      const panels = h(
        'div',
        { className: 'dsm-hwc-panels', role: 'tablist', 'aria-label': t('card.title') },
        ...[
          ['accounts', t('panel.accounts')],
          ['models', t('panel.models')],
          ['caps', t('panel.caps')],
          ['diag', t('panel.diag')],
        ].map(([key, label]) =>
          h(
            'button',
            {
              key,
              type: 'button',
              role: 'tab',
              'aria-selected': panel === key,
              className: 'dsm-hwc-panel-tab' + (panel === key ? ' dsm-hwc-panel-tab-active' : ''),
              onClick: () => setPanel(key),
            },
            label,
          ),
        ),
      )

      // ---- 账号面板 ----
      //
      // 结构与 dsh-connect-workbuddy 对齐：标题行 → 账号池开关框 → 成员计数与
      // 全选/全不选 → 操作行 → 表格 → 虚线工具条。用户在两个连接器插件之间切换时
      // 不该重新学一遍"开关在哪、全选在哪、表格的列怎么读"。
      const memberCount = (active?.accounts ?? []).filter((account) => account.poolMember !== false).length
      const totalAccounts = (active?.accounts ?? []).length
      const slotsBusy =
        active?.platform === 'codearts' &&
        Array.isArray(active.sessions) &&
        active.sessions.length > 0 &&
        active.sessions.every((slot) => slot.used >= slot.limit)

      const accountsPanel =
        active === undefined
          ? h(PanelSkeleton, { rows: 5 })
          : h(
              'section',
              { className: 'dsm-hwc-pool' },
              // 标题行：左边「账号池」，右边当前服务的账号（短名）。
              h(
                'div',
                { className: 'dsm-hwc-pool-head' },
                h('h3', { className: 'dsm-hwc-pool-title' }, t('pool.title')),
                active.activeAccount === undefined
                  ? null
                  : h(
                      'span',
                      { className: 'dsm-hwc-pool-current-badge', title: active.activeAccount.label },
                      t('pool.current', { account: displayNameOf(active.activeAccount.label) }),
                    ),
              ),
              // 账号池开关框：整个框是一个带开关的说明区，与 workbuddy 同形。
              h(
                'div',
                { className: 'dsm-hwc-pool-settings dsm-hwc-pool-modebar' },
                h(
                  'div',
                  { className: 'dsm-hwc-pool-modebar-row' },
                  h(
                    'label',
                    { className: 'sw', title: t('pool.toggleHint') },
                    h('input', {
                      type: 'checkbox',
                      checked: active.poolEnabled === true,
                      disabled: busy !== '',
                      'aria-label': t('pool.toggle'),
                      onChange: (event) => void togglePool(active.platform, event.target.checked),
                    }),
                    h('span', { className: 'sw-track' }),
                  ),
                  h('b', { className: 'dsm-hwc-pool-modebar-label' }, t('pool.toggle')),
                  h(
                    'span',
                    { className: 'dsm-hwc-pool-modebar-state' },
                    active.poolEnabled === true ? t('pool.modeAuto') : t('pool.modeManual'),
                  ),
                ),
                h('p', { className: 'dsm-hwc-pool-note' }, active.poolEnabled ? t('pool.enabledHint') : t('pool.hint')),
              ),
              // 成员头：计数 + 全选 / 全不选。
              h(
                'div',
                { className: 'dsm-hwc-pool-members-head' },
                h(
                  'div',
                  null,
                  h('h4', { className: 'dsm-hwc-pool-members-title' }, t('pool.membersTitle')),
                  h('p', { className: 'dsm-hwc-pool-note' }, t('pool.membersHint')),
                ),
                h(
                  'div',
                  { className: 'dsm-hwc-pool-members-actions' },
                  h('span', { className: 'dsm-hwc-pool-hint' }, t('pool.selectedCount', { n: memberCount, total: totalAccounts })),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsm-hwc-btn dsm-hwc-btn-outline',
                      disabled: busy !== '' || active.poolEnabled !== true || totalAccounts === 0,
                      title: t('pool.selectAllHint'),
                      // null = 不限制（全部参与）。用 null 而不是 []，否则和「全不选」撞车。
                      onClick: () => void setMembers(active.platform, null),
                    },
                    t('pool.selectAll'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsm-hwc-btn dsm-hwc-btn-outline',
                      disabled: busy !== '' || active.poolEnabled !== true || totalAccounts === 0,
                      title: t('pool.selectNoneHint'),
                      onClick: () => void setMembers(active.platform, []),
                    },
                    t('pool.selectNone'),
                  ),
                ),
              ),
              // 操作行：左边是"同步 / 刷新模型 / 扫码登录"，右边是"重新检测账号"。
              h(
                'div',
                { className: 'dsm-hwc-pool-actions' },
                h(
                  'div',
                  { className: 'dsm-hwc-pool-actions-group' },
                  h(
                    'button',
                    { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-primary', disabled: busy !== '', onClick: onSync },
                    busy === 'sync' ? t('act.syncing') : t('act.sync'),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline', disabled: busy !== '', onClick: onRefreshModels },
                    busy === 'refresh' ? t('act.refreshing') : t('act.refreshModels'),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline', disabled: busy !== '', onClick: () => void onLogin(active.platform) },
                    busy === 'login:' + active.platform
                      ? t('act.loggingIn')
                      : // Deveco 没有本插件自己的扫码登录：凭证由 DevEco Code 官方客户端持有，
                        // 本插件只读。所以这个按钮对它来说是"再读一次本机登录态"。
                        active.platform === 'deveco'
                        ? t('act.sync')
                        : t('act.login'),
                  ),
                ),
                h(
                  'div',
                  { className: 'dsm-hwc-pool-actions-group' },
                  h(
                    'button',
                    { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline', disabled: busy !== '', onClick: onSync },
                    t('act.rescan'),
                  ),
                ),
              ),
              slotsBusy ? h('p', { className: 'dsm-hwc-pool-warn' }, t('caps.slotsBusy')) : null,
              (active.accounts ?? []).length === 0
                ? h('p', { className: 'dsm-hwc-pool-warn' }, t('pool.noAccount'))
                : h(
                    'div',
                    { className: 'dsm-hwc-pool-table' },
                    h(
                      'div',
                      { className: 'dsm-hwc-pool-row dsm-hwc-pool-row-head' },
                      h('span', null, t('pool.columnAccount')),
                      // Deveco 的额度单位是 token，不是积分，表头分开叫。
                      h('span', null, active.platform === 'deveco' ? t('pool.columnQuota') : t('pool.columnCredits')),
                      h('span', null, t('pool.columnProbe')),
                      h('span', null, active.platform === 'codearts' ? t('pool.columnSlots') : ''),
                      h('span', null),
                    ),
                    ...(active.accounts ?? []).map((account, index) =>
                      h(AccountRow, {
                        key: account.id,
                        account,
                        platform: active.platform,
                        index,
                        total: (active.accounts ?? []).length,
                        current: active.activeAccount?.id === account.id,
                        poolOn: active.poolEnabled === true,
                        slots: active.sessions,
                        checked: account.poolMember !== false,
                        onToggle: (next) => toggleMember(active.platform, active, account.id, next),
                        onMove: (delta) => void moveAccount(active.platform, index, delta),
                        onRemove: () => void removeAccount(active.platform, account.id),
                        onTest: () =>
                          void run('test:' + account.id, async () => {
                            // 走积分接口探测：它同样要过鉴权，能返回数字就证明凭证是活的，
                            // 而它不消耗对话额度——用聊天接口探测等于替用户烧一次配额。
                            const result = await call(ROUTE + '/probe', { platform: active.platform, id: account.id })
                            if (result.status) setStatus(result.status)
                            setNotice(
                              result.ok === true
                                ? t('act.probeOk', { account: displayNameOf(account.label) })
                                : t('act.probeFailed', { account: displayNameOf(account.label), message: result.message ?? '' }),
                            )
                          }),
                        t,
                        busy,
                      }),
                    ),
                  ),
              // 虚线工具条：与 workbuddy 的「扫码登录 / 导出账号 / 导入账号」同位置同形状。
              h(
                'div',
                { className: 'dsm-hwc-pool-tools' },
                h(
                  'button',
                  { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline', disabled: busy !== '', onClick: () => void onLogin(active.platform) },
                  t('act.login'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsm-hwc-btn dsm-hwc-btn-outline',
                    disabled: busy !== '',
                    title: t('act.exportHint'),
                    onClick: () => void run('export', async () => {
                      // 只导出**非机密**字段：凭证永远不出本机。
                      const rows = (active.accounts ?? []).map((account) => ({
                        platform: active.platform,
                        id: account.id,
                        label: account.label,
                      }))
                      const blob = new Blob([JSON.stringify({ version: 1, accounts: rows }, null, 2)], { type: 'application/json' })
                      const url = URL.createObjectURL(blob)
                      const anchor = document.createElement('a')
                      anchor.href = url
                      anchor.download = 'dsh-connect-huawei-accounts.json'
                      anchor.click()
                      URL.revokeObjectURL(url)
                      setNotice(t('act.exportDone', { n: rows.length }))
                    }),
                  },
                  t('act.export'),
                ),
                h('span', { className: 'dsm-hwc-pool-hint' }, t('act.importHint')),
              ),
              h('p', { className: 'dsm-hwc-pool-note' }, t('pool.orderHint')),
              /**
               * 每日签到（**两个平台都有**）。
               *
               * 2.2.0 起码道也有签到——它不是独立接口，而是 `/v1/ops/delivery` 里
               * `triggerEvent === 'user.login'` 的活动。所以这一块不再按平台隐藏，
               * 标题下的状态行跟着当前 tab 走。
               *
               * 自动签到（右侧开关）：后台每天为**每个有凭证的账号**各领一次。
               * 关掉后只保留一个日切心跳，不发任何领取请求。
               */
              (() => {
                const state = status?.checkIns?.[active.platform]
                const auto = status?.autoCheckin
                const today = auto?.today
                const autoText =
                  auto === undefined || auto.enabled !== true
                    ? t('checkin.autoOff')
                    : today === null || today === undefined
                      ? t('checkin.autoHint')
                      : today.pending === 0
                        ? t('checkin.autoAll', { total: today.total })
                        : t('checkin.autoToday', { done: today.done, total: today.total }) +
                          ' · ' +
                          t('checkin.autoPending', { n: today.pending })
                const autoError = today?.lastError ?? auto?.lastError
                return h(
                  'div',
                  { className: 'dsm-hwc-checkin' },
                  h(
                    'span',
                    { className: 'dsm-hwc-checkin-copy' },
                    h('span', { className: 'dsm-hwc-checkin-title' }, t('checkin.title')),
                    h(
                      'span',
                      {
                        className:
                          'dsm-hwc-checkin-state' +
                          (state !== undefined && state.claimed !== true ? ' dsm-hwc-checkin-state-ready' : ''),
                      },
                      state === undefined
                        ? t('checkin.unavailable')
                        : state.claimed === true
                          ? t('checkin.claimed', { n: state.points })
                          : t('checkin.available', { n: state.points }),
                    ),
                    h('span', { className: 'dsm-hwc-checkin-state' }, autoText),
                    autoError === undefined
                      ? null
                      : h('span', { className: 'dsm-hwc-checkin-state' }, t('checkin.autoLastError', { message: autoError })),
                  ),
                  h(
                    'span',
                    { className: 'dsm-hwc-checkin-actions' },
                    h(
                      'label',
                      { className: 'sw', title: t('checkin.autoHint') },
                      h('input', {
                        type: 'checkbox',
                        checked: auto?.enabled === true,
                        disabled: busy !== '',
                        'aria-label': t('checkin.auto'),
                        onChange: (event) => void onAutoCheckin(event.target.checked),
                      }),
                      h('span', { className: 'sw-track' }),
                    ),
                    h('span', { className: 'dsm-hwc-checkin-auto' }, t('checkin.auto')),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsm-hwc-btn dsm-hwc-btn-outline',
                        // 状态未知或今天已经领过时不可点：这两种情况下点下去都不会有结果。
                        disabled: busy !== '' || state === undefined || state.claimed === true,
                        onClick: () => void onCheckIn(active.platform),
                      },
                      busy === 'checkin' ? t('checkin.claiming') : t('checkin.claim'),
                    ),
                  ),
                )
              })(),
              active.creditsError === undefined
                ? null
                : h('p', { className: 'dsm-hwc-pool-error' }, t('err.credits', { message: active.creditsError })),
            )

      // ---- 模型面板 ----
      const modelsPanel =
        active === undefined
          ? h(PanelSkeleton, { rows: 4 })
          : hasUsableAccount !== true
            ? // 没有账号：整栏换成一句可照做的提示，而不是列出缓存目录。
              // 列出模型的唯一含义是"这些你可以选"，而这个平台此刻一个请求都发不出去。
              h(
                'section',
                { className: 'dsm-hwc-models' },
                h(
                  'div',
                  { className: 'dsm-hwc-models-head' },
                  h(
                    'div',
                    { className: 'dsm-hwc-models-title-row' },
                    h('h3', { className: 'dsm-hwc-models-title' }, t('models.title')),
                  ),
                ),
                h('p', { className: 'dsm-hwc-pool-warn' }, t('models.noAccount', { platform: active.displayName })),
                h('p', { className: 'dsm-hwc-models-summary' }, t('models.noAccountHint')),
              )
            : h(
              'section',
              { className: 'dsm-hwc-models' },
              h(
                'div',
                { className: 'dsm-hwc-models-head' },
                h(
                  'div',
                  { className: 'dsm-hwc-models-title-row' },
                  h('h3', { className: 'dsm-hwc-models-title' }, t('models.title')),
                  h(
                    'span',
                    { className: 'dsm-hwc-pool-badge' },
                    t('models.total', { n: models.length }) + ' · ' + t('models.source' + (active.models?.source === 'upstream' ? 'Upstream' : active.models?.source === 'cache' ? 'Cache' : 'Seed')),
                  ),
                ),
                h(
                  'div',
                  { className: 'dsm-hwc-m-models-head-actions' },
                  h('input', {
                    type: 'search',
                    className: 'dsm-hwc-search',
                    placeholder: t('models.search'),
                    value: search,
                    onChange: (event) => setSearch(event.target.value),
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsm-hwc-btn dsm-hwc-btn-outline',
                      onClick: () => setDrafts((previous) => ({ ...previous, [active.platform]: models.map((model) => model.id) })),
                    },
                    t('models.selectAll'),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline', onClick: () => setDrafts((previous) => ({ ...previous, [active.platform]: [] })) },
                    t('models.selectNone'),
                  ),
                ),
              ),
              /**
               * 「在模型选择器里显示该平台」总开关。
               *
               * 放在模型页顶部而不是顶栏：顶栏那一格已经被账号池开关占着，而这两件事
               * 正是用户最常混的地方（关掉码道的账号池 ≠ 不想在会话里看到码道）。
               * 单独一行、带文字标签、带当前状态，就不会再被当成分平台的"启用/禁用"。
               */
              h(
                'div',
                { className: 'dsm-hwc-m-visibility' },
                h('label', { className: 'sw', title: t('models.visibleHint') },
                  h('input', {
                    type: 'checkbox',
                    checked: platformVisibleOn,
                    disabled: busy !== '',
                    'aria-label': t('models.visible'),
                    onChange: (event) => void setPlatformVisible(active.platform, event.target.checked),
                  }),
                  h('span', { className: 'sw-track' }),
                ),
                h('b', { className: 'dsm-hwc-m-visibility-label' }, t('models.visible')),
                h(
                  'span',
                  {
                    className:
                      'dsm-hwc-m-visibility-state' + (platformVisibleOn ? '' : ' dsm-hwc-m-visibility-state-off'),
                  },
                  platformVisibleOn ? t('models.visibleOn') : t('models.visibleOff'),
                ),
                h('p', { className: 'dsm-hwc-pool-note' }, t('models.visibleHint')),
              ),
              h(
                'div',
                { className: 'dsm-hwc-filter' },
                ...[
                  ['all', t('models.filterAll')],
                  ['on', t('models.filterOn')],
                  ['image', t('models.filterImage')],
                ].map(([key, label]) =>
                  h(
                    'button',
                    {
                      key,
                      type: 'button',
                      className: 'dsm-hwc-m-filter-chip' + (filter === key ? ' dsm-hwc-m-filter-chip-on' : ''),
                      style: { cursor: 'pointer' },
                      onClick: () => setFilter(key),
                    },
                    label,
                  ),
                ),
              ),
              h(
                'p',
                { className: 'dsm-hwc-models-summary' },
                /**
                 * `enabledSet === null` 表示"不限制"（全选），与空数组（一个都不选）是
                 * 两件事，见上面 enabledDraft 的注释。
                 *
                 * 这里以前直接读 `enabledSet.size`，于是**任何 enabled 为 null 的平台
                 * 一进模型页就白屏**。前两个平台碰巧都存了具体清单，直到新增的
                 * Deveco（新平台、prefs 里还没有它的记录）第一次走这条路径才暴露。
                 */
                /**
                 * 三种状态三种说法，**不能**把"空"合并成一句：
                 *
                 *   `null` = 不限制（该平台全部确认过的模型都开放）；
                 *   `[]`   = 一个都不选（选择器里这一组整个消失）；
                 *   其它    = 只这些。
                 *
                 * 2.3.1 把 `[]` 也印成"不限制：该平台全部模型都开放"，与卡片上
                 * 一行都没勾、选择器里也一个都不出，正好相反。
                 */
                enabledSet === null
                  ? t('models.unrestricted')
                  : enabledCount === 0
                    ? t('models.none')
                    : t('models.chosen', { n: enabledCount }),
              ),
              h(
                'div',
                { className: 'dsm-hwc-model-scroll' },
                filteredModels.length === 0
                  ? h('p', { className: 'dsm-hwc-pool-note' }, t('models.empty'))
                  : h(
                      // 两段式行的外框：workbuddy 用一整个带边框的列表容器，
                      // 行与行之间用 1px 分隔线，而不是每行各画一个圆角块。
                      'div',
                      { className: 'dsm-hwc-m-model-list' },
                      ...filteredModels
                        .filter((model) => model.unlisted !== true)
                        .map((model) => renderModelRow(model)),
                      // 未在官方广场确认的模型单独一组，默认折叠。
                      // 它们在网关清单里真实存在，但实测多数调用 404，所以既不能
                      // 混进正式清单假装能用，也不能悄悄丢掉。
                      (() => {
                        const unlisted = filteredModels.filter((model) => model.unlisted === true)
                        if (unlisted.length === 0) return null
                        return h(
                          'details',
                          { className: 'dsm-hwc-m-unlisted' },
                          h(
                            'summary',
                            null,
                            t('models.unlisted') + ' · ' + unlisted.length,
                          ),
                          h('p', { className: 'dsm-hwc-models-summary' }, t('models.unlistedHint')),
                          ...unlisted.map((model) => renderModelRow(model)),
                        )
                      })(),
                    ),
              ),
              h('p', { className: 'dsm-hwc-models-summary' }, t('models.hint')),
              h('p', { className: 'dsm-hwc-models-summary' }, t('models.imageHint')),
            )

      // ---- 能力面板 ----
      const slots = active?.sessions ?? []
      const capsPanel =
        active === undefined
          ? h(PanelSkeleton, { rows: 3 })
          : h(
              'section',
              { className: 'dsm-hwc-prefs' },
              active.platform === 'codearts'
                ? h(
                    'div',
                    { className: 'dsm-hwc-pool-set' },
                    h(
                      'span',
                      { className: 'dsm-hwc-pool-set-copy' },
                      h('b', null, t('caps.slotsTitle')),
                      h('span', null, t('caps.slotsBody')),
                      ...slots.map((slot) =>
                        h('span', { key: slot.accountId, className: 'dsm-hwc-models-summary' }, slot.accountId.slice(0, 8) + ' · ' + t('caps.slotsNow', { used: slot.used, limit: slot.limit })),
                      ),
                      slots.length > 0 && slots.every((slot) => slot.used >= slot.limit)
                        ? h('span', { className: 'dsm-hwc-pool-warn' }, t('caps.slotsBusy'))
                        : null,
                    ),
                  )
                : null,
              h(
                'div',
                { className: 'dsm-hwc-pool-set' },
                h('span', { className: 'dsm-hwc-pool-set-copy' }, h('b', null, t('caps.mediaTitle')), h('span', null, t('caps.mediaBody'))),
              ),
              active.platform === 'codearts'
                ? h(
                    'div',
                    { className: 'dsm-hwc-pool-set' },
                    h('span', { className: 'dsm-hwc-pool-set-copy' }, h('b', null, t('caps.proxyTitle')), h('span', null, t('caps.proxyBody'))),
                  )
                : null,
            )

      // ---- 诊断面板 ----
      const diagPanel =
        active === undefined
          ? h(PanelSkeleton, { rows: 4 })
          : h(
              'section',
              null,
              h(
                'div',
                { className: 'dsm-hwc-diag' },
                h(DiagRow, { label: t('diag.region') }, active.displayName),
                h(DiagRow, { label: t('diag.host'), mono: true }, PLATFORM_HOSTS[active.platform] ?? '—'),
                h(DiagRow, { label: t('diag.active') }, active.activeAccount === undefined ? '—' : displayNameOf(active.activeAccount.label)),
                h(
                  DiagRow,
                  { label: t('diag.shim'), mono: true, bad: status?.shimBaseUrl === undefined },
                  status?.shimBaseUrl === undefined ? t('diag.shimDown') : status.shimBaseUrl,
                ),
                h(
                  DiagRow,
                  { label: t('diag.token') },
                  active.accounts !== undefined && active.accounts[0]?.tokenRemainingMs !== undefined
                    ? Math.max(0, Math.round(active.accounts[0].tokenRemainingMs / 60000)) + ' min'
                    : '—',
                ),
                h(DiagRow, { label: t('diag.models') }, String(models.length)),
                // 同上：enabledSet 为 null 表示"不限制"，此时全部模型都开放。
                h(
                  DiagRow,
                  { label: t('diag.enabled') },
                  String(enabledSet === null || enabledSet.size === 0 ? models.length : enabledSet.size),
                ),
                // 倍率收录了几条。0 不一定是坏事（码道上游确实不给倍率），
                // 所以文案分平台说：码道那栏讲"上游不提供"，果办那边讲来源。
                h(
                  DiagRow,
                  { label: t('diag.rates'), bad: (active.ratesKnown ?? 0) === 0 && active.platform === 'officeace' },
                  (active.ratesKnown ?? 0) === 0
                    ? // 码道与 Deveco 的上游都不提供倍率字段（不是"还没实现"）。
                      active.platform === 'codearts' || active.platform === 'deveco'
                      ? t('diag.ratesUpstreamNone')
                      : t('diag.ratesNone')
                    : t('diag.ratesCount', { n: active.ratesKnown }) +
                        (active.ratesMeta?.source === undefined
                          ? ''
                          : ' · ' + t('diag.ratesSource.' + active.ratesMeta.source, {})),
                ),
                // 倍率两条来源（官方客户端 vs 计费口径）对不对得上。
                active.platform !== 'officeace'
                  ? null
                  : h(
                      DiagRow,
                      {
                        label: t('diag.ratesCross'),
                        bad: (active.ratesMeta?.conflicts ?? []).length > 0,
                      },
                      (active.ratesMeta?.conflicts ?? []).length === 0
                        ? t('diag.ratesCrossOk')
                        : t('diag.ratesCrossBad', {
                            list: (active.ratesMeta.conflicts ?? [])
                              .map((entry) => entry.id + ' (' + entry.control + ' vs ' + entry.cloud + ')')
                              .join(', '),
                          }),
                    ),
                // 果办官方广场里被标成不可用的模型：不进选择器，但用户要能查到原因。
                active.platform !== 'officeace' || (active.disabledModels ?? []).length === 0
                  ? null
                  : h(
                      DiagRow,
                      { label: t('models.disabledTitle') },
                      (active.disabledModels ?? []).map((model) => model.id).join(', '),
                    ),
                h(
                  DiagRow,
                  { label: t('diag.pool') },
                  active.poolEnabled ? t('diag.poolOn', { n: (active.accounts ?? []).length }) : t('diag.poolOff'),
                ),
                active.platform === 'codearts'
                  ? h(
                      DiagRow,
                      { label: t('diag.slots') },
                      slots.length === 0
                        ? '—'
                        : slots.map((slot) => slot.used + '/' + slot.limit).join(' · '),
                    )
                  : null,
                h(
                  DiagRow,
                  { label: t('diag.creditsAt') },
                  active.creditsFetchedAt === undefined
                    ? '—'
                    : relativeTime(active.creditsFetchedAt, t) + (active.creditsStale ? ' ' + t('diag.creditsStale') : ''),
                ),
                h(
                  DiagRow,
                  { label: t('diag.lastFailure'), bad: active.creditsError !== undefined },
                  active.creditsError ?? t('diag.noFailure'),
                ),
              ),
              h('p', { className: 'dsm-hwc-diag-hint' }, t('diag.hint')),
            )

      const panelBody =
        panel === 'accounts' ? accountsPanel
          : panel === 'models' ? modelsPanel
            : panel === 'caps' ? capsPanel
              : diagPanel

      /**
       * 两处挂载的外壳不一样，由宿主通过 `surface` 告诉我们：
       *
       * - `plugins.bundle.config`（旧）把一个 bundle 的配置渲染在**插件页**里，
       *   外壳由我们自己给（标题 + 折叠），那时候这张卡是页面里的一节。
       * - `settings.section`（新）是**设置面板的一整页**，标题栏、关闭按钮、
       *   滚动容器都由 shell 提供。此时再画一遍自己的标题和折叠箭头，页面上就会
       *   出现两个标题、两个箭头，而且 `<li>` 在设置页的 DOM 里是非法结构。
       *
       * 所以 settings 模式下换成一个普通 `<div>`，丢掉标题栏，内容永远展开。
       * （`settingsSurface` 在组件开头就求值了，见那里的说明。）
       */
      if (settingsSurface) {
        return h(
          'div',
          { className: 'dsm-hwc-card dsm-hwc-card-surface-settings' },
          h(
            'div',
            { className: 'dsm-hwc-card-body dsm-hwc-card-body-flat' },
            h(
              'div',
              { className: 'dsm-hwc-usage' },
              intro,
              header,
              panels,
              h('div', { className: 'dsm-hwc-panel' }, panelBody),
              notice === '' ? null : h('p', { className: 'dsm-hwc-models-summary' }, notice),
              error === '' ? null : h('p', { className: 'dsm-hwc-usage-error' }, t('err.title') + '：' + error),
              h(
                'div',
                { className: 'dsm-hwc-pool-save-bar' },
                h(
                  'div',
                  { className: 'dsm-hwc-pool-save-buttons' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsm-hwc-btn dsm-hwc-btn-outline',
                      disabled: busy !== '',
                      onClick: () => {
                        setDrafts({})
                        setImageDrafts({})
                        void load()
                      },
                    },
                    t('act.discard'),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-primary', disabled: busy !== '', onClick: onSave },
                    busy === 'save' ? t('act.saving') : t('act.save'),
                  ),
                ),
              ),
            ),
          ),
          busy === '' ? null : h(BusyOverlay, { text: busyText, hint: t('card.title') }),
        )
      }

      return h(
        'li',
        { className: 'dsm-hwc-card' + (open ? ' dsm-hwc-card-open' : '') },
        h(
          'button',
          {
            type: 'button',
            className: 'dsm-hwc-card-header',
            'aria-expanded': open,
            'aria-label': t(open ? 'card.collapse' : 'card.expand') + ': ' + t('card.title'),
            onClick: () => setOpen(!open),
          },
          h('span', { className: 'dsm-hwc-card-icon' }, iconGlyph(22, 1.6)),
          h(
            'span',
            { className: 'dsm-hwc-card-head' },
            h('span', { className: 'dsm-hwc-card-title' }, t('card.title')),
            h('span', { className: 'dsm-hwc-card-description' }, t('card.desc')),
          ),
          h('span', { 'aria-hidden': 'true', className: 'dsm-hwc-card-chevron' + (open ? ' dsm-hwc-card-chevron-open' : '') }),
        ),
        h(
          'div',
          { className: 'dsm-hwc-card-body', hidden: !open },
          open
            ? h(
                'div',
                { className: 'dsm-hwc-usage' },
                header,
                panels,
                h('div', { className: 'dsm-hwc-panel' }, panelBody),
                notice === '' ? null : h('p', { className: 'dsm-hwc-models-summary' }, notice),
                error === '' ? null : h('p', { className: 'dsm-hwc-usage-error' }, t('err.title') + '：' + error),
                h(
                  'div',
                  { className: 'dsm-hwc-pool-save-bar' },
                  h(
                    'div',
                    { className: 'dsm-hwc-pool-save-buttons' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsm-hwc-btn dsm-hwc-btn-outline',
                        disabled: busy !== '',
                        onClick: () => {
                          setDrafts({})
                          setImageDrafts({})
                          void load()
                        },
                      },
                      t('act.discard'),
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-primary', disabled: busy !== '', onClick: onSave },
                      busy === 'save' ? t('act.saving') : t('act.save'),
                    ),
                  ),
                ),
              )
            : null,
        ),
        busy === '' ? null : h(BusyOverlay, { text: busyText, hint: t('card.title') }),
      )
    }

    /**
     * 错误边界。
     *
     * 没有它，卡片里任何一处渲染异常都会让宿主那一页**整块空白**——用户看不到
     * 任何文字，也拿不到任何可报告的线索。2.3.0 加 Deveco 平台时就撞上过：
     * 上游模型元数据少了 `contextWindow`，`compactTokens(undefined)` 抛错，
     * 整页白屏，而控制台里的那条错误没人会去看。
     *
     * 现在改成把错误**画在页面上**：至少能看见"哪个平台、什么错误"，用户可以
     * 直接复制给我们，而不是只描述"页面全白"。
     */
    class CardErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: undefined }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        console.error('[dsh-connect-huawei] card render failed:', error, info)
      }

      render() {
        const { error } = this.state
        if (error === undefined) return this.props.children
        const message = error instanceof Error ? error.message : String(error)
        return h(
          'div',
          { className: 'dsm-hwc-crash', role: 'alert' },
          h('b', null, '华为模型接入：卡片渲染失败'),
          h('p', null, message),
          h(
            'button',
            { type: 'button', className: 'dsm-hwc-btn dsm-hwc-btn-outline', onClick: () => this.setState({ error: undefined }) },
            '重试',
          ),
          )
      }
    }

    /**
     * 注册给宿主的那一层：卡片外面套错误边界。
     *
     * 之所以在注册处套、而不是改 `HuaweiCard` 本身：`test/settings-surface.mjs`
     * 用 `new Function` 把 `HuaweiCard` 单独抽出来渲染，套在里面的包装会让
     * 那个测试拿到一个未定义的类。放在这一层，两边都干净。
     */
    function SafeCard(props) {
      return h(CardErrorBoundary, null, h(HuaweiCard, props))
    }

    /**
     * 输入框积分胶囊。
     *
     * 只在会话当前选中的模型属于本插件时渲染——两个连接器插件共用 `input.right` 这一行，
     * 靠 provider 归属分开，谁都不去抢另一家的位置。
     */
    function ComposerCredits(props) {
      const { t, useProjection } = props
      const [numbers, setNumbers] = useState(undefined)
      const alive = useRef(true)

      let platform
      try {
        const selection = useProjection === undefined ? undefined : useProjection('modelSelection')
        const current = selection?.pending ?? selection?.next ?? selection?.lastUsed
        const provider = current?.provider
        if (provider === 'codearts' || provider === 'officeace') platform = provider
      } catch {
        /* 投影读不到就当作没选中，别让底栏崩 */
      }

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      useEffect(() => {
        if (platform === undefined) {
          setNumbers(undefined)
          return undefined
        }
        const pull = async () => {
          try {
            const response = await fetch(ROUTE + '/status')
            if (!response.ok) return
            let data = await response.json()
            const rowOf = (payload) => (payload.platforms ?? []).find((entry) => entry.platform === platform)
            let row = rowOf(data)
            const at = row?.creditsFetchedAt
            /**
             * 胶囊与卡片看的是同一份缓存。缓存旧了就在这里补一次**本平台**的 live 读，
             * 否则胶囊会一直显示上次的快照，和官方客户端里的实时余额对不上。
             * 只刷本平台：不该因为当前平台旧了就把另外两个平台也打一遍上游。
             */
            if (row !== undefined && (typeof at !== 'number' || Date.now() - at > CREDITS_STALE_MS)) {
              try {
                const fresh = await fetch(ROUTE + '/refresh-credits', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ platform }),
                })
                if (fresh.ok) {
                  const payload = await fresh.json()
                  if (payload.status) data = payload.status
                }
              } catch {
                /* 保留缓存值，下一次轮询再试 */
              }
            }
            row = rowOf(data)
            const account = row?.accounts?.find((entry) => entry.id === row.activeAccount?.id) ?? row?.accounts?.[0]
            const parsed = creditNumbers(account?.credits)
            if (alive.current) setNumbers(parsed)
          } catch {
            /* dock 拉取失败不影响对话 */
          }
        }
        void pull()
        const timer = setInterval(pull, 60_000)
        return () => clearInterval(timer)
      }, [platform])

      if (platform === undefined || numbers === undefined) return null
      const remain = Math.round(numbers.remain ?? 0)
      return h(
        'span',
        {
          className: 'dsm-hwc-credit-position',
          title: t('dock.total', { remain: formatNumber(numbers.remain), total: formatNumber(numbers.total) }),
          style: { cursor: 'default' },
        },
        t('dock.credits', { n: new Intl.NumberFormat().format(remain) }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      name: 'dsh-connect-huawei-client',
      apply(ctx) {
        try {
          ensureStyle()
          const namespace = 'settings.huawei-connect'
          ctx.effect(() => ctx.locale.register(namespace, { zh: ZH, en: EN }), 'dsh-connect-huawei: card copy')
          let translate
          try {
            translate = ctx.locale.bind(namespace)
          } catch {
            translate = undefined
          }
          const bind = (key, params) => {
            let text
            if (translate !== undefined) {
              try {
                const value = translate(key, params)
                if (typeof value === 'string' && value !== key) text = value
              } catch {
                /* 绑定失败就用内置中文，绝不让文案缺失把卡片炸掉 */
              }
            }
            if (text === undefined) text = ZH[key]
            if (typeof text !== 'string') return key
            if (params === undefined) return text
            return text.replace(/\{(\w+)\}/gu, (match, name) => (params[name] === undefined ? match : String(params[name])))
          }

          const registerCard = (slotName, key) => {
            try {
              return ctx.slots.inject(slotName, () =>
                ctx.slots.register({ name: slotName, key, priority: 30, inject: () => ({ t: bind }) }, SafeCard),
              )
            } catch (cause) {
              console.error(`[dsh-connect-huawei] card slot "${slotName}" failed to register:`, cause)
              return undefined
            }
          }
          /**
           * 设置面板里的这一页（DSH 0.2.x 起的正确位置）。
           *
           * `settings.section` 是 **list 槽位，id 由本插件自己拥有**，没有任何
           * 需要与插件管理器清单比对的字符串。这正是旧方案的问题所在：
           * `plugins.bundle.config` 是 **keyed** 槽位，插件页用
           * `entryKey: pkg.name` 派发，并且用 `ledger.bundles.has(pkg.name)`
           * 做**精确字符串比较**——而部署时完全可以把同一份代码挂在不同的
           * Loader entry id 下（我们这里是 `include:dsh-connect-huawei`）。
           * 猜错就什么都不渲染：没有小节、没有占位、也没有报错。
           *
           * 之前为此同时注册了裸包名和 `include:` 前缀两个 key，那是碰运气；
           * 而且两个 key 都命中时卡片会渲染两遍。现在按 id 注册一次即可。
           *
           * 图标走 `settings.section.icon`，shell 用 `{ only: row.id }` 渲染，
           * 所以必须与这一页同 id。两个注册放在同一个 inject 回调里，
           * 使配对成为结构性的，而不是靠约定。
           */
          try {
            ctx.effect(
              () =>
                ctx.slots.inject('settings.section', () => {
                  const disposers = []
                  disposers.push(
                    ctx.slots.register(
                      {
                        name: 'settings.section',
                        id: SETTINGS_SECTION_ID,
                        order: 34,
                        label: () => bind('nav.panel'),
                        locale: namespace,
                        inject: () => ({ t: bind, surface: 'settings' }),
                      },
                      SafeCard,
                    ),
                  )
                  try {
                    const iconInject = ctx.slots.inject('settings.section.icon', () =>
                      ctx.slots.register(
                        { name: 'settings.section.icon', id: SETTINGS_SECTION_ID, locale: namespace },
                        (iconProps) => {
                          const edge = typeof iconProps?.size === 'number' ? iconProps.size : 16
                          /**
                           * 内联 `<svg>` 而不是 `<img>`：描边用 `currentColor`，颜色直接
                           * 继承导航项的文字色，所以浅色/深色主题下都与旁边的宿主图标一致。
                           * 未激活时压低一点不透明度，与宿主的灰态对齐。
                           */
                          return h(
                            'span',
                            {
                              className: 'dsm-hwc-nav-icon',
                              style: {
                                width: edge + 'px',
                                height: edge + 'px',
                                display: 'block',
                                opacity: iconProps?.active === false ? 0.75 : 1,
                              },
                            },
                            iconGlyph(edge, 1.7),
                          )
                        },
                      ),
                    )
                    disposers.push(iconInject)
                  } catch (cause) {
                    console.error('[dsh-connect-huawei] settings icon slot failed to register:', cause)
                  }
                  return () => {
                    for (const dispose of disposers) {
                      try {
                        dispose()
                      } catch {
                        /* 单个 disposer 失败不该拦住其余清理 */
                      }
                    }
                  }
                }),
              'huawei: settings section',
            )
          } catch (cause) {
            console.error('[dsh-connect-huawei] settings section slot failed to register:', cause)
          }

          /**
           * 旧版 DSH 的挂载点，保留给还没有 `settings.section` 的宿主。
           *
           * 这里只注册**裸包名**一个 key：两个 key 同时注册时，新宿主里那张卡
           * 会渲染两遍（两个 key 都能命中）。`ctx.slots.inject` 本身就是
           * 能力探测——宿主没有该槽位时回调根本不会执行，不会抛错也不会占位。
           */
          ctx.effect(() => registerCard('plugins.bundle.config', 'dsh-connect-huawei'), 'huawei: bundle card')
          ctx.effect(() => registerCard('plugins.row.config', 'dsh-connect-huawei'), 'huawei: row card')

          try {
            ctx.effect(
              () =>
                ctx.slots.inject('conversation.input.right', () =>
                  ctx.slots.register(
                    {
                      name: 'conversation.input.right',
                      id: 'dsh-connect-huawei-composer-credits',
                      order: 5,
                      locale: namespace,
                      inject: () => ({ t: bind }),
                    },
                    ComposerCredits,
                  ),
                ),
              'huawei: composer credits',
            )
          } catch (cause) {
            console.error('[dsh-connect-huawei] composer credits slot failed to register:', cause)
          }
        } catch (cause) {
          console.error('[dsh-connect-huawei] client failed to load:', cause)
        }
      },
    }
  },
})
