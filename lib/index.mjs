/**
 * dsh-connect-huawei：把华为「码道 CodeArts」与「果办 OfficeAce」接进 DSH。
 *
 * 功能对照上游项目 wang111928/dsh-huawei-connect（MIT）：两条 provider 路由、
 * 账号池与自动换号、积分余量、模型勾选、官方客户端同形态的请求伪装、码道并发会话闸门。
 *
 * ## 与上游项目的关系
 *
 * 上游的 host 半边（适配器 / shim / 签名 / OAuth / 凭据发现 / 失败分类）是实测出来的
 * 协议知识，逐字保留，只改了**存储与界面契约**：
 *
 *   - 偏好（模型勾选、图片开关、账号池开关、账号顺序）从宿主 settings 挪到本插件自己的
 *     `prefs.json`：形状由本插件演进，不牵动宿主迁移逻辑，也避开 Windows 上
 *     "settings 写入被文件占用挡掉、卡片以为保存成功"的失败模式。
 *   - 积分改成**按账号**读取（卡片表格每行一个数字）。上游只读第一个账号，多账号时
 *     用户看不出"哪个号还有额度"，而账号池换号的唯一依据恰恰就是这个。
 *   - 页面样式改为 dsh-connect-workbuddy 的卡片语言（tab 栏 + 面板 tab + 表格），
 *     见 lib/client/index.js 顶部注释。
 *
 * ## 上游的真实限制（不是本插件能绕开的）
 *
 * 码道每账号 3 个并发会话、每个会话占用约 1 分钟且中途停止不减免。这里把它当成
 * 一等公民：撞上就原地排队重试（90s 预算），而不是把 400 甩给用户。
 *
 * @module dsh-connect-huawei
 */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { accountsPath, autoCheckinPath, catalogPath, creditsPath, pluginHome, prefsPath, usagePath } from './paths.mjs'
import {
  AccountStore,
  listOfficeAceCredentialTargets,
  readCodeArtsAccounts,
  readOfficeAceAccount,
} from './store.mjs'
import {
  CODEARTS_SEED_MODELS,
  claimCodeArtsWelfare,
  fetchCodeArtsCredits,
  fetchCodeArtsIdentity,
  fetchCodeArtsModels,
  fetchCodeArtsWelfare,
  parseCodeArtsWelfare,
} from './codearts.mjs'
import {
  OFFICEACE_SEED_MODELS,
  fetchLocalControl,
  fetchOfficeAceModels,
  mergeOfficeAceCatalog,
  modelGatewayOf,
  parseOfficeAceActivities,
  parseOfficeAceCheckIn,
  parseOfficeAceMaasModels,
  parseOfficeAceTokenRates,
  parseOfficeAcePackageUsage,
  parseOfficeAceSubscription,
} from './officeace.mjs'
import {
  checkInFromCloudSubscription,
  claimOfficeAceBonus,
  fetchOfficeAceActivities,
  fetchOfficeAceRates,
  fetchOfficeAceSubscription,
  fetchOfficeAceSubscriptionResources,
  iamOfAccount,
  parseOfficeAceCloudRates,
  parseOfficeAceCloudSubscription,
} from './officeace-cloud.mjs'
import {
  AUTO_CHECKIN_IDLE_MS,
  emptyAutoCheckinState,
  foldAttempt,
  isDue,
  localDayKey,
  nextDelayMs,
  pendingTargets,
  todaySummary,
} from './auto-checkin.mjs'
import { readOfficeAceSession } from './session.mjs'
import {
  DEVECO_SEED_MODELS,
  fetchDevecoModels,
  fetchDevecoQuota,
  readDevecoAccount,
} from './deveco.mjs'
import { refreshCredential, startLogin, remainingMs } from './oauth.mjs'
import { AccountPool } from './pool.mjs'
import { createShim } from './shim.mjs'
import { createHuaweiAdapter } from './adapter.mjs'
import { describeFailure, classifyUpstreamFailure } from './disguise.mjs'
import { PrefsStore, normalizePrefs } from './prefs.mjs'
import { enabledListFor, isPlatformRecord, normalizeEnabledModels, withPlatformList } from './enabled.mjs'
import { imagesAllowedFor } from './media.mjs'
import { RateBook, displayNameWithRate, rateCount } from './rates.mjs'

// 顺序同时决定了卡片顶栏几格的左右位置，所以这里就是"显示顺序"的唯一来源。
// 果办是绝大多数人的日常入口（办公），码道是编码专用，Deveco 是后加进来的编码工具。
export const PLATFORMS = ['codearts', 'officeace', 'deveco']

export const PLATFORM_DISPLAY_NAMES = {
  codearts: '码道 CodeArts',
  officeace: '果办 OfficeAce',
  deveco: 'Deveco Code',
}

/** 卡片与 dock 读的状态接口前缀。 */
export const ROUTE_PREFIX = '/plugins/dsh-connect-huawei'

/**
 * 本地前置条件失败（不是上游拒绝）。
 *
 * 与上游失败分开，是因为两者的处置完全不同：上游失败要换号/退避/重试，而
 * "果办没开"这类问题换一百个账号也没用，唯一有用的动作是告诉用户去打开它。
 * 混在一起会被 classifyUpstreamFailure 归成 `server`，最终显示成
 * 「上游服务暂时不可用」——一句与真实原因无关、也无法照做的话。
 */
class LocalPrerequisiteError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LocalPrerequisiteError'
  }
}

/** 把异常压成一句能放进卡片的话：去掉 `Error: ` 前缀与多余空白。 */
function trimMessage(cause) {
  const text = cause instanceof Error ? cause.message : String(cause)
  return text.replace(/^Error:\s*/u, '').replace(/\s+/gu, ' ').trim().slice(0, 160)
}

/**
 * 这个账号有没有"能发请求的凭证"。
 *
 * 三个平台的凭证字段各不相同，以前这里是一串嵌套三元（`platform === 'codearts' ? … : …`），
 * 每加一个平台就要在五六个地方各改一遍、且漏一处就是"有账号却显示没有凭证"。
 * 集中到一处。
 *
 * - codearts：`codeArts`（STS token + AK/SK），或本插件自己登录得到的 `oauth`
 * - officeace：`officeAce`（网关地址 + appKey/appSecret）
 * - deveco：`deveco`（accessToken，从官方客户端登录态读出）
 */
function hasCredentialOf(platform, account) {
  if (account === undefined || account === null) return false
  if (platform === 'codearts') return account.codeArts !== undefined || account.oauth !== undefined
  if (platform === 'officeace') return account.officeAce !== undefined
  if (platform === 'deveco') return account.deveco !== undefined
  return false
}

/** 卡片状态轮询的预算：积分慢请求不该把整张卡拖成转圈。 */
const CREDIT_TIMEOUT_MS = 12_000
/**
 * 后台积分刷新间隔。卡片每 60s 轮询一次 `/status`，但积分不需要那么勤——
 * 2 分钟一次足够，且能把"轮询"与"真正打上游"解耦。
 */
const CREDITS_REFRESH_TTL_MS = 120_000
/** 模型目录刷新周期（与上游项目一致，每小时）。 */
const CATALOG_REFRESH_MS = 3_600_000

/** 一个平台的模型目录（内存态 + 落盘缓存）。 */
class ModelCatalog {
  constructor(seed, blacklist = new Set()) {
    this.models = [...seed].filter((model) => !blacklist.has(model.id ?? model.name))
    this.updatedAt = 0
    this.source = 'seed'
    this.blacklist = blacklist
  }

  current() {
    return this.models
  }

  replace(models, source) {
    if (models.length === 0) return false
    const filtered = models.filter((model) => !this.blacklist.has(model.id ?? model.name))
    if (filtered.length === 0) return false
    /**
     * 按 id **忽略大小写**去重。
     *
     * 果办的两条来源对同一个模型的写法不一致（广场给 `GLM-5.4`、网关给
     * `glm-5.4`），合并后会变成两个条目：选择器里看起来是同一个模型出现两次，
     * 而 `enabledModels` 里只勾中其中一个时另一个仍然可见。保留先到的那个
     * （调用方按"广场优先"的顺序拼装），后到的只用来补字段的情况由上游处理。
     */
    const seen = new Set()
    const deduped = []
    for (const model of filtered) {
      const id = String(model.id ?? model.name ?? '')
      const key = id.toLowerCase()
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      deduped.push(model)
    }
    this.models = deduped.length === 0 ? filtered : deduped
    this.updatedAt = Date.now()
    this.source = source
    return true
  }

  /** 记下一个实测不可用的模型 id（只在真正调用失败时走到这里，不额外消耗额度）。 */
  dropUnavailable(id) {
    if (typeof id !== 'string' || id === '') return false
    this.blacklist.add(id)
    const next = this.models.filter((model) => (model.id ?? model.name) !== id)
    if (next.length === this.models.length) return false
    this.models = next
    this.updatedAt = Date.now()
    return true
  }

  entry(id) {
    return this.models.find((model) => (model.id ?? model.name) === id)
  }

  snapshot() {
    return { models: this.models, updatedAt: this.updatedAt, source: this.source }
  }
}

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** 同步读一份小 JSON：黑名单在启动路径上，异步没必要。 */
function readJsonSync(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

async function writeFileJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + '.tmp-' + process.pid
  await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
  // 先写临时文件再 rename：Windows 上直接覆写正在被读的文件会拿到 EPERM。
  await rename(temporary, path)
}

// ---- 积分磁盘缓存：关掉桌面端 / 云端抖动时，卡片仍能显示"上次读取"的数字 ----
async function writeCreditsCache(value) {
  try {
    await writeFileJson(creditsPath(), { ...value, cachedAt: Date.now() })
  } catch {
    /* 缓存写不进去不影响读取 */
  }
}

async function readCreditsCache() {
  const cached = await readJson(creditsPath())
  if (cached === undefined) return undefined
  const byAccount = asRecord(cached['byAccount'])
  return Object.keys(byAccount).length === 0 ? undefined : byAccount
}

/** 实测不可用的模型黑名单（上游 /models 清单会反复灌回坏模型，必须持久化过滤）。 */
function modelBlacklistPath() {
  return join(pluginHome(), 'model-blacklist.json')
}

const MODEL_BLACKLIST_SEED = {
  officeace: [
    'kimi-k3-test-1009', 'kimi-k3-1019', 'glm-5.2-a3', 'glm-5.2-harmony', 'glm-5.3-flash',
    'glm-5.3-test', 'deepseek-v4-pro', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-bnt',
    'glm-5.2-zx', 'glm-5.3-zx', 'glm.5.2-arkts-spark', 'openpangu-2.0-pro', 'openpangu-2.0-flash',
  ],
  codearts: [],
  // Deveco 的 modelConfig 会给出全部 3 个，但 Qwen3_5_397B_A17B_w8a8_single 的
  // tool_call_mode 是 none——DSH 每一轮都带工具，选它必然失败，所以预置屏蔽。
  deveco: ['Qwen3_5_397B_A17B_w8a8_single'],
}

function loadModelBlacklist() {
  const raw = asRecord(readJsonSync(modelBlacklistPath()))
  const out = {}
  for (const platform of PLATFORMS) {
    const saved = Array.isArray(raw[platform]) ? raw[platform] : []
    const seed = MODEL_BLACKLIST_SEED[platform] ?? []
    out[platform] = new Set([...seed, ...saved.filter((x) => typeof x === 'string')])
  }
  return out
}

async function saveModelBlacklist(blacklists) {
  const payload = { version: 1 }
  for (const platform of PLATFORMS) payload[platform] = [...(blacklists[platform] ?? [])]
  await writeFileJson(modelBlacklistPath(), payload).catch(() => {})
}

/**
 * 本机用量账本。
 *
 * 只统计**本机经本插件发出**的请求数，不等于账号额度——码道与果办的官方额度以各自
 * 控制台为准。这样做是因为两个平台的额度接口都是账号级的、且只有积分总数，没有
 * "这次请求花了多少"的明细。
 */
class UsageLedger {
  constructor(path = usagePath()) {
    this.path = path
    this.days = {}
    this.loaded = false
    this.dirty = false
  }

  async load() {
    if (this.loaded) return
    this.loaded = true
    const raw = await readJson(this.path)
    if (raw !== undefined) this.days = asRecord(asRecord(raw)['days'])
  }

  record(platform, model) {
    const day = new Date().toISOString().slice(0, 10)
    const days = this.days
    const entry = asRecord(days[day])
    const platformEntry = asRecord(entry[platform])
    platformEntry['requests'] = (typeof platformEntry['requests'] === 'number' ? platformEntry['requests'] : 0) + 1
    platformEntry['lastModel'] = model
    platformEntry['lastAt'] = Date.now()
    entry[platform] = platformEntry
    days[day] = entry
    this.dirty = true
    return this.flush()
  }

  async flush() {
    if (!this.dirty) return
    this.dirty = false
    const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10)
    for (const day of Object.keys(this.days)) {
      if (day < cutoff) delete this.days[day]
    }
    await writeFileJson(this.path, { version: 1, days: this.days }).catch(() => {})
  }

  snapshot() {
    const day = new Date().toISOString().slice(0, 10)
    const today = asRecord(this.days[day])
    return {
      today: Object.fromEntries(PLATFORMS.map((platform) => [platform, asRecord(today[platform])])),
      days: Object.keys(this.days).length,
    }
  }
}

/**
 * 插件主体。
 *
 * 装配顺序刻意是"先建 shim、再注册适配器"：适配器的 baseUrl 来自 shim 的随机端口，
 * 反过来拿不到。shim 起不来就不注册适配器——宁可让用户在卡片上看到错误，也不要
 * 注册一条所有请求都失败的 provider。
 */
