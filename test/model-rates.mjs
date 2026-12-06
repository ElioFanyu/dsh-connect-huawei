/**
 * 验证「模型名 + 倍率」这条链路：合并三个来源、交叉验证、按时刻求值。
 *
 * 测的是**真正发布的那几个模块**（officeace.mjs / rates.mjs），不是另抄一份逻辑：
 * 抄一份的话，改了源码测试照样绿。
 *
 * 数据是 2026-12-06 从本机果办控制面抓下来的真实响应，裁到有代表性的几条。
 * 为什么用真实形状而不是自己编：这一轮的三个 bug（预置档位不是模型、网关清单
 * 不是可用表、倍率是字符串）全都是"形状与想当然不同"造成的，编出来的样本
 * 会把它们一起编掉。
 */
import assert from 'node:assert/strict'
import { mergeOfficeAceCatalog, parseOfficeAceMaasModels, parseOfficeAceTokenRates, parseOfficeAceCheckIn } from '../lib/officeace.mjs'
import { RateBook, displayNameWithRate, formatRate } from '../lib/rates.mjs'

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log('ok  ' + name)
  } catch (error) {
    failures += 1
    console.log('FAIL ' + name)
    console.log('     ' + String(error.message).split('\n').slice(0, 4).join('\n     '))
  }
}

/** /api/maas-models 的真实形状（裁过，但字段名与取值原样）。 */
const MAAS = {
  list: [
    { id: 'model_config:huawei-maas:auto', model: 'auto', displayName: 'Auto', kind: 'provider', enabled: true },
    { id: 'model_config:huawei-maas:fast', model: 'fast', displayName: '快速', kind: 'provider', enabled: true },
    { id: 'model_config:huawei-maas:extreme', model: 'extreme', displayName: '极致', kind: 'provider', enabled: true },
    {
      id: 'model_config:huawei-maas:glm-5.3',
      model: 'glm-5.3',
      displayName: 'GLM-5.3',
      kind: 'provider',
      toolCallingSupported: true,
      supportsDisableReasoning: false,
      contextLength: 1000000,
      /** 上游给的是**字符串**，不是数字。这里必须保持原样。 */
      creditCostCoefficient: '0.79',
      creditCostRules: [
        { conditionType: 'always', creditCostCoefficient: '0.79', conditionName: '默认规则', timeZone: 'Asia/Shanghai' },
      ],
      reasoningLevels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }],
      defaultReasoningLevel: 'low',
    },
    {
      id: 'model_config:huawei-maas:glm-5.2',
      model: 'glm-5.2',
      displayName: 'GLM-5.2',
      kind: 'provider',
      contextLength: 198000,
      creditCostCoefficient: '0.70',
      // 分时定价：日间 0.70、夜间 0.49
      creditCostRules: [
        { conditionType: 'time', creditCostCoefficient: '0.70', conditionName: '日间时段', startTime: '08:00:00', endTime: '21:00:00', timeZone: 'Asia/Shanghai' },
        { conditionType: 'time', creditCostCoefficient: '0.49', conditionName: '夜间时段', startTime: '21:00:00', endTime: '08:00:00', timeZone: 'Asia/Shanghai' },
      ],
      reasoningLevels: [{ effort: 'high' }, { effort: 'max' }],
      defaultReasoningLevel: 'max',
      supportsDisableReasoning: true,
    },
    {
      id: 'model_config:huawei-maas:kimi-k3.1-pro-highspeed',
      model: 'kimi-k3.1-pro-highspeed',
      displayName: 'Kimi-K3.1-Pro-Highspeed',
      kind: 'provider',
      contextLength: 1000000,
      /** 这条**没有** creditCostCoefficient，倍率只在那份全量列表里。 */
      reasoningLevels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }],
      supportsImageInput: true,
    },
    {
      id: 'model_config:huawei-maas:openpangu-2.1-pro',
      model: 'openpangu-2.1-pro',
      displayName: 'openPangu-2.1-Pro',
      kind: 'provider',
      contextLength: 512000,
      supportsDisableReasoning: true,
      reasoningLevels: [],
    },
  ],
}

