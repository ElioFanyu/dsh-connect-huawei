/**
 * 卡片里的偏好：模型勾选、逐模型图片输入开关、账号池开关。
 *
 * ## 为什么不用宿主 settings
 *
 * 上游项目（dsh-huawei-connect）把这些写进 settings 的 `huawei-connect` 命名空间，
 * 代价是每次改形状都要处理迁移，而且 settings 的写入在 Windows 上会因为文件占用
 * 失败（卡片上表现为"保存了但没生效"）。这三份数据都只被本插件自己读，放在
 * 插件自己的目录里最直接：一次写入、立刻生效、卸载即清。
 *
 * ## 形状
 *
 *   {
 *     version: 1,
 *     enabledModels: { codearts: string[], officeace: string[] },   // 空 = 该平台不限制
 *     imageModels:   { codearts: { [id]: boolean }, officeace: {…} }, // 覆盖上游的 supports_images
 *     poolEnabled:   string[],                                       // 出现在这里 = 该平台启用账号池
 *     poolMembers:   { codearts: string[], officeace: string[] },    // 空 = 全部账号参与轮转
 *     accountOrder:  { codearts: string[], officeace: string[] },    // 手动排序（卡片里的 ↑↓）
 *     hiddenPlatforms: string[],                                     // 出现在这里 = 不进模型选择器
 *   }
 *
 * 语义与 adapter.mjs 的过滤一致：enabledModels 存的是"允许出现的模型"，不是黑名单。
 *
 * @module dsh-connect-huawei/prefs
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const PREF_PLATFORMS = ['codearts', 'officeace', 'deveco']

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

function cleanList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '' || seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
  }
  return out
}

/** 逐模型布尔覆盖表；只保留 true/false，其余丢掉。 */
function cleanBoolMap(value) {
  const source = asRecord(value)
  const out = {}
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry === 'boolean') out[key] = entry
  }
  return out
}

/** 逐模型字符串表（推理档位用）；只保留非空字符串。 */
function cleanTextMap(value) {
  const source = asRecord(value)
  const out = {}
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry === 'string' && entry.trim() !== '') out[key] = entry.trim()
  }
  return out
}

/** 逐模型上下文预算表；只保留正整数，其余丢掉。 */
function cleanBudgetMap(value) {
  const source = asRecord(value)
  const out = {}
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0) out[key] = Math.floor(entry)
  }
  return out
}

export function emptyPrefs() {
  return {
    version: 1,
    /**
     * 模型限制清单：**null = 不限制，[] = 一个都不选，数组 = 只这些**。
     *
     * 2.2.2 之前 `[]` 同时表示"不限制"，卡片上「全不选」保存后选择器反而列出全部模型。
     */
    enabledModels: { codearts: null, officeace: null },
    imageModels: { codearts: {}, officeace: {} },
    /**
     * 逐模型的上下文预算覆盖：`模型 id -> 窗口 token 数`。
     *
     * 表里没有的模型用 `disguise.mjs` 里的保守声明值（CONTEXT_WINDOW，262144）。
     * 卡片上 200K / 500K / 1M / 默认 四档单选写的就是这里：选「默认」= 删掉这一项，
     * 之后插件调整默认窗口时这一档会跟着变，不会把旧数字固化在配置里。
     */
    contextBudgets: { codearts: {}, officeace: {} },
    /**
     * 逐模型的默认推理档位：`模型 id -> effort`。
     *
     * 表里没有 = 用上游声明的 `defaultReasoningLevel`；上游也没声明就用该模型
     * 声明档位里的**中间那一档**（不是最弱的一档——选最弱会让"我没指定档位"变成
     * "我要最省的那档"，那是替用户做决定）。
     */
    defaultEfforts: { codearts: {}, officeace: {} },
    poolEnabled: [],
    /**
     * 参与轮转的账号 id。
     *
     * `null` = 不限制（该平台全部账号参与）；数组 = 只有列出的这些参与，
     * **空数组 = 一个都不参与**。
     *
     * 这两种"空"必须分开：卡片上有「全选」和「全不选」两个按钮，如果空数组
     * 同时表示"不限制"，点「全不选」就会被读成"全部放开"——正好相反。
     */
    poolMembers: { codearts: null, officeace: null },
    accountOrder: { codearts: [], officeace: [] },
    /**
     * 在卡片上被**关闭**的平台（顶栏每一格的「启用」复选框）。
     *
     * 出现 = 这个平台被关掉了，两个作用面同时生效：
     *   1. 整组模型不出现在 DSH 的模型选择器里（adapter 交空目录）；
     *   2. 请求不再转发（shim 回 400 `platform_disabled`，即使会话里还留着旧选择）。
     * 账号、凭证、勾选的模型、积分读数一概保留，卡片照常能进、能改、随时能再打开。
     *
     * 存"关闭清单"而不是"启用清单"：新增平台（2.3.0 的 Deveco 就是临时加的）默认
     * 应当是可见的，一次漏初始化不该把它默默藏掉。
     *
     * 它与 `poolEnabled`（账号池开关，在「账号」页签里）是两件事：池开关只决定
     * "单个号服务"还是"轮转换号"，关掉它模型照样该能选、请求照样转发。1.x–2.3.1
     * 把这两件事挤在顶栏同一个没有标签的方框上，于是用户取消勾选码道之后，码道的
     * 模型仍然挂在他的模型选择器里。
     */
    hiddenPlatforms: [],
    /**
     * 自动签到开关。
     *
     * 默认**开**：这是用户明确要的行为（"包括自动签到"）。它是唯一一个会自动
     * 帮用户点上游"领取"按钮的功能，所以卡片上必须有可见开关与今日进度，
     * 关掉时后台一行请求都不发。
     */
    autoCheckin: true,
  }
}

