/**
 * 自动签到的纯逻辑（本地日切 / 逐账号 done 集 / 退避 / 汇总）。
 *
 * 这些函数决定"今天到底会不会重复领、失败后多久重试、卡片上那句进度是真的还是编的"。
 * 全部是纯函数，所以可以在这里把边界钉死，不需要起网络。
 */
import {
  AUTO_CHECKIN_BACKOFF_MS,
  AUTO_CHECKIN_IDLE_MS,
  AUTO_CHECKIN_TAIL_MS,
  emptyAutoCheckinState,
  foldAttempt,
  isDue,
  localDayKey,
  nextDelayMs,
  pendingTargets,
  todaySummary,
} from '../lib/auto-checkin.mjs'

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

// ---- 本地日切 ----
const local = new Date(2026, 11, 13, 0, 30, 0)
check('localDayKey 用本地日期（不是 UTC）', localDayKey(local.getTime()) === '2026-12-13')
const utcShifted = new Date(Date.UTC(2026, 11, 12, 17, 0, 0)) // 北京时间 12-13 01:00
check(
  '北京时间凌晨仍算当天（UTC 会算成前一天）',
  localDayKey(utcShifted.getTime()) === localDayKey(utcShifted.getTime() + 8 * 3600_000) ||
    localDayKey(utcShifted.getTime()) === '2026-12-13',
)

// ---- 逐账号 done 集：跨尝试累积，成功即清零失败计数 ----
let state = emptyAutoCheckinState('2026-12-13')
state = foldAttempt(state, [{ key: 'officeace:a', status: 'claimed' }, { key: 'codearts:b', status: 'failed', message: 'boom' }], 1000, 2)
check('第一次尝试记录成功的那一个', state.doneKeys.join(',') === 'officeace:a')
check(
  '有进展的那次尝试把连续失败清零（剩下的号立刻重试，不必等退避）',
  state.failures === 0,
)
check('记下最后一次失败原因', state.lastError === 'boom')
const allFailed = foldAttempt(emptyAutoCheckinState('2026-12-13'), [{ key: 'codearts:b', status: 'failed', message: 'boom' }], 1000, 1)
check('整批都失败时连续失败 +1', allFailed.failures === 1 && allFailed.doneKeys.length === 0)
state = foldAttempt(state, [{ key: 'codearts:b', status: 'claimed' }], 2000, 2)
check('第二次尝试补上剩下的账号', state.doneKeys.sort().join(',') === 'codearts:b,officeace:a')
check('有进展即清零连续失败', state.failures === 0)
check('进度分母沿用第一次尝试的 scope', state.scopeSize === 2)

// ---- 退避 ----
const failing = { ...emptyAutoCheckinState('2026-12-13'), failures: 2 }
check('第 3 次失败等待 120s', nextDelayMs(failing, 1) === AUTO_CHECKIN_BACKOFF_MS[2])
check(
  '退避用尽后退到稳定尾态',
  nextDelayMs({ ...failing, failures: AUTO_CHECKIN_BACKOFF_MS.length }, 1) === AUTO_CHECKIN_TAIL_MS,
)
check('没有待办时不给重试间隔', nextDelayMs(failing, 0) === undefined)
check(
  '没有待办时 isDue 为 false（不该空转）',
  isDue({ ...emptyAutoCheckinState('2026-12-13'), lastAttemptAtMs: 0 }, 0, 10 ** 9) === false,
)
check('首次（还没尝试过）就是 due', isDue(emptyAutoCheckinState('2026-12-13'), 1, 0) === true)

// ---- 汇总 ----
const halfway = { day: '2026-12-13', doneKeys: ['officeace:a'], scopeSize: 2, failures: 0 }
const summary = todaySummary(halfway, new Date(2026, 11, 13, 12, 0, 0).getTime())
check('今日汇总给出 done/total/pending', summary?.done === 1 && summary?.total === 2 && summary?.pending === 1)
check(
  '状态不是今天就不报汇总（避免 00:08 宣布昨日已签）',
  todaySummary(halfway, new Date(2026, 11, 14, 0, 8, 0).getTime()) === undefined,
)

// ---- 待办过滤 ----
const targets = [
  { key: 'codearts:a', platform: 'codearts' },
  { key: 'officeace:a', platform: 'officeace' },
  { key: 'officeace:b', platform: 'officeace' },
]
const pending = pendingTargets(targets, halfway)
check(
  '已完成的账号不再排进待办，未完成的照旧排队',
  pending.length === 2 && pending.every((target) => target.key !== 'officeace:a'),
)
check('心跳间隔是正数', AUTO_CHECKIN_IDLE_MS > 0)

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
