export const DOWNLOAD_LOAD_BALANCE_PLATFORMS = ['wy', 'tx', 'kg', 'kw', 'mg'] as const
export type DownloadLoadBalancePlatform = typeof DOWNLOAD_LOAD_BALANCE_PLATFORMS[number]

const USER_API_ID = /^user_api_[A-Za-z0-9_-]{1,80}$/

export const isDownloadLoadBalanceEnabled = (setting: Pick<LX.AppSetting, 'download.loadBalance'>) => setting['download.loadBalance']

export const loadBalanceToken = (platform: string, apiId: string) => `${platform}:${apiId}`

export const getLoadBalanceSourceIds = (setting: Pick<LX.AppSetting, 'download.loadBalanceSources'>, platform: string): string[] => {
  const tokens = setting['download.loadBalanceSources']
  if (!Array.isArray(tokens)) return []
  const prefix = `${platform}:`
  const ids: string[] = []
  for (const token of tokens) {
    if (typeof token !== 'string' || !token.startsWith(prefix)) continue
    const id = token.slice(prefix.length)
    if (!USER_API_ID.test(id) || ids.includes(id)) continue
    ids.push(id)
  }
  return ids
}

export const getLoadBalanceApiIds = (setting: LX.AppSetting): string[] => {
  if (!isDownloadLoadBalanceEnabled(setting)) return []
  const ids: string[] = []
  for (const platform of DOWNLOAD_LOAD_BALANCE_PLATFORMS) {
    for (const id of getLoadBalanceSourceIds(setting, platform)) {
      if (!ids.includes(id)) ids.push(id)
    }
  }
  return ids
}

export const isLoadBalanceApiSelected = (setting: LX.AppSetting, apiId: string): boolean => {
  return isDownloadLoadBalanceEnabled(setting) && getLoadBalanceApiIds(setting).includes(apiId)
}

export const getLoadBalanceSettingsKey = (setting: LX.AppSetting): string => {
  return JSON.stringify([setting['download.loadBalance'], setting['download.loadBalanceSources']])
}
