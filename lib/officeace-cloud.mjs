/**
 * 果办（OfficeAce）**云端**控制面客户端。
 *
 * ## 为什么要有这个模块
 *
 * 2.1.0 之前，果办的积分/签到/活动/倍率全部走**本机**控制面（`https://127.0.0.1:3004`
 * + `oc_sid` cookie）。那条路的代价是：必须开着果办桌面端。桌面端一关，卡片上
 * 果办的积分就读不到（只能显示上一次的磁盘快照），签到按钮也点不动。
 *
 * 桌面端自己也是调云端拿这些东西的，日志（`~/.office-claw/runtime/data/logs/api/`）
 * 把上游地址原样记了下来。只要拿到同一份 IAM 凭证（`providerState.credential` /
 * `credentialV3` 里的 access / secret / sts_token / project_id，本插件本来就会从
 * Windows 凭据管理器读 providerState），我们就能直连云端，**不需要桌面端在跑**。
 *
 * ## 两个地址面、两套签名（这一节是全部踩坑的浓缩）
 *
 * | 地址面 | 例子 | 算法 |
 * |---|---|---|
 * | AgentArts 资源面 | `agentarts.cn-southwest-2.myhuaweicloud.com/v1/subscription/resources` | `SDK-HMAC-SHA256`（sign.mjs 的 signHuaweiRequest） |
 * | 果办模型网关 | `modelgw-0006.officeace.cn-southwest-2.huaweicloud-agentarts.com/v1/...` | `V11-HMAC-SHA256`（sign.mjs 的 signHuaweiRequestV11） |
 *
 * 用错算法两边的报错都不是"算法不对"，而是
 * `APIG.0624 Unsupported signature algorithm` 或 `APIGW.0301 failed parse aksk format`
 * ——所以这里把映射写死在一处，调用方不需要知道。
 *
 * ## 端点清单（全部实测 2026-12-13）
 *
 *   GET  {gw}/v1/subscription                    -> 套餐 + 额度分组 + bonus_skus（**签到状态的唯一来源**）
 *   GET  {gw}/v1/model-token-rates               -> 全量倍率 + 时段折扣规则
 *   GET  {gw}/v1/subscription/activity-detail    -> 活动清单（签到/分享/邀请/兑换码）
 *   POST {gw}/v1/subscription/bonus/claim        -> 领取当日签到（已在当天领过时会报错，所以先读后写）
 *   GET  agentarts/v1/subscription/resources     -> 订阅资源（含倒计时状态；额度口径以 /v1/subscription 为准）
 *
 * 网关的 host 与 appKey 从账号里的 `officeAce.gateway.base` 推出来；它可能带 `/v2`
 * 后缀（那是 OpenAI 兼容入口），控制面要从 **origin** 拼。
 *
 * @module dsh-connect-huawei/officeace-cloud
 */
import { huaweiBasicAuth, signHuaweiRequest, signHuaweiRequestV11 } from './sign.mjs'

/** 本地日历日 `YYYY-MM-DD`（与 auto-checkin 的分日口径一致）。 */
function localDayKey(nowMs) {
  const date = new Date(nowMs)
  return `${date.getFullYear()}-${`${date.getMonth() + 1}`.padStart(2, '0')}-${`${date.getDate()}`.padStart(2, '0')}`
}

/** AgentArts 资源面（订阅资源 / SKU）。 */
export const OFFICEACE_CLOUD_HOST = 'https://agentarts.cn-southwest-2.myhuaweicloud.com'

/** 签名 scope 里的 region；与网关主机名里的 `cn-southwest-2` 同源。 */
export const OFFICEACE_REGION = 'cn-southwest-2'

/** 请求超时：控制面都很小，10s 足够，且不能让卡片轮询被它拖住。 */
const CLOUD_TIMEOUT_MS = 10_000

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function nonNegativeNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return undefined
}

/**
 * 从账号里取 IAM 凭证（AK/SK/STS/projectId）。
 *
 * 三个来源按可信度排：导入时从 providerState 抄下来的 `iam`、插件自己刷新过的
 * `iam`（同一字段覆盖），最后是 `oauth`（本插件登录态）。都没有就返回 undefined，
 * 调用方应当回退到本机控制面并提示"请打开果办"。
 */
export function iamOfAccount(account) {
  const officeAce = asRecord(account?.officeAce)
  const iam = asRecord(officeAce['iam'])
  const accessKeyId = firstString(iam['accessKeyId'])
  const secretAccessKey = firstString(iam['secretAccessKey'])
  const securityToken = firstString(iam['securityToken'])
  if (accessKeyId === '' || secretAccessKey === '' || securityToken === '') return undefined
  return {
    accessKeyId,
    secretAccessKey,
    securityToken,
    projectId: firstString(iam['projectId']) || undefined,
    expiresAt: firstString(iam['expiresAt']) || undefined,
  }
}

