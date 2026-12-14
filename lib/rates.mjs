/**
 * 模型倍率：运行时快照，不是静态表。
 *
 * ## 为什么从静态表改成快照
 *
 * 1.4.0 及以前这里是一张人手抄写的空表，理由是"两个平台都不提供倍率"。那个结论
 * 对码道成立，对果办**不成立**——实测（2026-12-06）果办有两条各自独立的倍率来源：
 *
 *   1. **本机控制面** `GET /api/maas-models`（需要桌面端在跑）：
 *      `creditCostCoefficient` + `creditCostRules`（按时段的折扣规则）+
 *      `displayName` + `contextLength` + `reasoningLevels`。这是官方客户端自己在用的
 *      那份数据，字段最全。
 *   2. **云端** `GET /api/subscription/model-token-rates`（不依赖桌面端）：
 *      `{ modelName, costCoefficient }` 的扁平列表。少了显示名和时段规则，但多出
 *      几个控制面没列的模型（实测 `kimi-k3.1-pro-highspeed` 3.25、
 *      `openpangu-2.1-pro` 0.07 只在这条里有）。
 *
 * 两条都给同一个模型时**必须相等**——不等就说明有一边是旧的或者是别的口径，此时
 * 保留本机控制面那份（它是官方客户端正在用的）并把分歧记进 `conflicts`，界面上
 * 显示成「倍率来源不一致」，而不是悄悄选一个看起来合理的数字。
 *
 * ## 时段规则
 *
 * 果办的 `creditCostRules` 带 `conditionType: "time"`，例如 `deepseek-v4.1-flash`
 * 日间（08:00–21:00 Asia/Shanghai）0.18、夜间 0.12。倍率是**时刻的函数**，
 * 所以这里存规则、按当前时刻求值，而不是在抓取时把当时的值固化下来——固化会让
 * 界面在第二天早上仍然写着「夜间折扣」。
 *
 * ## 码道为什么仍然没有倍率
 *
 * `GET /v1/model/builtin` 只给 model_id / model_name / model_desc / supports_images /
 * enable，没有任何价格字段；华为也没有为码道开放等价于 token-rates 的云端接口
 * （`api.modelarts-maas.com` 上试过多个路径都是 APIG.0101 未发布）。
 * 所以 `codearts` 的表永远是空的，界面上就不显示倍率——**不猜、不填 1.00、不拿果办
 * 的倍率顶替**：两个平台是两套计费，混用会让用户按错的数字做成本判断。
 *
 * @module dsh-connect-huawei/rates
 */

export const RATE_PLATFORMS = ['codearts', 'officeace', 'deveco']

/** 时段规则一律按北京时间求值（果办规则里的 timeZone 也是它）。 */
const RATE_TIME_ZONE = 'Asia/Shanghai'

/**
 * 当前时刻在指定时区里的「分钟数」。
 *
 * 用 Intl 拿时区偏移而不是手算：中国不实行夏令时，但把时区写死成 UTC+8 会在别的
 * 平台上留下一个"看起来能跑、换个时区就错一小时"的坑。这里统一走 Intl。
 */
function minutesOfDayIn(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = formatter.formatToParts(date)
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0')
  // en-GB 在午夜可能给 "24"，归一成 0。
  return (hour % 24) * 60 + minute
}

/** "08:00:00" / "08:00" -> 480。拿不到就返回 undefined。 */
function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})/u.exec(String(text ?? '').trim())
  if (match === null) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return undefined
  if (hour > 24 || minute > 59) return undefined
  return (hour % 24) * 60 + minute
}

/** 一条时段规则是否覆盖「现在」。跨零点的窗口（21:00–08:00）要单独处理。 */
function ruleCoversNow(rule, minutes) {
  const start = parseClock(rule.startTime)
  const end = parseClock(rule.endTime)
  if (start === undefined || end === undefined) return false
  if (start === end) return true
  if (start < end) return minutes >= start && minutes < end
  // 跨零点：21:00–08:00 覆盖 [21:00, 24:00) ∪ [00:00, 08:00)
  return minutes >= start || minutes < end
}

