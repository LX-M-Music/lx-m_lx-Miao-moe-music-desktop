# 用户源脚本协议 v3.0.0

> 状态：2027-01-01 定稿，随 LX-M Next 的新框架一起落地。
> 参考实现：`src/main/modules/userApi/renderer/preload.js`（Electron 正本）、
> `desktop/src-tauri/resources/sandbox/host.js`（Tauri 宿主）。

## 为什么要换

v2 已经让脚本在初始化时上报 `sources`（平台 → 支持的动作 / 音质），但宿主拿一张**写死的表**
（`supportActions` / `supportQualitys`）去过滤它：

- 新平台、新音质档位要改宿主才能用，音源自己说了不算；
- 表里的音质是按平台写死的（`kw` 没有 `master`、`mg` 没有 `atmos`），音源实际支持什么被宿主的猜测限制；
- 宿主与音源各有一份能力认知，容易对不上。

参考 Cloudy（`nya-owo/cloudy`）的 `Source` 接口：**能力由音源声明，主程序只做校验，不做猜测**
（它的 `Can("lyrics")` + `Info.Qualities`）。v3 就是把 LX 的用户源协议往这个方向挪一步。

## v3 改了什么

### 1. 新增 `lx.declare(info)`

脚本在初始化阶段声明自己的能力，语义比「把声明塞进 `inited`」清楚：

```js
const { EVENT_NAMES, request, on, send, version, utils, declare } = globalThis.lx

declare({
  sources: {
    wy: { actions: ['musicUrl', 'lyric', 'pic'], qualitys: ['128k', '320k', 'flac', 'flac24bit'] },
    tx: { actions: ['musicUrl'], qualitys: ['128k', 'flac'] },
  },
})
```

声明是**可选**的：不声明的脚本按 v2 的老路走（`lx.send(EVENT_NAMES.inited, { sources })` 仍然认）。

### 2. 宿主不再用写死的表当天花板

- 旧行为：宿主按 `supportActions[平台]` / `supportQualitys[平台]` 过滤脚本声明的能力。
- 新行为：宿主只做**合法性校验** ——
  - 平台必须在已知平台集合内（`kw/kg/tx/wy/mg/local`）；
  - 动作必须在已知动作集合内（`musicUrl/lyric/pic`）；
  - 音质必须是合法的**全局**档位（`128k/320k/flac/flac24bit/hires/atmos/atmos_plus/master`），
    不再按平台区分 —— 平台差异由音源自己声明，宿主不猜。
- 声明里没有的平台 → 该平台不支持这个源（UI 里不出现）。

### 3. `lx.version` 变成 `'3.0.0'`

脚本可以据此判断宿主提供哪些能力：

```js
if (version >= 3) declare({ sources: { ... } })
```

v2 脚本读到的还是同一个 `lx.version` 字段，只是值变了 —— 它不用这个字段，不受影响。

## 这是个开放协议

协议本身是**公开规范**，任何人都可以据此实现音源脚本：

- 规范文档：本文（`doc/user-api-protocol-v3.md`）
- 类型定义：`src/common/types/userApiScript.d.ts` —— 拷进自己的脚本项目就有
  `globalThis.lx` 的完整类型提示（`declare` / `request` / `utils` …）
- 参考实现：Electron 正本 `src/main/modules/userApi/renderer/preload.js`
  与 Tauri 宿主 `desktop/src-tauri/resources/sandbox/host.js`，两边规则一致

宿主对协议只做**合法性校验**，不掺入自己的策略；能力由音源声明，界面按声明显示。

## 兼容性

| | v2 脚本 | v3 脚本 |
|---|---|---|
| `lx` 接口 | 全都有 | 全都有 + `declare` |
| 声明方式 | `lx.send('inited', { sources })` | `lx.declare({ sources })`（推荐），旧的也认 |
| 能力过滤 | 宿主写死的表 | 宿主只校验合法性 |
| `lx.version` | `'2.0.0'` | `'3.0.0'` |

**老脚本不用改一行就能继续跑**，只是它们声明的音质档位不再被按平台裁剪。

## 宿主给音源的保证

1. 声明只影响**这个源自己**：不会污染别的源，也不会改全局设置。
2. 声明是纯数据，宿主不会执行它带来的任何东西（不 eval、不当 URL 用）。
3. 声明在初始化之后不再生效（`lx.declare` 在已初始化后 reject），避免音源运行时改能力导致 UI 状态漂移。
4. 声明内容会被主程序存进用户源记录（`user_api.json` 的 `sources` 字段），
   重启后仍然有效 —— 声明是音源的属性，不是运行时的临时状态。

## 迁移路径

- 宿主先按 v3 规则校验，但对**没有声明**的脚本继续用 v2 的写死表兜底；
- 等生态里大部分脚本改成 `declare` 之后，再把写死的表降级成「默认建议值」。
- LX-M Next 的 Tauri 宿主（`host.js`）与 Electron 正本保持同一套规则，两边行为一致。