/** 网关 origin（去掉 OpenAI 兼容入口的 `/v2`）。 */
export function gatewayOriginOf(account) {
  const base = firstString(asRecord(asRecord(account?.officeAce)['gateway'])['base'])
  if (base === '') return undefined
  try {
    return new URL(base.startsWith('http') ? base : 'https://' + base).origin
  } catch {
    return undefined
  }
}

/** 网关的 appKey/appSecret（模型清单 `/v2/models` 用 Basic 认证）。 */
export function gatewayAppOf(account) {
  const gateway = asRecord(asRecord(account?.officeAce)['gateway'])
  const appKey = firstString(gateway['appKey'])
  const appSecret = firstString(gateway['appSecret'])
  return appKey === '' || appSecret === '' ? undefined : { appKey, appSecret }
}

function v11Headers({ method, url, body = '', iam, extra }) {
  return {
    Accept: 'application/json',
    ...signHuaweiRequestV11({ method, url, body, credentials: iam, regionId: OFFICEACE_REGION }),
    ...(extra ?? {}),
  }
}

async function readJson(response) {
  const text = await response.text()
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function requestJson(label, url, init) {
  let response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS) })
  } catch (cause) {
    throw new Error(`${label}请求失败：${cause instanceof Error ? cause.message : String(cause)}`)
  }
  const body = await readJson(response)
  if (!response.ok) {
    const code = firstString(asRecord(body)['error_code'])
    const message = firstString(asRecord(body)['error_msg'])
    throw new Error(`${label}失败：HTTP ${response.status}${code === '' ? '' : ' ' + code}${message === '' ? '' : ' ' + message}`)
  }
  return body
}

/**
 * 读一次订阅快照：套餐、额度分组、bonus_skus（签到状态）、模型网关凭证。
 *
 * 这是果办控制面里**信息量最大的一条**：额度与签到状态一次拿全，所以卡片刷新与
 * 自动签到都用它，不额外多发请求。
 */
export async function fetchOfficeAceSubscription({ account, iam, signal } = {}) {
  const credential = iam ?? iamOfAccount(account)
  const origin = gatewayOriginOf(account)
  if (credential === undefined) throw new Error('账号里没有果办 IAM 凭证')
  if (origin === undefined) throw new Error('账号里没有果办模型网关地址')
  return requestJson('果办订阅', origin + '/v1/subscription', {
    method: 'GET',
    headers: v11Headers({ method: 'GET', url: origin + '/v1/subscription', iam: credential, extra: { 'x-subscription-type': 'v2' } }),
    ...(signal === undefined ? {} : { signal }),
  })
}

/**
 * 读订阅资源清单（`agentarts` 那一面，SDK-HMAC 签名）。
 *
 * 它给的额度是"资源属性"（`attrs[].attr_code`），不是积分口径；真正能用的积分
 * 在 `/v1/subscription` 里。这里主要用来拿**账号级稳定身份**：
 * `subscriber_user_id` 与 providerState 的 `user_id` 是同一个值。
 */
export async function fetchOfficeAceSubscriptionResources({ iam } = {}) {
  if (iam === undefined) return undefined
  const url =
    OFFICEACE_CLOUD_HOST + '/v1/subscription/resources?type=OfficeAce&is_count_down_info=true&is_subscribed=true'
  return requestJson('果办订阅资源', url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...signHuaweiRequest({ method: 'GET', url, headers: { Accept: 'application/json' }, credentials: iam }),
    },
  })
}

/** 读全量倍率（含时段折扣规则）。 */
export async function fetchOfficeAceRates({ account, iam } = {}) {
  const credential = iam ?? iamOfAccount(account)
  const origin = gatewayOriginOf(account)
  if (credential === undefined || origin === undefined) return undefined
  const url = origin + '/v1/model-token-rates'
  return requestJson('果办倍率', url, {
    method: 'GET',
    headers: v11Headers({ method: 'GET', url, iam: credential }),
  })
}

/** 读活动清单（签到 / 分享 / 邀请 / 兑换码）。 */
export async function fetchOfficeAceActivities({ account, iam } = {}) {
  const credential = iam ?? iamOfAccount(account)
  const origin = gatewayOriginOf(account)
  if (credential === undefined || origin === undefined) return undefined
  const url = origin + '/v1/subscription/activity-detail'
  return requestJson('果办活动', url, {
    method: 'GET',
    headers: v11Headers({ method: 'GET', url, iam: credential }),
  })
}

/**
 * 领取当日签到。
 *
 * 上游对"今天已经领过"的反应是 `HTTP 500 OfficeAce.11020001 内部服务器错误`
 * ——一个完全看不出语义的错误。所以调用方必须**先读 `bonus_skus` 判断**，
 * 领过就不要发这个请求；本函数只负责"确实需要领"的那一次。
 */
