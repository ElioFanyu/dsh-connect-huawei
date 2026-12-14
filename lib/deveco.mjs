/**
 * Deveco Code 上游客户端。
 *
 * 这是本插件的第三个平台，与前两个（码道 CodeArts、果办 OfficeAce）并列。
 *
 * ## 协议（全部实测，2026-12-14）
 *
 *   GET/POST https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions
 *        Authorization: Bearer <accessToken>   ← 136 字符的短令牌，**不是 JWT**
 *        Chat-Id: <无横线 UUID>
 *        Session-Id: <会话 id>
 *        lang: en
 *
 *   POST https://cn.devecostudio.huawei.com/sse/codeGenie/queryUsageQuota
 *        同一套请求头 -> 各模型的小时/周/月配额
 *
 * ## 三个实测坑，写在这里免得后人重踩
 *
 * ### 1. Bearer 必须用 accessToken，不能用 JWT
 *
 * 登录态里有两样东西：`token.enc` 里的 JWT（1556 字符）和 `auth.json` 里的
 * accessToken（136 字符）。JWT 看着更像"令牌"，但拿它发请求会得到
 * `errorCode:5002 Request parameter error. authorization length is greater than 1000.`
 * ——服务端对 Authorization 长度有 1000 字符硬上限。accessToken 才是给网关用的。
 *
 * ### 2. 对话必须 stream:true
 *
 * `stream:false` 会被拒：`argument stream is false`。这个端点只做流式。
 *
 * ### 3. 少了 Chat-Id / Session-Id 会被拒
 *
 * 缺任一得到 `SSE request missing header:X-DevEco-Task or Chat-Id`。注意它说的是
 * `X-DevEco-Task`，但实测 `X-DevEco-Task` 本身有长度限制、写长了报
 * `SSE request header X-DevEco-Task is too long`，而 `Chat-Id` 无此问题——用 Chat-Id。
 *
 * ## 凭据存放
 *
 * 登录态由 DevEco Code 官方客户端持有，分两个文件、都经 AES-256-GCM 两层加密：
 *
 *   ~/.config/deveco/keys/kek-vN.bin   32 字节 KEK（明文落盘）
 *   ~/.config/deveco/token.dek         用 KEK 加密的 DEK
 *   ~/.config/deveco/token.enc         用 DEK 加密的 JWT
 *   ~/.local/share/deveco/auth.json    用 DEK 加密的 accessToken/refreshToken
 *
 * 本模块**只读**这些文件，不写、不续期（续期由官方客户端负责；过期了让用户重开
 * DevEco Code 即可）。这与果办"只读凭据管理器"是同一个立场。
 *
 * @module dsh-connect-huawei/deveco
 */
import { createDecipheriv } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 官方客户端域名。所有接口都挂在它下面。 */
export const DEVECO_BASE = 'https://cn.devecostudio.huawei.com'

/** 模型网关（OpenAI 兼容）。对话打这里。 */
export const DEVECO_MAAS = DEVECO_BASE + '/sse/codeGenie/maas/v2'

/** 额度查询。 */
export const DEVECO_QUOTA_PATH = '/sse/codeGenie/queryUsageQuota'

/** 默认上下文与输出上限；模型目录里给了就用目录里的。 */
export const DEVECO_CONTEXT_WINDOW = 131072
export const DEVECO_MAX_OUTPUT_TOKENS = 32768

/**
 * 种子模型清单。
 *
 * 额度接口返回的 `userHourly.usage` 里带全量模型 id，但那张表混着内部变体
 * （`ux_trunction_check`、`FlowEditor` 这类），不能直接当清单用。这里给一份
 * 实测可对话的种子；真正可用的清单由 `fetchDevecoModels` 从官方 modelConfig
 * 接口拉取，种子只是"拉不到时的兜底"。
 */
export const DEVECO_SEED_MODELS = [
  { id: 'DeepSeek-V4.1-Flash-1017', name: 'DeepSeek V4.1 Flash', reasoning: true, context: 1048576, output: 131072 },
  { id: 'GLM-5.3', name: 'GLM 5.3', reasoning: true, context: 170000, output: 32000 },
]

