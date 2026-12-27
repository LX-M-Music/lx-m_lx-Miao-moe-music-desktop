# QMC2 加密音频流式播放

桌面版的 LX 自定义源现在可以直接返回 LX-X 2.0 的加密音频结果，例如
`{ url, ekey, format, quality }`。以 `lx-source/qq-music-source.js` 为例，它返回的
`.mflac` / `.mgg` CDN 地址不再直接交给 `<audio>`，而是经过主进程的本地 QMC2 中继边读边解密。

## 数据流

1. 自定义源窗口的 preload 接受纯 URL 字符串、扁平对象及 `{ data: { url, ekey } }` 包装，
   只输出 `type`、`url`、`ekey`、`format` 和 `extra.quality`，过滤 `cookie` / `headers` /
   `vkey` 等非标准字段。
2. 渲染层 `useInitUserApi` 读取 `extra.quality` 作为实际音质；识别到 QMC 地址后调用
   `winMain_create_qmc_stream`。主进程校验地址与 ekey，返回仅含随机 token 的本地 URL。
3. 主进程为本机随机端口上的 HTTP 中继建立会话。会话保留原始签名 URL 与解密器，
   有效期 2 小时、最多 256 个（超出后淘汰最旧会话）。
4. 播放器或下载器发起 HEAD / GET / Range 请求。中继探测上游大小，转发对应的字节范围，
   按绝对偏移解密后返回 200/206。它不要求先把整个文件下载到磁盘。

## 边界与安全

- 中继只监听 `127.0.0.1`，并校验 `Host` 为本次随机端口；token 为 24 字节随机数的十六进制。
- 上游仅允许公共 HTTP(S) 地址。直连时 DNS 解析结果必须全部为公共地址，并把校验过的地址
  固定给本次 socket；通过应用代理访问时也会先检查域名解析结果。每次 3xx 跳转重新校验。
- 渲染进程只拿本地 token URL，不把 ekey 拼入 URL。QMC 本地 URL 属于临时地址：
  不写入播放地址缓存，下载重试/重启时重新向音源取链，也不会交给下载代理。
- 下载 QMC 资源时按解密后的真实扩展名保存：MFLAC → FLAC，MGG → OGG，MMP4 → M4A。

## 加密格式

支持 LX-X 同款的 QMC2 格式识别：`mflac`、`mflac0`、`mgg`、`mgg0`、`mgg1`、`mmp3`、
`mmp4`、`qmcflac`、`qmcogg`、`qmc0`、`qmc2`、`qmc3`。`ekey` 派生支持 QQ EncV1 / EncV2
与原始密钥回退，并使用与 LX-X `QmcCrypto.java` 一致的 MapCipher（短密钥）或
Rc4Cipher（长密钥）。

## 验证

```bash
cd lx-m
npm run typecheck
npm run test:qmc
```

`test/qmc.test.mjs` 覆盖：Java 导出的 Map / RC4 / TEA / Kuwo DES 固定向量、任意偏移切片、
自定义源响应归一化、本地 Range / HEAD / CORS / 416、上游忽略 Range、302、HEAD 403 回退、
token 过期、上游失败、SSRF 拒绝和下载分片拼接。

另外，2026-12-26 用真实 LX-X preload + 真实 QQ 音乐链路验证了 `master` / `flac` / `320k`：
本地中继的前 128KB 分别解出 `fLaC` / `OggS`，且 32750、1000000 两个非零偏移 Range
与独立 QMC2 解密结果逐字节一致。

## 未覆盖

- 不会替没有 `ekey` 的内置平台自动补取 ekey；源需要像 `lx-source` 一样返回配套 `ekey` 与
  `format`。
- 仅覆盖 QMC2 音频；汽水 `spade_a` 的 CENC 流不属于本次接入范围。
- 本机 Electron 窗口在本次自动化环境中启动异常退出，因此没有完成真实窗口内的自动点播
  验收；已用构建后的桌面 preload（模拟 Electron 桥）确认对象响应可透传，并用 LX-X 真实
  preload、真实 QQ 接口与本机中继完成加密流播放链路验证。
