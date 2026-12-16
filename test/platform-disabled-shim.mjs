/**
 * 「平台关掉之后不能再发请求」——shim 那一层的守卫。
 *
 * 2.3.3 起顶栏那个方框就是"启用该平台"。关掉之后光靠 adapter 交空目录还不够：
 * 会话里可能还留着已经选好的那个模型（选择器不刷新、或者用户手填了 model id），
 * 而额度是按账号花的——悄悄转发等于"我关了它，它还在烧我的积分"。
 *
 * 这份测试真的起一个 shim（随机端口）去打它，钉住四件事：
 *   1. 关闭的平台：`/chat/completions` 与 `/models` 一律 400 `platform_disabled`；
 *   2. 错误文案要说明怎么恢复，且**不含**任何会让宿主判成凭证问题的字样
 *      （403/503 + 401/403 字样是这条路线上踩过的坑，见 shim.mjs 开头）；
 *   3. 关闭的平台连 `accounts()` 都不该被调用——守卫在取号之前；
 *   4. 开着的平台行为不变（`/models` 正常 200），未知路径仍是 404。
 */
import { createShim } from '../lib/shim.mjs'

const LABELS = { codearts: '码道 CodeArts', officeace: '果办 OfficeAce', deveco: 'Deveco Code' }

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

/** 记录 accounts() 被问过哪些平台：守卫若在取号之前，关闭的平台不会出现在这里。 */
const asked = []
const shim = createShim({
  accounts: (platform) => {
    asked.push(platform)
    return []
  },
  platformEnabled: (platform) => platform !== 'officeace',
  platformLabel: (platform) => LABELS[platform] ?? platform,
})

await shim.ready
const base = shim.baseUrl()
const bearer = { authorization: 'Bearer ' + shim.token() }
const call = (path, init = {}) => fetch(base + path, { ...init, headers: { ...bearer, ...(init.headers ?? {}) } })

// ---- 1. 关闭的平台：chat 被挡 ----
const chat = await call('/officeace/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'glm-5.4', messages: [] }),
})
const chatBody = await chat.json()
check('关闭平台的 chat 返回 400（不是 403/503）', chat.status === 400, `status=${chat.status}`)
check('错误码是 platform_disabled', chatBody.error?.code === 'platform_disabled', JSON.stringify(chatBody))
check(
  '文案说清"哪个平台 + 怎么恢复"',
  typeof chatBody.error?.message === 'string' &&
    chatBody.error.message.includes('果办 OfficeAce') &&
    chatBody.error.message.includes('启用'),
  chatBody.error?.message,
)
check(
  '文案不夹带会被误判成凭证问题的字样',
  !/API 密钥|Credentials|401|403/u.test(chatBody.error?.message ?? ''),
  chatBody.error?.message,
)

// ---- 2. 关闭的平台：/models 也被挡 ----
const models = await call('/officeace/v1/models')
check('关闭平台的 /models 同样 400', models.status === 400, `status=${models.status}`)
await models.json()

// ---- 3. 关闭的平台连取号都不该发生 ----
check('守卫在取号之前（accounts 没被问过 officeace）', !asked.includes('officeace'), JSON.stringify(asked))

// ---- 4. 开着的平台行为不变 ----
const openModels = await call('/codearts/v1/models')
const openBody = await openModels.json()
check('开着的平台 /models 仍是 200', openModels.status === 200, `status=${openModels.status}`)
check('开着的平台确实取过号', asked.includes('codearts'), JSON.stringify(asked))
check('空账号时清单为空数组（不是报错）', Array.isArray(openBody.data) && openBody.data.length === 0, JSON.stringify(openBody))

// ---- 5. 未知路径与缺凭证的既有行为 ----
const unknown = await call('/nope/v1/models')
check('未知平台仍是 404', unknown.status === 404, `status=${unknown.status}`)
await unknown.json()
const noBearer = await fetch(base + '/codearts/v1/models')
check('缺 Bearer 仍是 401', noBearer.status === 401, `status=${noBearer.status}`)
await noBearer.json()

await shim.close()

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')