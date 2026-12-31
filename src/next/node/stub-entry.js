/* global __resourceQuery */
// 兜底入口：没单独登记的 `node:` 模块由 NormalModuleReplacementPlugin 指到这里，
// 模块名从资源查询串里取（?name=xxx），这样报错能说出是哪个模块。
module.exports = require('./stub')(__resourceQuery.replace(/^\?name=/, ''))