const ALGORITHM = 'aes-256-gcm'
const KEY_LEN = 32
const KEK_IDS = ['kek-v1', 'kek-v2', 'kek-v3']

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

/** 非负数；上游用 -1 表示"该指标不适用"，一律当没有。 */
function nonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

// ---- 凭据路径 ----

/** DevEco Code 的配置目录（密钥与 token.enc）。 */
export function devecoConfigDir(env = process.env) {
  const explicit = env['DEVECO_CONFIG_DIR']
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim()
  return join(homedir(), '.config', 'deveco')
}

/** DevEco Code 的数据目录（auth.json）。 */
export function devecoDataDir(env = process.env) {
  const explicit = env['DEVECO_DATA_DIR']
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim()
  return join(homedir(), '.local', 'share', 'deveco')
}

// ---- AES-256-GCM 解密 ----

function decryptGcm(key, ivB64, tagB64, cipherB64) {
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(cipherB64, 'base64')), decipher.final()])
}

/** 记录形状校验：不是这个形状就当"没有"，不要让坏文件把插件带崩。 */
function looksSealed(record) {
  return (
    typeof record === 'object' &&
    record !== null &&
    record.algorithm === ALGORITHM &&
    typeof record.version === 'number' &&
    typeof record.ciphertext === 'string' &&
    typeof record.iv === 'string' &&
    typeof record.authTag === 'string'
  )
}

/**
 * `token.dek` 的校验。
 *
 * 它和 auth.json 里的字段记录**不是同一个形状**：DEK 那份把密文放在
 * `encryptedDek` 而不是 `ciphertext`（官方客户端的两个不同编码函数产出的）。
 * 用 looksSealed 判它会一律失败，然后整个登录态被当成"没登录"。
 */
function looksSealedDek(record) {
  return (
    typeof record === 'object' &&
    record !== null &&
    record.algorithm === ALGORITHM &&
    typeof record.version === 'number' &&
    typeof record.encryptedDek === 'string' &&
    typeof record.iv === 'string' &&
    typeof record.authTag === 'string'
  )
}

/** 读 KEK。文件缺失或长度不对都返回 undefined（说明官方客户端还没登录过）。 */
function readKek(configDir, kekId) {
  try {
    const key = readFileSync(join(configDir, 'keys', kekId + '.bin'))
    return key.length === KEY_LEN ? key : undefined
  } catch {
    return undefined
  }
}

/** 解出 DEK（token.dek 里那份）。 */
function readDek(configDir) {
  let record
  try {
    record = JSON.parse(readFileSync(join(configDir, 'token.dek'), 'utf8'))
  } catch {
    return undefined
  }
  if (!looksSealedDek(record)) return undefined
  const kekId = typeof record.kekId === 'string' ? record.kekId : KEK_IDS[0]
  const kek = readKek(configDir, kekId)
  if (kek === undefined) return undefined
  try {
    const dek = decryptGcm(kek, record.iv, record.authTag, record.encryptedDek)
    return dek.length === KEY_LEN ? dek : undefined
  } catch {
    return undefined
  }
}

/** 用 DEK 解一个字段（auth.json 里的 access/refresh、token.enc 里的整份 JWT）。 */
function openField(dek, record) {
  if (!looksSealed(record)) return undefined
  try {
    return decryptGcm(dek, record.iv, record.authTag, record.ciphertext).toString('utf8')
  } catch {
    return undefined
  }
}

/** 解 JWT payload（不验签，只读 claims；用于取 userId / exp / isRealName）。 */
export function parseDevecoJwt(jwt) {
  const parts = String(jwt).split('.')
  if (parts.length !== 3) return undefined
  try {
    const padded = parts[1].replace(/-/gu, '+').replace(/_/gu, '/')
    const pad = 4 - (padded.length % 4)
    const b64 = pad === 4 ? padded : padded + '='.repeat(pad)
    return asRecord(JSON.parse(Buffer.from(b64, 'base64').toString('utf8')))
  } catch {
    return undefined
  }
}

