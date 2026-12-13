/**
 * 果办**云端**解析器 + 码道福利解析器。
 *
 * 这两组解析器直接决定"卡片上的额度/签到状态/倍率是不是真的"。上游形状全部
 * 取自 2026-12-13 的实测响应（下面 fixture 就是实测截下来的形状，字段名一个没改），
 * 所以这个测试的价值是：上游改字段时这里会先红，而不是等到用户发现卡片空了。
 */
import {
  checkInFromCloudSubscription,
  parseOfficeAceCloudRates,
  parseOfficeAceCloudSubscription,
} from '../lib/officeace-cloud.mjs'
import { parseCodeArtsWelfare } from '../lib/codearts.mjs'

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

// ---- 果办 /v1/subscription（实测形状裁剪）----
const subscriptionFixture = {
  domain_id: '511bf19bac0c416fb46a5cdc4a9a88f6',
  subscribe_status: 'SUBSCRIBED',
  skus: [
    {
      sku_code: 'officeace.personal.package.trial',
      sku_name: '个人体验版',
      subscribe_status: 'SUBSCRIBED',
      expired_time: '2027-01-05T15:59:59.000Z',
      quotas: [
        {
          sku_attr_code: 'officeace_points',
          sku_value: '500',
          current_value: '0',
          expired_time: '2027-01-05T15:59:59.000Z',
        },
        { sku_attr_code: 'online_search_count', sku_value: '200', current_value: '20' },
      ],
    },
  ],
  bonus_skus: [
    {
      activity_id: 'bonus-new-user-2026',
      activity_name: '新用户专属福利',
      points: '4000',
      current_value: '1597.821419293308',
      effective_time: '2026-11-05T06:52:01.976Z',
      expired_time: '2027-02-03T06:52:01.976Z',
    },
    {
      activity_id: 'bonus-daily-checkin-2026',
      activity_name: '每日签到有礼',
      points: '50',
      current_value: '50',
      effective_time: '2026-12-13T03:35:09.046Z',
      expired_time: '2026-12-13T15:59:59.000Z',
    },
  ],
  model_infos: [{ model_api_url_base: 'modelgw-0006.officeace.cn-southwest-2.huaweicloud-agentarts.com' }],
}

const subscription = parseOfficeAceCloudSubscription(subscriptionFixture)
/**
 * 官方客户端显示 2902.18：套餐 500 + 赠送 4050 − 已用 1647.82。
 * 这正是用户报的"我有 2900 积分，插件显示 500"——只算套餐就是 500。
 */
check(
  '积分合计把赠送积分算进去（500 + 4050）',
  subscription?.total === 4550,
  `total=${subscription?.total}`,
)
check('已用 = 套餐已用 + 赠送已消耗', Math.abs((subscription?.used ?? 0) - 1647.82) < 0.01, `used=${subscription?.used}`)
check('剩余 = 2902.18（与官方客户端一致）', Math.abs((subscription?.remain ?? 0) - 2902.18) < 0.01, `remain=${subscription?.remain}`)
check('额度分组额外列出赠送积分', subscription?.groups?.length === 3)
const bonusGroup = (subscription?.groups ?? []).find((group) => group.key === 'bonus')
check(
  '赠送积分分组口径正确',
  bonusGroup?.total === 4050 && Math.abs((bonusGroup?.remaining ?? 0) - 2402.18) < 0.01,
  JSON.stringify(bonusGroup),
)
check('搜索次数分组不算进积分', subscription?.total !== 200)
check('套餐名与状态', subscription?.planName === '个人体验版' && subscription?.planStatus === 'SUBSCRIBED')

const claimed = checkInFromCloudSubscription(subscription)
check('签到状态：当日 bonus 记录存在 => 已领', claimed?.claimed === true)
check('签到分值取这个账号实际能拿的数（trial=50，不是活动页的 100）', claimed?.points === 50)
check('签到状态带来源，便于卡片说清是云端还是本机', claimed?.source === 'cloud')

const noBonus = parseOfficeAceCloudSubscription({ ...subscriptionFixture, bonus_skus: [] })
check('没有 bonus 记录 => 签到状态未知（不猜成可领）', checkInFromCloudSubscription(noBonus) === undefined)

const halfClaimed = parseOfficeAceCloudSubscription({
  ...subscriptionFixture,
  bonus_skus: [{ activity_id: 'bonus-daily-checkin-2026', points: '50', current_value: '0' }],
})
/**
 * current_value 是"已消耗"：领了但还没用掉时它是 0。这时**不能**判成"没领"，
 * 否则会重复领取，上游回 `OfficeAce.11020001 内部服务器错误`。
 */
