// Web 环境下的 url 替身：URL / URLSearchParams 用浏览器原生实现，
// parse / format / resolve 只做最小实现，P1 按实际调用点核对。
const parse = (value) => {
  try {
    const url = new URL(value, 'file:///')
    return {
      protocol: url.protocol,
      slashes: true,
      auth: url.username ? `${url.username}${url.password ? `:${url.password}` : ''}` : null,
      host: url.host,
      port: url.port || null,
      hostname: url.hostname,
      hash: url.hash || null,
      search: url.search || null,
      query: url.search ? url.search.slice(1) : null,
      pathname: url.pathname,
      path: `${url.pathname}${url.search}`,
      href: url.href,
    }
  } catch {
    return { href: value, path: value, pathname: value }
  }
}

module.exports = {
  URL: globalThis.URL,
  URLSearchParams: globalThis.URLSearchParams,
  parse,
  format: (value) => (typeof value === 'string' ? value : value?.href ?? ''),
  resolve: (from, to) => new URL(to, from).href,
  fileURLToPath: (value) => new URL(value).pathname,
}
