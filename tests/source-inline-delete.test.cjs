const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { runInNewContext } = require('node:vm')
const { test } = require('node:test')
const { compileTemplate, parse } = require('@vue/compiler-sfc')
const loadTypeScript = require('./helpers/load-typescript.cjs')

const filename = 'src/renderer/views/Setting/components/SettingBasic.vue'
const code = readFileSync(filename, 'utf8')
const lang = JSON.parse(readFileSync('src/lang/zh-cn.json', 'utf8'))
const active = 'user_api_a'

test('only unselected custom-source rows render a separate delete button, stopping the click; existing controls remain', () => {
  const { descriptor } = parse(code, { filename })
  const template = compileTemplate({ source: descriptor.template.content, preprocessLang: 'pug', filename, id: 'source-inline-delete' })
  assert.deepEqual(template.errors, [])
  assert.match(code, /v-if="item.removable"[^\n]+@click.stop="handleRemoveSource\(item\)"/)
  assert.match(template.code, /withModifiers/)
  const checkboxPath = 'src/renderer/components/base/Checkbox.vue'
  const checkbox = parse(readFileSync(checkboxPath, 'utf8'), { filename: checkboxPath }).descriptor
  assert.match(checkbox.template.content, /<\/label>\s*<slot name="after-label"/)
  assert.match(template.code, /"after-label":/)
  assert.match(code, /\.sourceRow\s*\{\s*font-size: 14px/)
  assert.match(code, /svg\s*\{\s*width: 11px;\s*height: 11px/)
  assert.match(code, /#icon-delete/)
  assert.match(code, /&:focus-visible/)
  const sources = code.split('const apiSources = computed(() => {')[1].split('const sourceNameTypes')[0]
  const [builtins, customs] = sources.split('...userApi.list.map')
  assert.doesNotMatch(builtins, /removable:/)
  assert.match(customs, /removable: api\.id !== appSetting\['common\.apiSource'\]/)
  const tail = code.split('.sourceTail {\n  display:')[1].split('}')[0]
  assert.match(tail, /inline-flex;\s*align-items: center/)
  const color = (sel) => code.split(sel + ' {')[1].match(/color: (var\([^;]+\));/)[1]
  assert.equal(color('.sourceDelete'), color('.desc'))
  assert.match(code, /setting__basic_source_user_api_btn/)
  assert.match(code, /setting__basic_source_check_quality/)
})

test('only inactive sources may be removed; confirmation preserves exact names and reports failures', async() => {
  const args = []
  let confirmed = false
  let shouldFail = false
  let selectDuringConfirm = false
  const appSetting = { 'common.apiSource': active }
  const dialog = async(data) => { args.push(['error', data.message]) }
  dialog.confirm = async(data) => {
    args.push(['confirm', data.message])
    if (selectDuringConfirm) appSetting['common.apiSource'] = 'user_api_b'
    return confirmed
  }
  const handleRemove = code.match(/const handleRemoveSource = async\(item\) => \{[\s\S]*?(?=    const getApiStatus)/)[0]
  const run = runInNewContext(`const removingSource = { value: false }; ${handleRemove}; handleRemoveSource`, {
    appSetting,
    t: (key, params) => Object.entries(params ?? {}).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), lang[key]),
    dialog,
    removeLxSource: async(id) => { args.push(['remove', id]); if (shouldFail) throw new Error('delete failed') },
    formatError: error => error.message,
  })
  const name = '字面名称$&'
  await run({ id: active, name })
  assert.deepEqual(args, [])
  const expected = ['confirm', `删除音源\n\n确定删除「${name}」吗？`]
  await run({ id: 'user_api_b', name })
  assert.deepEqual(args.splice(0), [expected])
  confirmed = true
  selectDuringConfirm = true
  await run({ id: 'user_api_b', name })
  assert.deepEqual(args.splice(0), [expected])
  selectDuringConfirm = false
  appSetting['common.apiSource'] = active
  shouldFail = true
  await run({ id: 'user_api_b', name })
  assert.deepEqual(args, [['confirm', `删除音源\n\n确定删除「${name}」吗？`], ['remove', 'user_api_b'], ['error', 'delete failed']])
})

test('shared removal switches only the active source and refreshes the list from the existing IPC', async() => {
  const initial = [{ id: active }, { id: 'user_api_b' }]
  const userApi = { list: initial }
  const appSetting = { 'common.apiSource': 'user_api_b' }
  const calls = []
  const load = loadTypeScript({
    '@renderer/store': { userApi },
    '@renderer/store/setting': { appSetting, updateSetting: async(data) => calls.push(data) },
    '@renderer/utils/ipc': { removeUserApi: async(ids) => { calls.push(ids); return initial.filter(item => !ids.includes(item.id)) } },
    '@renderer/utils/musicSdk': {},
    '@renderer/utils/musicSdk/api-source-info': [{ id: 'disabled', disabled: true }, { id: 'builtin', disabled: false }],
    '@common/musicFree': {},
  })
  const { removeLxSource } = load('src/renderer/core/apiSource.ts')
  await removeLxSource(active)
  assert.deepEqual(calls.splice(0), [[active]])
  assert.deepEqual(userApi.list, [{ id: 'user_api_b' }])
  await removeLxSource('user_api_b')
  assert.deepEqual(calls, [{ 'common.apiSource': 'builtin' }, ['user_api_b']])
})