export function apply(ctx) {
  const logger = ctx.logger
  const store = new AccountStore(accountsPath())
  const prefs = new PrefsStore(prefsPath())
  const pools = {}
  for (const platform of PLATFORMS) {
    pools[platform] = new AccountPool({
      platform,
      onRefreshed: async (accountId, credential) => {
        await store.saveRefreshed(platform + ':' + accountId, credential)
      },
    })
  }
  const usage = new UsageLedger()
  const modelBlacklists = loadModelBlacklist()
  const catalogs = {
    codearts: new ModelCatalog(CODEARTS_SEED_MODELS, modelBlacklists.codearts),
    officeace: new ModelCatalog(OFFICEACE_SEED_MODELS, modelBlacklists.officeace),
    deveco: new ModelCatalog(DEVECO_SEED_MODELS, modelBlacklists.deveco),
  }
  /**
   * 倍率快照（每平台一本）。
   *
   * 码道那本**永远是空的**——它的模型清单接口没有价格字段，华为也没有为码道开放
   * 等价的倍率接口。空着不是"还没实现"，而是"上游确实不给"，界面上就不显示倍率。
   */
  const rates = {
    codearts: new RateBook('codearts'),
    officeace: new RateBook('officeace'),
    // Deveco 的额度接口只给总量/已用/剩余，没有 per-token 单价，所以这本永远是空的。
    deveco: new RateBook('deveco'),
  }
  /** 果办官方模型广场里被标成 disabled 的模型（上游自己说不可用，不进选择器）。 */
  let officeAceDisabled = []
  /**
   * 今天的签到状态，**每平台一份**。
   *
   * 2.1.0 时这里只有果办一条（`let checkIn`），因为当时以为码道没有签到。
   * 实测码道有：`GET /v1/ops/delivery` 里 `extra.triggerEvent === 'user.login'`
   * 那条活动就是"每日签到领 100 积分"。两个平台都有，所以拆成表。
   *
   * `undefined` = 不知道（没凭证、上游没给、或今天还没查过），不是"没签到"。
   */
  // Deveco 没有签到活动（额度是按小时/天自动重置的），所以这一项永远是 undefined。
  const checkIns = { codearts: undefined, officeace: undefined, deveco: undefined }
  /** 偏好：模型勾选按平台一份（空 = 不限制），图片开关按模型，池开关按平台。 */
  let prefsValue = normalizePrefs(undefined)
  /** 正在进行的登录（每平台最多一个）与最近一次结果，供前端轮询。 */
  const activeLogins = {}
  const lastLogins = {}
  /** 每个账号的积分快照（内存），key 是 `platform:id`。 */
  const creditsByAccount = {}
  /**
   * 积分缓存的写盘队列（一条 Promise 链）。
   *
   * 为什么必须串行：三个平台的 live 读是并发的，各自"读盘 → 合并 → 写盘"会互相
   * 覆盖——后写的那份带的是它启动时读到的**旧**快照，于是刚刷到的新值被写回旧的。
   * 症状就是"卡片上明明刷新到 1453，重启后又变回 2293"。
   *
   * 现在所有落盘都排进同一条队列，读盘发生在队列里，合并永远看到上一次的完整结果。
   */
  let creditsPersistQueue = Promise.resolve()
  function persistCreditsCache() {
    creditsPersistQueue = creditsPersistQueue
      .then(async () => {
        const disk = (await readCreditsCache()) ?? {}
        const merged = { ...disk }
        for (const key of Object.keys(creditsByAccount)) merged[key] = creditsByAccount[key]
        await writeCreditsCache({ byAccount: merged })
      })
      .catch(() => {})
    return creditsPersistQueue
  }
  /** 同一条队列里的"写盘并顺手清掉已不存在账号的旧键"。 */
  function pruneCreditsCache(liveKeys) {
    creditsPersistQueue = creditsPersistQueue
      .then(async () => {
        const disk = (await readCreditsCache()) ?? {}
        const merged = { ...disk }
        for (const key of Object.keys(creditsByAccount)) merged[key] = creditsByAccount[key]
        for (const key of Object.keys(merged)) {
          if (!liveKeys.has(key)) delete merged[key]
        }
        await writeCreditsCache({ byAccount: merged })
      })
      .catch(() => {})
    return creditsPersistQueue
  }
  /** 自动签到的当日状态；`undefined` = 还没从盘上读过。 */
  let autoCheckinState = undefined
  /** 自动签到的 re-arm 定时器（一次一个，避免叠出多条）。 */
  let autoCheckinTimer = undefined
  /** 一次尝试正在跑的标记：卡片轮询与定时器可能同时触发。 */
  let autoCheckinBusy = false
  /** shim 是否已经监听成功（决定了 provider 有没有注册）。 */
  let shimStarted = false
  let shutDown = false

  function poolOn(platform) {
    return prefsValue.poolEnabled.includes(platform)
  }

  /**
   * 这个平台要不要出现在 DSH 的模型选择器里。
   *
   * 与账号池开关**正交**：池开关只决定"单个号服务"还是"轮转换号"，关掉它模型照样
   * 可选；想让某个平台整组从选择器里消失，用这一条（卡片「模型」页签里的总开关）。
   */
  function platformVisible(platform) {
    return !prefsValue.hiddenPlatforms.includes(platform)
  }

  /**
   * 参与轮转的账号 id：`null` = 不限制（全部参与），数组 = 只这些参与，空数组 = 一个都不参与。
   *
   * 卡片上的勾选就是这个清单。它只影响**账号池开着**时的候选集合；单账号模式永远
   * 只挑一个号，勾不勾都不改变行为，所以卡片上那列在池关闭时是灰的。
   */
  function poolMembersFor(platform) {
    const value = prefsValue.poolMembers[platform]
    return value === undefined ? null : value
  }

  /** 池开着时按成员过滤；null（不限制）原样返回，空数组则是"一个都不选"。 */
  function rotatable(platform, rows) {
    const members = poolMembersFor(platform)
    if (members === null) return rows
    const allowed = new Set(members)
    return rows.filter((account) => allowed.has(account.id))
  }

  /**
   * 卡片轮询用的状态快照。
   *
   * 每个平台各自返回"账号 / 模型 / 积分 / 错误"，一个平台坏掉不影响另一个——这是
   * 用户同时接了两个平台时最需要的性质。
   */
  async function statusSnapshot(signal, options = {}) {
    /**
     * `creditsMode` 决定这次要不要**打上游**读积分。
     *
     * 这是本插件所有"点了就卡"的根源：`creditsForPlatform` 每个账号是一次网络
     * 往返（云端 1~3s，失败还要退到本机控制面再试一次），而 2.2.0 之前**每个写
     * 路由都会 `await statusSnapshot()`**，于是"改一个勾选/点保存"都要等全部账号
     * 的积分重新拉一遍。两个平台各一个号时就是 4~6 秒起步，卡顿肉眼可见。
     *
     * 现在的分工：
     *   - `'cache'`（默认）：只用内存/磁盘缓存，**零网络**，微秒级返回。
     *     写操作、轮询、首屏全走这个。
     *   - `'live'`：真的去上游读。只有"用户明确要求刷新"（`/status?live=1`、
     *     `/refresh-credits`）和后台定时刷新才用。
     */
    const creditsMode = options.creditsMode === 'live' ? 'live' : 'cache'
    /**
     * 只刷指定平台的积分（`/refresh-credits` 带 `platform` 时）。
     *
     * 胶囊按"当前选中的平台"单独补刷：不该因为果办旧了就顺手把码道与 Deveco
     * 也打一遍上游。未列出的平台照常交缓存。
     */
    const creditsPlatforms = Array.isArray(options.platforms) ? options.platforms : undefined
    await store.load()
    await prefs.load()
    prefsValue = prefs.current()
    const accounts = store.snapshot()
    const rows = []
    for (const platform of PLATFORMS) {
      const platformAccounts = orderedAccounts(platform, accounts.filter((account) => account.platform === platform))
      const on = poolOn(platform)
      // 单账号模式也得让卡片说得出"现在在用谁"，否则用户只能靠猜。
      const active = (on ? pools[platform].rank(rotatable(platform, platformAccounts)) : pickSingle(platform, platformAccounts))[0]
      const mode = creditsPlatforms === undefined || creditsPlatforms.includes(platform) ? creditsMode : 'cache'
      const credits = await creditsForPlatform(platform, platformAccounts, signal, { mode })
      const members = poolMembersFor(platform)
      const memberSet = members === null ? null : new Set(members)
      rows.push({
        platform,
        displayName: PLATFORM_DISPLAY_NAMES[platform],
        accounts: platformAccounts.map((account) => {
          const view = pools[platform].snapshot([account])[0] ?? {}
          return {
            id: account.id,
            label: account.label || account.userName || account.id,
            userName: account.userName,
            syncedAt: account.syncedAt,
            syncError: account.syncError,
            origin: account.origin,
            hasCredential: hasCredentialOf(platform, account),
            usable: view.usable !== false,
            disabled: view.disabled === true,
            cooling: view.cooling === true,
            disabledRemainingMs: view.disabledRemainingMs ?? 0,
            cooldownRemainingMs: view.cooldownRemainingMs ?? 0,
            lastError: view.lastError ?? '',
            successes: view.successes ?? 0,
            failures: view.failures ?? 0,
            tokenRemainingMs: view.remainingMs ?? undefined,
            // 勾选状态：null（不限制）= 全部参与；否则看这个 id 在不在清单里。
            // 「全不选」时清单是空数组，这里会正确地返回 false。
            poolMember: memberSet === null ? true : memberSet.has(account.id),
            credits: credits.byAccount[platform + ':' + account.id],
          }
        }),
        models: {
          ...catalogs[platform].snapshot(),
          // 卡片上的名字要与选择器里看到的一致：倍率表里有的模型带上 ` · x0.79`，
          // 否则用户在卡片上勾一个、在选择器里却看到另一个名字，会以为是两个模型。
          models: catalogs[platform].current().map((model) => ({
            ...model,
            displayName: displayNameWithRate(platform, model.id, model.name || model.id, rates),
            // 当前时刻的倍率与促销徽章。求值在 host 做：卡片（浏览器）不该自己
            // 再实现一遍时段判断，两份实现必然在某次改动后漂移。
            rate: rates[platform].resolve(model.id) ?? null,
          })),
        },
        enabled: enabledListFor(prefsValue.enabledModels, platform),
        images: asRecord(prefsValue.imageModels[platform]),
        // 逐模型的上下文预算覆盖（模型 id -> token 数）。表里没有的 = 用原生窗口。
        contextBudgets: asRecord(prefsValue.contextBudgets[platform]),
        // 逐模型的默认推理档位覆盖（模型 id -> effort），空 = 用上游声明的默认值。
        defaultEfforts: asRecord(prefsValue.defaultEfforts[platform]),
        // 倍率已知多少条：0 表示上游不给（码道就是这样），卡片据此说明原因。
        ratesKnown: rateCount(platform, rates),
        ratesMeta: {
          source: rates[platform].source,
          updatedAt: rates[platform].updatedAt,
          conflicts: rates[platform].conflicts,
        },
        // 果办官方广场里被上游标成 disabled 的模型：不进选择器，但要在卡片上说明。
        ...(platform === 'officeace' && officeAceDisabled.length > 0 ? { disabledModels: officeAceDisabled } : {}),
        // 单账号模式（false）还是账号池轮转（true），以及当前服务的是哪个号。
        poolEnabled: on,
        // 是否出现在 DSH 的模型选择器里（与上面的池开关无关，见 platformVisible）。
        visible: platformVisible(platform),
        poolMembers: poolMembersFor(platform),
        activeAccount:
          active === undefined ? undefined : { id: active.id, label: active.label || active.userName || active.id },
        pool: pools[platform].snapshot(platformAccounts),
        ...(platform === 'codearts'
          ? { sessions: shim.sessions(platformAccounts.map((account) => account.id)) }
          : {}),
        ...(credits.error === undefined ? {} : { creditsError: credits.error }),
        ...(credits.stale === true ? { creditsStale: true } : {}),
        ...(credits.fetchedAt === undefined ? {} : { creditsFetchedAt: credits.fetchedAt }),
      })
    }
    return {
      platforms: rows,
      usage: usage.snapshot(),
      sessionLimit: { codearts: 3 },
      settingsNamespace: 'dsh-connect-huawei',
      /**
       * 每平台的签到状态。`checkIn` 保留为果办那条（2.0/2.1 的卡片读的是它），
       * `checkIns` 是两个平台都有的新形状。
       */
      checkIns,
      ...(checkIns.officeace === undefined ? {} : { checkIn: checkIns.officeace }),
      /**
       * 自动签到：开关 + 今天的进度。
       *
       * `today` 为 null 表示"今天还没跑过"（不是"全部没签"）——卡片据此不显示进度行，
       * 而不是在 00:08 就宣布「今日 0/2」。
       */
      autoCheckin: {
        enabled: prefsValue.autoCheckin,
        today: autoCheckinState === undefined ? null : (todaySummary(autoCheckinState, Date.now()) ?? null),
        ...(autoCheckinState?.lastError === undefined ? {} : { lastError: autoCheckinState.lastError }),
      },
      // 本地转发层是否已经起来：卡片上要能一眼看出"provider 到底注册没注册"。
      ...(shimStarted ? { shimBaseUrl: safeShimBaseUrl() } : {}),
    }
  }

  /** shim 的 baseUrl 只在监听成功后才有；拿不到就当作没起来，不要把异常抛给卡片。 */
  function safeShimBaseUrl() {
    try {
      return shim.baseUrl()
    } catch {
      return undefined
    }
  }

  /** 卡片里的手动排序：prefs 里出现的 id 排前面，其余按同步顺序。 */
  function orderedAccounts(platform, rows) {
    const order = prefsValue.accountOrder[platform] ?? []
    if (order.length === 0) return rows
    const rank = new Map(order.map((id, index) => [id, index]))
    return [...rows].sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER
      const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER
      return ra === rb ? 0 : ra - rb
    })
  }

  /**
   * 一个平台所有账号的积分。
   *
   * 逐个账号读，一个失败不影响其它行（表格里只有那一行是"读取失败"）。任何一个账号
   * 都没读到时，退回磁盘上"上次成功读到"的快照并标记 stale——关掉桌面端也能看到数字。
   */
  async function creditsForPlatform(platform, platformAccounts, signal, options = {}) {
    /**
     * `mode === 'cache'`：**绝不打上游**，只交内存里已有的快照。
     *
     * 这是首屏与"每次点按钮"的响应路径。它必须足够快（微秒级），因为几乎每个
     * 写路由的返回值里都带着一份状态快照。
     */
    if (options.mode !== 'live') {
      const byAccount = {}
      let fetchedAt
      let stale = false
      for (const account of platformAccounts) {
        const key = platform + ':' + account.id
        const cached = creditsByAccount[key]
        if (cached !== undefined) {
          byAccount[key] = cached
          fetchedAt = Math.max(fetchedAt ?? 0, cached.fetchedAt ?? 0) || fetchedAt
        }
      }
      // 内存里一个都没有（冷启动刚起来）时才读一次磁盘，仍然是零网络。
      if (Object.keys(byAccount).length === 0) {
        const disk = await readCreditsCache()
        if (disk !== undefined) {
          for (const account of platformAccounts) {
            const key = platform + ':' + account.id
            if (disk[key] !== undefined) {
              byAccount[key] = disk[key]
              stale = true
              fetchedAt = Math.max(fetchedAt ?? 0, disk[key].fetchedAt ?? 0) || fetchedAt
            }
          }
        }
      }
      return {
        byAccount,
        ...(fetchedAt === undefined || fetchedAt === 0 ? {} : { fetchedAt }),
        ...(stale ? { stale } : {}),
      }
    }

    /**
     * 同一平台的 live 读**合并成一次**。
     *
     * 三个入口都会要一份 live 读数：`/status` 发出的后台踢、卡片打开的
     * `/refresh-credits`、以及 `/status?live=1`。不合并的话，打开页面的那一秒里
     * 同一份数据会被打上游两遍（还各自触发一次落盘）。
     */
    const inflight = liveCreditsInFlight.get(platform)
    if (inflight !== undefined) return inflight
    const task = (async () => {
      try {
        return await readLiveCredits(platform, platformAccounts, signal)
      } finally {
        liveCreditsInFlight.delete(platform)
      }
    })()
    liveCreditsInFlight.set(platform, task)
    return task
  }

  /**
   * live 读一个平台的积分：逐账号并发，成功的进内存并落盘，失败的沿用缓存。
   *
   * 逐账号**并发**而不是排队：之前是 `for … await`，两个账号就是两倍等待；
   * 这些请求彼此独立，没有理由串行。
   */
  async function readLiveCredits(platform, platformAccounts, signal) {
    const byAccount = {}
    let fetchedAt
    let stale = false
    let error
    const settled = await Promise.allSettled(
      platformAccounts.map((account) => creditForAccount(platform, account, signal)),
    )
    platformAccounts.forEach((account, index) => {
      const key = platform + ':' + account.id
      const outcome = settled[index]
      if (outcome.status === 'fulfilled') {
        /**
         * 给每份读数盖上读取时刻。
         *
         * 卡片据此判断"这份数字有多旧"：超过阈值就立刻再拉一次 live，而不是等
         * 下一个 60 秒轮询——这正是"打开页面看到旧值"的修法。三个平台原本只有
         * 果办 / 码道带 fetchedAt，Deveco 没有，所以这里统一补上。
         */
        const raw = outcome.value
        const value =
          raw !== null && typeof raw === 'object' && typeof raw.fetchedAt === 'number'
            ? raw
            : { ...raw, fetchedAt: Date.now() }
        byAccount[key] = value
        creditsByAccount[key] = value
        fetchedAt = Math.max(fetchedAt ?? 0, value.fetchedAt)
        return
      }
      const cached = creditsByAccount[key]
      if (cached !== undefined) {
        byAccount[key] = cached
        stale = true
      } else {
        // 用 trimMessage 而不是 String(cause)：后者会带上 "Error: " 前缀，
        // 卡片上就变成「积分不可用：Error: …」，多一层噪音。
        error = trimMessage(outcome.reason)
      }
    })
    if (Object.keys(byAccount).length === 0) {
      const disk = await readCreditsCache()
      if (disk !== undefined) {
        for (const account of platformAccounts) {
          const key = platform + ':' + account.id
          if (disk[key] !== undefined) {
            byAccount[key] = disk[key]
            stale = true
          }
        }
      }
    } else {
      // 串行落盘（见 persistCreditsCache）：并发写会把别的平台刚刷到的新值覆盖回旧值。
      void persistCreditsCache()
    }
    return {
      byAccount,
      ...(fetchedAt === undefined ? {} : { fetchedAt }),
      ...(stale ? { stale } : {}),
      ...(error === undefined ? {} : { error }),
    }
  }

  /**
   * 后台**静默**刷新一轮积分（不阻塞任何请求）。
   *
   * 卡片每 60 秒轮询一次 `/status`，如果每次都真去上游读积分，等于每 60 秒给
   * 上游打一轮请求；而积分本来是按分钟级变化的东西。所以：
   *
   *   - `/status` 一律**立即**返回缓存，然后在后台踢一脚刷新；
   *   - 这一脚受 TTL（`CREDITS_REFRESH_TTL_MS`）与"同一平台正在刷"两个闸门限制，
   *     所以轮询多快都不会把上游打爆；
   *   - 刷到的新值写进 `creditsByAccount`，下一次轮询自然读到。
   */
  let creditsRefreshAt = 0
  const creditsRefreshing = new Set()
  /** 同一平台正在进行的 live 读（Promise）：后台踢、显式刷新、`/status?live=1` 共用。 */
  const liveCreditsInFlight = new Map()
  /** 果办凭证补证失败后的冷却：key 是账号 id，value 是解禁时刻。 */
  const iamRecoveryCooldown = new Map()

  function kickCreditsRefresh(platforms = PLATFORMS) {
    const now = Date.now()
    if (now - creditsRefreshAt < CREDITS_REFRESH_TTL_MS) return false
    creditsRefreshAt = now
    const accounts = store.snapshot()
    for (const platform of platforms) {
      if (creditsRefreshing.has(platform)) continue
      const platformAccounts = accounts.filter((account) => account.platform === platform)
      if (platformAccounts.length === 0) continue
      creditsRefreshing.add(platform)
      void creditsForPlatform(platform, platformAccounts, undefined, { mode: 'live' })
        .catch((error) => {
          logger?.debug?.('[dsh-connect-huawei] background credits refresh failed: ' + String(error))
        })
        .finally(() => creditsRefreshing.delete(platform))
    }
    return true
  }

  /**
   * 单个账号的积分；失败抛出，由调用方决定是报错还是沿用缓存。
   *
   * ## 为什么不用 classifyUpstreamFailure 兜住全部异常
   *
   * 那个分类器读的是**上游 HTTP 响应文案**（APIG.0301、ModelArts.81001 之类）。
   * 本地前置条件失败——果办桌面端没开、会话文件解不开、端口不通——不含任何上游
   * 文案，分类器认不出，于是落到 `server`，再被 describeFailure 翻成
   * 「上游服务暂时不可用」。用户看到的是一句和真实原因无关的话，而真实原因
   * （"去打开果办"）恰恰是他唯一能照做的动作。
   *
   * 所以这里区分两类失败：
   *   - **本地原因**：自己抛 LocalPrerequisiteError，文案原样往上传；
   *   - **上游响应**：只有真的拿到上游响应时才交给分类器翻译。
   */
  async function creditForAccount(platform, account, signal) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CREDIT_TIMEOUT_MS)
    timer.unref?.()
    signal?.addEventListener('abort', () => controller.abort(), { once: true })
    try {
      if (platform === 'codearts') {
        const credential =
          account.oauth === undefined
            ? account.codeArts
            : await pools.codearts.ensureFresh({ id: account.id, credential: account.oauth })
        return await fetchCodeArtsCredits(credential, controller.signal)
      }
      if (platform === 'deveco') {
        if (account.deveco === undefined) {
          throw new LocalPrerequisiteError(
            '读不到 Deveco 额度：账号里没有凭证。请先打开 DevEco Code 并登录华为账号，然后点「同步登录态」。',
          )
        }
        const quota = await fetchDevecoQuota(account.deveco.accessToken, controller.signal)
        if (quota === undefined) {
          throw new LocalPrerequisiteError(
            'Deveco 的额度接口这次没有给出配额（可能登录态已过期）。不影响对话，可稍后点「刷新积分」重试。',
          )
        }
        return quota
      }
      /**
       * 果办：**云端优先**。
       *
       * 云端用的是账号自带的 IAM 凭证（同步时从 providerState 抄来的 AK/SK/STS），
       * 因此不再依赖果办桌面端在跑——这一条就是 2.2.0 要解决的"不登陆读不到额度"。
       *
       * 本机控制面保留为兜底：STS 过期（一天一换）而桌面端还开着时，它仍能立刻
       * 读出额度，比等下一次同步更快。
       */
      let cloudFailure
      const iam = await ensureOfficeAceIam(account)
      if (iam !== undefined) {
        try {
          const subscription = parseOfficeAceCloudSubscription(await fetchOfficeAceSubscription({ account, iam }))
          if (subscription !== undefined) {
            const fromCloud = checkInFromCloudSubscription(subscription)
            if (fromCloud !== undefined) checkIns.officeace = fromCloud
            return subscription
          }
        } catch (error) {
          cloudFailure = error
          logger?.debug?.('[dsh-connect-huawei] officeace cloud credits failed: ' + String(error))
        }
      }
      const session = await readOfficeAceSession()
      if (session === undefined) {
        throw new LocalPrerequisiteError(
          cloudFailure === undefined
            ? '读不到果办额度：账号里没有云端凭证，本机也没有果办会话。请打开并登录果办桌面端后点「同步登录态」。'
            : '果办云端读数失败（' +
                trimMessage(cloudFailure) +
                '），本机也没有果办会话。请打开并登录果办桌面端，或重新同步登录态。',
        )
      }
      let subscription
      try {
        subscription = parseOfficeAceSubscription(
          await fetchLocalControl(session.value, '/api/subscription/current', controller.signal),
        )
      } catch (cause) {
        // 本机接口本身不可达 / 拒绝会话：这是果办那边的事，不是"上游模型服务"。
        throw new LocalPrerequisiteError(
          '果办本机接口没有回应：' + trimMessage(cause) + '。请确认果办桌面端正在运行并已登录。',
        )
      }
      if (subscription === undefined) {
        throw new LocalPrerequisiteError('果办的额度接口这次没有给出积分口径（可能该账号没有订阅），不影响对话。')
      }
      let packageUsage
      try {
        packageUsage = parseOfficeAcePackageUsage(
          await fetchLocalControl(session.value, '/api/codeagent-package/usage', controller.signal),
        )
      } catch {
        packageUsage = undefined
      }
      return { ...subscription, ...(packageUsage === undefined ? {} : { packageUsage }) }
    } catch (cause) {
      // 本地原因原样上抛；剩下的才是真·上游失败，交给分类器翻译。
      if (cause instanceof LocalPrerequisiteError) throw cause
      const failure = classifyUpstreamFailure(500, String(cause))
      throw new Error(describeFailure(failure))
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 拿到某账号可用的果办 IAM 凭证；账号档案里没有（或快过期）就**现场从
   * `providerState` 重导一次**。
   *
   * 为什么不能只依赖启动时的 `sync()`：自动签到在启动 1 秒后就会跑第一次，而
   * `sync()` 要读 Windows 凭据管理器 + 拉上游，常常还没写完账号档案。靠时序等于
   * 让"第一次自动签到"随机失败。宁可在这里多读一次凭据管理器（有缓存），
   * 也不要把这条链路交给竞态。
   */
  async function ensureOfficeAceIam(account) {
    const existing = iamOfAccount(account)
    const expiresAt = existing?.expiresAt === undefined ? Number.NaN : Date.parse(existing.expiresAt)
    const stillFresh = existing !== undefined && (!Number.isFinite(expiresAt) || expiresAt - Date.now() > 60_000)
    if (stillFresh) return existing

    /**
     * STS 过期后的补证顺序，**从便宜到贵**：
     *
     *   1. OAuth 续期（一次 HTTPS，约 0.3~0.6s）——用同步时抄下来的 refresh_token
     *      与 DPoP 私钥。这是首选，因为它快且不碰凭据管理器。
     *   2. 重读 Windows 凭据管理器（**一次** PowerShell，约 4s）——只在没有
     *      refresh 或续期失败时用，并且带冷却，避免每次请求都去读 4 秒。
     *
     * 不做冷却的后果是实测出来的：STS 一天一换，过期后每一个"读积分"的请求都会
     * 触发一次 16s（修复前）的凭据重读，界面就表现为"点什么都要转半天"。
     */
    const now = Date.now()
    const cooldown = iamRecoveryCooldown.get(account.id)
    const refresh = asRecord(asRecord(account.officeAce)['refresh'])
    const refreshToken = firstString(refresh['refreshToken'])
    const dpopPrivateJwk = asRecord(refresh['dpopPrivateJwk'])

    if (refreshToken !== '' && Object.keys(dpopPrivateJwk).length > 0 && (cooldown === undefined || now >= cooldown)) {
      try {
        const refreshed = await refreshCredential('officeace', {
          refreshToken,
          dpopKey: dpopPrivateJwk,
          clientId: 'pdp5_for_agentarts',
        })
        await store.saveRefreshed('officeace:' + account.id, refreshed)
        const nextIam = {
          accessKeyId: refreshed.accessKeyId,
          secretAccessKey: refreshed.secretAccessKey,
          securityToken: refreshed.securityToken,
          projectId: existing?.projectId,
          expiresAt: refreshed.expiration || undefined,
        }
        await store.mutate((document) => {
          const record = document.accounts['officeace:' + account.id]
          if (record !== undefined) {
            record.officeAce = { ...asRecord(record.officeAce), iam: nextIam }
          }
        })
        logger?.debug?.('[dsh-connect-huawei] officeace credential refreshed via OAuth')
        return nextIam
      } catch (error) {
        logger?.debug?.('[dsh-connect-huawei] officeace oauth refresh failed: ' + String(error))
      }
    }

    // 冷却中：直接交出旧凭证（让上层报一次可读的 401），不要每个请求都读盘 4 秒。
    if (cooldown !== undefined && now < cooldown) return existing

    try {
      const targets = await listOfficeAceCredentialTargets()
      for (const target of targets) {
        const imported = await readOfficeAceAccount(target)
        if (imported === undefined || imported.id !== account.id) continue
        await store.upsert({
          platform: 'officeace',
          id: imported.id,
          label: imported.label || '',
          userName: imported.userName,
          userId: imported.id,
          syncedAt: Date.now(),
          syncError: '',
          officeAce: {
            gateway: imported.gateway,
            ...(imported.iam === undefined ? {} : { iam: imported.iam }),
            ...(imported.refresh === undefined ? {} : { refresh: imported.refresh }),
          },
        })
        logger?.debug?.('[dsh-connect-huawei] officeace credential re-imported on demand')
        iamRecoveryCooldown.delete(account.id)
        return imported.iam
      }
    } catch (error) {
      logger?.debug?.('[dsh-connect-huawei] officeace credential re-import failed: ' + String(error))
    }
    // 失败也记冷却：下一次别又等 4 秒。
    iamRecoveryCooldown.set(account.id, now + 5 * 60_000)
    return existing
  }

  /**
   * 单个账号签到：**先读状态，再决定要不要发领取请求**。
   *
   * 两个平台对"今天已经领过"的反应都很不友好：果办回 `HTTP 500
   * OfficeAce.11020001 内部服务器错误`，码道回一个多态状态。所以统一策略是
   * 读一次 → 已领就返回 `already`（一次写请求都不发）→ 未领才领取 → 领完再读一次
   * 拿权威状态。
   *
   * 返回 `{key, status, points?, message?}`；`status` 只有四种：
   * `claimed`（这次领到了）/ `already`（今天早领了）/ `skipped`（今天不可领）/
   * `failed`（真失败，带原因）。
   */
  async function checkInAccount(platform, account, signal) {
    const key = platform + ':' + account.id
    // Deveco 没有签到活动：额度按小时/天自动重置，不存在"领一次"这个动作。
    if (platform === 'deveco') return { key, status: 'skipped' }
    if (platform === 'officeace') {
      const iam = await ensureOfficeAceIam(account)
      if (iam === undefined) {
        return { key, status: 'failed', message: '账号里没有果办 IAM 凭证：请打开果办桌面端后点「同步登录态」' }
      }
      const before = parseOfficeAceCloudSubscription(await fetchOfficeAceSubscription({ account, iam }))
      const state = checkInFromCloudSubscription(before)
      if (state !== undefined) checkIns.officeace = state
      if (state?.claimed === true) return { key, status: 'already', points: state.points }
      try {
        await claimOfficeAceBonus({ account, iam })
      } catch (error) {
        /**
         * 上游对"今天已经领过"的反应是 `HTTP 500 OfficeAce.11020001 内部服务器错误`
         * ——一个完全看不出语义的通用错误。既然我们在领之前已经读过状态，走到这里
         * 说明那个判断被上游的记账延迟骗了，这里按"已领"处理而不是报失败：
         * 用户看到一堆「领取失败：内部服务器错误」比什么都没发生更糟。
         */
        const text = String(error instanceof Error ? error.message : error)
        if (text.includes('11020001')) {
          const after = parseOfficeAceCloudSubscription(
            await fetchOfficeAceSubscription({ account, iam }).catch(() => undefined),
          )
          const afterState = checkInFromCloudSubscription(after)
          if (afterState !== undefined) checkIns.officeace = afterState
          return { key, status: 'already', points: afterState?.points ?? state?.points ?? 0 }
        }
        throw error
      }
      const after = parseOfficeAceCloudSubscription(
        await fetchOfficeAceSubscription({ account, iam }).catch(() => undefined),
      )
      const afterState = checkInFromCloudSubscription(after)
      if (afterState !== undefined) checkIns.officeace = afterState
      // 领完把余额刷一遍，卡片上的数字不会停在领取前。
      if (after !== undefined) creditsByAccount[key] = after
      return { key, status: 'claimed', points: afterState?.points ?? state?.points ?? 0 }
    }

    const credential =
      account.oauth === undefined
        ? account.codeArts
        : await pools.codearts.ensureFresh({ id: account.id, credential: account.oauth })
    if (credential === undefined) return { key, status: 'failed', message: '账号没有可用凭证，请重新登录' }
    const before = parseCodeArtsWelfare(await fetchCodeArtsWelfare(credential, signal))
    if (before === undefined) {
      return { key, status: 'skipped', message: '码道当前没有 USER_LOGIN 类型的签到活动' }
    }
    checkIns.codearts = before
    if (before.claimed) return { key, status: 'already', points: before.points }
    if (!before.claimable) {
      return { key, status: 'skipped', message: '今天不可领取（活动窗口未开或已结束）' }
    }
    if (before.campaignId === undefined) {
      return { key, status: 'failed', message: '签到活动缺少 campaignId，无法领取' }
    }
    await claimCodeArtsWelfare(credential, before.campaignId, signal)
    const after = parseCodeArtsWelfare(await fetchCodeArtsWelfare(credential, signal).catch(() => undefined))
    if (after !== undefined) checkIns.codearts = after
    return { key, status: 'claimed', points: before.points }
  }

  /** 当前应参与自动签到的账号（有凭证的才算，没凭证的签不了）。 */
  /**
   * 合并果办的重复账号记录。
   *
   * ## 问题
   *
   * 同一个果办账号会以**两个 id** 出现：
   *
   *   - 桌面端 providerState 的 `user_id`（例：`6ef3ef4…`）——「同步登录态」写入；
   *   - 扫码登录时的 AK（例：`HSTA46JG…`）——旧版 `resolveIdentity` 在 STS 没有
   *     `user_id` 时退到 AK 派生。
   *
   * 用户看到的就是"我只登录了一个，卡片上却有两个账号"，其中一个永远没有积分。
   *
   * ## 做法
   *
   * 对 id 形如 AK 的记录，用它的 OAuth 凭证问一次云端拿 `subscriber_user_id`；
   * 如果算出来的是**另一条已存在记录**的 id，就把两者合并：凭证/网关/iam/refresh
   * 互补，然后删掉 AK 那条。问不到就原样保留（不猜、不误删）。
   */
  async function reconcileOfficeAceAccounts() {
    await store.load()
    const rows = store.snapshot().filter((account) => account.platform === 'officeace')
    /**
     * 清理积分缓存里已经不存在的账号键。
     *
     * 这一步**不依赖有没有重复账号**：账号被移除或合并之后，`credits.json` 里会留下
     * 旧 id 的条目（例：`officeace:HSTA…`）。它们不参与任何逻辑，但会在诊断面板与
     * 问题反馈里造成"是不是还有别的账号"的困惑，所以每次同步都收口一次。
     */
    const liveKeys = new Set(store.snapshot().map((account) => account.platform + ':' + account.id))
    for (const key of Object.keys(creditsByAccount)) {
      if (!liveKeys.has(key)) delete creditsByAccount[key]
    }
    // 在同一条写盘队列里清掉磁盘上的失效键：直接 writeCreditsCache 会和并发刷新互相覆盖。
    await pruneCreditsCache(liveKeys).catch(() => {})
    if (rows.length < 2) return
    const byId = new Map(rows.map((account) => [account.id, account]))
    for (const account of rows) {
      if (!/^HSTA[0-9A-Z]{10,}$/u.test(account.id)) continue
      if (account.oauth === undefined) continue
      const identity = await resolveOfficeAceCloudIdentity(account.oauth).catch(() => undefined)
      if (identity === undefined || identity.id === account.id) continue
      const target = byId.get(identity.id)
      if (target === undefined) continue
      const merged = {
        ...target,
        platform: 'officeace',
        id: target.id,
        label: target.label || account.label || '',
        userName: target.userName || identity.userName || account.userName,
        syncedAt: Date.now(),
        syncError: '',
        // OAuth 续期凭证只有扫码登录那条有，必须带过去。
        ...(target.oauth === undefined && account.oauth !== undefined ? { oauth: account.oauth } : {}),
        officeAce: {
          ...asRecord(account.officeAce),
          ...asRecord(target.officeAce),
        },
      }
      await store.upsert(merged)
      await store.remove('officeace:' + account.id)
      pools.officeace?.disable?.(account.id, 'duplicate-merged')
      // 额度/签到缓存按 id 存，一并搬走，避免合并后立刻显示"—"。
      const carried = creditsByAccount['officeace:' + account.id]
      if (carried !== undefined && creditsByAccount['officeace:' + target.id] === undefined) {
        creditsByAccount['officeace:' + target.id] = carried
      }
      delete creditsByAccount['officeace:' + account.id]
      logger?.info?.('[dsh-connect-huawei] merged duplicate officeace account ' + account.id + ' -> ' + target.id)
      byId.delete(account.id)
    }
  }

  /** 当前应参与自动签到的账号（有凭证的才算，没凭证的签不了）。 */
  function autoCheckinTargets() {
    const accounts = store.snapshot()
    const targets = []
    for (const platform of PLATFORMS) {
      for (const account of accounts.filter((row) => row.platform === platform)) {
        if (hasCredentialOf(platform, account)) targets.push({ key: platform + ':' + account.id, platform, account })
      }
    }
    return targets
  }

  /** 读盘上的签到进度；日期不是今天就从零开始（并顺手丢掉昨天的失败原因）。 */
  async function loadAutoCheckinState() {
    const day = localDayKey(Date.now())
    const record = asRecord(await readJson(autoCheckinPath()))
    if (record['day'] !== day) {
      autoCheckinState = emptyAutoCheckinState(day)
      return autoCheckinState
    }
    autoCheckinState = {
      day,
      doneKeys: Array.isArray(record['doneKeys']) ? record['doneKeys'].filter((entry) => typeof entry === 'string') : [],
      scopeSize: typeof record['scopeSize'] === 'number' ? record['scopeSize'] : 0,
      failures: typeof record['failures'] === 'number' ? record['failures'] : 0,
      ...(typeof record['lastAttemptAtMs'] === 'number' ? { lastAttemptAtMs: record['lastAttemptAtMs'] } : {}),
      ...(typeof record['lastError'] === 'string' && record['lastError'] !== '' ? { lastError: record['lastError'] } : {}),
    }
    return autoCheckinState
  }

  async function saveAutoCheckinState() {
    if (autoCheckinState === undefined) return
    await writeFileJson(autoCheckinPath(), { version: 1, ...autoCheckinState }).catch(() => {})
  }

  /**
   * 跑一次自动签到尝试。
   *
   * 只处理"今天还没做"的账号；全部做完就什么都不发。`force` 给卡片上的手动
   * "立即签到"用（此时也会补上今天的 scope）。
   */
  async function runAutoCheckinAttempt({ force = false } = {}) {
    if (shutDown || autoCheckinBusy) return
    if (prefsValue.autoCheckin !== true && force !== true) return
    autoCheckinBusy = true
    try {
      await store.load()
      await prefs.load()
      prefsValue = prefs.current()
      const day = localDayKey(Date.now())
      if (autoCheckinState === undefined || autoCheckinState.day !== day) await loadAutoCheckinState()
      const targets = autoCheckinTargets()
      const pending = pendingTargets(targets, autoCheckinState)
      if (pending.length === 0) return
      const rows = []
      for (const target of pending) {
        try {
          rows.push(await checkInAccount(target.platform, target.account))
        } catch (error) {
          rows.push({ key: target.key, status: 'failed', message: trimMessage(error) })
        }
      }
      autoCheckinState = foldAttempt(autoCheckinState, rows, Date.now(), targets.length)
      await saveAutoCheckinState()
      logger?.debug?.('[dsh-connect-huawei] auto checkin: ' + JSON.stringify(rows))
    } finally {
      autoCheckinBusy = false
    }
  }

  /** 排一次定时器（永远只有一条）。 */
  function scheduleAutoCheckin(delayMs) {
    if (autoCheckinTimer !== undefined) {
      clearTimeout(autoCheckinTimer)
      autoCheckinTimer = undefined
    }
    if (shutDown) return
    autoCheckinTimer = setTimeout(() => {
      autoCheckinTimer = undefined
      void (async () => {
        try {
          await runAutoCheckinAttempt()
        } catch (error) {
          logger?.debug?.('[dsh-connect-huawei] auto checkin attempt failed: ' + String(error))
        }
        const state = autoCheckinState ?? emptyAutoCheckinState(localDayKey(Date.now()))
        const pending = pendingTargets(autoCheckinTargets(), state)
        const delay =
          prefsValue.autoCheckin === true
            ? (nextDelayMs(state, pending.length) ?? AUTO_CHECKIN_IDLE_MS)
            : AUTO_CHECKIN_IDLE_MS
        scheduleAutoCheckin(delay)
      })()
    }, Math.max(5_000, delayMs))
    autoCheckinTimer.unref?.()
  }

  /** 开关变化时立刻生效（开 = 马上试一次，关 = 只保留心跳）。 */
  function syncAutoCheckin() {
    if (prefsValue.autoCheckin === true) {
      const state = autoCheckinState ?? emptyAutoCheckinState(localDayKey(Date.now()))
      const pending = pendingTargets(autoCheckinTargets(), state)
      const delay = isDue(state, pending.length, Date.now())
        ? 1_000
        : (nextDelayMs(state, pending.length) ?? AUTO_CHECKIN_IDLE_MS)
      scheduleAutoCheckin(delay)
    } else {
      scheduleAutoCheckin(AUTO_CHECKIN_IDLE_MS)
    }
  }

  /** 登录成功后拿稳定身份。 */
  /**
   * 登录成功后拿稳定身份。
   *
   * ## 为什么不能只信 STS 的 user_id
   *
   * 华为 STS 的 OAuth2 换 token 响应**不保证**带 `user_id` / `domain_id`——
   * 实测果办那条链路只回 `credentials`（security_token / access_key_id /
   * secret_access_key / expiration）与 `refresh_token`，没有任何身份字段。
   * 早期实现直接读这两个键，于是登录成功后立刻抛
   * 「登录成功但拿不到稳定身份，请重试」——用户重试多少次都一样，因为响应
   * 永远不会变成他期望的形状。
   *
   * ## 兜底策略
   *
   * 身份的唯一用途是"同一个账号归一到同一条记录"（去重、排序、选号）。
   * 所以拿不到上游 id 时，用**凭据本身派生**一个稳定标识即可：
   *
   *   - 有 accessKeyId：用它。AK 是账号级的、每次换 token 不变。
   *   - 只有 refresh_token：用它的哈希前 16 位。refresh_token 每次续期都会换，
   *     所以只在新登录（没有既有记录）时用到，之后续期会保留原 id。
   *
   * 这不影响任何请求的正确性：请求用的是 token/AK/SK，不是这个 id。
   */
  async function resolveIdentity(platform, credential) {
    if (platform === 'codearts') {
      const fromToken = credential.userId || credential.domainId
      if (fromToken) return { id: fromToken, userName: credential.userName || fromToken }
      // 码道还有一条权威来源：/snap-manager/v1/current/user。
      const identity = await fetchCodeArtsIdentity(
        {
          accessKeyId: credential.accessKeyId,
          secretAccessKey: credential.secretAccessKey,
          securityToken: credential.securityToken,
        },
        AbortSignal.timeout(15_000),
      ).catch(() => undefined)
      const id = identity?.userId || credential.domainId || credential.userId || derivedIdentity(credential)
      if (!id) throw new Error('登录成功但拿不到稳定身份，请重试')
      return { id, userName: identity?.userName || credential.userName || id }
    }
    /**
     * 果办：优先问云端要**账号级**稳定 id（subscriber_user_id / domain_id）。
     *
     * 为什么不能像以前那样在拿不到 user_id 时退回 AK：果办桌面端登录流程写下的
     * providerState 用的是 user_id（例：6ef3ef4…），而扫码登录拿到的 STS 里没有
     * 这个字段，于是同一个账号会被记成两个——一个 officeace:<user_id>、一个
     * officeace:<AK>，卡片上就出现"我只登录了一个，却有两个账号"。
     *
     * 云端 /v1/subscription/resources 的 subscriber_user_id 与 providerState 的
     * user_id 一致，且都是账号级的，所以先问它；AK 只作最后兜底。
     */
    if (credential.userId || credential.domainId) {
      return { id: credential.userId || credential.domainId, userName: credential.userName || credential.userId }
    }
    const cloudIdentity = await resolveOfficeAceCloudIdentity(credential).catch(() => undefined)
    if (cloudIdentity !== undefined) return cloudIdentity
    const id = derivedIdentity(credential)
    if (!id) throw new Error('登录成功但拿不到稳定身份，请重试')
    return { id, userName: credential.userName || id }
  }

  /** 用一次云端订阅资源请求换回账号级稳定身份；拿不到返回 undefined。 */
  async function resolveOfficeAceCloudIdentity(credential) {
    const resources = await fetchOfficeAceSubscriptionResources({
      iam: {
        accessKeyId: credential.accessKeyId,
        secretAccessKey: credential.secretAccessKey,
        securityToken: credential.securityToken,
      },
    })
    const rows = Array.isArray(resources) ? resources : []
    const row = rows.find((entry) => entry !== null && typeof entry === 'object' && entry.subscriber_user_id) ?? rows[0]
    if (row === null || typeof row !== 'object') return undefined
    const id = String(row.subscriber_user_id || row.domain_id || '')
    if (id === '') return undefined
    return { id, userName: String(row.domain_name || id) }
  }

  /**
   * 从凭据本身派生一个稳定标识（见 resolveIdentity 的注释）。
   *
   * 优先 AK（账号级、跨续期不变）；没有 AK 才用 refresh_token 的哈希。
   * 两者都没有时返回空串，由调用方决定是否报错。
   */
  function derivedIdentity(credential) {
    if (typeof credential.accessKeyId === 'string' && credential.accessKeyId !== '') {
      return credential.accessKeyId
    }
    if (typeof credential.refreshToken === 'string' && credential.refreshToken !== '') {
      return createHash('sha256').update(credential.refreshToken).digest('hex').slice(0, 16)
    }
    return ''
  }

  /**
   * 果办登录之后要找模型网关（地址与 appKey/appSecret）。
   *
   * ## 为什么先读本机凭据
   *
   * 网关信息有两个来源，可靠性差别很大：
   *
   *   1. **本机凭据管理器**里的 providerState —— 果办桌面端登录时自己写下的，
   *      带完整的 model_api_url_base / model_app_key / model_app_secret。
   *      实测这台机器上它一直在，且**不需要桌面端正在运行**（凭据是持久化的）。
   *   2. 云端 `POST /v1/claw/client-subscription` —— 上一版只用这条，实测它对本插件
   *      换来的 token 一律回 `401 APIGW.0301 decrypt token fail`（试过带/不带
   *      X-Project-Id、x-subscription-type 四种组合，全部 401）。也就是说扫码登录
   *      在这条路径上永远拿不到网关，用户看到的就是「需重新登录」。
   *
   * 所以顺序反过来：**先读本机**，读不到才问云端。这样扫码登录在本机有桌面端
   * 登录态时能直接成功，而全新机器（本机没有 providerState）仍有一条云端兜底。
   *
   * 拿不到就把**原因**记进账号的 syncError，而不是默默返回 false——否则用户只能
   * 反复重登，永远不知道卡在哪一步。
   */
  async function refreshOfficeAceGateway(key) {
    const account = store.get(key)
    if (account === undefined) return { ok: false, reason: '账号不存在' }

    // ---- 1. 本机凭据管理器（首选）----
    try {
      const targets = await listOfficeAceCredentialTargets()
      for (const target of targets) {
        const local = await readOfficeAceAccount(target)
        if (local === undefined || local.gateway === undefined) continue
        await store.upsert({
          ...account,
          platform: 'officeace',
          id: account.id,
          /**
           * 合并而非替换：这一行以前写的是 `officeAce: { gateway }`，会把同步时
           * 抄下来的 `iam` / `refresh` 一起抹掉——于是"扫码登录过"的账号在云端
           * 读数上一律变成"没有 IAM 凭证"。
           */
          officeAce: {
            ...asRecord(account.officeAce),
            gateway: local.gateway,
            ...(local.iam === undefined ? {} : { iam: local.iam }),
            ...(local.refresh === undefined ? {} : { refresh: local.refresh }),
          },
          syncError: '',
        })
        logger?.debug?.('[dsh-connect-huawei] officeace gateway from local credential store')
        return { ok: true, source: 'local' }
      }
    } catch (error) {
      logger?.debug?.('[dsh-connect-huawei] local gateway lookup failed: ' + String(error))
    }

    // ---- 2. 云端下发（兜底）----
    if (account.oauth === undefined) {
      return { ok: false, reason: '本机没有果办登录态，且这次登录没有可用的 OAuth 凭证' }
    }
    let failure = ''
    try {
      const response = await fetch('https://versatile.cn-north-4.myhuaweicloud.com/v1/claw/client-subscription', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=utf8',
          'x-auth-token': account.oauth.securityToken,
          'X-Project-Id': account.oauth.domainId ?? '',
          'x-subscription-type': 'v2',
        },
        body: '{}',
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text()
      if (!response.ok) {
        // 原样保留上游的 error_code / error_msg：这是判断"凭证类型不对"还是
        // "没开通订阅"的唯一线索。
        failure = '模型网关接口 ' + response.status + '：' + text.slice(0, 200)
      } else {
        let body
        try {
          body = JSON.parse(text)
        } catch {
          failure = '模型网关接口返回的不是 JSON：' + text.slice(0, 160)
        }
        if (failure === '') {
          const modelInfo = body?.model_info ?? body?.subscription?.model_info
          const gateway = modelGatewayOf({ modelInfo })
          if (gateway === undefined) {
            failure = '云端没有下发模型网关（model_api_url_base / app_key / app_secret 缺失），可能该账号未开通订阅'
          } else {
            await store.upsert({ ...account, platform: 'officeace', id: account.id, officeAce: { gateway }, syncError: '' })
            return { ok: true, source: 'cloud' }
          }
        }
      }
    } catch (error) {
      failure = '模型网关接口请求失败：' + trimMessage(error)
    }
    // 把原因记到账号上，卡片与诊断面板都能看到。
    await store
      .upsert({ ...account, platform: 'officeace', id: account.id, syncError: failure.slice(0, 300) })
      .catch(() => {})
    return { ok: false, reason: failure }
  }

  /**
   * 从上游同步登录态。幂等：重复调用只是刷新同一批条目，某个平台失败不影响另一个。
   */
  async function sync() {
    const results = {}

    // ---- 码道 ----
    try {
      const found = await readCodeArtsAccounts()
      for (const entry of found) {
        const identity = await fetchCodeArtsIdentity(entry.credential).catch(() => undefined)
        const id = identity?.userId || entry.id
        // 上游客户端那份文件里**有** refresh_token 与 DPoP 私钥，本插件也能自己续期。
        // 但不能无条件用上游文件覆盖本插件自己的登录凭证（那份文件可能是已过期的旧档）。
        const existing = store.get('codearts:' + id)
        const localOAuth = existing?.oauth
        const incomingRemaining = entry.oauth === undefined ? undefined : remainingMs(entry.oauth)
        const localRemaining = localOAuth === undefined ? undefined : remainingMs(localOAuth)
        const localStillUsable = localOAuth !== undefined && localRemaining !== undefined && localRemaining > 0
        const incomingUsable = entry.oauth !== undefined && incomingRemaining !== undefined && incomingRemaining > 0
        if (localStillUsable && !(incomingUsable && (incomingRemaining ?? 0) > (localRemaining ?? 0))) {
          await store.upsert({
            platform: 'codearts',
            id,
            label: entry.label || existing?.label || '',
            userName: identity?.userName || existing?.userName || entry.userName,
            userId: id,
            syncedAt: existing?.syncedAt ?? Date.now(),
            syncError: '',
          })
        } else {
          await store.upsert({
            platform: 'codearts',
            id,
            label: entry.label || '',
            userName: identity?.userName || entry.userName,
            userId: id,
            syncedAt: Date.now(),
            syncError: '',
            codeArts: entry.credential,
            ...(entry.oauth === undefined ? {} : { oauth: entry.oauth, origin: 'import+oauth' }),
          })
        }
        // 同步时向上游认证成功过，池里可能残留的"认证失败停用"必须清掉，
        // 否则用户会一直重复"登录 → 还是 503"这个循环。
        if (identity !== undefined) pools.codearts?.enable(id)
      }
      results.codearts =
        found.length === 0
          ? { ok: false, accounts: 0, message: '没有找到码道登录态：请先用码道桌面端登录（或装 dsh-codearts 插件登录一次）' }
          : { ok: true, accounts: found.length }
    } catch (error) {
      results.codearts = { ok: false, accounts: 0, message: String(error) }
    }

    // ---- 果办 ----
    try {
      const targets = await listOfficeAceCredentialTargets()
      let count = 0
      for (const target of targets) {
        const account = await readOfficeAceAccount(target)
        if (account === undefined) continue
        count += 1
        await store.upsert({
          platform: 'officeace',
          id: account.id,
          label: account.label || '',
          userName: account.userName,
          userId: account.id,
          syncedAt: Date.now(),
          syncError: '',
          /**
           * 三块都留着：
           *   - `gateway`：聊天转发用（Basic appKey/appSecret）；
           *   - `iam`：云端控制面用（额度 / 倍率 / 活动 / 签到），**这是果子办
           *     不打开桌面端也能读数的关键**；
           *   - `refresh`：STS 一天一换，续期靠它。
           */
          officeAce: {
            gateway: account.gateway,
            ...(account.iam === undefined ? {} : { iam: account.iam }),
            ...(account.refresh === undefined ? {} : { refresh: account.refresh }),
          },
        })
        pools.officeace?.enable(account.id)
      }
      results.officeace =
        count === 0
          ? { ok: false, accounts: 0, message: '没有找到果办登录态：请先打开果办并登录，再点同步' }
          : { ok: true, accounts: count }
    } catch (error) {
      results.officeace = { ok: false, accounts: 0, message: String(error) }
    }

    // ---- Deveco ----
    try {
      const account = readDevecoAccount()
      if (account === undefined) {
        results.deveco = {
          ok: false,
          accounts: 0,
          message: '没有找到 Deveco 登录态：请先打开 DevEco Code 并用华为账号登录一次',
        }
      } else {
        // 账号 id 用 userId：它稳定（JWT 里带着），不像 accessToken 会随登录轮换。
        const id = account.userId !== '' ? account.userId : 'deveco'
        await store.upsert({
          platform: 'deveco',
          id,
          label: account.userName || '',
          userName: account.userName,
          userId: id,
          syncedAt: Date.now(),
          syncError: '',
          deveco: {
            accessToken: account.accessToken,
            ...(account.jwt === undefined ? {} : { jwt: account.jwt }),
            ...(account.isRealName === undefined ? {} : { isRealName: account.isRealName }),
            ...(account.expiresAt === undefined ? {} : { expiresAt: account.expiresAt }),
          },
        })
        pools.deveco?.enable(id)
        results.deveco = { ok: true, accounts: 1 }
      }
    } catch (error) {
      results.deveco = { ok: false, accounts: 0, message: String(error) }
    }

    // 合并"同一个账号被记成两个 id"的重复条目（AK 键 vs providerState user_id）。
    await reconcileOfficeAceAccounts().catch((error) => {
      logger?.debug?.('[dsh-connect-huawei] reconcile officeace accounts failed: ' + String(error))
    })
    await refreshCatalogs().catch(() => {})
    return results
  }

  /**
   * Deveco 的模型目录。
   *
   * 只有一个来源：`/codeGenie/modelConfig`，它同时给模型 id、上下文窗口、输出上限、
   * 输入模态与工具调用能力。没有价格字段（额度是"总量/已用/剩余"三档，不是
   * per-token 单价），所以 rates 那本永远是空的。
   *
   * 失败保留旧值，理由同另外两个平台。
   */
  async function refreshDevecoCatalog(account) {
    if (account?.deveco === undefined) return
    try {
      const models = await fetchDevecoModels(account.deveco.accessToken, AbortSignal.timeout(20_000))
      if (models !== undefined && catalogs.deveco.replace(models, 'upstream')) {
        logger?.debug?.('[dsh-connect-huawei] deveco catalog: ' + models.length + ' models')
      }
    } catch (error) {
      logger?.debug?.('[dsh-connect-huawei] deveco catalog refresh failed: ' + String(error))
    }
  }

  /**
   * 刷新两个平台的模型目录与倍率。
   *
   * 两个平台的数据面**不是对称的**，这里必须分开写：
   *
   *   码道：一个接口（`/v1/model/builtin`）同时给模型与能力，没有价格字段。
   *   果办：三个接口各管一段——网关给上下文、官方广场给显示名/能力/时段倍率、
   *         token-rates 给全量系数。三者合并成一份目录（见 mergeOfficeAceCatalog）。
   *
   * 任一失败都**保留旧值**：一次网络抖动不该让选择器空掉或让倍率集体消失。
   */
  async function refreshCatalogs() {
    await store.load()
    const accounts = store.snapshot()

    const codeArtsAccount = accounts.find((account) => account.platform === 'codearts')
    if (codeArtsAccount !== undefined) {
      try {
        const models = await fetchCodeArtsModels(codeArtsAccount.codeArts, AbortSignal.timeout(20_000))
        if (catalogs.codearts.replace(models, 'upstream')) {
          logger?.debug?.('[dsh-connect-huawei] codearts catalog: ' + models.length + ' models')
        }
      } catch (error) {
        logger?.debug?.('[dsh-connect-huawei] codearts catalog refresh failed: ' + String(error))
      }
    }

    const officeAceAccount = accounts.find((account) => account.platform === 'officeace')
    if (officeAceAccount !== undefined) {
      await refreshOfficeAceCatalog(officeAceAccount)
    }

    const devecoAccount = accounts.find((account) => account.platform === 'deveco')
    if (devecoAccount !== undefined) {
      await refreshDevecoCatalog(devecoAccount)
    }

    await writeFileJson(catalogPath(), {
      version: 2,
      codearts: catalogs.codearts.snapshot(),
      officeace: catalogs.officeace.snapshot(),
      deveco: catalogs.deveco.snapshot(),
      rates: {
        codearts: rates.codearts.rawSnapshot(),
        officeace: rates.officeace.rawSnapshot(),
        deveco: rates.deveco.rawSnapshot(),
      },
      officeAceDisabled,
    }).catch(() => {})
    return {
      codearts: catalogs.codearts.current().length,
      officeace: catalogs.officeace.current().length,
      deveco: catalogs.deveco.current().length,
    }
  }

  /**
   * 果办目录：三个来源合并。
   *
   * 顺序刻意是"网关先拉、广场后拉"：网关是直连（不依赖桌面端进程），广场要桌面端
   * 在跑。这样桌面端没开时至少能拿到网关 200 那份模型 id 与倍率的云端口径——
   * 这正是 1.4.0 里"果办目录必须有桌面端才有"的那个缺口。
   */
  async function refreshOfficeAceCatalog(account) {
    const gateway = asRecord(account.officeAce).gateway
    /**
     * 云端先拉：倍率与签到状态都**不依赖桌面端**。
     *
     * 桌面端在跑时，这两份数据与本地控制面给的是同一口径（云端就是本体）；
     * 桌面端不在时，这条是唯一来源——2.1.0 之前这里只能退回网关 ids，
     * 于是"没有中文名、没有倍率、没有签到状态"。
     */
    const iam = iamOfAccount(account)
    let cloudRates = undefined
    if (iam !== undefined) {
      const [ratesRaw, subscriptionRaw] = await Promise.all([
        fetchOfficeAceRates({ account, iam }).catch((error) => {
          logger?.debug?.('[dsh-connect-huawei] officeace cloud rates failed: ' + String(error))
          return undefined
        }),
        fetchOfficeAceSubscription({ account, iam }).catch((error) => {
          logger?.debug?.('[dsh-connect-huawei] officeace cloud subscription failed: ' + String(error))
          return undefined
        }),
      ])
      if (ratesRaw !== undefined) {
        const parsed = parseOfficeAceCloudRates(ratesRaw)
        if (parsed.length > 0) cloudRates = parsed
      }
      if (subscriptionRaw !== undefined) {
        const subscription = parseOfficeAceCloudSubscription(subscriptionRaw)
        const fromCloud = checkInFromCloudSubscription(subscription)
        if (fromCloud !== undefined) checkIns.officeace = fromCloud
      }
    }
    let gatewayModels
    try {
      gatewayModels = await fetchOfficeAceModels(gateway, AbortSignal.timeout(20_000))
    } catch (error) {
      logger?.debug?.('[dsh-connect-huawei] officeace gateway catalog failed: ' + String(error))
    }

    let control = undefined
    let tokenRates = undefined
    let checkInRaw = undefined
    const session = await readOfficeAceSession()
    if (session !== undefined) {
      const local = (path) =>
        fetchLocalControl(session.value, path, AbortSignal.timeout(20_000)).catch((error) => {
          logger?.debug?.('[dsh-connect-huawei] officeace ' + path + ' failed: ' + String(error))
          return undefined
        })
      const [maas, ratesRaw, current] = await Promise.all([
        local('/api/maas-models'),
        local('/api/subscription/model-token-rates'),
        local('/api/subscription/current'),
      ])
      if (maas !== undefined) control = parseOfficeAceMaasModels(maas)
      if (ratesRaw !== undefined) tokenRates = parseOfficeAceTokenRates(ratesRaw)
      if (current !== undefined) checkInRaw = current
    }
    // 本地口径只作兜底：云端已经拿到今天的签到状态时，不拿本地快照覆盖它
    // （本地快照可能落后一整个领取动作）。
    if (checkInRaw !== undefined && checkIns.officeace === undefined) {
      checkIns.officeace = parseOfficeAceCheckIn(checkInRaw)
    }

    const merged = mergeOfficeAceCatalog({
      gateway: gatewayModels ?? [],
      control: control?.models ?? [],
      presets: control?.presets ?? [],
      tokenRates: tokenRates ?? [],
    })

    /**
     * 广场拿不到（桌面端没开）时，用网关那份做目录。
     *
     * 网关的模型清单不区分"真能用"和"内部变体"，所以这条退路会把模型全列出来，
     * 其中一部分点进去是 404。这仍然是当前能做到的最好结果——桌面端不在时，
     * 云端广场接口 `api.office-claw.com` 实测在本机连不通（ECONNRESET），
     * 没有别的来源。差别只是：这时候既没有中文显示名，也没有倍率。
     */
    if (merged.models.length === 0 && Array.isArray(gatewayModels) && gatewayModels.length > 0) {
      if (catalogs.officeace.replace(gatewayModels, 'gateway')) {
        logger?.debug?.('[dsh-connect-huawei] officeace catalog from gateway only: ' + gatewayModels.length)
      }
      return
    }

    if (merged.models.length > 0 && catalogs.officeace.replace(merged.models, control === undefined ? 'gateway' : 'upstream')) {
      logger?.debug?.('[dsh-connect-huawei] officeace catalog: ' + merged.models.length + ' models')
    }
    officeAceDisabled = merged.disabled
    /**
     * 倍率来源优先级：云端 `/v1/model-token-rates`（全量 + 时段规则）> 本地控制面合并结果。
     *
     * 云端那份是计费口径的全量表，一个模型不少；本地那份依赖桌面端在跑，且
     * `maas-models` 实测会漏 2 个模型。两者对同一个模型的基准系数一致（rates.mjs
     * 的交叉验证原本就是为这件事写的）。
     */
    if (cloudRates !== undefined) {
      rates.officeace.replace(cloudRates, 'cloud')
      logger?.debug?.('[dsh-connect-huawei] officeace rates from cloud: ' + cloudRates.length + ' entries')
    } else if (merged.rateEntries.length > 0) {
      rates.officeace.replace(merged.rateEntries, control === undefined ? 'cloud' : 'control+cloud')
      logger?.debug?.('[dsh-connect-huawei] officeace rates: ' + merged.rateEntries.length + ' entries')
    }
  }

  /** 从落盘缓存恢复上次的模型目录（冷启动先有东西可选）。 */
  async function restoreCatalogs() {
    const cached = await readJson(catalogPath())
    if (cached === undefined) return
    for (const platform of PLATFORMS) {
      const entry = asRecord(asRecord(cached)[platform])
      const models = entry['models']
      if (Array.isArray(models) && models.length > 0) {
        catalogs[platform].replace(models, 'cache')
        catalogs[platform].updatedAt = typeof entry['updatedAt'] === 'number' ? entry['updatedAt'] : 0
      }
    }
    /**
     * 倍率也要恢复。
     *
     * 冷启动时如果只恢复模型目录而不恢复倍率，选择器里会出现一批"名字对了但没有
     * 倍率后缀"的行，等第一次刷新成功后才补上——那段时间用户看到的成本信息是
     * 缺失的，而倍率恰恰是他挑选模型的依据之一。
     *
     * 存的是**原始条目**（含时段规则），不是求值后的快照：否则晚上存的日间价
     * 会在第二天早上被当成"当前价"读出来。
     */
    const cachedRates = asRecord(asRecord(cached)['rates'])
    for (const platform of PLATFORMS) {
      rates[platform].restore(asRecord(cachedRates[platform]))
    }
    const disabled = asRecord(cached)['officeAceDisabled']
    officeAceDisabled = Array.isArray(disabled) ? disabled : []
  }

  /**
   * 这个平台现在为什么没有可用账号——把池里的停用 / 冷却状态摊开说。
   *
   * 不区分的话，"账号被停用"和"从来没配过账号"在用户眼里是同一个 503。
   */
  function explainUnavailable(platform) {
    const rows = store.list(platform)
    if (rows.length === 0) {
      return '这个平台还没有配置任何账号：请在卡片里登录，或点「同步登录态」从上游客户端读一份。'
    }
    const parts = []
    for (const account of rows) {
      const view = pools[platform].snapshot([account])[0]
      const who = account.label || account.userName || account.id
      if (account.platform === 'codearts' && account.codeArts === undefined) {
        parts.push(who + ' 没有可用的凭证（codeArts 缺失）')
        continue
      }
      if (account.platform === 'officeace' && account.officeAce === undefined) {
        parts.push(who + ' 没有可用的凭证（officeAce 缺失）')
        continue
      }
      if (account.platform === 'deveco' && account.deveco === undefined) {
        parts.push(who + ' 没有可用的凭证（deveco 缺失）')
        continue
      }
      if (view.disabled) {
        parts.push(
          who + ' 已被停用，还剩 ' + Math.ceil(view.disabledRemainingMs / 60000) + ' 分钟' +
            (view.lastError === '' ? '' : '（上游最后报：' + view.lastError + '）'),
        )
        continue
      }
      if (view.cooling) {
        parts.push(who + ' 正在冷却，还剩 ' + Math.ceil(view.cooldownRemainingMs / 1000) + ' 秒')
        continue
      }
      parts.push(who + ' 凭证已过期且续期失败')
    }
    return parts.join('；') + '。点「同步登录态」或重新登录即可解除停用。'
  }

  /**
   * 单账号模式交给 shim 的那**一个**账号。
   *
   * 与池的关键区别是"健康标记只用来挑，不用来删"：优先挑一个健康的，一个健康的都没有
   * 就退回到第一个有凭证的号。因此单账号模式**永远不会**出现"候选为空"的 503。
   */
  function pickSingle(platform, rows) {
    const withCredential = rows.filter((account) => hasCredentialOf(platform, account))
    if (withCredential.length === 0) return []
    const [healthy] = pools[platform].rank(withCredential)
    return [healthy ?? withCredential[0]]
  }

  /**
   * 用户为某个模型选的上下文预算（token 数）。
   *
   * 返回 `undefined` 表示"没选过"，适配器据此用模型原生窗口。
   * 选「原生」这一档时 prefs 里**不写这一项**，而不是写一个恰好等于窗口的数字——
   * 这样上游日后调大窗口，这一档会跟着变大，不会把用户钉死在旧值上。
   */
  function contextBudgetFor(platform, modelId) {
    const value = asRecord(prefsValue.contextBudgets[platform])[modelId]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
  }

  /**
   * 这个模型该用哪个默认推理档位。
   *
   * 三级：用户在卡片里选过的 > 上游声明的 `defaultReasoningLevel` > 该模型声明档位
   * 里的**中间那一档**。
   *
   * 为什么最后一级取中间而不是最弱：`minimal`/`low` 是"更省"的档，默认落到那里
   * 等于替用户决定"我要最便宜"。中间档是"我没有偏好"的合理表达，也与
   * dsh-connect-workbuddy 的 `defaultEffortFor` 行为一致。
   *
   * 一个档位都没声明的模型（如 openpangu-2.1-pro）返回 undefined：那时正确的做法
   * 是什么都不指定，交给上游自己的默认，而不是凭空发明一档。
   */
  function defaultEffortFor(platform, model) {
    const declared = Array.isArray(model?.reasoningLevels)
      ? model.reasoningLevels.map((level) => level.effort).filter((effort) => typeof effort === 'string' && effort !== '')
      : []
    if (declared.length === 0) return undefined
    const saved = asRecord(prefsValue.defaultEfforts[platform])[model.id]
    if (typeof saved === 'string' && declared.includes(saved)) return saved
    const upstreamDefault = model.defaultReasoningLevel
    if (typeof upstreamDefault === 'string' && declared.includes(upstreamDefault)) return upstreamDefault
    return declared[Math.floor(declared.length / 2)]
  }

  /**
   * 某个模型现在吃不吃图：用户覆盖优先，其次上游目录。
   *
   * shim 与卡片必须读**同一个**判定（见 media.mjs 的注释），所以这里只暴露一个函数。
   */
  function modelAcceptsImages(platform, modelId) {
    const entry = catalogs[platform]?.entry(modelId)
    const override = asRecord(prefsValue.imageModels[platform])[modelId]
    return imagesAllowedFor(entry, override)
  }

  /**
   * 走**本地 shim** 发一次最小对话请求。
   *
   * 为什么不直接打上游：直连会绕开账号池（换号、凭证续期、并发闸门），测出来的
   * 结果与真实对话的链路不是同一条。走 shim 等于"从 DSH 真发一次"，测出来的
   * 可用性对得上用户实际点发送时的行为。
   *
   * 返回 `{ ok, ... }`，**从不抛**：这是用户主动点的诊断，任何失败都该变成卡片上
   * 一句话，而不是一个炸掉的请求。
   */
  async function callShimChat(platform, modelId, body, signal) {
    const base = safeShimBaseUrl()
    if (base === undefined) return { ok: false, message: '本地转发层没起来，provider 未注册（重启 DSH 可解）' }
    const response = await fetch(base + '/' + platform + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + shim.token() },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let message = text.slice(0, 300)
      try {
        const parsed = JSON.parse(text)
        message = parsed?.error?.message ?? parsed?.message ?? message
      } catch {
        /* 非 JSON 就原样带上前 300 字 */
      }
      return { ok: false, status: response.status, message: String(message).replace(/\s+/gu, ' ').trim() }
    }
    return { ok: true, response }
  }

  /** 测试一个模型此刻能不能用。 */
  async function probeModel(platform, modelId) {
    const started = Date.now()
    const result = await callShimChat(
      platform,
      modelId,
      {
        model: modelId,
        messages: [
          { role: 'system', content: 'ok' },
          { role: 'user', content: 'hi' },
        ],
        stream: true,
        max_tokens: 1,
      },
      AbortSignal.timeout(45_000),
    ).catch((error) => ({ ok: false, message: trimMessage(error) }))
    if (!result.ok) {
      return { ok: false, model: modelId, platform, elapsedMs: Date.now() - started, message: result.message }
    }
    // 把流读完再判定成功：首帧 200 之后仍可能在帧内报错（码道特有的结束态）。
    let bytes = 0
    try {
      for await (const chunk of result.response.body) bytes += chunk.byteLength ?? chunk.length ?? 0
    } catch (error) {
      return { ok: false, model: modelId, platform, elapsedMs: Date.now() - started, message: trimMessage(error) }
    }
    if (bytes === 0) {
      return {
        ok: false,
        model: modelId,
        platform,
        elapsedMs: Date.now() - started,
        message: '上游回了 200 但没有任何数据帧',
      }
    }
    return { ok: true, model: modelId, platform, elapsedMs: Date.now() - started }
  }

  /**
   * 测速：首字节延迟 + 吐字速度。
   *
   * 请求刻意要求一个**固定长度**的回答（"数到二十"），因为速度要有分母：模型
   * 回一个"好"字时的 tok/s 没有意义。固定长度也让不同模型之间的数字可比。
   */
  async function measureModelSpeed(platform, modelId) {
    const started = Date.now()
    const result = await callShimChat(
      platform,
      modelId,
      {
        model: modelId,
        messages: [
          { role: 'system', content: 'ok' },
          { role: 'user', content: 'Count from 1 to 20, separated by spaces, output the numbers only.' },
        ],
        stream: true,
        max_tokens: 128,
      },
      AbortSignal.timeout(60_000),
    ).catch((error) => ({ ok: false, message: trimMessage(error) }))
    if (!result.ok) {
      return { ok: false, model: modelId, platform, message: result.message }
    }
    let firstByteMs
    let text = ''
    let frames = 0
    try {
      const decoder = new TextDecoder()
      for await (const chunk of result.response.body) {
        if (firstByteMs === undefined) firstByteMs = Date.now() - started
        frames += 1
        const piece = decoder.decode(chunk, { stream: true })
        // 只数 delta.content：帧里的其它字段（role、finish_reason）不计入。
        for (const match of piece.matchAll(/"content":"((?:[^"\\]|\\.)*)"/gu)) {
          text += match[1]
        }
      }
    } catch (error) {
      return { ok: false, model: modelId, platform, message: trimMessage(error) }
    }
    const totalMs = Date.now() - started
    const chars = text.replace(/\\n/gu, '').length
    // 中文一个字约等于一个 token 量级，英文约 4 字符一个 token；这里给一个
    // 保守的估算，卡片上标注是"约"。
    const approxTokens = Math.max(1, Math.round(chars / 2))
    const decodeMs = totalMs - (firstByteMs ?? totalMs)
    return {
      ok: true,
      model: modelId,
      platform,
      firstByteMs: firstByteMs ?? totalMs,
      totalMs,
      chars,
      frames,
      // 分母太小的时候比率会被噪声主导（解码 200ms 出 2 个字 = 10 tok/s，
      // 这个数字没有任何参考价值），所以样本不够就不报速度。
      tokensPerSecond: decodeMs >= 500 && chars >= 8 ? Math.round((approxTokens / decodeMs) * 1000 * 10) / 10 : undefined,
      sample: text.slice(0, 80),
    }
  }

  const shim = createShim({
    /**
     * 卡片上被关掉的平台不转发请求（见 shim 里的 platform_disabled）。
     *
     * 与 adapter 的空目录是同一条偏好的两个作用面：一个让它在选择器里消失，
     * 一个让它即使被选中也发不出去。只有两个都做，"关闭"才名副其实。
     */
    platformEnabled: (platform) => platformVisible(platform),
    platformLabel: (platform) => PLATFORM_DISPLAY_NAMES[platform],
    accounts: (platform) => {
      // 顺序用卡片里的手动顺序：池开着时它就是回退顺序，用户排了不生效等于没排。
      const rows = orderedAccounts(platform, store.list(platform))
      const candidates = poolOn(platform) ? pools[platform].rank(rotatable(platform, rows)) : pickSingle(platform, rows)
      if (platform === 'codearts') {
        return candidates
          .filter((account) => account.codeArts !== undefined)
          .map((account) => ({ id: account.id, credential: account.codeArts }))
      }
      if (platform === 'deveco') {
        // Deveco 的凭证只有一个 accessToken，且不续期（由官方客户端负责），
        // 所以这里直接把它交给 shim，没有 oauth/gateway 那一层。
        return candidates
          .filter((account) => account.deveco !== undefined)
          .map((account) => ({ id: account.id, credential: account.deveco }))
      }
      return candidates
        .filter((account) => account.officeAce !== undefined)
        .map((account) => ({ id: account.id, gateway: account.officeAce.gateway }))
    },
    explainUnavailable,
    onAccountFailure: (platform, accountId, kind, message, model) => {
      // 模型级失败（403 无权限 / 404 不存在）：把这个模型从目录里剔除，而不是惩罚账号。
      if (kind === 'model_unavailable') {
        if (model !== undefined && catalogs[platform]?.dropUnavailable(model)) {
          logger?.debug?.('[dsh-connect-huawei] drop unavailable model: ' + platform + '/' + model)
          void saveModelBlacklist(modelBlacklists)
          void writeFileJson(catalogPath(), {
            version: 1,
            codearts: catalogs.codearts.snapshot(),
            officeace: catalogs.officeace.snapshot(),
            deveco: catalogs.deveco.snapshot(),
          }).catch(() => {})
        }
        return
      }
      pools[platform]?.noteFailure(accountId, kind, message)
    },
    onAccountSuccess: (platform, accountId) => {
      pools[platform]?.noteSuccess(accountId)
    },
    refreshAccount: async (platform, accountId) => {
      const account = store.get(platform + ':' + accountId)
      if (account === undefined) return undefined
      if (platform === 'codearts') {
        if (account.oauth === undefined) return account.codeArts
        const fresh = await pools[platform].ensureFresh({ id: account.id, credential: account.oauth })
        return { accessKeyId: fresh.accessKeyId, secretAccessKey: fresh.secretAccessKey, securityToken: fresh.securityToken }
      }
      // Deveco 的 accessToken 由官方客户端续期，本插件只读不写；这里返回 undefined
      // 表示"没变化，用账号档案里那份"（shim 的约定）。
      if (platform === 'deveco') return undefined
      // 果办的模型网关用 appKey/appSecret，不随 OAuth token 过期，无需续期。
      return account.officeAce?.gateway
    },
    logger,
    supportsImages: (platform, modelId) => modelAcceptsImages(platform, modelId),
    onUsage: (platform, model) => {
      void usage.record(platform, model)
    },
  })

  let releases = []

  ctx.effect(() => () => {
    shutDown = true
    if (autoCheckinTimer !== undefined) {
      clearTimeout(autoCheckinTimer)
      autoCheckinTimer = undefined
    }
    for (const release of releases) {
      try {
        release()
      } catch {
        /* ignore */
      }
    }
    releases = []
    void shim.close()
  })

  shim.ready
    .then(async () => {
      if (shutDown) return
      shimStarted = true
      await restoreCatalogs()
      await store.load()
      await prefs.load()
      prefsValue = prefs.current()
      /**
       * 自动签到：启动 5 秒后跑第一次（给后台目录刷新让路），之后按结果自己排下一次。
       *
       * 开关关着也照样排心跳：功能打开的那一刻不该等下一个心跳才生效，
       * 而"开关变化 → syncAutoCheckin()"需要有一个已存在的定时器链。
       */
      await loadAutoCheckinState()

      for (const platform of PLATFORMS) {
        const built = createHuaweiAdapter({
          platform,
          displayName: PLATFORM_DISPLAY_NAMES[platform],
          catalog: catalogs[platform],
          shim,
          /**
           * 图片输入所需的两个宿主服务（DSH 0.2.x 起是硬需求）。
           *
           * `PiAiAdapter` 收到带图消息时会调 `resolveAttachments()`；拿不到
           * 就抛 `UNSUPPORTED_CONTENT`——不是丢图降级，是整条请求失败。
           * 这里传 lazy 取值器而不是服务本身：`ctx.attachments` 的可用时机
           * 由 fiber 装配顺序决定，可能在适配器构造之后才就绪。
           * 用 `ctx.get()` 而不是硬注入，避免宿主没挂这个服务时整个 provider
           * 起不来——那种情况下图片会报错，但文本对话仍然可用。
           */
          attachments: { current: () => ctx.get('attachments') },
          fs: { current: () => ctx.get('fs') },
          enabledModels: () => enabledListFor(prefsValue.enabledModels, platform),
          acceptsImages: (modelId) => modelAcceptsImages(platform, modelId),
          // 用户为这个模型选的上下文预算；没选过则 undefined（用原生窗口）。
          contextBudget: (modelId) => contextBudgetFor(platform, modelId),
          // 倍率快照：显示名里的 ` · x0.79` 由它算出，与卡片上那个数字同源。
          rates,
          // 这个模型该用哪个默认推理档位（用户选过 > 上游声明 > 中间档）。
          defaultEffort: (model) => defaultEffortFor(platform, model),
          // 没有可用账号时不往选择器里列模型（见 adapter.mjs 的注释）。
          // 判据是"有凭证"，不是"账号条目存在"：同步过来的账号可能缺凭证。
          hasAccount: () =>
            store.list(platform).some((account) => hasCredentialOf(platform, account)),
          // 「在模型选择器里显示该平台」总开关：关掉 = 这一组整组消失（见 adapter）。
          isVisible: () => platformVisible(platform),
        })
        try {
          const releaseAdapter = ctx.llm.registerAdapter([platform], built.adapter)
          const releaseDirectory = ctx.llm.registerConfigurableProviders([
            {
              provider: platform,
              displayName: PLATFORM_DISPLAY_NAMES[platform],
              settingsNs: 'dsh-connect-huawei',
              settingsPath: [],
              declared: false,
            },
          ])
          releases.push(releaseAdapter, releaseDirectory)
        } catch (error) {
          logger?.error?.('[dsh-connect-huawei] cannot register ' + platform + ' provider: ' + String(error))
        }
      }

      // 启动时同步一次，并且每小时刷新一次模型目录。
      void sync().catch((error) => logger?.debug?.('[dsh-connect-huawei] initial sync failed: ' + String(error)))
      /**
       * 自动签到的第一次尝试排在同步之后（5s 后），因为签到要用同步换来的凭证；
       * `checkInAccount` 自己也会兜一次"凭证缺失就现场重导"，所以这里排在后面
       * 只是减少无谓的重复导入，不是正确性的前提。
       */
      syncAutoCheckin()
      const timer = setInterval(() => void refreshCatalogs().catch(() => {}), CATALOG_REFRESH_MS)
      timer.unref?.()
      ctx.effect(() => () => clearInterval(timer))
    })
    .catch((error) => {
      logger?.error?.('[dsh-connect-huawei] shim failed to start; providers not registered: ' + String(error))
    })

  // ---- web 状态接口（卡片与 dock 用） ----
  ctx.inject(['webServer'], (webCtx) => {
    const routes = []
    const register = (path, handler) => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path,
        // 每个 handler 都先过回环校验：这些接口能读积分、动账号、起登录流程。
        handler: (request, response) => (loopbackOnly(request, response) ? handler(request, response) : undefined),
      })
      routes.push(dispose)
    }

    /**
     * 卡片轮询入口。
     *
     * **默认零网络**：直接交缓存快照，然后在后台踢一脚积分刷新（受 TTL 与
     * 并发闸门限制）。这就是"打开不再卡很久"的关键——之前这个路由会同步等
     * 全部账号的云端读数。
     *
     * `?live=1` 才真的等上游（给"刷新积分"按钮用），并且它的返回值同时用于
     * 更新缓存。
     */
    register(ROUTE_PREFIX + '/status', async (request, response) => {
      try {
        const live = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('live') === '1'
        if (live) {
          writeResponseJson(response, 200, await statusSnapshot(undefined, { creditsMode: 'live' }))
          return
        }
        const snapshot = await statusSnapshot(undefined, { creditsMode: 'cache' })
        writeResponseJson(response, 200, snapshot)
        // 响应已经发出，再踢后台刷新：下一次轮询自然读到新值。
        kickCreditsRefresh()
      } catch (error) {
        writeResponseJson(response, 500, { error: String(error) })
      }
    })

    /**
     * 显式刷新积分（卡片上的「刷新积分」按钮）。
     *
     * 与 `/status?live=1` 同一个动作，但语义更清楚：**只读积分**，不动模型目录。
     */
    register(ROUTE_PREFIX + '/refresh-credits', async (request, response) => {
      try {
        const body = request.method === 'POST'
          ? JSON.parse((await readBodyOf(request)).toString('utf8') || '{}')
          : {}
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (platform !== '' && !PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'unknown platform: ' + platform })
          return
        }
        const platforms = platform === '' ? PLATFORMS : [platform]
        const snapshot = await statusSnapshot(undefined, { creditsMode: 'live', platforms })
        writeResponseJson(response, 200, { platforms, status: snapshot })
      } catch (error) {
        writeResponseJson(response, 400, { error: trimMessage(error) })
      }
    })

    // 客户端自检上报：把卡片/dock 的执行情况写盘，排查"积分条不显示"。
    register(ROUTE_PREFIX + '/client-diag', async (request, response) => {
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8') || '{}')
        const path = join(pluginHome(), 'client-diag.json')
        await mkdir(dirname(path), { recursive: true }).catch(() => {})
        const previous = (await readJson(path)) ?? { events: [] }
        const events = Array.isArray(previous.events) ? previous.events : []
        events.push({ at: Date.now(), ...body })
        await writeFile(path, JSON.stringify({ events: events.slice(-200) }, null, 2), 'utf8')
        writeResponseJson(response, 200, { ok: true })
      } catch (error) {
        writeResponseJson(response, 500, { error: String(error) })
      }
    })

    register(ROUTE_PREFIX + '/sync', async (request, response) => {
      try {
        const result = await sync()
        writeResponseJson(response, 200, { ...result, status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 500, { error: String(error) })
      }
    })

    register(ROUTE_PREFIX + '/refresh-models', async (request, response) => {
      try {
        const counts = await refreshCatalogs()
        writeResponseJson(response, 200, { ...counts, status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 500, { error: String(error) })
      }
    })

    register(ROUTE_PREFIX + '/login', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = String(body['platform'] ?? '')
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'unknown platform: ' + platform })
          return
        }
        // Deveco 没有本插件自己的登录流程：凭证由 DevEco Code 官方客户端持有，
        // 本插件只读。所以这里不是"登录"，而是"重新读一次本机登录态"。
        if (platform === 'deveco') {
          const account = readDevecoAccount()
          if (account === undefined) {
            writeResponseJson(response, 400, {
              error: '没有找到 Deveco 登录态：请先打开 DevEco Code 并用华为账号登录一次',
            })
            return
          }
          const result = await sync()
          await refreshCatalogs().catch(() => {})
          writeResponseJson(response, 200, {
            ...result,
            status: await statusSnapshot(undefined, { creditsMode: 'cache' }),
          })
          return
        }
        if (activeLogins[platform] !== undefined) {
          writeResponseJson(response, 409, { error: '该平台已有登录在进行中', authorizeUrl: activeLogins[platform].authorizeUrl })
          return
        }

        const session = startLogin(platform)
        const authorizeUrl = await session.authorizeUrl
        activeLogins[platform] = { session, authorizeUrl, startedAt: Date.now() }

        session.promise
          .then(async (credential) => {
            const identity = await resolveIdentity(platform, credential)
            const key = platform + ':' + identity.id
            await store.upsert({
              platform,
              id: identity.id,
              userName: identity.userName || identity.id,
              userId: identity.id,
              syncedAt: Date.now(),
              syncError: '',
              origin: 'login',
              oauth: credential,
              ...(platform === 'codearts'
                ? {
                    codeArts: {
                      accessKeyId: credential.accessKeyId,
                      secretAccessKey: credential.secretAccessKey,
                      securityToken: credential.securityToken,
                      userId: identity.id,
                      userName: identity.userName,
                      expiresAt: credential.expiration || undefined,
                    },
                  }
                : {}),
            })
            pools[platform]?.enable(identity.id)
            // 果办还差一步：拿到模型网关才算真正可用（网关带 appKey/appSecret，
            // 没有它连一次推理都发不出去）。网关失败时登录本身仍算成功——凭证已存好，
            // 但要如实把原因报给卡片，而不是让用户面对一句"需重新登录"。
            let gatewayFailure
            if (platform === 'officeace') {
              const gateway = await refreshOfficeAceGateway(key)
              if (gateway.ok !== true) {
                gatewayFailure = gateway.reason ?? '未知原因'
                // 拿不到网关的账号是**不可用**的：它既不能推理，也不该在池里占位。
                // 删掉这条记录，避免卡片上多出一个永远「需重新登录」的僵尸账号。
                // 用户的凭证没有被丢弃——需要时重新扫码即可，本机凭据也仍在原处。
                await store.remove(key).catch(() => {})
                logger?.debug?.('[dsh-connect-huawei] officeace login left no usable gateway: ' + gatewayFailure)
              }
              // 同一个账号可能已经以另一个 id 存在（旧版的 AK 派生），登录成功后
              // 立刻合并一次，避免卡片上出现两个"我"。
              await reconcileOfficeAceAccounts().catch(() => {})
            }
            lastLogins[platform] = {
              ok: gatewayFailure === undefined,
              at: Date.now(),
              accountId: identity.id,
              ...(gatewayFailure === undefined
                ? {}
                : { message: '登录已通过，但取不到模型网关：' + gatewayFailure }),
            }
            await refreshCatalogs().catch(() => {})
          })
          .catch((error) => {
            lastLogins[platform] = { ok: false, at: Date.now(), message: String(error).slice(0, 300) }
          })
          .finally(() => {
            delete activeLogins[platform]
            session.close()
          })

        writeResponseJson(response, 200, { authorizeUrl, platform })
      } catch (error) {
        writeResponseJson(response, 500, { error: String(error) })
      }
    })

    register(ROUTE_PREFIX + '/login/status', async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const platform = url.searchParams.get('platform') ?? ''
      if (!PLATFORMS.includes(platform)) {
        writeResponseJson(response, 400, { error: 'unknown platform: ' + platform })
        return
      }
      const pending = activeLogins[platform]
      const last = lastLogins[platform]
      writeResponseJson(response, 200, {
        pending: pending !== undefined,
        ...(pending === undefined ? {} : { authorizeUrl: pending.authorizeUrl }),
        ...(last === undefined ? {} : { last }),
      })
    })

    register(ROUTE_PREFIX + '/accounts', async (request, response) => {
      if (request.method !== 'DELETE') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      const url = new URL(request.url ?? '/', 'http://localhost')
      const platform = url.searchParams.get('platform') ?? ''
      const id = url.searchParams.get('id') ?? ''
      if (!PLATFORMS.includes(platform) || id === '') {
        writeResponseJson(response, 400, { error: 'platform and id are required' })
        return
      }
      await store.remove(platform + ':' + id)
      delete creditsByAccount[platform + ':' + id]
      writeResponseJson(response, 200, { removed: true, status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
    })

    /**
     * 模型勾选清单，按平台一份。
     *
     * POST 接受三种体：
     *   { enabled: { codearts: [...], officeace: [...] } }  —— 卡片保存整份记录（切栏不丢改动）
     *   { platform, enabled: [...] }                       —— 只改一个平台
     *   { enabled: [...] }                                 —— 旧形状：按目录归属拆到各平台
     */
    register(ROUTE_PREFIX + '/enabled-models', async (request, response) => {
      if (request.method === 'GET') {
        await prefs.load()
        writeResponseJson(response, 200, { enabled: prefs.current().enabledModels })
        return
      }
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        await prefs.mutate((draft) => {
          if (isPlatformRecord(body['enabled'])) {
            draft.enabledModels = normalizeEnabledModels(body['enabled'], undefined, undefined, true)
          } else if (PLATFORMS.includes(platform)) {
            draft.enabledModels = withPlatformList(draft.enabledModels, platform, body['enabled'])
          } else if (Array.isArray(body['enabled'])) {
            // 旧形状（没有 platform 的扁平数组）：按"这个 id 属于哪个平台"拆开。
            draft.enabledModels = normalizeEnabledModels(body['enabled'], {
              codearts: catalogs.codearts.current().map((model) => model.id),
              officeace: catalogs.officeace.current().map((model) => model.id),
            })
          } else {
            throw new Error('enabled is required')
          }
          // 写回版本标记：从此 `[]` 表示"一个都不选"，与旧档的"不限制"分开。
          draft.enabledModelsVersion = 2
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, { enabled: prefsValue.enabledModels, status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /** 逐模型图片输入开关。改完立刻生效（shim 每次请求都读 prefs）。 */
    register(ROUTE_PREFIX + '/images', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        const modelId = typeof body['model'] === 'string' ? body['model'] : ''
        const enabled = body['enabled'] === true
        await prefs.mutate((draft) => {
          if (modelId === '') {
            // 整栏重置：清掉该平台所有覆盖，回到上游目录的说法。
            draft.imageModels[platform] = {}
            return
          }
          draft.imageModels[platform][modelId] = enabled
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, { images: prefsValue.imageModels[platform], status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /**
     * 逐模型的上下文预算。
     *
     * 请求体：`{ platform, model, budget }`，`budget: null` 表示"用原生窗口"
     * （即删掉这一项，而不是写一个数字）。
     *
     * 这个值直接决定 DSH 何时压缩对话：声明得越小，宿主越早压缩。
     */
    register(ROUTE_PREFIX + '/context-budget', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        const modelId = typeof body['model'] === 'string' ? body['model'] : ''
        if (modelId === '') {
          writeResponseJson(response, 400, { error: 'model is required' })
          return
        }
        const raw = body['budget']
        const budget =
          raw === null || raw === undefined
            ? null
            : typeof raw === 'number' && Number.isFinite(raw) && raw > 0
              ? Math.floor(raw)
              : undefined
        if (budget === undefined) {
          writeResponseJson(response, 400, { error: 'budget must be a positive number or null' })
          return
        }
        await prefs.mutate((draft) => {
          if (budget === null) delete draft.contextBudgets[platform][modelId]
          else draft.contextBudgets[platform][modelId] = budget
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, {
          contextBudgets: prefsValue.contextBudgets[platform],
          status: await statusSnapshot(undefined, { creditsMode: 'cache' }),
        })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /**
     * 逐模型的默认推理档位。
     *
     * 请求体：`{ platform, model, effort }`，`effort: null` 表示"回到上游默认"
     * （删掉这一项，而不是写一个值）。
     *
     * 只接受该模型**自己声明**的档位：写进一个它不认的档位，出站时会被上游拒，
     * 而这个错误发生在对话进行中，用户很难把它和"卡片上选了个档"联系起来。
     */
    register(ROUTE_PREFIX + '/default-effort', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        const modelId = typeof body['model'] === 'string' ? body['model'] : ''
        if (modelId === '') {
          writeResponseJson(response, 400, { error: 'model is required' })
          return
        }
        const effort = typeof body['effort'] === 'string' && body['effort'].trim() !== '' ? body['effort'].trim() : null
        if (effort !== null) {
          const entry = catalogs[platform].entry(modelId)
          const declared = Array.isArray(entry?.reasoningLevels)
            ? entry.reasoningLevels.map((level) => level.effort)
            : []
          // 码道的目录不给档位字段，那边接受任何 low/high（实测），所以只在
          // "目录明确声明了档位"时才校验——否则会把码道可用的档位也挡掉。
          if (declared.length > 0 && !declared.includes(effort)) {
            writeResponseJson(response, 400, {
              error: 'effort ' + effort + ' is not declared by ' + modelId + ' (declared: ' + declared.join(', ') + ')',
            })
            return
          }
        }
        await prefs.mutate((draft) => {
          if (effort === null) delete draft.defaultEfforts[platform][modelId]
          else draft.defaultEfforts[platform][modelId] = effort
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, {
          defaultEfforts: prefsValue.defaultEfforts[platform],
          status: await statusSnapshot(undefined, { creditsMode: 'cache' }),
        })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /**
     * 模型可用性测试：**真的发一次请求**。
     *
     * 与 `/probe` 的区别是那个探的是账号凭证（走积分接口，不烧对话额度），
     * 这个探的是"这个模型此刻能不能用"。两者的失败含义完全不同：账号好用
     * 不代表某个模型没被下线，反过来也一样。
     *
     * ## 为什么要花额度
     *
     * 用 `max_tokens: 1` 的最小请求 + 极短输入，成本约等于 0，但它能证明的
     * 事情很多：模型没被下线、账号对这个模型有权限、网关没在排队、
     * 计费链路通。官方客户端自己也用同样的办法（`/api/maas-test-connection`）。
     *
     * ## 为什么带 system 消息
     *
     * 实测两个平台在**没有 system 消息**的纯 user 请求上行为不同（码道曾因此
     * 报 `InferHub.001001044.400 Message role cannot empty`）。带一条最小 system
     * 与真实对话的形状一致，测出来的结论才对得上真实使用。
     */
    register(ROUTE_PREFIX + '/probe-model', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        const modelId = typeof body['model'] === 'string' ? body['model'] : ''
        if (!PLATFORMS.includes(platform) || modelId === '') {
          writeResponseJson(response, 400, { error: 'platform and model are required' })
          return
        }
        const result = await probeModel(platform, modelId)
        writeResponseJson(response, 200, result)
      } catch (error) {
        writeResponseJson(response, 500, { error: String(error) })
      }
    })

    /**
     * 模型测速：同样的最小请求，但测的是**首字节延迟**与输出速度。
     *
     * 刻意只发一个短请求而不是跑一段长文本：用户问"这个模型快不快"时，他关心
     * 的是"我打出去多久能开始看到字"，那是首字节延迟；而单位时间吐多少 token
     * 决定长回答要等多久。两个数字分开报，因为它们会独立变化（排队严重时首字节
     * 很慢但吐字正常）。
     */
    register(ROUTE_PREFIX + '/speed-test', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        const modelId = typeof body['model'] === 'string' ? body['model'] : ''
        if (!PLATFORMS.includes(platform) || modelId === '') {
          writeResponseJson(response, 400, { error: 'platform and model are required' })
          return
        }
        const result = await measureModelSpeed(platform, modelId)
        writeResponseJson(response, 200, result)
      } catch (error) {
        writeResponseJson(response, 500, { error: String(error) })
      }
    })

    /**
     * 签到（两平台，可批量）。
     *
     * 这是本插件里**唯一会改变上游账号状态**的接口。2.2.0 起：
     *
     *   - 两个平台都有签到（码道是 `/v1/ops/*` 的 USER_LOGIN 活动）；
     *   - 由主理人（后台定时器）与用户手动两条路共用一个执行函数
     *     `checkInAccount`，所以"手动点过"与"自动签到"不会算出两套事实；
     *   - 请求体可选 `{ platform, ids }`：省略 platform = 两个平台都签，
     *     省略 ids = 该平台所有账号。
     */
    register(ROUTE_PREFIX + '/checkin', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8') || '{}')
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (platform !== '' && !PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        const ids = Array.isArray(body['ids']) ? new Set(body['ids'].filter((entry) => typeof entry === 'string')) : undefined
        const platforms = platform === '' ? PLATFORMS : [platform]
        await store.load()
        const accounts = store.snapshot()
        const rows = []
        for (const name of platforms) {
          for (const account of accounts.filter((row) => row.platform === name)) {
            if (ids !== undefined && !ids.has(account.id)) continue
            try {
              rows.push(await checkInAccount(name, account))
            } catch (error) {
              rows.push({ key: name + ':' + account.id, status: 'failed', message: trimMessage(error) })
            }
          }
        }
        // 手动签到的结果也折进"今天谁做完了"，否则自动签到会在同一批账号上重试。
        if (autoCheckinState !== undefined) {
          autoCheckinState = foldAttempt(autoCheckinState, rows, Date.now(), autoCheckinTargets().length)
          await saveAutoCheckinState()
        }
        writeResponseJson(response, 200, {
          ok: rows.every((row) => row.status !== 'failed'),
          rows,
          status: await statusSnapshot(undefined, { creditsMode: 'cache' }),
        })
      } catch (error) {
        writeResponseJson(response, 400, { error: trimMessage(error) })
      }
    })

    /** 自动签到开关（唯一会自动写上游状态的开关，所以单列一条路由）。 */
    register(ROUTE_PREFIX + '/auto-checkin', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8') || '{}')
        if (typeof body['enabled'] !== 'boolean') {
          writeResponseJson(response, 400, { error: 'enabled must be a boolean' })
          return
        }
        await prefs.mutate((draft) => {
          draft.autoCheckin = body['enabled']
        })
        prefsValue = prefs.current()
        if (autoCheckinState === undefined) await loadAutoCheckinState()
        syncAutoCheckin()
        writeResponseJson(response, 200, { enabled: prefsValue.autoCheckin, status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 400, { error: trimMessage(error) })
      }
    })

    /**
     * 活动清单（只读）。`?platform=officeace|codearts`，省略 = 果办。
     *
     * 果办走**云端**（不再要求桌面端在跑）；桌面端在跑时用它的本地快照做兜底。
     * 码道返回 `/v1/ops/delivery` 的福利投递清单——签到就是其中一条
     * （`extra.triggerEvent === 'user.login'`）。
     *
     * 卡片用它说明"签到能拿多少分"，而不是把 50/100 写死在文案里：实测
     * 果办 trial 是 50、advanced 是 100，码道是 100。
     */
    register(ROUTE_PREFIX + '/activities', async (request, response) => {
      const platform = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('platform') ?? 'officeace'
      try {
        await store.load()
        const account = store.snapshot().find((row) => row.platform === platform)
        if (platform === 'officeace') {
          const iam = account === undefined ? undefined : iamOfAccount(account)
          if (iam !== undefined) {
            const raw = await fetchOfficeAceActivities({ account, iam })
            writeResponseJson(response, 200, { activities: parseOfficeAceActivities(raw), source: 'cloud' })
            return
          }
          const session = await readOfficeAceSession()
          if (session === undefined) {
            writeResponseJson(response, 200, { activities: [] })
            return
          }
          const raw = await fetchLocalControl(
            session.value,
            '/api/subscription/activity-detail',
            AbortSignal.timeout(10_000),
          )
          writeResponseJson(response, 200, { activities: parseOfficeAceActivities(raw), source: 'local' })
          return
        }
        if (account === undefined) {
          writeResponseJson(response, 200, { activities: [] })
          return
        }
        const credential =
          account.oauth === undefined
            ? account.codeArts
            : await pools.codearts.ensureFresh({ id: account.id, credential: account.oauth })
        const raw = await fetchCodeArtsWelfare(credential)
        const body = asRecord(raw)
        const items = Array.isArray(asRecord(body['data'])['items']) ? asRecord(body['data'])['items'] : []
        const activities = items.map((row) => {
          const item = asRecord(row)
          const extra = asRecord(item['extra'])
          const status = String(item['status'] ?? '')
          return {
            id: String(item['campaignId'] ?? ''),
            name: String(item['title'] ?? ''),
            points: Number(extra['benefitAmount'] ?? item['benefitAmount'] ?? 0) || 0,
            validityType: String(item['type'] ?? ''),
            status,
            claimable: item['claimable'] === true && status === 'ELIGIBLE',
            claimed: ['CLAIMED', 'CONFIRMED', 'CONSUMED'].includes(status),
          }
        })
        writeResponseJson(response, 200, { activities, source: 'cloud' })
      } catch (error) {
        writeResponseJson(response, 200, { activities: [], error: trimMessage(error) })
      }
    })

    /**
     * 账号池开关。默认关闭 = 单账号模式。
     *
     * 单独一条路由：这是刻意的"显式启用"，因为它会改变选号策略
     * （多个账号之间轮转 + 按健康度剔除候选），而不是一个纯展示选项。
     */
    register(ROUTE_PREFIX + '/pool', async (request, response) => {
      if (request.method === 'GET') {
        await prefs.load()
        writeResponseJson(response, 200, { poolEnabled: prefs.current().poolEnabled })
        return
      }
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        const want = body['enabled'] === true
        await prefs.mutate((draft) => {
          draft.poolEnabled = want
            ? PLATFORMS.filter((entry) => entry === platform || draft.poolEnabled.includes(entry))
            : draft.poolEnabled.filter((entry) => entry !== platform)
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, { poolEnabled: prefsValue.poolEnabled, status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /**
     * 「在 DSH 模型选择器里显示该平台」总开关。
     *
     * 为什么与 `/pool`（账号池）分开：这两件事以前挤在顶栏同一个方框上，用户取消
     * 勾选码道的账号池之后，码道的模型仍然挂在他的模型选择器里——那不是账号池该
     * 管的事，也不是他能理解的结果。现在账号池只管选号策略，这一条只管可见性。
     *
     * 关掉之后 provider **不撤销注册**（卡片是它自己的入口），只是目录交空；账号、
     * 凭证、逐模型勾选、积分读数全部保留，下次打开照着恢复。
     */
    register(ROUTE_PREFIX + '/platform-visibility', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        const visible = body['visible'] !== false
        await prefs.mutate((draft) => {
          const hidden = new Set(draft.hiddenPlatforms ?? [])
          if (visible) hidden.delete(platform)
          else hidden.add(platform)
          // 只留认识平台的 id：prefs 是手可编辑的文件，不该被一个手写的错值带偏。
          draft.hiddenPlatforms = PLATFORMS.filter((entry) => hidden.has(entry))
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, {
          hidden: prefsValue.hiddenPlatforms,
          visible: platformVisible(platform),
          status: await statusSnapshot(undefined, { creditsMode: 'cache' }),
        })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /**
     * 探测一个账号是否真的还能用。
     *
     * 走**积分接口**而不是聊天接口：积分接口同样要过鉴权（码道的 AK/SK 签名、果办的
     * 本机会话），能返回数字就证明凭证是活的，而它不消耗对话额度。用聊天接口做探测
     * 会让一次"点一下试试"变成一次真实的计费请求。
     */
    register(ROUTE_PREFIX + '/probe', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        const id = typeof body['id'] === 'string' ? body['id'] : ''
        if (!PLATFORMS.includes(platform) || id === '') {
          writeResponseJson(response, 400, { error: 'platform and id are required' })
          return
        }
        await store.load()
        const account = store.get(platform + ':' + id)
        if (account === undefined) {
          writeResponseJson(response, 404, { error: 'no such account: ' + platform + ':' + id })
          return
        }
        try {
          const credits = await creditForAccount(platform, account)
          creditsByAccount[platform + ':' + id] = credits
          pools[platform]?.enable(id)
          writeResponseJson(response, 200, { ok: true, credits, status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
        } catch (error) {
          // 探测失败不改账号状态：失败可能只是桌面端没开（果办）或网络抖动。
          // 卡片要显示的是"这次探测说了什么"，而不是替用户决定把号停掉。
          writeResponseJson(response, 200, { ok: false, message: trimMessage(error) })
        }
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /** 账号池的成员清单（卡片里那一列勾选）。空清单 = 全部账号参与轮转。 */
    register(ROUTE_PREFIX + '/pool-members', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        // members: null = 不限制（全部参与）；数组 = 只有这些参与；[] = 一个都不参与。
        const rawMembers = body['members']
        const members =
          rawMembers === null
            ? null
            : Array.isArray(rawMembers)
              ? rawMembers.filter((entry) => typeof entry === 'string')
              : null
        await prefs.mutate((draft) => {
          draft.poolMembers[platform] = members
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, { members: prefsValue.poolMembers[platform], status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    /** 账号手动排序（卡片里的 ↑↓）。池开着时顺序就是回退顺序。 */
    register(ROUTE_PREFIX + '/account-order', async (request, response) => {
      if (request.method !== 'POST') {
        writeResponseJson(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = JSON.parse((await readBodyOf(request)).toString('utf8'))
        const platform = typeof body['platform'] === 'string' ? body['platform'] : ''
        if (!PLATFORMS.includes(platform)) {
          writeResponseJson(response, 400, { error: 'platform must be one of ' + PLATFORMS.join(', ') })
          return
        }
        const order = Array.isArray(body['order']) ? body['order'].filter((entry) => typeof entry === 'string') : []
        await prefs.mutate((draft) => {
          draft.accountOrder[platform] = order
        })
        prefsValue = prefs.current()
        writeResponseJson(response, 200, { order: prefsValue.accountOrder[platform], status: await statusSnapshot(undefined, { creditsMode: 'cache' }) })
      } catch (error) {
        writeResponseJson(response, 400, { error: String(error) })
      }
    })

    ctx.effect(() => () => {
      for (const dispose of routes) {
        try {
          dispose()
        } catch {
          /* ignore */
        }
      }
    })
  })
}

/** 一次 HTTP JSON 响应。名字与文件写入器分开，避免把响应对象当路径传进去。 */
function writeResponseJson(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  response.end(payload)
}

/**
 * 只服务本机。
 *
 * 这些接口会**读积分、动账号、起登录流程**，而 DSH 的 web 服务默认只绑回环——
 * 但"默认"不是保证（用户可以用 `--host` 暴露出去）。所以自己判一次：
 * Host 头必须指向回环地址，带了 Origin 就必须是回环 Origin。
 *
 * 浏览器发起的跨站请求一定带 Origin；不带 Origin 的只可能是本机进程或非浏览器客户端，
 * 而它们本来就能直接读本机的账号文件，挡不挡都无所谓。
 */
function loopbackOnly(request, response) {
  const host = String(request.headers.host ?? '')
  const hostname = host.replace(/:\d+$/u, '').toLowerCase()
  const hostOk = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
  if (!hostOk) {
    writeResponseJson(response, 403, { error: 'host-not-trusted' })
    return false
  }
  const origin = request.headers.origin
  if (typeof origin === 'string' && origin !== '') {
    let originHost = ''
    try {
      originHost = new URL(origin).hostname.toLowerCase()
    } catch {
      originHost = ''
    }
    const originOk = originHost === '127.0.0.1' || originHost === 'localhost' || originHost === '::1'
    if (!originOk) {
      writeResponseJson(response, 403, { error: 'origin-not-trusted' })
      return false
    }
  }
  return true
}

function readBodyOf(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

/** DSH 依赖注入：需要 llm 服务；webServer 是可选增强（卡片用）。 */
export const inject = ['llm']
export const name = 'dsh-connect-huawei'