function asNumber(value) {
  // 上游把 `creditCostCoefficient` 给成**字符串**（"0.79"），数字也见过，两种都收。
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * 倍率显示用的规范字符串。
 *
 * 固定两位小数，与 workbuddy 的 `workBuddyDisplayName`（`toFixed(2)`）和官方客户端
 * 的选择器完全一致：`0.70` 而不是 `0.7`、`0.08` 而不是 `0.08`（后者本来就对）。
 * 一位小数的写法会让同屏的两个数字看起来不是同一套刻度。
 *
 * 代价是极小值会被压平（`0.005` → `0.01`），但上游的系数没有细到这个量级——
 * 实测最小是 0.07，两位足够。
 */
export function formatRate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return value.toFixed(2)
}

/**
 * 一条模型倍率记录。
 *
 * `base` 是默认规则（conditionType: always 或没有规则时）的系数；`rules` 是全部规则。
 * 两者都由调用方从上游原样喂进来，本模块不解释它的语义之外的东西。
 */
function normalizeEntry(raw) {
  const id = typeof raw?.id === 'string' ? raw.id : ''
  if (id === '') return undefined
  const base = asNumber(raw.base)
  const rules = []
  for (const row of Array.isArray(raw.rules) ? raw.rules : []) {
    const coefficient = asNumber(row?.creditCostCoefficient ?? row?.coefficient)
    if (coefficient === undefined) continue
    rules.push({
      conditionType: typeof row?.conditionType === 'string' ? row.conditionType : 'always',
      coefficient,
      name: typeof row?.conditionName === 'string' ? row.conditionName : '',
      startTime: typeof row?.startTime === 'string' ? row.startTime : undefined,
      endTime: typeof row?.endTime === 'string' ? row.endTime : undefined,
      timeZone: typeof row?.timeZone === 'string' ? row.timeZone : RATE_TIME_ZONE,
    })
  }
  const sources = {}
  if (asNumber(raw.control) !== undefined) sources.control = asNumber(raw.control)
  if (asNumber(raw.cloud) !== undefined) sources.cloud = asNumber(raw.cloud)
  if (base === undefined && sources.control === undefined && sources.cloud === undefined) return undefined
  return {
    id,
    base: base ?? sources.control ?? sources.cloud,
    rules,
    sources,
    // 两条来源都有且相等 = 交叉验证通过；只有一条 = 未交叉验证（不是错，是没法验）。
    confirmed:
      sources.control !== undefined && sources.cloud !== undefined
        ? Math.abs(sources.control - sources.cloud) < 1e-9
        : undefined,
  }
}

/**
 * 一个平台的倍率快照。
 *
 * 只被 host 半边持有；卡片通过 `/status` 读到的是**已按当前时刻求值**的
 * `{ rate, promo }`，不需要在浏览器里再实现一遍时段判断（两边各写一份必然漂移）。
 */
export class RateBook {
  constructor(platform) {
    this.platform = platform
    this.byModel = new Map()
    this.updatedAt = 0
    this.source = 'none'
    this.conflicts = []
    this.error = ''
  }

  /**
   * 用一次抓取的结果整体替换。
   *
   * 空数组**不替换**：抓取失败时上游给空列表，若此时清空，界面上的倍率会集体消失，
   * 而用户看到的应该是"上次读到的值"。这一点与模型目录的 replace 语义一致。
   */
  replace(entries, source) {
    const normalized = []
    for (const entry of Array.isArray(entries) ? entries : []) {
      const value = normalizeEntry(entry)
      if (value !== undefined) normalized.push(value)
    }
    if (normalized.length === 0) return false
    const conflicts = normalized
      .filter((entry) => entry.confirmed === false)
      .map((entry) => ({
        id: entry.id,
        control: entry.sources.control,
        cloud: entry.sources.cloud,
      }))
    this.byModel = new Map(normalized.map((entry) => [entry.id, entry]))
    this.updatedAt = Date.now()
    this.source = source
    this.conflicts = conflicts
    this.error = ''
    return true
  }

