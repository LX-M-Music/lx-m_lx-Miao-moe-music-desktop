// Web 环境下的 querystring 替身，基于 URLSearchParams。
module.exports = {
  parse: (value) => Object.fromEntries(new URLSearchParams(value)),
  stringify: (value) => new URLSearchParams(Object.entries(value ?? {}).map(([key, item]) => [key, String(item)])).toString(),
  escape: (value) => encodeURIComponent(String(value)),
  unescape: (value) => decodeURIComponent(String(value)),
}
