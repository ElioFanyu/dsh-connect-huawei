/**
 * 自动签到的**纯逻辑**（不碰网络、不碰文件）。
 *
 * 形状照 dsh-connect-workbuddy 的 `auto-checkin.ts` 抄，因为那套已经被线上踩过一遍：
 * 本地日切、逐步退避、逐账号 done 集、完成日转心跳、状态不是今天就不报汇总。
 *
 * ## 为什么"今天"必须是本地日，而不是 UTC 日
 *
 * 两个平台的上游都按**用户本地午夜**重置签到（果办 bonus 记录的 expired_time 就是
 * 当天 15:59:59Z = 次日 00:00 北京时间；码道活动窗口同理）。按 UTC 切日会在北京时间
 * 08:00 认为"新的一天开始了"，于是同一份奖励会被尝试第二次，或者当天明明还能领
 * 却被判定"今天做完了"。
 *
 * ## 为什么失败要退避、而且退避有"尾态"
 *
 * 首重试要快（瞬时的网络抖动几秒就恢复），尾部要慢（上游整体故障时不该每分钟探一次）。
 * 尾态（`AUTO_CHECKIN_TAIL_MS`）持续到日切为止。
 *
 * ## 为什么要一个"全做完"之后的心跳
 *
 * 定时器一旦停掉，就再没有东西能发现"日期翻页了"——功能会在第一天之后静默死亡。
 * 所以 `nextDelayMs` 在 `pending === 0` 时返回 `undefined`，由调用方改排一个
 * `AUTO_CHECKIN_IDLE_MS` 的心跳。
 *
 * @module dsh-connect-huawei/auto-checkin
 */

/** 失败后的重试节奏（毫秒）：先快后慢。 */
export const AUTO_CHECKIN_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000]

/** 退避用尽后的稳定重试间隔。 */
export const AUTO_CHECKIN_TAIL_MS = 30 * 60_000

/** 当天全部完成后的心跳间隔（只为了在日切时醒来）。 */
export const AUTO_CHECKIN_IDLE_MS = 30 * 60_000

/** 本地日历日 `YYYY-MM-DD`。用本地 getter，不用 toISOString（那是 UTC）。 */
export function localDayKey(nowMs) {
  const date = new Date(nowMs)
  return `${date.getFullYear()}-${`${date.getMonth() + 1}`.padStart(2, '0')}-${`${date.getDate()}`.padStart(2, '0')}`
}

/** 一天里什么都还没做时的状态。 */
export function emptyAutoCheckinState(day) {
  return { day, doneKeys: [], scopeSize: 0, failures: 0 }
}

/**
 * 把一次尝试的逐账号结果折进当天状态。
 *
 * - `doneKeys` **跨尝试累积**：一批里成功了一半，下次只补失败的那几个；
 * - `failures` 计**连续**失败，只要这次有任何进展就清零（否则一次成功之后
 *   退避仍停在 15 分钟，直到日切）。
 *
 * @param {{day: string, doneKeys: string[], scopeSize: number, failures: number, lastAttemptAtMs?: number, lastError?: string}} previous
 * @param {{key: string, status: 'claimed'|'already'|'failed'|'skipped', message?: string}[]} rows
 */
export function foldAttempt(previous, rows, nowMs, scopeSize = previous.scopeSize) {
  const done = new Set(previous.doneKeys)
  let progressed = false
  const failures = []
  for (const row of rows) {
    if (row.status === 'claimed' || row.status === 'already') {
      if (!done.has(row.key)) {
        done.add(row.key)
        progressed = true
      }
      continue
    }
    if (row.status === 'failed') failures.push(row.message ?? row.key)
  }
  const nextFailures = progressed ? 0 : previous.failures + (failures.length > 0 ? 1 : 0)
  return {
    day: previous.day,
    doneKeys: [...done],
    scopeSize,
    failures: nextFailures,
    lastAttemptAtMs: nowMs,
    ...(failures.length === 0 ? {} : { lastError: failures[0] }),
  }
}

/** 下一次尝试的等待毫秒；`undefined` = 今天没活了。 */
export function nextDelayMs(state, pending) {
  if (pending === 0) return undefined
  if (state.failures >= AUTO_CHECKIN_BACKOFF_MS.length) return AUTO_CHECKIN_TAIL_MS
  return AUTO_CHECKIN_BACKOFF_MS[Math.max(0, state.failures)]
}

/** 现在是不是该跑一次。`pending === 0` 不是"该跑"，是"没活"。 */
export function isDue(state, pending, nowMs) {
  if (pending === 0) return false
  if (state.lastAttemptAtMs === undefined) return true
  const delay = nextDelayMs(state, pending)
  if (delay === undefined) return false
  return nowMs - state.lastAttemptAtMs >= delay
}

/** 卡片上的汇总（只依赖状态：分母是当天第一次尝试时记下的）。 */
export function summarizeAutoCheckin(state) {
  const inScope = Math.max(0, state.scopeSize)
  const done = Math.min(state.doneKeys.length, inScope)
  return {
    done,
    total: inScope,
    pending: Math.max(0, inScope - done),
    ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
  }
}

/**
 * 今天的汇总；状态不是今天的就返回 `undefined`。
 *
 * 这不是礼貌性的检查：状态只在跑过之后才更新，而"今天全做完"之后下一次醒来要
 * 30 分钟。新的一天头半小时里内存里还躺着**昨天**的状态，把它当今天汇报会在
 * 00:08 就宣布"今日 N 个全部已签"，而下面每一行都写着未签到。
 */
export function todaySummary(state, nowMs) {
  if (state === undefined || state.day !== localDayKey(nowMs)) return undefined
  return summarizeAutoCheckin(state)
}

/**
 * 这次该处理哪些账号：当天集合里还没有的。
 *
 * `key` 是 `platform:id`；同一台机器上两个平台各有一套账号，也是各自去各自的
 * 上游签到，所以必须分开记。
 *
 * @param {{key: string, platform: 'codearts'|'officeace'}[]} targets
 */
export function pendingTargets(targets, state) {
  const done = new Set(state.doneKeys)
  return targets.filter((target) => !done.has(target.key))
}
