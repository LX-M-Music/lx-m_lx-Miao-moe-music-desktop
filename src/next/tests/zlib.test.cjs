// LX-M Next 的 zlib 替身与 Node 原生实现的对照测试。
// 用法：node src/next/tests/zlib.test.cjs
const nodeZlib = require('zlib')
const my = require('../node/zlib.js')

let failed = 0
const check = (name, a, b) => {
  const ok = a === b
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `\n  mine: ${a}\n  node: ${b}`}`)
}
const data = Buffer.from('洛雪音乐 zlib 测试 '.repeat(50))

check('gzipSync', my.gzipSync(data).toString('hex'), nodeZlib.gzipSync(data).toString('hex'))
check('gunzipSync', my.gunzipSync(my.gzipSync(data)).toString(), data.toString())
check('deflateSync', my.deflateSync(data).toString('hex'), nodeZlib.deflateSync(data).toString('hex'))
check('inflateSync', my.inflateSync(my.deflateSync(data)).toString(), data.toString())
check('deflateRawSync', my.deflateRawSync(data).toString('hex'), nodeZlib.deflateRawSync(data).toString('hex'))
check('inflateRawSync', my.inflateRawSync(my.deflateRawSync(data)).toString(), data.toString())

// 回调版
my.inflate(data && nodeZlib.deflateSync(data), (err, out) => {
  check('inflate 回调', err ? `ERR ${err.message}` : out.toString(), data.toString())
  my.gunzip(nodeZlib.gzipSync(data), (err2, out2) => {
    check('gunzip 回调', err2 ? `ERR ${err2.message}` : out2.toString(), data.toString())
    console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
    process.exit(failed === 0 ? 0 : 1)
  })
})
