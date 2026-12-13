/**
 * 「勾选哪些模型」的语义：**null = 不限制 / [] = 一个都不选 / 数组 = 只这些**。
 *
 * 这条区分是 2.2.3 修的："保存后所有模型都显示"的直接原因就是旧语义里
 * `[]` 既表示"没限制"又表示"全不选"，于是卡片上点「全不选」保存之后，
 * 选择器反而列出全部模型。
 */
import {
  enabledListFor,
  isPlatformRecord,
  normalizeEnabledModels,
  withPlatformList,
} from '../lib/enabled.mjs'

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

// ---- 三态读取 ----
check('null => 不限制', enabledListFor({ officeace: null }, 'officeace') === null)
check('[] => 一个都不选', Array.isArray(enabledListFor({ officeace: [] }, 'officeace')) && enabledListFor({ officeace: [] }, 'officeace').length === 0)
check('数组 => 只这些', enabledListFor({ officeace: ['a', 'b'] }, 'officeace').join(',') === 'a,b')
check('缺字段 => 不限制', enabledListFor({}, 'officeace') === null)

// ---- 新形状识别（值可以是 null）----
check('isPlatformRecord 接受 null 值', isPlatformRecord({ codearts: null, officeace: ['a'] }) === true)
check('isPlatformRecord 拒绝扁平数组', isPlatformRecord(['a', 'b']) === false)

// ---- 规范化：新档与旧档 ----
const fresh = normalizeEnabledModels({ codearts: null, officeace: [] }, undefined, undefined, true)
check('新档：null 保留为 null', fresh.codearts === null)
check('新档：[] 保留为"一个都不选"', Array.isArray(fresh.officeace) && fresh.officeace.length === 0)

const legacy = normalizeEnabledModels({ codearts: [], officeace: ['x'] }, undefined, undefined, false)
check('旧档：空数组按"不限制"读（避免升级后选择器突然空掉）', legacy.codearts === null)
check('旧档：非空数组照常保留', legacy.officeace.join(',') === 'x')

const flat = normalizeEnabledModels(['m1', 'm2'], { codearts: ['m1'], officeace: ['m2'] })
check('旧扁平数组按平台拆开', flat.codearts.join(',') === 'm1' && flat.officeace.join(',') === 'm2')
const emptyFlat = normalizeEnabledModels([], {})
check('旧扁平空数组 => 两边都不限制', emptyFlat.codearts === null && emptyFlat.officeace === null)

// ---- 单平台替换 ----
const replaced = withPlatformList({ codearts: ['a'], officeace: null }, 'officeace', [])
check('替换成 [] 时保留"全不选"语义', Array.isArray(replaced.officeace) && replaced.officeace.length === 0)
check('替换时另一个平台原样保留', replaced.codearts.join(',') === 'a')
const unrestricted = withPlatformList({ codearts: ['a'], officeace: ['b'] }, 'officeace', null)
check('替换成 null 时回到"不限制"', unrestricted.officeace === null)

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