export async function claimOfficeAceBonus({ account, iam } = {}) {
  const credential = iam ?? iamOfAccount(account)
  const origin = gatewayOriginOf(account)
  if (credential === undefined) throw new Error('账号里没有果办 IAM 凭证')
  if (origin === undefined) throw new Error('账号里没有果办模型网关地址')
  const url = origin + '/v1/subscription/bonus/claim'
  return requestJson('果办签到', url, {
    method: 'POST',
    headers: v11Headers({ method: 'POST', url, iam: credential }),
  })
}

/** 网关模型清单（OpenAI 兼容 `/v2/models`，Basic 认证，不是 IAM 签名）。 */
export async function fetchOfficeAceGatewayModels({ account } = {}) {
  const app = gatewayAppOf(account)
  const origin = gatewayOriginOf(account)
  if (app === undefined || origin === undefined) return undefined
  const url = origin + '/v2/models'
  return requestJson('果办模型清单', url, {
    method: 'GET',
    headers: { Accept: 'application/json', Authorization: huaweiBasicAuth(app.appKey, app.appSecret) },
  })
}

/**
 * 解析 `/v1/subscription`。
 *
 * 额度口径：主套餐的 `skus[].quotas[]` 里 `sku_attr_code === 'officeace_points'`，
 * `sku_value` 是总额、`current_value` 是已用；其余 attr（如 `online_search_count`）
 * 单独列出但不算积分。
 *
 * 签到状态：`bonus_skus[]` 里 activity_id 含 `checkin` 的那条，`current_value >= points`
 * 即当天已领。**这条记录按天出现**——当天领过才会出现（或出现且已满额），所以
 * "记录不存在" 就是 "今天还没领"。
 */
export function parseOfficeAceCloudSubscription(raw) {
  const body = asRecord(raw)
  if (Object.keys(body).length === 0) return undefined

  const skus = asArray(body['skus'])
  if (skus.length === 0) return undefined
  const main = skus.map((row) => asRecord(row)).find((row) => firstString(row['subscribe_status'], row['status']) !== '') ?? asRecord(skus[0])

  const groups = []
  let pointsTotal
  let pointsUsed
  for (const quotaRow of asArray(main['quotas'])) {
    const quota = asRecord(quotaRow)
    const code = firstString(quota['sku_attr_code'])
    const total = nonNegativeNumber(quota['sku_value'])
    const used = nonNegativeNumber(quota['current_value'])
    if (code === '') continue
    if (code === 'officeace_points') {
      pointsTotal = total ?? pointsTotal
      pointsUsed = used ?? pointsUsed
    }
    groups.push({
      key: code,
      name: code,
      kind: 'quota',
      total: total ?? 0,
      used: used ?? 0,
      remaining: Math.max(0, (total ?? 0) - (used ?? 0)),
      expiresAt: firstString(quota['expired_time']) || undefined,
    })
  }

  const bonusSkus = asArray(body['bonus_skus']).map((row) => {
    const entry = asRecord(row)
    return {
      activityId: firstString(entry['activity_id']),
      activityName: firstString(entry['activity_name']),
      points: nonNegativeNumber(entry['points']) ?? 0,
      currentValue: nonNegativeNumber(entry['current_value']) ?? 0,
      effectiveTime: firstString(entry['effective_time']) || undefined,
      expiredTime: firstString(entry['expired_time']) || undefined,
    }
  })

  /**
   * 积分必须**把 bonus 也算进去**。
   *
   * `skus[].quotas` 只是**套餐**给的额度（体验版 500），而账号真正的余额里还包含
   * 赠送积分（新用户福利 4000、每日签到 50…），它们放在 `bonus_skus` 里。
   * 只算套餐会得到 500/500，而官方客户端显示 2902.18——这正是用户报的那个错。
   *
   * ## bonus 的 current_value 是"**已用**"，不是"已领"
   *
   * 实测（2026-12-13）：新用户福利 points=4000、current_value=1597.82，
   * 而套餐 500/已用 0。官方客户端显示剩余 2902.18，恰好 =
   * (4000 − 1597.82) + (500 − 0)。所以 bonus 的 current_value 与套餐 quota 的
   * `current_value` 语义一致，都是已消耗量。
   *
   * 于是：
   *   total = Σ quota.sku_value + Σ bonus.points
   *   used  = Σ quota.current_value + Σ bonus.current_value
   */
  const bonusTotal = bonusSkus.reduce((sum, entry) => sum + (entry.points ?? 0), 0)
  const bonusUsed = bonusSkus.reduce((sum, entry) => sum + (entry.currentValue ?? 0), 0)

  const total = (pointsTotal ?? 0) + bonusTotal
  const used = (pointsUsed ?? 0) + bonusUsed
  return {
    planName: firstString(main['sku_name']) || undefined,
    planStatus: firstString(main['subscribe_status'], main['status']) || undefined,
    expiresAt: firstString(main['expired_time']) || undefined,
    total,
    used,
    remain: Math.max(0, total - used),
    // 分组里补一条"赠送积分"，卡片与诊断面板都能看出余额的构成。
    groups: [
      ...groups,
      ...(bonusTotal === 0
        ? []
        : [{ key: 'bonus', name: '赠送积分', kind: 'bonus', total: bonusTotal, used: bonusUsed, remaining: Math.max(0, bonusTotal - bonusUsed) }]),
    ],
    bonusSkus,
    fetchedAt: Date.now(),
  }
}

