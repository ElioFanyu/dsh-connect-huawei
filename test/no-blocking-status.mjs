/**
 * 「点了就卡」的回归闸门。
 *
 * 这条问题的根因不是某个接口慢，而是**结构**：`statusSnapshot()` 里有网络
 * （每账号一次云端往返），而几乎每个写路由的返回值都带着一份快照。于是"改一个
 * 勾选 / 点保存"要等全部账号的积分重新拉一遍，两个平台就是好几秒起步。
 *
 * 修法是让 `statusSnapshot()` 默认走缓存（零网络），只有明确要刷新时才走 live。
 * 这个测试就钉住这条约定：以后再有人顺手写回 `await statusSnapshot()`，
 * 这里会先红，而不是等用户抱怨"界面又卡了"。
 */
import { readFileSync } from 'node:fs'

const indexSource = readFileSync(new URL('../lib/index.mjs', import.meta.url), 'utf8')

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

// 1. 绝对不能出现「无参 statusSnapshot()」——那等于默认走 live（历史行为）。
//    注释里的说明不算（它们正是解释这条改动为什么存在）。
const codeOnly = indexSource
  .split(/\r?\n/)
  .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
  .join('\n')
const bareCalls = [...codeOnly.matchAll(/statusSnapshot\(\s*\)/g)].length
check('没有无参 statusSnapshot() 调用（默认必须带 creditsMode）', bareCalls === 0, `found ${bareCalls}`)

// 2. live 只允许出现在三处：/status?live=1、/refresh-credits、后台刷新。
const liveCalls = [...indexSource.matchAll(/creditsMode:\s*'live'/g)].length
check('live 读只出现在明确刷新的位置（≤3 处）', liveCalls <= 3, `found ${liveCalls}`)

// 3. 后台刷新有 TTL 与并发闸门。
check(
  '后台积分刷新受 TTL 限制（不会轮询一次打一轮上游）',
  /CREDITS_REFRESH_TTL_MS/.test(indexSource) && /creditsRefreshAt/.test(indexSource),
)
check('同一平台同时只有一个后台刷新在跑', /creditsRefreshing/.test(indexSource))

// 4. 逐账号并发读，不是串行 for-await。
check(
  'live 读用 Promise.allSettled 并发（不是逐账号 await）',
  /Promise\.allSettled\(\s*platformAccounts\.map/.test(indexSource),
)

// 5. 缓存路径里不许出现 fetch。
const cacheBranch = indexSource.slice(
  indexSource.indexOf("if (options.mode !== 'live')"),
  indexSource.indexOf('const byAccount = {}', indexSource.indexOf("if (options.mode !== 'live')") + 10),
)
check('缓存分支里没有任何网络调用', cacheBranch.length > 0 && !/fetch\(/.test(cacheBranch))
check('缓存分支里不读凭据管理器（不起 PowerShell）', cacheBranch.length > 0 && !/ensureOfficeAceIam|readCredentialRaw/.test(cacheBranch))

// 6. 账号档案读盘被记忆化（否则每次快照都读一次 7KB 文件）。
const storeSource = readFileSync(new URL('../lib/store.mjs', import.meta.url), 'utf8')
check(
  'AccountStore.load() 首次之后直接返回内存 document',
  /async load\(\)\s*\{[\s\S]{0,400}if \(this\.document !== undefined\) return this\.document/.test(storeSource),
)

// 7. 客户端首屏先读缓存快照，再按需补一次积分。
const clientSource = readFileSync(new URL('../lib/client/index.js', import.meta.url), 'utf8')
check('客户端首屏不直接请求 live 状态', !/status\?live=1/.test(clientSource))
check(
  '客户端按读取时刻判断要不要补刷（缺积分 或 fetchedAt 超龄）',
  /refresh-credits/.test(clientSource) &&
    /creditsStale/.test(clientSource) &&
    /CREDITS_STALE_MS/.test(clientSource) &&
    /creditsFetchedAt/.test(clientSource),
)

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
