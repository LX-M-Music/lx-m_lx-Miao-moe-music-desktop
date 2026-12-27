export const platforms = ['wy', 'tx', 'kg', 'kw', 'mg', 'local'] as const
export type Platform = typeof platforms[number]
export const isPlatform = (source: string): source is Platform => platforms.some(id => id === source)

export const isAccountFirst = (setting: LX.AppSetting, source: string) =>
  isPlatform(source) && source !== 'local' && !!setting[`common.accountFirst.${source}`]

// Empty per-platform settings inherit the previous, global selection. 'temp' is
// an explicit opt-out, so selecting none never reactivates the legacy source.
export const selectedApi = (setting: LX.AppSetting, source: Platform) => {
  const id = setting[`common.apiSource.${source}`] || setting['common.apiSource']
  return typeof id === 'string' && id.startsWith('user_api_') ? id : 'temp'
}

export const activeApi = (setting: LX.AppSetting, source: string) =>
  isPlatform(source) && !isAccountFirst(setting, source) ? selectedApi(setting, source) : 'temp'

export const activeIds = (setting: LX.AppSetting) =>
  [...new Set(platforms.map(source => activeApi(setting, source)).filter(id => id !== 'temp'))]

export const routeKey = (setting: LX.AppSetting) => JSON.stringify(platforms.map(source =>
  isAccountFirst(setting, source) ? 'account' : selectedApi(setting, source)))
