# DSH Connect Huawei

Bring Huawei's two model platforms into [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH):
**CodeArts (码道)** for coding and **OfficeAce (果办)** for office work. Both appear in the DSH model
picker, each with accounts, credit balances, per-model selection and an image-input switch.

Since 2.2.0 there are two more things worth knowing:

- **OfficeAce credits, rates and check-in state are readable without the desktop app running** —
  the plugin talks to the cloud control plane directly (IAM-signed). The local control plane is only
  a fallback when the desktop app happens to be open.
- **Both platforms have a daily check-in, and auto check-in is on by default** (claims once a day per
  account that has a credential, with per-account backoff).

The protocol layer is a rewrite of [`wang111928/dsh-huawei-connect`](https://github.com/wang111928/dsh-huawei-connect) (MIT);
the card layout follows [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) (MIT).

## Differences from the upstream project

| | upstream dsh-huawei-connect | this plugin |
|---|---|---|
| Page | single-column reading flow | workbuddy card skeleton: icon header + two-provider bar + panel tabs |
| Preference storage | host settings (`huawei-connect` namespace) | the plugin's own `prefs.json` |
| Credits | first account only | per account, one row each |
| Pool membership | every account participates | per-account checkboxes |
| Account order | none | manual ↑↓, used as fallback order when the pool is on |
| Image capability | trusts upstream `supports_images` | per-model override |
| Model names and rates | raw model ids, no rates | OfficeAce: display names + rates (with time-of-day discounts), cross-validated against the billing list; CodeArts: upstream provides no rates, so none are shown |
| Concurrency slots | mentioned in prose | a dedicated column with `used / limit` |
| Check-in | none | both platforms: manual "check in now" + auto check-in (per account, local-day, backoff) |
| OfficeAce credit source | local control plane (desktop app required) | cloud first (no desktop needed), local control plane as fallback |
| Platform switch | none — models are always in the picker | one "enabled" box per platform in the top bar: off removes the whole group from the picker and stops forwarding its requests, keeping accounts and credentials. The account pool switch lives under the Accounts tab and is independent of it |

The host-side protocol work (signing, OAuth, shim, failure classification, request disguise) is carried
over from upstream verbatim — that is empirically derived knowledge, not something to rewrite casually.

## Install

```sh
# when this directory is already inside the profile
dsh plugin --profile <profile> add file:/absolute/path/dsh-connect-huawei
```

On DSH Desktop, use **Settings → Plugins → install from local directory** and point it at this folder.

## Requirements

- DeepSeek Harness `>=0.3.0-rc.1 <0.4.0-0` (tested on `0.3.0-rc.1`; for 0.2.x use 2.0.0)
- Node.js `^24.22.3 || >=26.13.1` (matches the DSH 0.3.0 engine requirement)
- OfficeAce requires Windows (Windows Credential Manager); CodeArts is cross-platform
- CodeArts: sign in once with the CodeArts desktop app; OfficeAce: the desktop app must run on Windows and be signed in

After installing, open **Settings → 华为双平台** (listed in the left navigation with other plugins),
click **同步登录态 (sync login state)**, and pick models in the model selector.

## Using the card

The two cells in the top bar are the two platforms; the switch on the right is that platform's **account pool**:

- **Off** (default) = single-account mode. One account serves every request; failures are reported as-is.
- **On** = account pool. Picks among the selected accounts by health, and only rotates when the failure is one a different account can fix.

Panel tabs:

- **Accounts**: table (credits / state / concurrency slot), rotation membership, ↑↓ ordering, test, remove.
- **Models**: which models appear in the picker (none checked = no restriction), per-model image switch, search and filters.
- **Capabilities**: CodeArts concurrency explanation with current occupancy, plus forwarding-layer notes.
- **Diagnostics**: what this card actually read, handy for bug reports.

## Where model names and rates come from

OfficeAce has two independent sources, both readable in practice:

| Source | Endpoint | Provides | Requires |
|---|---|---|---|
| Official model plaza | desktop `GET /api/maas-models` | Chinese display names, context length, reasoning levels, image capability | the OfficeAce desktop app running (otherwise names fall back to gateway ids) |
| Billing list (cloud) | `GET {modelgw}/v1/model-token-rates` | full coefficients + **time-of-day discount rules**, every model | only the account's IAM credential |

When both sources cover a model, the coefficients **must** match; if they do not, the card marks
「倍率不一致」 and keeps the one the official client uses. When only one source has a coefficient it is
shown as-is, without cross-validation.

Rates are a **function of time**: `glm-5.2` is 0.70 during the day and 0.49 at night. Evaluation happens
on the host side, so a badge never keeps yesterday's price across a period boundary; what gets persisted
is the rule, not the evaluated result.

**CodeArts has no rates** because upstream does not provide them: `GET /v1/model/builtin` returns
model_id / model_name / model_desc / supports_images / enable and no price field, and Huawei publishes
no equivalent rate endpoint for CodeArts. So nothing is appended to those model names — no guessing,
no `1.00`, and no borrowing OfficeAce rates (the two platforms bill differently).

### The four OfficeAce "preset" entries

`Auto / 快速 / 均衡 / 极致` are **presets**, not models; the gateway rejects those ids
(`ModelArts.81009 ... does not exist`). The official client translates them in-process, and the mapping
lives in its frontend bundle:

```
auto     -> deepseek-v4.1-flash-1017
fast     -> deepseek-v4.1-flash-1017
balanced -> deepseek-v4.1-flash-1017
extreme  -> glm-5.3
```

This plugin copies that table and translates before the request leaves the shim, so the four presets
**actually work** here, and the card shows which model is really being called.

### Why some models sit in a collapsed group

The gateway `GET /v2/models` is **not** an availability list: it returns everything deployed upstream,
including internal variants such as `-router` / `-a3` / `-bnt` / `-test` / `-qianfan`, most of which
return 404 or 403. Availability is therefore governed by the **official model plaza**, with the gateway
used only for metadata such as context length; models missing from the plaza are marked
「未在官方模型广场确认」 and collapsed by default — neither passed off as usable nor silently dropped.

Models marked `status: "disabled"` by upstream never appear in the picker; the diagnostics panel lists them.

## Known limitations

- CodeArts requests are signed with `SDK-HMAC-SHA256`. If a local forwarding layer rewrites request
  bodies (e.g. `billion-context`), let it pass through untouched:
  `{"resign":{"sdk-hmac-sha256":{"passthrough":true}}}` or `BILI_RESIGN_PASSTHROUGH=1`, otherwise every
  turn fails.
- CodeArts allows at most 3 concurrent sessions per account, released after roughly one minute; signing
  in a second account in the card doubles that.
- OfficeAce credits/rates/check-in go through the **cloud** (IAM credential from the account, STS rotates
  roughly daily). Once the STS expires: with the desktop app running the local control plane takes over;
  otherwise the card reports a cloud read failure and one click on **sync login state** re-reads
  provider-state (and auto-renews once).
- OfficeAce display names, image capability and reasoning levels still come from the desktop model plaza;
  without the desktop app, names fall back to gateway ids (rates are unaffected).
- Credit endpoints on both platforms are account-level totals only — there is no per-request cost detail.
  The number in the card is a balance, not this turn's spend.

## Performance notes (2.2.1)

`/status` serves a cached snapshot with **zero network I/O**; a background refresh (120s TTL, one
in-flight refresh per platform, parallel per-account reads) keeps it current. Only
`GET /status?live=1` and `POST /refresh-credits` block on upstream. Credential reads from Windows
Credential Manager batch every chunk into a single PowerShell call (16.3s → 4.2s), and an expired
OfficeAce STS is renewed through OAuth first (≈0.3s) instead of re-reading the credential store.

## License

MIT. The protocol implementation and request disguise derive from `wang111928/dsh-huawei-connect` (MIT);
the card visuals derive from `dingminhua/dsh-connect-workbuddy` (MIT, Copyright (c) 2026 LaoDing).
