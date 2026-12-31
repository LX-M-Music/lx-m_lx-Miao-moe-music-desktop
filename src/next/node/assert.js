// Web 环境下的 assert 替身。
const assert = (value, message) => {
  if (!value) throw new Error(message ?? 'Assertion failed')
}
assert.ok = assert
assert.equal = (a, b, message) => {
  if (a != b) throw new Error(message ?? `${a} != ${b}`)
}
assert.strictEqual = (a, b, message) => {
  if (a !== b) throw new Error(message ?? `${a} !== ${b}`)
}
assert.notStrictEqual = (a, b, message) => {
  if (a === b) throw new Error(message ?? `${a} === ${b}`)
}
assert.fail = (message) => {
  throw new Error(message ?? 'Assertion failed')
}

module.exports = assert
