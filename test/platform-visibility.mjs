/**
 * 「在模型选择器里显示该平台」这条开关的存储语义。
 *
 * 用户报的现象：把码道顶栏那个方框（其实是**账号池开关**）取消勾选，会话的模型
 * 选择器里码道那一整组还在。根因是那之前根本没有"平台可见性"这件事——池开关只管
 * 单号/轮转。2.3.2 把它补成独立的一份偏好：`hiddenPlatforms`。
 *
 * 这份测试钉住四件事：
 *   1. 默认值 = 空清单（= 全部可见）。老用户升级后不该有任何平台被默默藏掉。
 *   2. 只认识平台的 id：手写进 prefs.json 的错值不该被当真。
 *   3. 去重。
 *   4. 它和「模型勾选三态」互不影响——关掉可见性不改清单，重新打开模型原样回来。
 */
import { emptyPrefs, normalizePrefs } from '../lib/prefs.mjs'

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

// ---- 默认值 ----
check('缺字段 => 空清单（全部可见）', Array.isArray(normalizePrefs(undefined).hiddenPlatforms) && normalizePrefs(undefined).hiddenPlatforms.length === 0)
check('空对象 => 空清单', normalizePrefs({}).hiddenPlatforms.length === 0)
check('坏值（字符串）=> 空清单', normalizePrefs({ hiddenPlatforms: 'codearts' }).hiddenPlatforms.length === 0)
check('坏值（对象）=> 空清单', normalizePrefs({ hiddenPlatforms: { codearts: true } }).hiddenPlatforms.length === 0)

// ---- 只认真平台、去重 ----
const cleaned = normalizePrefs({ hiddenPlatforms: ['codearts', 'codearts', 'nope', '', 'officeace'] }).hiddenPlatforms
check('去重后只留唯一的 id', cleaned.length === 2, JSON.stringify(cleaned))
check('未知平台被丢掉', !cleaned.includes('nope'), JSON.stringify(cleaned))
check('已知平台保留', cleaned.includes('codearts') && cleaned.includes('officeace'), JSON.stringify(cleaned))

// ---- 与模型勾选互不影响 ----
const hiddenWithModels = normalizePrefs({
  version: 1,
  enabledModels: { codearts: [], officeace: ['glm-5.4'] },
  hiddenPlatforms: ['deveco'],
  enabledModelsVersion: 2,
})
check('隐藏平台不动模型清单：[] 仍是"一个都不选"', Array.isArray(hiddenWithModels.enabledModels.codearts) && hiddenWithModels.enabledModels.codearts.length === 0)
check('隐藏平台不动模型清单：其它平台原样', hiddenWithModels.enabledModels.officeace.join(',') === 'glm-5.4')
check('隐藏清单本身正确', hiddenWithModels.hiddenPlatforms.join(',') === 'deveco')

// ---- emptyPrefs 每次都是新的（共享数组会让"关掉一个平台"扩散到所有实例）----
const first = emptyPrefs()
first.hiddenPlatforms.push('codearts')
check('emptyPrefs 返回新数组（不与全局共享）', emptyPrefs().hiddenPlatforms.length === 0)

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')