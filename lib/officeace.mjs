/**
 * 果办（OfficeAce）上游客户端。
 *
 * 两个不同的地址面，别混：
 *
 *  1. **模型网关**（真正的推理）：OpenAI 兼容，认证是 Basic(appKey:appSecret)。
 *     base 由云端下发的 model_api_url_base 决定，实测
 *     https://modelgw-0009.officeace.cn-southwest-2.huaweicloud-agentarts.com/v2
 *     GET  {base}/models             -> OpenAI 形态的模型清单
 *     POST {base}/chat/completions   -> SSE（标准的 chat.completion.chunk）
 *
 *  2. **本机控制面**（积分/套餐/模型元数据）：OfficeAce 桌面端自己起的 https 服务。
 *     实测 :3004 与 :3003 都通，TLS 是自签的（要关校验才连得上），关键是那条
 *     cookie：**oc_sid=<DPAPI 解出来的 session value>**。cookie 名字写错（oc_session、
 *     oc_pt、auth 都试过）一律 401 AUTH_SESSION_INVALID，而正确的名字直接 200。
 *     GET /api/subscription/current         -> 套餐/总积分/已用/各积分组/活动期
 *     GET /api/codeagent-package/usage      -> creditTotal/creditUsed/creditRemaining
 *     GET /api/subscription/model-token-rates -> 全量倍率（扁平：modelName + costCoefficient）
 *     GET /api/maas-models                  -> 官方客户端的模型广场：显示名、倍率、
 *                                              creditCostRules（时段折扣）、contextLength、
 *                                              reasoningLevels、supportsImageInput
 *     GET /api/subscription/activity-detail -> 每日签到等活动定义
 *     POST /api/subscription/claim-bonus    -> 领取当天的签到积分
 *
 * 两条链路都不按提示词内容拦截（与 workbuddy 的上游完全不同），实测裸请求、
 * DSH 官方 system 提示词、Claude Code 身份句全部 200。见 disguise.mjs 的证据表。
 *
 * ## 为什么模型元数据有两个来源
 *
 * `/api/maas-models` 是**官方客户端**在用的那份（有中文显示名、时段规则、推理档），
 * 但它只列"预置模型"里当前账号能看到的那些，实测漏了 2 个模型；
 * `/api/subscription/model-token-rates` 是**计费口径**的全量列表，一个不少，但只有
 * 系数，没有显示名。两者对同一个模型的系数必须相等——见 rates.mjs 的交叉验证。
 *
 * 网关 `/models` 给的是"这个网关到底认哪些 id"，与前两者又不一样：它列的是上游
 * 实际部署的全部模型（含 -router/-test/-a3 这些内部变体），所以我们用它做**可用性
 * 白名单**，用 maas-models 做**展示与能力**，用 token-rates 做**倍率兜底**。
 *
 * @module dsh-huawei-connect/officeace
 */
import { huaweiBasicAuth } from './sign.mjs'
import { classifyUpstreamFailure, prepareOfficeAceBody, OFFICEACE_MAX_OUTPUT_TOKENS, CONTEXT_WINDOW } from './disguise.mjs'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'

/** 走本机控制面时要用的两个已知端口（按顺序试）。 */
export const OFFICEACE_LOCAL_PORTS = [3004, 3003]

/** 官方客户端把「预置模型」的四档放在模型列表最前面，但不是真模型（网关不认 id）。 */
export const OFFICEACE_PRESET_MODES = [
  { id: 'auto', label: 'Auto', description: '智能判别任务，动态匹配最优响应策略' },
  { id: 'fast', label: '快速', description: '响应速度优先，适合简单任务和快速问答' },
  { id: 'balanced', label: '均衡', description: '兼顾速度与质量，适合大多数日常工作' },
  { id: 'extreme', label: '极致', description: '思考强度优先，适合复杂分析和专业任务' },
]