/**
 * 读本机 DevEco Code 登录态。
 *
 * 返回 `{ accessToken, jwt, userId, userName, isRealName, expiresAt }`；
 * 没登录 / 文件缺失 / 解密失败一律返回 undefined。
 */
export function readDevecoAccount(env = process.env) {
  const configDir = devecoConfigDir(env)
  const dataDir = devecoDataDir(env)

  const dek = readDek(configDir)
  if (dek === undefined) return undefined

  // accessToken 在 auth.json 的 deveco.access
  let auth
  try {
    auth = JSON.parse(readFileSync(join(dataDir, 'auth.json'), 'utf8'))
  } catch {
    return undefined
  }
  const devecoAuth = asRecord(asRecord(auth)['deveco'])
  if (devecoAuth['type'] !== 'oauth') return undefined
  const accessToken = openField(dek, devecoAuth['access'])
  if (accessToken === undefined || accessToken === '') return undefined

  // JWT 在 token.enc（整份就是一条 seal 记录）
  let jwt
  try {
    jwt = openField(dek, JSON.parse(readFileSync(join(configDir, 'token.enc'), 'utf8')))
  } catch {
    jwt = undefined
  }
  const claims = jwt === undefined ? undefined : parseDevecoJwt(jwt)

  const isRealName = typeof devecoAuth['isRealName'] === 'boolean' ? devecoAuth['isRealName'] : undefined
  const expiresAt = nonNegative(devecoAuth['expires'])
  const userId = firstString(claims?.['userId'])
  const userName = firstString(claims?.['userName'], claims?.['nickName'])

  return {
    accessToken,
    jwt,
    userId,
    userName,
    isRealName,
    expiresAt,
  }
}

// ---- 请求头 ----

/**
 * 生成一次请求要带的头。
 *
 * `chatId` 用无横线 UUID（官方客户端就是这么生成的，见其 bundle 里
 * `Tc().replaceAll("-","")`）；`sessionId` 每次请求可以不同，官方客户端用
 * `ses_` 前缀。两者都只是关联标识，不参与鉴权。
 */
export function devecoHeaders(accessToken, options = {}) {
  const chatId = options.chatId ?? randomHex32()
  const sessionId = options.sessionId ?? 'ses_' + randomHex20()
  return {
    Authorization: 'Bearer ' + accessToken,
    'Content-Type': 'application/json',
    'Chat-Id': chatId,
    'Session-Id': sessionId,
    lang: options.lang ?? 'en',
  }
}

