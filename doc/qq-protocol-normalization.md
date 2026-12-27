# LX-M QQ 音乐规范化范围

上游基线：LX-M-Music `8824627`。开发基线：本 fork `b9857da`，包含本 fork 已合并的验证和续期修复；不使用上游 PR #17 作为发布支路。

| 入口 | 原请求与保留范围 | 此次差异 / 自动验证 |
| --- | --- | --- |
| 主进程账号检查 | `musicu.fcg` POST，`req_0`，`GetLoginUserInfo`；网页授权续期仍用 `QQLogin`。认证的 `uin`、续期的 `musicid` 保留 QQ 的数字 JSON 请求格式，两者不能用 JS Number 处理长整数。 | 昵称不代替已回传的明确账号 ID，匹配账号无昵称也可校验；明确冲突不续期；续期响应账号 ID 或 openid 不符不保存新凭证；未知的续期凭证只在原账号内保留一次仅验证重试，不先保存或重复续期。 |
| 自建目录 | `fcg_user_created_diss`、`uin/hostuin`、旧分页初始值和网页 Cookie。 | 正常请求不换方法；成功空目录和失败仍分开。尚未启用第三方替代目录接口。 |
| 普通导入 | `fcg_ucc_getcdinfo_byids_cp.fcg`，`disstid` 为歌单 ID。 | 确认完整继续走旧结果，包括刚好 1000 首；明确截断、还有后续、未知总数且空页或达到 1000 才用现有桌面 `CgiGetDiss` 分页。公开导入只读，不需要用户目录编号；任何不完整或重复页不导入部分数据。 |
| 已绑定歌单 | `musicu.fcg` POST，`req`、字符串 `comm.uin`、`authst`、`g_tk`、`g_tk_new_20200303`，桌面业务通道方式和类型不改。 | 同一个分页解析器，写回额外验证本人、`tid` 与正数 `dirId` 一致。以数字 `songId` 写入，MID 仍用于快照比较；缺少数字 ID/歌曲类型先仅按准确 MID 补齐，绝不按名字猜。101 首仍是 100+1；已落地但响应丢失时，通过远端读取核对，不重复写。 |
| 其余 QQ SDK | 搜索 Desktop→Mobile→Smartbox，沿用取消/分页；动态 `req_N` 的详情每批最多 10 个；歌词、热搜、榜单、评论、专辑、歌手、公开歌单、图像、分享链接、音源及上报的现有请求参数均保留。 | 歌手歌曲保存实际返回的 `type`，不再隐式变为 0。个性推荐任何再次发送都要先核对当前凭证/会话；公开广场仍不带账号 Cookie。 |

`tmeLoginType` 与历史 Cookie 的 `login_type` 分开解释。明确网页 QQ 归类为 2，明确微信归类为 1；仅有数字 `tmeLoginType=1` 并非微信凭证的充分证据。有冲突的强来源/账号标识须单独核对。请求资料字段与已验证的现有桌面写回参数分开管理，不按几个相同模块名一刀切。

## 离线复验与线上限制

```sh
node --test tests/qq-web-cookie.test.cjs tests/cookie-playlists.test.cjs tests/playlist-writeback-api.test.cjs tests/playlist-writeback.test.cjs tests/qq-search.test.cjs tests/qq-album.test.cjs tests/search-fallback.test.cjs
npm run typecheck
```

以上用合成 Cookie、模拟服务器/IPC。共享歌曲读取→写入类型映射、不同客户端配置、生产真实账号跨端登录/续期和官方客户端确认写入、凭证跨有效期观察仍未验证，不据此切换现有写通道或宣称已通过真实验收。
