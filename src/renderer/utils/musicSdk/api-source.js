import apiSourceInfo from './api-source-info'
import { userApi } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { activeApi } from '@common/sourceRoutes'
// import api_temp_kw from './kw/api-temp'
// // import api_test_bd from './bd/api-test'
// import api_test_tx from './tx/api-test'
// import api_test_kg from './kg/api-test'
// import api_test_kw from './kw/api-test'
// import api_test_mg from './mg/api-test'
// import api_test_wy from './wy/api-test'

const allApi = {
  // temp_kw: api_temp_kw,
  // // test_bd: api_test_bd,
  // test_tx: api_test_tx,
  // test_kg: api_test_kg,
  // test_kw: api_test_kw,
  // test_mg: api_test_mg,
  // test_wy: api_test_wy,
}

const apiList = {}
const supportQuality = {}

for (const api of apiSourceInfo) {
  supportQuality[api.id] = api.supportQualitys
  for (const source of Object.keys(api.supportQualitys)) {
    apiList[`${api.id}_api_${source}`] = allApi[`${api.id}_${source}`]
  }
}

const apis = source => {
  const id = activeApi(appSetting, source)
  if (id.startsWith('user_api_')) {
    const api = userApi.apis[source]
    if (api && (typeof api.getMusicUrl === 'function' || typeof api.getPic === 'function')) return api
    throw new Error(`Custom source is not ready for ${source}`)
  }
  const api = apiList[`${id}_api_${source}`]
  if (api) return api
  throw new Error('No custom source configured for ' + source)
}

export { apis, supportQuality }