  /**
   * 当前时刻的倍率与促销状态。
   *
   * 返回 `undefined` 表示"不知道"——调用方据此保持原名、不显示任何后缀。
   */
  resolve(modelId, now = new Date()) {
    const entry = this.byModel.get(modelId)
    if (entry === undefined) return undefined
    const minutes = minutesOfDayIn(now, RATE_TIME_ZONE)
    let effective = entry.base
    let matchedRule
    for (const rule of entry.rules) {
      if (rule.conditionType !== 'time') continue
      if (!ruleCoversNow(rule, minutes)) continue
      effective = rule.coefficient
      matchedRule = rule
      break
    }
    const rate = formatRate(effective)
    if (rate === undefined) return undefined
    /**
     * 促销徽章只在"当前正在生效的规则确实比基准更便宜"时给。
     *
     * 反过来（当前比基准贵）不画任何东西：那不是促销，是分时定价，用徽章标出来
     * 只会让人以为"现在有活动"。
     */
    let promo
    if (matchedRule !== undefined && effective < entry.base) {
      promo = matchedRule.name !== '' ? matchedRule.name : '折扣中'
    }
    if (effective === 0) promo = '限时免费'
    return {
      rate,
      base: formatRate(entry.base),
      promo,
      ruleName: matchedRule?.name,
      confirmed: entry.confirmed,
      conflict:
        entry.confirmed === false
          ? { control: formatRate(entry.sources.control), cloud: formatRate(entry.sources.cloud) }
          : undefined,
    }
  }

  /** 已收录多少条（诊断面板显示"倍率已知 N 个"）。 */
  count() {
    return this.byModel.size
  }

  /**
   * 原始条目快照，用于落盘。
   *
   * 与 `snapshot()` 的区别是**不求值**：时段规则要原样存下来，否则冷启动时
   * 恢复出来的只会是"写入那一刻的系数"，第二天晚上打开还显示日间价。
   */
  rawSnapshot() {
    return {
      version: 1,
      entries: [...this.byModel.values()].map((entry) => ({
        id: entry.id,
        base: entry.base,
        rules: entry.rules,
        sources: entry.sources,
      })),
      updatedAt: this.updatedAt,
      source: this.source,
    }
  }

  /** 从落盘快照恢复；形状不对就当作没有，不要抛。 */
  restore(raw) {
    const entries = Array.isArray(raw?.entries) ? raw.entries : []
    if (entries.length === 0) return false
    const ok = this.replace(
      entries.map((entry) => ({
        id: entry?.id,
        base: entry?.base,
        rules: entry?.rules,
        control: entry?.sources?.control,
        cloud: entry?.sources?.cloud,
      })),
      typeof raw?.source === 'string' ? raw.source : 'cache',
    )
    return ok
  }

  snapshot(now = new Date()) {
    const models = {}
    for (const id of this.byModel.keys()) {
      const resolved = this.resolve(id, now)
      if (resolved !== undefined) models[id] = resolved
    }
    return {
      models,
      updatedAt: this.updatedAt,
      source: this.source,
      conflicts: this.conflicts,
      ...(this.error === '' ? {} : { error: this.error }),
    }
  }
}

/**
 * 带倍率的显示名。
 *
 * 与 workbuddy 的 `workBuddyDisplayName` 同形：`GLM-5.3 · x0.79`。
 * 没有倍率时原样返回模型名——**不加任何后缀**。
 */
export function displayNameWithRate(platform, modelId, name, rates) {
  const base = typeof name === 'string' && name.trim() !== '' ? name : modelId
  const book = rates?.[platform]
  const resolved = book?.resolve(modelId)
  return resolved === undefined ? base : base + ' · x' + resolved.rate
}

/** 一个平台当前已知的倍率条数（供诊断面板）。 */
export function rateCount(platform, rates) {
  return rates?.[platform]?.count() ?? 0
}