/**
 * 「预置档位」到实际模型的映射。
 *
 * 实测（2026-12-06）网关**不认** `auto`/`fast` 这类别名：直接发
 * `{"model":"auto"}` 得到 `ModelArts.81009 ... does not exist`。官方客户端是在
 * **自己进程里**把档位翻成具体模型再发出去的，映射表就在它前端 bundle 里：
 *
 *   fast     -> deepseek-v4.1-flash-1017
 *   balanced -> deepseek-v4.1-flash-1017
 *   extreme  -> glm-5.3
 *   auto     -> deepseek-v4.1-flash-1017
 *
 * 我们照抄这张表，让这四个档位在 DSH 选择器里也能直接用（在 shim 里翻译），
 * 而不是把它们显示成"不可用"——那会让用户以为插件少接了四个模型。
 */
export const OFFICEACE_PRESET_TARGETS = {
  auto: 'deepseek-v4.1-flash-1017',
  fast: 'deepseek-v4.1-flash-1017',
  balanced: 'deepseek-v4.1-flash-1017',
  extreme: 'glm-5.3',
}

/** 把 shim 收到的模型 id 翻成网关认的 id（预置档位 -> 具体模型）。 */
export function resolveOfficeAceModelId(id) {
  return OFFICEACE_PRESET_TARGETS[id] ?? id
}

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

function nonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function positiveInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

/**
 * 从 providerState 里取出模型网关的地址与凭据。
 *
 * 云端下发的形状（实测）：
 *   modelInfo.model_api_url_base          "modelgw-0009.officeace.cn-southwest-2.huaweicloud-agentarts.com"
 *   modelInfo.model_auth_info.model_app_key / .model_app_secret
 *
 * base 只给主机名，没有 https:// 也没有 /v2 —— 两样都要补上。缺任何一项都返回
 * undefined，由调用方报"需要重新登录果办"。
 */