/**
 * 从云端订阅快照里读签到状态。
 *
 * 与 `parseOfficeAceCheckIn`（本机版）返回**同一种形状**，卡片不需要知道这次
 * 数据是云端来的还是本机来的。
 *
 * `claimed` 的判定：当天那条 bonus 的 `current_value` 已经等于 `points`。
 * `activity-detail` 说明"每个 SKU 能拿多少"（trial=50 / advanced=100），而
 * `bonus_skus` 里的 `points` 就是**这个账号**实际能拿到的数，所以文案里用它。
 */
export function checkInFromCloudSubscription(subscription, now = new Date()) {
  if (subscription === undefined) return undefined
  for (const entry of subscription.bonusSkus ?? []) {
    if (!entry.activityId.includes('checkin')) continue
    const points = entry.points ?? 0
    const current = entry.currentValue ?? 0
    /**
     * 判定"今天签过没有"：只要这条当日 bonus 记录**已经生成**就算签过。
     *
     * `current_value` 是"已消耗"，签到后立刻用掉才会等于 points；如果领了但还没用
     * 就是 0——按 `current >= points` 判断会误判成"没签"，然后去重复领取，
     * 上游回一个 `OfficeAce.11020001 内部服务器错误`（完全看不出语义）。
     *
     * 更可靠的信号是 `effective_time`：当日签到记录是在**领取那一刻**才生成的。
     * 所以"存在一条 effective_time 落在今天（本地日）的签到 bonus" = 今天领过了。
     */
    const effectiveMs = entry.effectiveTime === undefined ? Number.NaN : Date.parse(entry.effectiveTime)
    const effectiveToday = Number.isFinite(effectiveMs) && localDayKey(effectiveMs) === localDayKey(now.getTime())
    const claimed = (points > 0 && current >= points) || effectiveToday
    return {
      activityId: entry.activityId,
      activityName: entry.activityName || '每日签到',
      points,
      claimed,
      used: current,
      expiresAt: entry.expiredTime,
      checkedAt: now.toISOString(),
      source: 'cloud',
    }
  }
  // 记录不存在 = 今天还没领。但只有拿到 subscription 才敢这么说。
  return undefined
}

/**
 * 把云端 `model-token-rates` 收成 RateBook 的条目形状。
 *
 * 上游形状（实测）：
 *
 *   { models: [ { model_name, cost_coefficient, credit_cost_rules: [
 *       { condition_type: 'time', start_time: '08:00:00', end_time: '21:00:00',
 *         time_zone: 'Asia/Shanghai', credit_cost_coefficient: 0.18 }, … ] } ] }
 *
 * `cost_coefficient` 是**基准**系数（与旧接口 `/api/subscription/model-token-rates`
 * 的扁平 `costCoefficient` 同值），`credit_cost_rules` 是时段折扣规则。两者一起
 * 交给 rates.mjs 存"规则"而不是"此刻的值"。
 */
export function parseOfficeAceCloudRates(raw) {
  const body = asRecord(raw)
  const rows = asArray(body['models'])
  const out = []
  for (const row of rows) {
    const entry = asRecord(row)
    const id = firstString(entry['model_name'])
    const coefficient = nonNegativeNumber(entry['cost_coefficient'])
    if (id === '' || coefficient === undefined) continue
    const rules = []
    for (const ruleRow of asArray(entry['credit_cost_rules'])) {
      const rule = asRecord(ruleRow)
      if (firstString(rule['condition_type']) !== 'time') continue
      const start = firstString(rule['start_time'])
      const end = firstString(rule['end_time'])
      const value = nonNegativeNumber(rule['credit_cost_coefficient'])
      if (start === '' || end === '' || value === undefined) continue
      rules.push({
        name: firstString(rule['condition_name']) || undefined,
        start,
        end,
        timeZone: firstString(rule['time_zone']) || undefined,
        coefficient: value,
      })
    }
    out.push({ id, coefficient, ...(rules.length === 0 ? {} : { rules }) })
  }
  return out
}
