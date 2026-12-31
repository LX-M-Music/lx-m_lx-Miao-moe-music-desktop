// LX-M Next 的 fs/promises 实现：与回调版共用同一套桥接实现。
const fs = require('../fs.js')

module.exports = fs.promises