/** 网关 /v2/models：**不是可用表**，里面有 404 的内部变体。 */
const GATEWAY = [
  { id: 'glm-5.3', upstreamStatus: 'active' },
  { id: 'glm-5.2', upstreamStatus: 'active' },
  { id: 'kimi-k3.1-pro-highspeed', upstreamStatus: 'active' },
  { id: 'openpangu-2.1-pro', upstreamStatus: 'active', contextWindow: 524288 },
  { id: 'glm-5.2-router', upstreamStatus: 'active' },
  { id: 'glm-5.2-a3', upstreamStatus: 'active' },
  { id: 'glm-5.4', upstreamStatus: 'disabled', contextWindow: 1000000 },
]

/** /api/subscription/model-token-rates：全量系数，含广场没列的那两条。 */
const TOKEN_RATES = {
  models: [
    { modelName: 'glm-5.3', costCoefficient: 0.79 },
    { modelName: 'glm-5.2', costCoefficient: 0.7 },
    { modelName: 'kimi-k3.1-pro-highspeed', costCoefficient: 3.25 },
    { modelName: 'openpangu-2.1-pro', costCoefficient: 0.07 },
  ],
}

const control = parseOfficeAceMaasModels(MAAS)
const tokenRates = parseOfficeAceTokenRates(TOKEN_RATES)
const merged = mergeOfficeAceCatalog({
  gateway: GATEWAY,
  control: control.models,
  presets: control.presets,
  tokenRates,
})

check('预置档位被识别成 presets 而不是模型', () => {
  const ids = control.presets.map((preset) => preset.id).sort()
  assert.deepEqual(ids, ['auto', 'extreme', 'fast'])
  // 它们同时也要进可选清单：网关认的是翻译后的目标模型。
  const models = merged.models.map((model) => model.id)
  assert.ok(models.includes('auto'), 'auto 应出现在可选模型里')
  assert.equal(merged.models.find((model) => model.id === 'auto').presetTarget, 'deepseek-v4.1-flash-1017')
})

check('显示名取官方广场，不是 id', () => {
  const row = merged.models.find((model) => model.id === 'glm-5.3')
  assert.equal(row.name, 'GLM-5.3')
  const pangu = merged.models.find((model) => model.id === 'openpangu-2.1-pro')
  assert.equal(pangu.name, 'openPangu-2.1-Pro')
})

check('上下文取自广场的 contextLength', () => {
  assert.equal(merged.models.find((model) => model.id === 'glm-5.2').contextWindow, 198000)
  assert.equal(merged.models.find((model) => model.id === 'openpangu-2.1-pro').contextWindow, 512000)
})

check('网关独有的内部变体标成 unlisted，而不是混进正式清单', () => {
  const router = merged.models.find((model) => model.id === 'glm-5.2-router')
  assert.equal(router.unlisted, true)
  assert.equal(merged.models.find((model) => model.id === 'glm-5.3').unlisted, undefined)
})

check('上游标 disabled 的模型进 disabled，不进可选清单', () => {
  assert.ok(merged.disabled.some((model) => model.id === 'glm-5.4'))
  assert.ok(!merged.models.some((model) => model.id === 'glm-5.4'))
})

check('倍率是字符串也能读出来（上游就发字符串），且固定两位小数', () => {
  // 两位小数与 workbuddy 的 toFixed(2)、官方客户端的选择器一致：
  // 同屏两个数字必须是同一套刻度，0.7 与 0.70 混排看起来像两档不同精度。
  assert.equal(formatRate(0.7), '0.70')
  assert.equal(formatRate(0.18), '0.18')
  assert.equal(formatRate(0.08), '0.08')
  assert.equal(formatRate(3.25), '3.25')
  assert.equal(formatRate(0), '0.00')
  assert.equal(formatRate(Number.NaN), undefined)
})

const book = new RateBook('officeace')
book.replace(merged.rateEntries, 'control+cloud')

check('两条来源一致的模型标记为已交叉验证', () => {
  assert.equal(book.resolve('glm-5.3').confirmed, true)
  assert.equal(book.resolve('glm-5.2').confirmed, true)
})

