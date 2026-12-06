# 重启后的验收清单（2.0.0）

重启 DSH 之后，按顺序核对下面几条。每一条都对应一次真实的协议行为，不是"看起来对"。

## 1. 选择器里的模型名带倍率

打开模型选择器，果办那一栏应当出现：

```
GLM-5.3 · x0.79
GLM-5.2 · x0.70
GLM-5.3-Flash · x0.08
Kimi-K3 · x2.38
Kimi-K3.1-Pro-Highspeed · x3.25
DeepSeek-V4-Flash-0731 · x0.27
DeepSeek-V4.1-Flash · x0.18
DeepSeek-V4.1-Flash-1017 · x0.18
openPangu-2.1-Pro · x0.07
Auto · x0.18
快速 · x0.18
均衡 · x0.18
极致 · x0.79
```

码道那一栏**没有倍率后缀**（上游不提供），这是对的，不是没实现。

命令行核对（不用开界面）：

```sh
curl -s http://127.0.0.1:<端口>/plugins/dsh-connect-huawei/status \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);for(const r of j.platforms){console.log('---',r.platform,r.ratesKnown,'rates, source',r.ratesMeta?.source);for(const m of r.models.models.slice(0,15))console.log(' ',m.displayName,JSON.stringify(m.rate))}})"
```

判据：果办 `ratesKnown` 应为 13，`ratesMeta.source` 为 `control+cloud`，`conflicts` 为空。

## 2. 时段折扣

`GLM-5.2` 的徽章只在 21:00–08:00（北京时间）出现，价格从 0.70 变 0.49。
白天看到 `GLM-5.2 · x0.70` 且**没有**徽章是正确行为。

## 3. 预置四档真能用

在选择器里选「快速」发一句话。它能正常回答（实际调用的是
`deepseek-v4.1-flash-1017`，卡片第二段会写出这一行）。
1.4.0 里这四个档位发出去是 `ModelArts.81009`。

## 4. 测试与测速

模型行右侧两个按钮：

- **测试**：真的发一次 `max_tokens: 1` 的请求。成功时行下显示
  「XXX 可用，NNN ms 内返回了内容」。
- **测速**：显示「首字节 NNN ms · 约 N tok/s」。

两者都走本地 shim，因此与真实对话是同一条链路（含账号池换号、凭证续期）。

## 5. 签到

果办「账号」栏底部有「每日签到」。今天已领过时按钮是灰的、显示
「今天已领 50 积分」；未领时可点。它**不会自动领**。

## 6. 码道仍然需要重新登录

码道的 refresh token 已过期（`STS5.1806 invalid refresh token: 'refresh code has expired'`），
这是 1.4.0 之前就存在的状态，与本次改动无关。要用码道请在卡片上点「扫码登录」。