/** 成员清单：null 保留，数组去重，坏值退回 null（= 不限制）。 */
function cleanMemberList(value) {
  if (value === null) return null
  if (!Array.isArray(value)) return null
  return cleanList(value)
}

/**
 * 成员清单的**读取**规则，含旧格式迁移。
 *
 * 1.0.x 里成员清单只有"数组"一种形状，空数组表示"不限制"。1.1 起改成
 * `null` = 不限制、`[]` = 一个都不参与，于是旧文件里的 `[]` 必须按**旧语义**
 * 读成 null——否则老用户升级后会突然发现账号池一个号都不选，池直接空转。
 *
 * 判断依据是文件里有没有 `poolMembersVersion` 标记：有就按新语义读，没有就是旧档。
 */
function readMemberList(value, migrated) {
  if (value === null) return null
  if (!Array.isArray(value)) return null
  const list = cleanList(value)
  // 旧档的空数组 = 不限制；新档的空数组 = 一个都不选。
  if (!migrated && list.length === 0) return null
  return list
}

/** 把任意读到的值规范成完整形状；坏字段各自退回默认，不影响其它字段。 */
export function normalizePrefs(raw) {
  const base = emptyPrefs()
  const record = asRecord(raw)
  const enabled = asRecord(record['enabledModels'])
  const images = asRecord(record['imageModels'])
  const order = asRecord(record['accountOrder'])
  const members = asRecord(record['poolMembers'])
  const budgets = asRecord(record['contextBudgets'])
  const efforts = asRecord(record['defaultEfforts'])
  const migrated = record['poolMembersVersion'] === 2
  const enabledMigrated = record['enabledModelsVersion'] === 2
  for (const platform of PREF_PLATFORMS) {
    {
    const value = enabled[platform]
    if (value === null || value === undefined) {
      // 旧档（没有 enabledModelsVersion）里的空数组按"不限制"读，避免升级后选择器突然空掉。
      base.enabledModels[platform] = null
    } else {
      const list = cleanList(value)
      base.enabledModels[platform] = !enabledMigrated && list.length === 0 ? null : list
    }
  }
    base.imageModels[platform] = cleanBoolMap(images[platform])
    base.accountOrder[platform] = cleanList(order[platform])
    base.poolMembers[platform] = readMemberList(members[platform], migrated)
    base.contextBudgets[platform] = cleanBudgetMap(budgets[platform])
    base.defaultEfforts[platform] = cleanTextMap(efforts[platform])
  }
  base.poolEnabled = cleanList(record['poolEnabled']).filter((entry) => PREF_PLATFORMS.includes(entry))
  base.hiddenPlatforms = cleanList(record['hiddenPlatforms']).filter((entry) => PREF_PLATFORMS.includes(entry))
  base.autoCheckin = typeof record['autoCheckin'] === 'boolean' ? record['autoCheckin'] : base.autoCheckin
  return base
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 偏好档：串行读改写，避免并发保存互相覆盖。
 *
 * 与账号档案一样用"临时文件 + rename"，Windows 上直接覆写正在被读的文件会拿到
 * EPERM（杀毒/索引器持有句柄）。
 */
export class PrefsStore {
  constructor(path) {
    this.path = path
    this.value = undefined
    this.queue = Promise.resolve()
  }

  async load() {
    if (this.value !== undefined) return this.value
    this.value = normalizePrefs(await readJson(this.path))
    return this.value
  }

  current() {
    return this.value ?? emptyPrefs()
  }

  async mutate(fn) {
    const run = this.queue.then(async () => {
      if (this.value === undefined) await this.load()
      // 内存里的档已经是新语义，规范化时必须带版本标记——否则空数组会被
      // 旧档迁移规则再读成 null，「全不选」就永远写不进去。
      const draft = normalizePrefs({ ...JSON.parse(JSON.stringify(this.value)), poolMembersVersion: 2 })
      const result = await fn(draft)
      this.value = normalizePrefs({ ...draft, poolMembersVersion: 2 })
      await this.flush()
      return result
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async flush() {
    const path = this.path
    const temporary = path + '.tmp-' + process.pid
    await mkdir(dirname(path), { recursive: true })
    // 落盘时带上语义版本：下次读回来就知道 `[]` 是"一个都不选"而不是旧档的"不限制"。
    const payload = { ...this.value, poolMembersVersion: 2 }
    await writeFile(temporary, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, path)
  }
}