check('只有一条来源的模型 = 未交叉验证（不是错，是没法验）', () => {
  // kimi-k3.1-pro-highspeed 只在计费口径里有系数
  const r = book.resolve('kimi-k3.1-pro-highspeed')
  assert.equal(r.confirmed, undefined)
  assert.equal(r.rate, '3.25')
})

check('两条来源对不上时保留官方广场那一条并记下分歧', () => {
  const conflictBook = new RateBook('officeace')
  conflictBook.replace(
    [{ id: 'glm-5.3', base: 0.79, control: 0.79, cloud: 0.69, rules: [] }],
    'control+cloud',
  )
  const r = conflictBook.resolve('glm-5.3')
  assert.equal(r.confirmed, false)
  assert.equal(r.rate, '0.79', '应保留官方客户端正在用的那条')
  assert.deepEqual(r.conflict, { control: '0.79', cloud: '0.69' })
})

check('时段规则按当前时刻求值，而不是抓取时刻', () => {
  // 日间 10:00（北京时间）
  const day = book.resolve('glm-5.2', new Date('2026-12-06T10:00:00+08:00'))
  assert.equal(day.rate, '0.70')
  assert.equal(day.promo, undefined, '日间是基准价，不该有折扣徽章')

  // 夜间 22:00（北京时间）：0.49，且确实比基准便宜 → 有徽章
  const night = book.resolve('glm-5.2', new Date('2026-12-06T22:00:00+08:00'))
  assert.equal(night.rate, '0.49')
  assert.equal(night.promo, '夜间时段')

  // 跨零点的窗口要覆盖：凌晨 3 点仍属于 21:00–08:00
  const early = book.resolve('glm-5.2', new Date('2026-12-06T03:00:00+08:00'))
  assert.equal(early.rate, '0.49')
})

check('倍率拼进显示名，没有倍率时保持原名', () => {
  const rates = { officeace: book }
  assert.equal(displayNameWithRate('officeace', 'glm-5.3', 'GLM-5.3', rates), 'GLM-5.3 · x0.79')
  // 码道那本永远是空的：不猜、不填 1.00
  assert.equal(displayNameWithRate('codearts', 'glm-5.3', 'GLM-5.3', { codearts: new RateBook('codearts') }), 'GLM-5.3')
})

check('码道没有倍率来源时 resolve 返回 undefined 而不是 0 或 1', () => {
  const empty = new RateBook('codearts')
  assert.equal(empty.resolve('glm-5.3'), undefined)
  assert.equal(empty.count(), 0)
})

check('空抓取不覆盖已有倍率（失败保留旧值）', () => {
  const keep = new RateBook('officeace')
  keep.replace([{ id: 'glm-5.3', base: 0.79, control: 0.79, rules: [] }], 'control')
  assert.equal(keep.replace([], 'cloud'), false)
  assert.equal(keep.resolve('glm-5.3').rate, '0.79')
})

check('落盘用原始条目，恢复后时段规则还在', () => {
  const raw = book.rawSnapshot()
  const restored = new RateBook('officeace')
  assert.equal(restored.restore(raw), true)
  const night = restored.resolve('glm-5.2', new Date('2026-12-06T22:00:00+08:00'))
  assert.equal(night.rate, '0.49', '恢复后夜间价必须还对，否则存的是求值后的快照')
})

check('签到状态从 subscription/current 读出来，且不猜', () => {
  const claimed = parseOfficeAceCheckIn({
    bonusSkus: [{ activityId: 'bonus-daily-checkin-2026', activityName: '每日签到有礼', points: 50, currentValue: 50 }],
  })
  assert.equal(claimed.claimed, true)
  assert.equal(claimed.points, 50)

  const pending = parseOfficeAceCheckIn({
    bonusSkus: [{ activityId: 'bonus-daily-checkin-2026', points: 50, currentValue: 0 }],
  })
  assert.equal(pending.claimed, false)

  // 没有这条记录 = 不知道，不能当成"可以领"
  assert.equal(parseOfficeAceCheckIn({ bonusSkus: [] }), undefined)
})

if (failures > 0) {
  console.log('\n' + failures + ' 项失败')
  process.exit(1)
}
console.log('\n全部通过')