export function modelGatewayOf(providerState) {
  const modelInfo = asRecord(asRecord(providerState)['modelInfo'])
  const auth = asRecord(modelInfo['model_auth_info'])
  const rawBase = firstString(modelInfo['model_api_url_base'])
  const appKey = firstString(auth['model_app_key'])
  const appSecret = firstString(auth['model_app_secret'])
  if (rawBase === '' || appKey === '' || appSecret === '') return undefined

  let base = rawBase.replace(/\/+$/u, '')
  if (!/^https?:\/\//iu.test(base)) base = 'https://' + base
  if (!base.endsWith('/v2')) base += '/v2'
  return { base, appKey, appSecret, maasApiKey: firstString(auth['maas_api_key']) }
}

/** providerState 里的账号身份，用于把同一账号归一到同一条。 */
export function identityOfProviderState(providerState) {
  const state = asRecord(providerState)
  const userId = firstString(state['user_id'])
  const userName = firstString(state['user_name'])
  if (userId === '') return undefined
  return { userId, userName }
}

/** 果办模型（合并后的形状，见模块头注释）。 */

/**
 * 拉网关的模型清单：**可用性白名单**。
 *
 * 上游 /models 的每个条目现在其实是给了上下文的（`context_length` /
 * `max_input_tokens` / `max_output_tokens`），但只有少数几个模型有值，其余是 null，
 * 所以拿得到就用，拿不到退回保守默认。
 *
 * `status: "disabled"` 的条目要标出来：它们仍出现在清单里，但按官方客户端的语义
 * 是"当前不可用"。我们**不直接丢弃**——用户可能正是想看到它为什么不在——而是带上
 * `upstreamStatus` 让卡片决定怎么显示。
 */
export async function fetchOfficeAceModels(gateway, signal) {
  const response = await fetch(gateway.base + '/models', {
    method: 'GET',
    headers: { Authorization: huaweiBasicAuth(gateway.appKey, gateway.appSecret) },
    ...(signal === undefined ? {} : { signal }),
  })
  const text = await response.text()
  if (!response.ok) {
    const failure = classifyUpstreamFailure(response.status, text)
    throw new Error('果办模型清单失败 (' + failure.kind + '): ' + failure.message)
  }
  const body = asRecord(JSON.parse(text))
  const rows = asArray(body['data'])
  const models = []
  for (const row of rows) {
    const entry = asRecord(row)
    const id = firstString(entry['id'])
    if (id === '') continue
    models.push({
      id,
      name: id,
      contextWindow: positiveInt(entry['context_length']) ?? CONTEXT_WINDOW,
      maxTokens: positiveInt(entry['max_output_tokens']) ?? OFFICEACE_MAX_OUTPUT_TOKENS,
      supportsImages: /vl|vision|multimod/iu.test(id),
      upstreamStatus: firstString(entry['status']) || undefined,
      maxInputTokens: positiveInt(entry['max_input_tokens']),
    })
  }
  return models
}

/**
 * 解析 `/api/maas-models`：官方客户端的模型广场。
 *
 * 这是唯一同时给出**显示名 + 倍率 + 时段规则 + 上下文 + 推理档 + 图片能力**的来源。
 * 四档「预置模型」（Auto/快速/均衡/极致）在这里也在列表里，但它们是**档位**不是
 * 模型（网关不认 id），所以分开返回。
 */
export function parseOfficeAceMaasModels(raw) {
  const body = asRecord(raw)
  const rows = asArray(body['list'])
  const models = []
  const presets = []
  for (const row of rows) {
    const entry = asRecord(row)
    const model = firstString(entry['model'], entry['name'])
    if (model === '') continue
    if (firstString(entry['kind']) === 'provider' && OFFICEACE_PRESET_TARGETS[model] !== undefined) {
      presets.push({
        id: model,
        label: firstString(entry['displayName']) || model,
        target: OFFICEACE_PRESET_TARGETS[model],
      })
      continue
    }
    const displayName = firstString(entry['displayName']) || model
    const reasoningLevels = []
    for (const level of asArray(entry['reasoningLevels'])) {
      const effort = firstString(asRecord(level)['effort'])
      if (effort !== '') reasoningLevels.push({ effort, description: firstString(asRecord(level)['description']) })
    }
    const rules = []
    for (const rule of asArray(entry['creditCostRules'])) {
      const record = asRecord(rule)
      rules.push({
        conditionType: firstString(record['conditionType']) || 'always',
        creditCostCoefficient: record['creditCostCoefficient'],
        conditionName: firstString(record['conditionName']),
        startTime: firstString(record['startTime']) || undefined,
        endTime: firstString(record['endTime']) || undefined,
        timeZone: firstString(record['timeZone']) || undefined,
      })
    }
    const coefficient = entry['creditCostCoefficient']
    models.push({
      id: model,
      name: displayName,
      /**
       * 倍率随模型一起带着走，不另起一份 list。
       *
       * 两份清单分开传时，"这个模型有没有倍率"要查两处，而合并阶段一旦顺序写错
       * 就会出现"目录里有、倍率丢了"这种只在界面上看得出来、日志里什么都没有的
       * 问题。同一行数据放在同一行里，合并逻辑就只有一条路径。
       */
      ...(coefficient === undefined ? {} : { rateBase: coefficient }),
      rateRules: rules,
      description: firstString(entry['description']) || undefined,
      contextWindow: positiveInt(entry['contextLength']) ?? CONTEXT_WINDOW,
      supportsImages: entry['supportsImageInput'] === true,
      reasoningLevels,
      defaultReasoningLevel: firstString(entry['defaultReasoningLevel']) || undefined,
      supportsDisableReasoning: typeof entry['supportsDisableReasoning'] === 'boolean' ? entry['supportsDisableReasoning'] : undefined,
      toolCallingSupported: entry['toolCallingSupported'] !== false,
      icon: firstString(entry['icon']) || undefined,
    })
  }
  return { models, presets }
}

/**
 * 解析 `/api/subscription/model-token-rates`：全量倍率的云端口径。
 *
 * 这份列表比 maas-models 全（多出 `kimi-k3.1-pro-highspeed`、`openpangu-2.1-pro`
 * 等），但不带显示名，也**不带时段规则**——这里是基准价，实际扣费按 maas-models
 * 的 creditCostRules 走。所以它只作为交叉验证与兜底，不覆盖控制面的时段规则。
 */
export function parseOfficeAceTokenRates(raw) {
  const body = asRecord(raw)
  const rows = asArray(body['models'])
  const out = []
  for (const row of rows) {
    const entry = asRecord(row)
    const id = firstString(entry['modelName'], entry['model'])
    if (id === '') continue
    const coefficient = entry['costCoefficient'] ?? entry['coefficient']
    if (coefficient === undefined) continue
    out.push({ id, cloud: coefficient })
  }
  return out
}

/**
 * 把三个来源合成一份目录。
 *
 * ## 存在性以「官方模型广场」为准，网关只补元数据
 *
 * 这条是实测出来的，而且与直觉相反：网关 `GET /v2/models` 列的**不是**可用模型表。
 * 它把上游部署的全量（含 `-router` / `-test` / `-a3` / `-bnt` / `-qianfan` 这些
 * 内部变体）都列出来，而其中大多数在聊天接口直接 404/403：
 *
 *   glm-5.3-flash   200      glm-5.2-router            404 ModelArts.81009
 *   deepseek-v4.1-flash-1017 200   deepseek-v4.1-flash-bnt   404
 *   openpangu-2.1-pro 200     glm-5.2-a3                404
 *   kimi-k3         200      kimi-k3.1-pro             404
 *   glm-5.2 / 5.3   200      GLM-5.4                   403 ModelArts.81004
 *                            deepseek-v4-pro / qwen3-32b / deepseek-v4-flash 404
 *
 * 而 `/api/maas-models` 那 13 条（4 个预置档位 + 9 个真模型）**逐个实测全部 200**。
 * 所以白名单取官方广场，网关只用来补广场没给的上下文长度这类元数据。
 * 拿网关当前提要"上游有哪些模型"，会得到 12 个点进去就报错的选项。
 *
 * 网关拿不到时不设限（退回广场那份），否则一次网关抖动会让整份目录空掉。
 *
 * ## 其余优先级
 *
 *   - **显示名 / 能力**：官方广场 > 网关 > id。
 *   - **倍率**：官方广场（含时段规则）> token-rates（只有系数）。
 */
export function mergeOfficeAceCatalog(input) {
  const gateway = Array.isArray(input?.gateway) ? input.gateway : []
  const control = Array.isArray(input?.control) ? input.control : []
  const tokenRates = Array.isArray(input?.tokenRates) ? input.tokenRates : []
  const presets = Array.isArray(input?.presets) ? input.presets : []

  /** 网关的元数据索引：只用来**补**官方广场没给的字段，绝不单独成条。 */
  const gatewayById = new Map()
  for (const row of gateway) {
    const id = firstString(row?.id)
    if (id === '') continue
    gatewayById.set(id, row)
  }

  const byId = new Map()
  for (const row of control) {
    const id = firstString(row?.id)
    if (id === '') continue
    const gate = gatewayById.get(id)
    byId.set(id, {
      ...row,
      // 广场不给 contextLength 时用网关的；两边都没有就用保守默认。
      ...(positiveInt(row.contextWindow) !== undefined || gate?.contextWindow === undefined
        ? {}
        : { contextWindow: gate.contextWindow }),
      ...(row.supportsImages === undefined && gate?.supportsImages === true ? { supportsImages: true } : {}),
      // 网关说 disabled 的，广场还列着——按上游自己的话标出来。
      ...(gate?.upstreamStatus === undefined ? {} : { upstreamStatus: gate.upstreamStatus }),
    })
  }
  /**
   * 网关有、广场没有的模型，**只保留从未被证伪的那些**。
   *
   * 广场是"官方客户端此刻允许你选什么"，网关是"上游部署了什么"。差集里绝大多数
   * 是内部变体（实测 12 个里 11 个 404/403），直接列出来是替用户制造失败。
   * 但也不能一刀切：新模型上线时总有一段时间只在网关出现。所以差集里的条目
   * 带上 `unlisted: true`，由卡片默认折叠、用户要才展开——既不藏起来，也不pretend
   * 它们能直接用。
   */
  for (const row of gateway) {
    const id = firstString(row?.id)
    if (id === '' || byId.has(id)) continue
    byId.set(id, {
      id,
      name: id,
      contextWindow: row.contextWindow ?? CONTEXT_WINDOW,
      supportsImages: row.supportsImages === true,
      upstreamStatus: row.upstreamStatus,
      reasoningLevels: [],
      unlisted: true,
    })
  }

  const rateById = new Map()
  for (const row of tokenRates) {
    const id = firstString(row?.id)
    if (id === '') continue
    rateById.set(id, row.cloud)
  }

  /**
   * 预置档位也做成可选模型。
   *
   * 官方客户端的模型列表里它们就在最前面（Auto / 快速 / 均衡 / 极致），而
   * `openOfficeAceChat` 会在出站前把档位翻成具体模型 id，所以在这里**能真的用**。
   * 少列它们等于让用户在 DSH 里少掉四个官方入口。
   *
   * 倍率取目标模型的：档位自己不单独计价，它只是"帮你在目标模型上挑一档推理强度"。
   *
   * 这一步必须**在下面的构建循环之前**：放到后面的话这些条目只是进了 byId，
   * 而 models 数组早已构建完毕，于是它们在卡片上一个都不出现——测试抓到的正是
   * 这个顺序错误。
   */
  for (const preset of presets) {
    const target = firstString(preset?.target)
    const id = firstString(preset?.id)
    if (id === '' || target === '') continue
    if (byId.has(id)) continue
    const targetEntry = byId.get(target)
    byId.set(id, {
      id,
      name: firstString(preset.label) || id,
      presetTarget: target,
      contextWindow: targetEntry?.contextWindow ?? CONTEXT_WINDOW,
      supportsImages: targetEntry?.supportsImages === true,
      rateBase: targetEntry?.rateBase,
      rateRules: targetEntry?.rateRules,
      reasoningLevels: targetEntry?.reasoningLevels ?? [],
    })
  }

  const models = []
  const disabled = []
  for (const [id, entry] of byId) {
    const isDisabled = entry.upstreamStatus === 'disabled'
    const row = {
      id,
      name: entry.name || id,
      contextWindow: positiveInt(entry.contextWindow) ?? CONTEXT_WINDOW,
      maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS,
      supportsImages: entry.supportsImages === true,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.reasoningLevels === undefined || entry.reasoningLevels.length === 0
        ? {}
        : { reasoningLevels: entry.reasoningLevels }),
      ...(entry.defaultReasoningLevel === undefined ? {} : { defaultReasoningLevel: entry.defaultReasoningLevel }),
      ...(entry.supportsDisableReasoning === undefined
        ? {}
        : { supportsDisableReasoning: entry.supportsDisableReasoning }),
      ...(entry.icon === undefined ? {} : { icon: entry.icon }),
      ...(entry.upstreamStatus === undefined ? {} : { upstreamStatus: entry.upstreamStatus }),
      ...(entry.presetTarget === undefined ? {} : { presetTarget: entry.presetTarget }),
      ...(entry.unlisted === true ? { unlisted: true } : {}),
    }
    if (isDisabled) disabled.push(row)
    else models.push(row)
  }

  /**
   * 倍率条目：所有"有系数"的模型，含被禁用的（卡片上仍要能显示它的倍率）。
   *
   * `control` 与 `cloud` 分开带出去，交叉验证发生在 rates.mjs 里——那里才知道
   * "两条都对得上"该怎么算不一致，以及不一致时保留哪一条。
   */
  const rateEntries = []
  for (const [id, entry] of byId) {
    const controlRate = entry.rateBase
    const cloudRate = rateById.get(id)
    const base = controlRate ?? cloudRate
    if (base === undefined) continue
    rateEntries.push({
      id,
      base,
      ...(controlRate === undefined ? {} : { control: controlRate }),
      ...(cloudRate === undefined ? {} : { cloud: cloudRate }),
      rules: Array.isArray(entry.rateRules) ? entry.rateRules : [],
    })
  }

  return { models, disabled, presets, rateEntries }
}

