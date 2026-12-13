/**
 * 华为云请求签名（SDK-HMAC-SHA256）。
 *
 * 两个平台都要它，只是签的位置不同：
 *   - 码道 CodeArts：聊天、模型、积分三处接口，必须 x-auth-token + AK/SK 签名同时在
 *     场。官方 IDE 里只写 x-auth-token，是因为它走进程内通道；本插件是直连，只带
 *     token 会被 APIG 拒成 APIG.0301 decrypt token fail（实测）。
 *   - 果办 OfficeAce：模型网关用 Basic(appKey:appSecret)，而订阅/额度这类开放接口
 *     同样要 AK/SK 签名。
 *
 * canonical request 必须与华为云服务端逐字节一致，否则报
 * "Incorrect IAM authentication information"，且不会告诉你差在哪个字段。这里的排列
 * 规则（header 小写、按 key 升序、query 值也排序、path 每段 encodeURIComponent 且以
 * / 结尾）全部按实测复现，改动前请先用 probe 脚本核对。
 *
 * @module dsh-huawei-connect/sign
 */
import { createHash, createHmac } from 'node:crypto'

const ALGORITHM = 'SDK-HMAC-SHA256'
const ALGORITHM_V11 = 'V11-HMAC-SHA256'

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex')
}

function hmacHex(key, message) {
  return createHmac('sha256', key).update(message).digest('hex')
}

/** 华为云 X-Sdk-Date 格式：20060102T150405Z（UTC，无分隔符、无毫秒）。 */
export function sdkDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  )
}

/** 每一段单独 encode，且规整为以 / 结尾（华为云对空段也保留）。 */
function canonicalUri(pathname) {
  let out = pathname.split('/').map((segment) => encodeURIComponent(segment)).join('/')
  if (!out.endsWith('/')) out += '/'
  return out
}

/** query 按 key 排序，同 key 的多个值也排序。 */
function canonicalQuery(search) {
  if (search === '') return ''
  const params = new URLSearchParams(search)
  const keys = [...new Set(params.keys())].sort()
  const parts = []
  for (const key of keys) {
    for (const value of params.getAll(key).sort()) {
      parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value))
    }
  }
  return parts.join('&')
}

/**
 * 给一组请求头补上签名四件套：X-Sdk-Date、X-Sdk-Content-Sha256、
 * X-Security-Token（有才带）、Authorization。
 *
 * 返回**新的**头对象：调用方传给 fetch 的必须是这一份，因为 Authorization 里的
 * SignedHeaders 与实际发出的头必须完全对应，少一个都会被拒。
 */
export function signHuaweiRequest(options) {
  const { method, url, body = '', credentials, now } = options
  const parsed = new URL(url)
  const xSdkDate = sdkDate(now)
  const payloadHash = sha256Hex(body)

  const headers = {
    ...(options.headers ?? {}),
    'X-Sdk-Date': xSdkDate,
    'X-Sdk-Content-Sha256': payloadHash,
  }
  if (typeof credentials.securityToken === 'string' && credentials.securityToken !== '') {
    headers['X-Security-Token'] = credentials.securityToken
  }

  // Host 不在 headers 里（fetch 禁止手设），但签名必须包含它。
  const entries = Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value).trim()])
  entries.push(['host', parsed.host])
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

  let canonicalHeaders = ''
  const signedNames = []
  for (const [key, value] of entries) {
    canonicalHeaders += key + ':' + value + '\n'
    signedNames.push(key)
  }
  const signedHeaders = signedNames.join(';')

  const canonicalRequest = [
    String(method).toUpperCase(),
    canonicalUri(parsed.pathname),
    canonicalQuery(parsed.search.replace(/^\?/u, '')),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const stringToSign = [ALGORITHM, xSdkDate, sha256Hex(canonicalRequest)].join('\n')
  const signature = hmacHex(credentials.secretAccessKey, stringToSign)

  headers['Authorization'] =
    ALGORITHM + ' Access=' + credentials.accessKeyId + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature
  return headers
}

/** 果办模型网关的认证形态：Basic base64(appKey:appSecret)。 */
export function huaweiBasicAuth(appKey, appSecret) {
  return 'Basic ' + Buffer.from(appKey + ':' + appSecret, 'utf8').toString('base64')
}