function randomHex32() {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function randomHex20() {
  const bytes = new Uint8Array(10)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

// ---- 额度 ----

/**
 * 解析 `queryUsageQuota` 的响应。
 *
 * 实测形状：
 *   { code:200, data:{ userHourly:{ enabled:true, nextResetTime, periodHours,
 *       usage:{ "<modelId>": { total, used, remaining } } }, userWeekly:{enabled:false}, ... } }
 *
 * 返回 `{ hourly, weekly, monthly, byModel }`；`enabled:false` 的档位给 undefined。
 */
export function parseDevecoQuota(raw) {
  const body = asRecord(raw)
  const data = asRecord(body['data'])

  const tierOf = (node) => {
    const tier = asRecord(node)
    if (tier['enabled'] !== true) return undefined
    const usage = asRecord(tier['usage'])
    const byModel = {}
    let total = 0
    let used = 0
    let remaining = 0
    let sawAny = false
    for (const [modelId, value] of Object.entries(usage)) {
      const item = asRecord(value)
      const modelTotal = nonNegative(item['total'])
      const modelUsed = nonNegative(item['used'])
      const modelRemaining = nonNegative(item['remaining'])
      if (modelTotal === undefined && modelRemaining === undefined) continue
      byModel[modelId] = {
        total: modelTotal,
        used: modelUsed,
        remaining: modelRemaining,
      }
      // 各模型额度是同一份池子的不同口径（实测每个模型都是同一个数），
      // 所以取最大值当整体，而不是相加——相加会把 5 亿变成 100 亿。
      if (modelTotal !== undefined) total = Math.max(total, modelTotal)
      if (modelUsed !== undefined) used = Math.max(used, modelUsed)
      if (modelRemaining !== undefined) remaining = Math.max(remaining, modelRemaining)
      sawAny = true
    }
    if (!sawAny) return undefined
    return {
      total,
      used,
      remaining,
      periodHours: nonNegative(tier['periodHours']),
      nextResetTime: firstString(tier['nextResetTime']) || undefined,
      byModel,
    }
  }

  const hourly = tierOf(data['userHourly'])
  const weekly = tierOf(data['userWeekly'])
  const monthly = tierOf(data['userMonthly'])
  if (hourly === undefined && weekly === undefined && monthly === undefined) return undefined

  return {
    hourly,
    weekly,
    monthly,
    /** 卡片上"剩余"那一格读这个：优先小时档，没有就退到周/月。 */
    primary: hourly ?? weekly ?? monthly,
  }
}

/** 拉额度。失败返回 undefined，由调用方回退到缓存。 */
export async function fetchDevecoQuota(accessToken, signal) {
  const response = await fetch(DEVECO_BASE + DEVECO_QUOTA_PATH, {
    method: 'POST',
    headers: devecoHeaders(accessToken),
    body: '{}',
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) return undefined
  let body
  try {
    body = await response.json()
  } catch {
    return undefined
  }
  // 网关错误时也会 200，错误在 body 里（errorCode/errorMsg）
  if (asRecord(body)['errorCode'] !== undefined) return undefined
  return parseDevecoQuota(body)
}

// ---- 模型清单 ----

/**
 * 拉官方模型配置。
 *
 * `GET /codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.<ver>`
 * 响应 `{ code:200, body:{ inner_models:[{ model_configs:[{ model_id, context_window, output, ... }] }] } }`
 *
 * 注意这里的 Authorization 也必须是 accessToken（同样的 1000 字符上限）。
 */
export async function fetchDevecoModels(accessToken, signal) {
  const url = DEVECO_BASE + '/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.0.2.6'
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
    },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) return undefined
  let body
  try {
    body = await response.json()
  } catch {
    return undefined
  }
  return parseDevecoModels(body)
}

/**
 * 解析上游的 `reasoning_effort` 字段。
 *
 * 它是一段**字符串化的 JSON**（不是对象）：
 *   '{"level":["low","high","max"],"default":"high"}'
 * 也有模型没有这个字段（`thinking_mode: configurable` 的那种）。
 *
 * 返回 `[{ effort, description }]`，形状与另外两个平台的 `reasoningLevels` 一致；
 * 解析不出来就返回空数组，让卡片不显示这条控件。
 */
function parseDevecoReasoningLevels(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const levels = asArray(asRecord(parsed)['level'])
  const out = []
  for (const level of levels) {
    if (typeof level !== 'string' || level.trim() === '') continue
    // 上游只给标识（low/high/max），没有中文说明；给一句通用描述，
    // 卡片优先用上游那句，没有时用这个。
    out.push({ effort: level.trim(), description: '' })
  }
  return out
}

/** 解析 modelConfig 响应成统一的模型元数据数组。 */
export function parseDevecoModels(raw) {
  const body = asRecord(raw)
  if (nonNegative(body['code']) !== 200) return undefined
  const inner = asRecord(body['body'])
  const groups = asArray(inner['inner_models'])
  const models = []
  for (const group of groups) {
    for (const config of asArray(asRecord(group)['model_configs'])) {
      const item = asRecord(config)
      const id = firstString(item['model_id'])
      if (id === '') continue
      const modalities = asArray(item['input_modalities']).filter((m) => typeof m === 'string')
      const context = nonNegative(item['context_window'])
      const output = nonNegative(item['output'])
      /**
       * 推理档位。
       *
       * 上游给的是 `reasoning_effort` 的**字符串化 JSON**：
       *   '{"level":["low","high","max"],"default":"high"}'
       * 解析失败就当作"没声明档位"，卡片上整条推理控件不出现——比猜一个
       * 默认档位诚实。
       */
      const reasoningLevels = parseDevecoReasoningLevels(item['reasoning_effort'])
      models.push({
        id,
        name: id,
        family: id,
        /** 上游会发 reasoning_content，统一声明支持，让 DSH 收下思考内容。 */
        reasoning: item['thinking_mode'] === 'on' || item['thinking_mode'] === 'configurable',
        toolCall: item['tool_call_mode'] !== 'none',
        supportsImages: modalities.includes('image'),
        ...(reasoningLevels.length === 0 ? {} : { reasoningLevels }),
        /**
         * 字段名必须与另外两个平台完全一致：卡片与适配器读的是
         * `contextWindow` / `maxTokens`，不是上游那套 `context_window` / `output`。
         *
         * 少了 `contextWindow`，卡片上 `compactTokens(undefined)` 会抛异常，
         * 整个设置页白屏——这是实测踩过的。
         */
        contextWindow: context ?? DEVECO_CONTEXT_WINDOW,
        maxTokens: output ?? DEVECO_MAX_OUTPUT_TOKENS,
      })
    }
  }
  return models.length === 0 ? undefined : models
}

// ---- 对话 ----

/**
 * 开一次对话（流式）。
 *
 * 返回 `{ ok:true, stream }` 或 `{ ok:false, failure:{kind,status,message} }`，
 * 形状与 codearts.mjs / officeace.mjs 的两个 open*Chat 一致，便于 shim 统一处理。
 *
 * 实测必须 `stream:true`（`argument stream is false`），所以这里强制覆盖，
 * 不管调用方传了什么。
 */
export async function openDevecoChat(accessToken, body, signal) {
  /**
   * 凭证入参**可能是字符串，也可能是账号档案里的 `deveco` 对象**。
   *
   * shim 的 accounts() 返回的是 `{ id, credential }`，而 `credential` 在
   * index.mjs 里就是 `account.deveco`（一个含 accessToken / jwt / isRealName
   * 的对象）——与码道传 `codeArts` 对象、果办传 `gateway` 对象是同一套约定。
   *
   * 之前这里直接把它拼进头部，得到 `Bearer [object Object]`：上游按无效令牌处
   * 理，返回 200 + 错误 JSON（Deveco 的错误是 200 不是 401），于是"成功开流"，
   * 一个空流被透传给宿主 —— 用户看到的是 `Stream ended without finish_reason`，
   * 而不是"认证失败"。这个 bug 只在走 shim 的真实链路上出现，直接调本模块
   * （传字符串）测不出来。
   */
  const token = typeof accessToken === 'string' ? accessToken : accessToken?.accessToken
  if (typeof token !== 'string' || token === '') {
    return {
      ok: false,
      failure: { kind: 'authentication', status: 401, message: '没有可用的 Deveco 凭证：请先同步登录态。' },
    }
  }
  const payload = { ...body, stream: true }
  let response
  try {
    response = await fetch(DEVECO_MAAS + '/chat/completions', {
      method: 'POST',
      headers: devecoHeaders(token),
      body: JSON.stringify(payload),
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    return { ok: false, failure: { kind: 'server', status: 502, message: String(error) } }
  }

  /**
   * 只有真的是 `text/event-stream` 才能当流交给上层。
   *
   * Deveco 的错误响应也是 **HTTP 200**（错误信息在 body 的 errorCode/error 字段
   * 里），所以不能只看 `response.ok`。把它透传下去会让宿主收到一个不含任何
   * chunk 的流，最终报 `Stream ended without finish_reason` —— 一句与真实原因
   * 无关的话。这里把错误体读出来，交给 classifyDevecoFailure 翻译。
   */
  const contentType = response.headers.get('content-type') ?? ''
  if (response.ok && response.body !== null && contentType.includes('text/event-stream')) {
    return { ok: true, stream: response.body }
  }

  const text = await response.text().catch(() => '')
  return { ok: false, failure: classifyDevecoFailure(response.status, text) }
}

/**
 * 把上游失败翻成 shim 认的种类。
 *
 * 与 disguise.mjs 的分类同一套词汇：authentication / hard_credit / concurrency /
 * client / server。这里只处理 deveco 特有的几种错误串。
 */
export function classifyDevecoFailure(status, text) {
  /**
   * Deveco 的错误有两种壳，都是 HTTP 200：
   *   认证面：{ errorCode: 5002, errorMsg: "..." }
   *   推理面：{ error: { message: "...", type: "BadRequest", code: "400" } }
   * 先把真正的 message 抠出来，否则拿整段 JSON 去匹配正则，命中率很低。
   */
  const raw = String(text ?? '')
  let message = raw
  try {
    const parsed = JSON.parse(raw)
    const errorNode = parsed?.error
    if (typeof errorNode === 'string') message = errorNode
    else if (typeof errorNode?.message === 'string') message = errorNode.message
    else if (typeof parsed?.errorMsg === 'string') message = parsed.errorMsg
    else if (typeof parsed?.message === 'string') message = parsed.message
  } catch {
    /* 不是 JSON 就按原文匹配 */
  }
  if (/real-name|realName|实名/iu.test(message)) {
    return { kind: 'authentication', status: 401, message: 'DevEco Code 需要完成华为实名认证后才能使用内置模型。' }
  }
  if (/sign in|not logged in|未登录|unauthor/iu.test(message)) {
    return { kind: 'authentication', status: 401, message: '请先在 DevEco Code 里登录华为账号。' }
  }
  if (/authorization length is greater than 1000/iu.test(message)) {
    // 用错令牌了（拿了 JWT 而不是 accessToken），属于插件自身问题，重试无益。
    return { kind: 'authentication', status: 401, message: '令牌类型不对：请用 accessToken 而不是 JWT。' }
  }
  if (/quota|insufficient|余额|额度/iu.test(message)) {
    return { kind: 'hard_credit', status: 402, message: 'DevEco Code 额度已用尽。' }
  }
  if (status === 401 || status === 403) {
    return { kind: 'authentication', status, message: message.slice(0, 300) }
  }
  if (status === 429) {
    return { kind: 'concurrency', status, message: message.slice(0, 300) }
  }
  if (status >= 400 && status < 500) {
    return { kind: 'client', status, message: message.slice(0, 300) }
  }
  return { kind: 'server', status: status >= 500 ? status : 502, message: message.slice(0, 300) }
}

/**
 * SSE 透传。
 *
 * **一个字节都不改**，原样转发。
 *
 * 实测原始流（2026-12-14）已经是完全标准的两段式：
 *
 *   id: 0
 *   data: {"choices":[{"delta":{"role":"assistant"}}],"usage":{...}}
 *   （空行）
 *   id: 1
 *   data: {"choices":[{"delta":{"content":"…"}}],...}
 *   …
 *   data: {"choices":[{"delta":{},"finish_reason":"stop"}],...}
 *   data: {"choices":[],"usage":{...},"system_fingerprint":"vllm-…"}
 *   data: [DONE]
 *
 * 之前这里逐行重组（跳过 `id:` 行、每行补 `\n\n`、末尾再补一个 `[DONE]`），
 * 结果是把**空行**也当成事件吐了出去，还在 `[DONE]` 后面又追加一个 —— 宿主
 * 解析到流结束却没见到 `finish_reason`，报 `Stream ended without finish_reason`，
 * 整轮失败。
 *
 * 教训：上游已经说 OpenAI 的时候，不要再"整理"它。
 * 与 officeace.mjs 的 passthroughSse 是同一个做法。
 */
export async function* passthroughDevecoSse(stream) {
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