/** 打开发往果办模型网关的聊天流。 */
export async function openOfficeAceChat(gateway, requestBody, signal) {
  const prepared = prepareOfficeAceBody(requestBody)
  const requested = typeof prepared['model'] === 'string' ? prepared['model'] : ''
  // 预置档位要在**出站前**翻成具体模型：网关不认 auto/fast/均衡/极致（实测 81009）。
  const model = resolveOfficeAceModelId(requested)
  if (model !== requested) prepared['model'] = model
  const response = await fetch(gateway.base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: huaweiBasicAuth(gateway.appKey, gateway.appSecret) },
    body: JSON.stringify(prepared),
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok || response.body === null) {
    const text = await response.text().catch(() => '')
    return { ok: false, failure: classifyUpstreamFailure(response.status, text) }
  }
  return { ok: true, stream: response.body, model }
}

/**
 * 果办自己的模型网关已经是标准 OpenAI SSE，**原样透传**即可 —— 不做翻译，避免
 * 引入本插件自己的失真。上游偶发把业务错误塞进 data 帧，这种情况留给 DSH 的
 * pi-ai 层按 OpenAI 语义处理。
 */
export async function* passthroughSse(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      yield decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * 用 oc_sid cookie 读一次本机控制面接口。
 *
 * 两个坑都在这里处理掉了：
 *  - TLS 是自签的。Node 的 fetch 不提供 per-request 的"忽略证书"开关，所以用
 *    undici 的 Agent（Node 22+ 内置 undici，但作为模块不一定可 import）……
 *    这里改用 NODE_TLS_REJECT_UNAUTHORIZED 的**局部**等价物：把请求交给一个
 *    只用于本机回环的 fetch 实现。见 resolveLocalFetcher()。
 *  - 端口不固定：3004/3003 都可能，任一返回非 401 就用它。
 */

let localFetcherCache

/**
 * 拿到一个"能连本机自签 https"的 fetch。
 *
 * 果办的本机控制面用自签证书，而 Node 的全局 fetch 没有 per-request 的
 * "忽略证书"开关。两条路：
 *
 *   1. undici 的 Agent（首选）：证书放行只作用于这一个 dispatcher，进程里其它
 *      请求完全不受影响。
 *   2. 没有 undici 时，用一个**专用的 node:https Agent** 手写一次请求。
 *
 * ## 为什么绝不用 NODE_TLS_REJECT_UNAUTHORIZED
 *
 * 那个环境变量是**进程级**的，而且 Node 只在进程启动时读一次快照；
 * 更糟的是设它的这段时间是 `await` 出来的——同一进程里所有并发的 HTTPS 请求
 * （包括用户真正的模型调用）都会在这段时间里跳过证书校验。为了读一次本机积分
 * 把整个进程的 TLS 校验关掉，代价和收益完全不成比例。
 *
 * 所以这里返回的对象签名与 fetch 一致，但实现始终是"只对本请求放行"。
 */
async function resolveLocalFetcher() {
  if (localFetcherCache !== undefined) return localFetcherCache
  try {
    const undici = await import('undici')
    const agent = new undici.Agent({ connect: { rejectUnauthorized: false } })
    localFetcherCache = (url, init) => undici.fetch(url, { ...init, dispatcher: agent })
    return localFetcherCache
  } catch {
    localFetcherCache = createNodeHttpsFetcher()
    return localFetcherCache
  }
}

/**
 * 没有 undici 时的退路：用 node:https 直连，证书放行绑在这个专用 Agent 上。
 *
 * 返回一个"形状像 fetch"的函数（只要 `.ok` / `.status` / `.json()` / `.text()`），
 * 调用方 fetchLocalControl 只用这几个字段，所以不必实现完整的 Response。
 */
function createNodeHttpsFetcher() {
  const agent = new HttpsAgent({ rejectUnauthorized: false, keepAlive: false })

  return (url, init = {}) =>
    new Promise((resolve, reject) => {
      const request = httpsRequest(
        url,
        { method: init.method ?? 'GET', headers: init.headers ?? {}, agent },
        (response) => {
          const chunks = []
          response.on('data', (chunk) => chunks.push(chunk))
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            resolve({
              ok: response.statusCode >= 200 && response.statusCode < 300,
              status: response.statusCode,
              text: async () => text,
              json: async () => JSON.parse(text),
            })
          })
          response.on('error', reject)
        },
      )
      request.on('error', reject)
      if (init.signal !== undefined) {
        init.signal.addEventListener('abort', () => request.destroy(new Error('aborted')), { once: true })
      }
      request.end()
    })
}