/**
 * 华为云 IAM **V11** 签名（`V11-HMAC-SHA256`）。
 *
 * 为什么需要第二套：果办的两个地址面对算法是分工的，不是二选一——
 *
 *   - `agentarts.<region>.myhuaweicloud.com`（订阅资源、SKU）认上面那个
 *     `SDK-HMAC-SHA256`，用 V11 会被拒成 `APIGW.0301 failed parse aksk format`；
 *   - `modelgw-*.officeace.<region>.huaweicloud-agentarts.com`（`/v1/subscription`、
 *     `/v1/model-token-rates`、`/v1/subscription/activity-detail`、
 *     `/v1/subscription/bonus/claim`）反过来：只认 V11，用 SDK 会被拒成
 *     `APIG.0624 Unsupported signature algorithm: SDK-HMAC-SHA256`。
 *
 * ## 与标准 IAM V11 的差异（逐字节对过官方客户端实现）
 *
 * canonical request 是本函数里唯一"不能按通用文档想当然"的地方，四处都与常见
 * 实现不同，全部按官方客户端实测复现：
 *
 *   1. 各段用 **换行** 连接，但 canonical headers 每行已是 `name:value`，
 *      整体再补一个换行——于是 signed headers 前会出现**连续两个换行**；
 *   2. path 每段单独 encode 并补尾斜杠（`/v1/subscription` → `/v1/subscription/`）；
 *   3. 派生签名密钥是**两步 HMAC 且第一步用 accessKey 当 key、secret 当数据**，
 *      第二步的数据是 `scope + 0x01`，结果是十六进制串（不是 Buffer）；
 *   4. Authorization 的 scope 是 `<yyyymmdd>/<region>/apic`，服务名固定 `apic`。
 *
 * 少任何一条，服务端只会回 `verify ak sk signature fail`，不会告诉你差在哪。
 *
 * @param {{method: string, url: string, body?: string, regionId?: string,
 *   credentials: {accessKeyId: string, secretAccessKey: string, securityToken: string, projectId?: string}}} options
 * @returns {Record<string, string>} 可直接交给 fetch 的头
 */
export function signHuaweiRequestV11(options) {
  const { method, url, body = '', credentials, regionId = 'cn-southwest-2' } = options
  const parsed = new URL(url)
  const date = sdkDate(options.now)

  let uri = (parsed.pathname || '/')
    .split('/')
    .map((segment) => encodeURIComponent(decodeURIComponent(segment)))
    .join('/')
  if (!uri.endsWith('/')) uri += '/'

  const queryEntries = []
  parsed.searchParams.forEach((value, key) => queryEntries.push([key, value]))
  queryEntries.sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)))
  const query = queryEntries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')

  const headerMap = {
    host: parsed.host,
    'x-sdk-date': date,
    'x-security-token': credentials.securityToken,
    ...(credentials.projectId === undefined || credentials.projectId === ''
      ? {}
      : { 'x-project-id': credentials.projectId }),
    ...(body === '' ? {} : { 'content-type': 'application/json' }),
  }
  const names = Object.keys(headerMap).sort()
  const headerBlock = names.map((name) => `${name}:${headerMap[name]}`).join('\n') + '\n'
  const payloadHash = sha256Hex(body)
  const canonicalRequest = [String(method).toUpperCase(), uri, query, headerBlock, names.join(';'), payloadHash].join('\n')

  const scope = `${date.slice(0, 8)}/${regionId}/apic`
  const stringToSign = [ALGORITHM_V11, date, scope, sha256Hex(canonicalRequest)].join('\n')
  const first = createHmac('sha256', credentials.accessKeyId).update(credentials.secretAccessKey).digest()
  const signingKey = createHmac('sha256', first)
    .update(Buffer.concat([Buffer.from(scope, 'utf8'), Buffer.from([1])]))
    .digest()
    .subarray(0, 32)
    .toString('hex')
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')

  return {
    'X-Sdk-Date': date,
    'X-Security-Token': credentials.securityToken,
    ...(credentials.projectId === undefined || credentials.projectId === ''
      ? {}
      : { 'X-Project-ID': credentials.projectId }),
    ...(body === '' ? {} : { 'Content-Type': 'application/json' }),
    Authorization:
      ALGORITHM_V11 +
      ' Credential=' +
      credentials.accessKeyId +
      '/' +
      scope +
      ', SignedHeaders=' +
      names.join(';') +
      ', Signature=' +
      signature,
  }
}
