/**
 * 图标必须是**单色线稿**，而不是带色板的位图。
 *
 * 2.2.4 之前导航图标是一张 data-URI 图片：蓝色圆角底板 + 白杠 + 绿勾，在设置页
 * 左侧一列单色线稿里格外扎眼，而且图片是独立文档、拿不到 `currentColor`，换到
 * 深色主题就会有一半看不清。
 *
 * 这个测试盯三件事：
 *   1. 图标是内联 `<svg>`，描边用 `currentColor`（所以能跟随主题）；
 *   2. 里面没有硬编码的品牌色 / 渐变底板；
 *   3. 客户端源码里不再有 base64 位图图标常量。
 */
import { readFileSync } from 'node:fs'

const clientSource = readFileSync(new URL('../lib/client/index.js', import.meta.url), 'utf8')
const svgSource = readFileSync(new URL('../icon.svg', import.meta.url), 'utf8')

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failed += 1
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n     ${detail}`}`)
  }
}

// ---- 内联字形 ----
check('存在内联字形构造函数', /const iconGlyph = \(size, strokeWidth\) =>/.test(clientSource))
check('字形描边取 currentColor', /stroke: 'currentColor'/.test(clientSource))
check(
  '字形内容是"两个平台 + 一条汇入路由"（两条横杠 + 一个点）',
  (clientSource.match(/h\('rect', \{ x: [\d.]+, y: [\d.]+, width: [\d.]+, height: [\d.]+, rx: [\d.]+ \}\)/g) ?? []).length >= 2 &&
    /h\('circle', \{ cx: 12, cy: 20\.4, r: 1\.9, fill: 'currentColor', stroke: 'none' \}\)/.test(clientSource),
)

// ---- 不再有位图 ----
check('客户端不再有 base64 data-URI 图标', !/data:image\/svg\+xml;base64/.test(clientSource))
check('导航图标不再是 <img>', !/className: 'dsm-hwc-nav-icon',\s*\n\s*style: \{\s*\n\s*width/.test(clientSource.split('settings.section.icon')[1] ?? ''))
check('标题栏图标不再是 <img>', !/h\('img', \{ className: 'dsm-hwc-card-icon'/.test(clientSource))

// ---- 无品牌色 ----
const brandColors = ['#2f6df6', '#1b3fb8', '#4ade80', '#0b2a12', '#dfe8ff', 'url(#hw-bg)']
const found = brandColors.filter((color) => clientSource.includes(color) || svgSource.includes(color))
check('图标里没有残留的品牌色 / 渐变底板', found.length === 0, found.join(', '))

// ---- icon.svg 同款单色 ----
check('icon.svg 仍是单色线稿（无渐变）', !svgSource.includes('linearGradient'))
check('icon.svg 用中性灰（浅深主题都看得见）', /stroke="#8a8f98"/.test(svgSource))
check('icon.svg 无底板矩形', !/<rect width="(?:128|64|44)/.test(svgSource))

if (failed > 0) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')