const claimedButUnused = parseOfficeAceCloudSubscription({
  ...subscriptionFixture,
  bonus_skus: [
    {
      activity_id: 'bonus-daily-checkin-2026',
      points: '50',
      current_value: '0',
      effective_time: new Date().toISOString(),
    },
  ],
})
check(
  '领了但没消耗（current_value=0，今天生成）仍判为已领',
  checkInFromCloudSubscription(claimedButUnused)?.claimed === true,
)
check(
  '没有当日记录 => 未领',
  checkInFromCloudSubscription(
    parseOfficeAceCloudSubscription({
      ...subscriptionFixture,
      bonus_skus: [
        {
          activity_id: 'bonus-daily-checkin-2026',
          points: '50',
          current_value: '0',
          effective_time: '2026-01-01T00:00:00.000Z',
        },
      ],
    }),
  )?.claimed === false,
)

check('空响应不产出假数据', parseOfficeAceCloudSubscription({}) === undefined)

// ---- 果办 /v1/model-token-rates ----
const ratesFixture = {
  models: [
    {
      model_name: 'deepseek-v4.1-flash',
      cost_coefficient: 0.18,
      credit_cost_rules: [
        {
          condition_type: 'time',
          condition_name: '日间时段',
          start_time: '08:00:00',
          end_time: '21:00:00',
          time_zone: 'Asia/Shanghai',
          credit_cost_coefficient: 0.18,
        },
        {
          condition_type: 'time',
          condition_name: '夜间时段',
          start_time: '21:00:00',
          end_time: '08:00:00',
          time_zone: 'Asia/Shanghai',
          credit_cost_coefficient: 0.12,
        },
        { condition_type: 'region', credit_cost_coefficient: 9.9 },
      ],
    },
    { model_name: 'kimi-k3.1-pro-highspeed', cost_coefficient: 3.25 },
    { model_name: '', cost_coefficient: 1 },
    { model_name: 'broken', cost_coefficient: 'x' },
  ],
}
const rates = parseOfficeAceCloudRates(ratesFixture)
check('只保留有 id 且系数可解析的模型', rates.length === 2)
check('基准系数是数字', rates[0].coefficient === 0.18)
check('只收 time 类规则（region 类丢掉）', rates[0].rules?.length === 2)
check('时段规则带时区与系数', rates[0].rules?.[1]?.coefficient === 0.12 && rates[0].rules?.[1]?.timeZone === 'Asia/Shanghai')
check('没有规则的模型不带 rules 字段', rates[1].rules === undefined)

// ---- 码道 /v1/ops/delivery ----
const deliveryFixture = {
  code: 0,
  message: 'ok',
  data: {
    channel: 'IDE',
    items: [
      { campaignId: 4, title: '新用户注册送 4000 积分', type: 'USER_REGISTER', status: 'CLAIMED', claimable: false },
      {
        campaignId: 34,
        title: '每日签到领100积分',
        type: 'USER_LOGIN',
        benefitAmount: 100,
        pendingTotalAmount: 100,
        claimable: true,
        status: 'ELIGIBLE',
        extra: { triggerEvent: 'user.login', startTime: '2026-10-26T16:00:00Z', endTime: '2026-12-31T15:59:59Z' },
      },
    ],
  },
}
const welfare = parseCodeArtsWelfare(deliveryFixture)
check('用 triggerEvent 认签到（不写死 campaignId）', welfare?.campaignId === 34)
check('可领：ELIGIBLE + claimable', welfare?.claimable === true && welfare?.claimed === false)
check('分值取 pendingTotalAmount', welfare?.points === 100)

const welfareClaimed = parseCodeArtsWelfare({
  data: {
    items: [
      { campaignId: 34, title: '每日签到领100积分', type: 'USER_LOGIN', benefitAmount: 100, claimable: false, status: 'CONFIRMED', extra: { triggerEvent: 'user.login' } },
    ],
  },
})
check('CONFIRMED 视为已领', welfareClaimed?.claimed === true && welfareClaimed?.claimable === false)

const welfareNone = parseCodeArtsWelfare({ data: { items: [{ campaignId: 4, type: 'USER_REGISTER', status: 'CLAIMED' }] } })
check('没有 USER_LOGIN 活动时返回 undefined', welfareNone === undefined)

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
