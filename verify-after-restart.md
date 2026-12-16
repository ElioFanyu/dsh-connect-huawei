# 重启后的验收清单（2.2.0）

每一条都对应一次真实的上游行为，不是"看起来对"。0.1 与 0.2 是 2.2.0 的核心改动。

## 0. 插件被加载

**设置 → 华为双平台** 这一页存在，左侧导航有它的图标。

## 0.1 果办额度（关键验证：把果办桌面端**关掉**再看）

1. 完全退出果办桌面端（托盘 → 退出），确认任务管理器里没有 `OfficeAceServiceHost.exe`。
2. 打开卡片的「果办」tab。

判据：**积分一栏有真实数字**（例如 `剩余 500 / 共 500`），不是「—」或
「读不到果办本机会话」。

背景：2.1.0 之前积分只走本机控制面（`https://127.0.0.1:3004`），桌面端一关就读不到。
2.2.0 起改用账号里的 IAM 凭证直接调云端 `/v1/subscription`。

如果这里仍然读不到，先确认账号档案里有云端凭证：

```powershell
node -e "const a=require(process.env.DSH_HOME+'/.dsh-connect-huawei/accounts.json');const k=Object.keys(a.accounts).find(x=>x.startsWith('officeace:'));const o=a.accounts[k].officeAce;console.log('iam:', !!o.iam, 'expires:', o.iam && o.iam.expiresAt)"
```

`iam: true` 才对。为 `false` 就打开果办桌面端 → 点卡片上的「同步登录态」，它会从
Windows 凭据管理器重新读一份。

## 0.2 自动签到

账号 tab 底部「每日签到」块：右侧是**自动签到开关**（默认开），下面一行是今日进度。

判据（第二天早上看最直观）：

- 开关打开时显示「今日：已签 2/2」或「今日：2 个全部已签」；
- 关掉开关后那行变成「自动签到已关闭」，并且**不再有新的领取请求**
  （可以在卡片上点「立即签到」对照，手动那条仍然可用）。

状态文件在 `~/.dsh/.dsh-connect-huawei/auto-checkin.json`，`doneKeys` 里每个平台
一条才是真的签到了：

```powershell
Get-Content "$env:DSH_HOME\.dsh-connect-huawei\auto-checkin.json" -Raw
```

## 1. 选择器里的模型名带倍率

打开模型选择器，果办那一栏应当出现（倍率是**时刻的函数**，白天/夜间数字不同）：

```
GLM-5.3 · x0.79
GLM-5.2 · x0.70
GLM-5.3-Flash · x0.08
Kimi-K3 · x2.38
Kimi-K3.1-Pro-Highspeed · x3.25
DeepSeek-V4-Flash-0731 · x0.27
DeepSeek-V4.1-Flash · x0.18
openPangu-2.1-Pro · x0.07
Auto / 快速 / 均衡 / 极致
```

码道那一栏**没有倍率后缀**（上游不提供），这是对的。

## 2. 时段折扣

`GLM-5.2` 的徽章只在 21:00–08:00（北京时间）出现，价格从 0.70 变 0.49。
白天看到 `GLM-5.2 · x0.70` 且**没有**徽章是正确行为。倍率现在取自云端
`/v1/model-token-rates` 的 `credit_cost_rules`，与官方客户端的时段口径同源。

## 3. 预置四档真能用

在选择器里选「快速」发一句话（实际调用 `deepseek-v4.1-flash-1017`）。

## 4. 测试与测速

模型行右侧两个按钮：**测试**（发一次 `max_tokens: 1`）、**测速**（首字节 + tok/s）。

## 5. 码道签到

账号 tab 底部同一块签到区，切到「码道」tab 时状态行读的是码道的
`/v1/ops/delivery` 活动（`triggerEvent = user.login`）。

判据：`~/.dsh/.dsh-connect-huawei/auto-checkin.json` 里出现
`codearts:<账号 id>`。若显示「码道当前没有 USER_LOGIN 类型的签到活动」，
说明该账号的套餐不在签到活动范围内（例如 token 套餐），不是插件故障。

## 6. 码道需要重新扫码登录（**本次已知**）

`~/.dsh/.dsh-connect-huawei/accounts.json` 里码道那条 oauth 的 refresh_token
在联调时被用掉了一次（上游单次有效，轮换后的令牌没有写回），所以它现在无法续期。
现存的 STS 还能用到过期为止（约 14:46），之后请点卡片上的「扫码登录」重新授权。
重新登录后 `origin` 会变成 `login`，续期走 `store.saveRefreshed`，不会再丢令牌。

---

## 7. 平台开关（2.3.3）

顶栏每个平台一格，右侧是带「**启用**」文字的复选框，默认勾上。

判据：

1. 取消勾选「码道」→ 会话的模型选择器里**码道整组立刻消失**（不用重启、不用点「保存」：
   开关直接写 `hiddenPlatforms`，adapter 每次 `listModels` 重算）；
2. 同一个开关关掉后，**请求也不再转发**。拿一个还引用着码道模型的会话发一句话，应当看到
   `码道 CodeArts 已经在 dsh-connect-huawei 的设置卡片里关闭……`（HTTP 400 `platform_disabled`），
   而不是「API 密钥无效」；
3. 关掉之后重新扫码/同步、积分读数、逐模型勾选全都照旧；再勾上，原来选着的模型原样回来；
4. 「账号」页签里的**启用账号池**是另一件事：关掉它只是不轮转、只用单个账号，
   模型照样可选、请求照样发。`~/.dsh/.dsh-connect-huawei/prefs.json`：
   - 关掉平台 → `hiddenPlatforms` 里有该平台；
   - 关掉账号池 → `poolEnabled` 里没有该平台。

「模型」页签里，平台被关掉时顶部会出现一行说明，模型列表照旧列出（可以先在这里挑好，
再回去把平台打开）。汇总行三态分明：「不限制：该平台全部模型都开放」/
「一个都没选：该平台的模型不会出现在选择器里」/「已勾选 N 个」。

---

### 关于 `/status` 的 401

Web 路由默认要求认证（DSH 0.2.2-rc.2 起），插件注册路由时没写 `auth`，所以缺省
`required`。桌面端凭据是浏览器 Cookie：卡片的 `fetch` 带 Cookie，页面里正常；
裸 `curl` 拿到 **401** 是认证拦下的，不是路由没注册（未注册路径是 **404**）。
