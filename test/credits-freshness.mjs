/**
 * 「积分和官方客户端不同步」的回归闸门（2.3.1）。
 *
 * 症状：果办客户端里是 1453，插件卡片停在 2294（三天前的缓存快照）。
 * 根因有三层，这个测试把它们各自钉住：
 *
 *   1. 客户端只在「积分缺数字」时才补刷 live；缓存里永远有旧数字 → 永远不补刷。
 *      现在按 `creditsFetchedAt` 的年龄判断（`CREDITS_STALE_MS`）。
 *   2. 三个平台的 live 读并发落盘：各自"读盘 → 合并 → 写盘"，后写的把先写的新值
 *      覆盖回旧值。现在所有落盘走同一条 Promise 队列（`persistCreditsCache`）。
 *   3. 同一平台的 live 读可能被三个入口同时触发（后台踢 / 显式刷新 / ?live=1）。
 *      现在按平台合并成一个 in-flight Promise（`liveCreditsInFlight`）。
 */
import { readFileSync } from 'node:fs'

const indexSource = readFileSync(new URL('../lib/index.mjs', import.meta.url), 'utf8')
const clientSource = readFileSync(new URL('../lib/client/index.js', import.meta.url), 'utf8')

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

// ---- 服务端：并发与落盘 ----
check(
  '同一平台的 live 读会合并成一个 in-flight Promise',
  /const inflight = liveCreditsInFlight\.get\(platform\)/.test(indexSource) &&
    /liveCreditsInFlight\.set\(platform, task\)/.test(indexSource),
)
check(
  '积分缓存写盘是串行队列（不再各自读盘-合并-写盘）',
  /let creditsPersistQueue = Promise\.resolve\(\)/.test(indexSource) &&
    /function persistCreditsCache\(\)/.test(indexSource) &&
    /creditsPersistQueue = creditsPersistQueue\s*\n?\s*\.then/.test(indexSource),
)
check(
  'live 分支不再直接 writeCreditsCache 合并 previous',
  !/writeCreditsCache\(\{ byAccount: \{ \.\.\.previous, \.\.\.byAccount \} \}\)/.test(indexSource),
)
check(
  '每份读数都盖 fetchedAt（三个平台统一）',
  /typeof raw\.fetchedAt === 'number'/.test(indexSource) && /fetchedAt: Date\.now\(\) \}/.test(indexSource),
)
check(
  '/refresh-credits 支持只刷指定平台',
  /creditsMode: 'live', platforms/.test(indexSource) && /creditsPlatforms\.includes\(platform\)/.test(indexSource),
)

// ---- 客户端：按年龄补刷 ----
check('客户端定义了过期阈值', /const CREDITS_STALE_MS = 60_000/.test(clientSource))
check(
  'creditsStale 用 creditsFetchedAt 的年龄判断',
  /Date\.now\(\) - at > CREDITS_STALE_MS/.test(clientSource) && /row\.creditsFetchedAt/.test(clientSource),
)
check(
  '首屏与轮询都会在过期时补刷（不再只看 credits === undefined）',
  /if \(!creditsStale\(snapshot\)\) return/.test(clientSource) &&
    /if \(creditsStale\(snapshot\)\) await refreshCreditsOnce\(\)/.test(clientSource),
)
check(
  '胶囊只补刷自己所属的平台',
  /JSON\.stringify\(\{ platform \}\)/.test(clientSource),
)
check(
  '卡片标出读取时刻（读取于 HH:MM）',
  /'pool\.creditsReadAt'/.test(clientSource) && /creditsReadAt/.test(clientSource) && /clockOf\(account\.credits\.fetchedAt\)/.test(clientSource),
)

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