/** 调一次本机控制面接口，返回解析后的 JSON；全部端口都失败时抛错。 */
export async function fetchLocalControl(sessionValue, path, signal, method) {
  const cookie = 'oc_sid=' + sessionValue
  const localFetch = await resolveLocalFetcher()
  let lastError
  for (const port of OFFICEACE_LOCAL_PORTS) {
    const url = 'https://127.0.0.1:' + port + path
    try {
      // localFetch 一定有实现（undici Agent，或专用的 node:https Agent），
      // 所以这里不再有"退回全局关证书"的分支。
      const response = await localFetch(url, {
        method: method ?? 'GET',
        headers: { Cookie: cookie, Accept: 'application/json' },
        ...(signal === undefined ? {} : { signal }),
      })
      if (response.status === 401) {
        lastError = new Error('果办本机接口拒绝了这个会话（AUTH_SESSION_INVALID）：请先打开果办并保持登录')
        continue
      }
      if (!response.ok) {
        lastError = new Error('果办本机接口 ' + path + ' 返回 ' + response.status)
        continue
      }
      return await response.json()
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }
  throw lastError ?? new Error('果办本机接口不可达')
}

/**
 * 解析 /api/subscription/current。
 *
 * 返回 undefined 表示这份文档里没有可用的额度口径（上游改形状 / 账号没订阅），
 * 调用方据此报"积分不可用"，而不是显示一排 0 假装是真的。
 */
export function parseOfficeAceSubscription(raw) {
  const body = asRecord(raw)
  const total = nonNegative(body['totalCredits'])
  const used = nonNegative(body['usedCredits'])
  if (total === undefined && used === undefined) return undefined

  const groups = []
  for (const row of asArray(body['creditGroups'])) {
    const group = asRecord(row)
    const remaining = nonNegative(group['remaining'])
    const groupTotal = nonNegative(group['total'])
    if (remaining === undefined && groupTotal === undefined) continue
    groups.push({
      key: firstString(group['key']),
      name: firstString(group['name']),
      kind: firstString(group['kind']),
      remaining: remaining ?? 0,
      total: groupTotal ?? 0,
      used: nonNegative(group['used']) ?? 0,
      expiresAt: firstString(group['expiresAt']) || undefined,
    })
  }

  return {
    planName: firstString(body['planName']) || undefined,
    tier: firstString(body['tier']) || undefined,
    status: firstString(body['status']) || undefined,
    expiresAt: firstString(body['expiresAt']) || undefined,
    total: total ?? 0,
    used: used ?? 0,
    remain: Math.max(0, (total ?? 0) - (used ?? 0)),
    groups,
    fetchedAt: Date.now(),
  }
}

/** 解析 /api/codeagent-package/usage（与码道积分同口径的剩余量）。 */
export function parseOfficeAcePackageUsage(raw) {
  const body = asRecord(raw)
  if (body['available'] !== true) return undefined
  const usage = asRecord(body['usage'])
  const total = nonNegative(usage['creditTotal'])
  const used = nonNegative(usage['creditUsed'])
  const remaining = nonNegative(usage['creditRemaining'])
  if (total === undefined && remaining === undefined) return undefined
  return {
    packageName: firstString(usage['packageNameCn'], usage['packageNameEn']) || undefined,
    total: total ?? 0,
    used: used ?? 0,
    remain: remaining ?? Math.max(0, (total ?? 0) - (used ?? 0)),
    fetchedAt: Date.now(),
  }
}

/**
 * 解析 `/api/subscription/activity-detail`：今天能不能签到。
 *
 * 只读：这份文档说明"有哪些活动、每个活动给多少分"，不给"我今天签过没有"。
 * 签到状态要看 `subscription/current` 的 `bonusSkus` 里当日那条的 `currentValue`
 * ——已经领过的当天条目 currentValue 等于 points，未领的是 0。
 */
export function parseOfficeAceActivities(raw) {
  const body = asRecord(raw)
  const out = []
  for (const row of asArray(body['activities'])) {
    const entry = asRecord(row)
    const id = firstString(entry['activity_id'])
    if (id === '') continue
    out.push({
      id,
      name: firstString(entry['activity_name']),
      points: nonNegative(entry['points']) ?? 0,
      validityType: firstString(entry['validity_type']),
    })
  }
  return out
}

/**
 * 从 `subscription/current` 里读出当天的签到状态。
 *
 * 判定依据是 `bonusSkus` 里 `activityId` 含 `daily-checkin` 的那条：它的
 * `currentValue` 已经等于 `points` = 今天领过了；否则还能领。
 * 拿不到这条记录就返回 undefined（"不知道"），不猜成"可以领"——
 * 那样每次刷新都会替用户点一次领取。
 */
export function parseOfficeAceCheckIn(raw, now = new Date()) {
  const body = asRecord(raw)
  const rows = asArray(body['bonusSkus'])
  for (const row of rows) {
    const entry = asRecord(row)
    const activityId = firstString(entry['activityId'])
    if (!activityId.includes('daily-checkin') && !activityId.includes('checkin')) continue
    const points = nonNegative(entry['points']) ?? 0
    const current = nonNegative(entry['currentValue']) ?? 0
    const expiredTime = firstString(entry['expiredTime'])
    return {
      activityId,
      activityName: firstString(entry['activityName']) || '每日签到',
      points,
      claimed: points > 0 && current >= points,
      // 当天 23:59:59 到期：过了这个点这条记录就换了，等于"今天没得领了"。
      expiresAt: expiredTime === '' ? undefined : expiredTime,
      checkedAt: now.toISOString(),
    }
  }
  return undefined
}

/** 上游不可达时的种子清单（只在一次都没拉到目录时用）。 */
export const OFFICEACE_SEED_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: CONTEXT_WINDOW, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: true },
  { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017', contextWindow: 1000000, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: true },
  { id: 'deepseek-v4-flash-0731', name: 'DeepSeek-V4-Flash-0731', contextWindow: 1000000, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: false },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 198000, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: true },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: true },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: true },
  { id: 'kimi-k3', name: 'Kimi-K3', contextWindow: 1000000, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: true },
  { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi-K3.1-Pro-Highspeed', contextWindow: 1000000, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: true },
  { id: 'openpangu-2.1-pro', name: 'openPangu-2.1-Pro', contextWindow: 524288, maxTokens: OFFICEACE_MAX_OUTPUT_TOKENS, supportsImages: false },
]
