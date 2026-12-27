import { updateListMusics } from '@renderer/store/list/action'
import { directCover } from '@renderer/utils/musicCover'
import { allMusicList } from '@renderer/store/list/state'
import { isMusicFreeSource } from '@common/musicFree'
import { isAccountFirst } from '@common/sourceRoutes'
import { appSetting } from '@renderer/store/setting'
import { qualityList } from '@renderer/store'
import { playMusicInfo } from '@renderer/store/player/state'
import {
  saveLyric,
  saveMusicUrl,
  getMusicUrl as getStoreMusicUrl,
} from '@renderer/utils/ipc'
import { fetchAndApplyDetailedQuality } from '@renderer/utils/musicSdk/wy/musicDetail'
import {
  buildLyricInfo,
  getMaxQuality,
  getTryQualityList,
  setLastTryQuality,
  handleGetOnlineLyricInfo,
  handleGetOnlineMusicUrl,
  handleGetOnlinePicUrl,
  getCachedLyricInfo,
  isEphemeralMusicUrl,
} from './utils'
import { recordDetailedQuality } from './qualityProbe'

/* export const setMusicUrl = ({ musicInfo, type, url }: {
  musicInfo: LX.Music.MusicInfo
  type: LX.Quality
  url: string
}) => {
  saveMusicUrl(musicInfo, type, url)
}

export const setPic = (datas: {
  listId: string
  musicInfo: LX.Music.MusicInfo
  url: string
}) => {
  datas.musicInfo.img = datas.url
  updateMusicInfo({
    listId: datas.listId,
    id: datas.musicInfo.songmid,
    data: { img: datas.url },
    musicInfo: datas.musicInfo,
  })
}
 */


const QUALITY_ORDER: readonly LX.Quality[] = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '192k', '128k']

const qualityRank = (quality: LX.Quality) => {
  const index = QUALITY_ORDER.indexOf(quality)
  return index === -1 ? QUALITY_ORDER.length : index
}

// 详情接口补全 master/atmos 后，同步到播放器、本地列表和列表徽标缓存
const applyDetailedQuality = (updated: LX.Music.MusicInfoOnline) => {
  recordDetailedQuality(updated)
  const playingMusicInfo = playMusicInfo.musicInfo
  if (playingMusicInfo && 'meta' in playingMusicInfo && playingMusicInfo.id === updated.id) playingMusicInfo.meta = updated.meta
  for (const [listId, list] of allMusicList.entries()) {
    if (list.some(item => item.id === updated.id)) void updateListMusics([{ id: listId, musicInfo: updated }])
  }
}

// 和 lx-n / lxwalnut 一致：播放前用官方详情接口补全 master/atmos。
// 用户偏好比已知最高还高时先等结果，否则后台补全并刷新徽标。
const resolveDetailedQuality = async(musicInfo: LX.Music.MusicInfoOnline, preferred: LX.Quality): Promise<LX.Music.MusicInfoOnline> => {
  if (musicInfo.source !== 'wy' || musicInfo.meta._full) return musicInfo
  const knownMax = getMaxQuality(musicInfo, qualityList.value.wy ?? [])
  if (qualityRank(preferred) >= qualityRank(knownMax)) {
    void fetchAndApplyDetailedQuality(musicInfo).then(applyDetailedQuality).catch(() => {})
    return musicInfo
  }
  const detailed = await fetchAndApplyDetailedQuality(musicInfo).catch(() => musicInfo)
  applyDetailedQuality(detailed)
  return detailed
}

export const getMusicUrl = async({ musicInfo, quality, isRefresh, allowToggleSource = true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<string> => {
  if (isAccountFirst(appSetting, musicInfo.source)) throw new Error(window.i18n.t('setting__source_account_note'))
  // if (!musicInfo._types[type]) {
  //   // 兼容旧版酷我源搜索列表过滤128k音质的bug
  //   if (!(musicInfo.source == 'kw' && type == '128k')) throw new Error('该歌曲没有可播放的音频')

  //   // return Promise.reject(new Error('该歌曲没有可播放的音频'))
  // }
  const currentMusicInfo = await resolveDetailedQuality(musicInfo, quality ?? appSetting['player.playQuality'])

  // 先按候选音质顺序探测缓存，命中即可直接播放（无需等待音源初始化）
  if (!isRefresh && !isMusicFreeSource(currentMusicInfo.source)) {
    for (const itemQuality of getTryQualityList(quality ?? appSetting['player.playQuality'], currentMusicInfo, quality != null)) {
      const cachedUrl = await getStoreMusicUrl(currentMusicInfo, itemQuality)
      if (cachedUrl && !isEphemeralMusicUrl(cachedUrl)) {
        setLastTryQuality(currentMusicInfo.id, itemQuality)
        return cachedUrl
      }
    }
  }

  return handleGetOnlineMusicUrl({ musicInfo: currentMusicInfo, quality, onToggleSource, isRefresh, allowToggleSource }).then(({ url, quality: targetQuality, musicInfo: targetMusicInfo, isFromCache }) => {
    setLastTryQuality(currentMusicInfo.id, targetQuality)
    if (isEphemeralMusicUrl(url)) return url
    if (targetMusicInfo.id != currentMusicInfo.id && !isFromCache && !isMusicFreeSource(targetMusicInfo.source)) void saveMusicUrl(targetMusicInfo, targetQuality, url)
    if (currentMusicInfo.source === targetMusicInfo.source && !isMusicFreeSource(currentMusicInfo.source)) void saveMusicUrl(currentMusicInfo, targetQuality, url)
    return url
  })
}

export const getPicUrl = async({ musicInfo, listId, isRefresh, allowToggleSource = true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoOnline
  listId?: string | null
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<string> => {
  const direct = !isRefresh && directCover(musicInfo)
  if (direct) return direct
  return handleGetOnlinePicUrl({ musicInfo, onToggleSource, isRefresh, allowToggleSource }).then(({ url, musicInfo: targetMusicInfo, isFromCache }) => {
    // picRequest = null
    if (listId) {
      musicInfo.meta.picUrl = url
      void updateListMusics([{ id: listId, musicInfo }])
    }
    // savePic({ musicInfo, url, listId })
    return url
  })
}
export const getLyricInfo = async({ musicInfo, isRefresh, allowToggleSource = true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoOnline
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<LX.Player.LyricInfo> => {
  if (!isRefresh) {
    const lyricInfo = await getCachedLyricInfo(musicInfo)
    if (lyricInfo) return buildLyricInfo(lyricInfo)
  }

  // lrcRequest = music[musicInfo.source].getLyric(musicInfo)
  return handleGetOnlineLyricInfo({ musicInfo, onToggleSource, isRefresh, allowToggleSource }).then(async({ lyricInfo, musicInfo: targetMusicInfo, isFromCache }) => {
    // lrcRequest = null
    if (isFromCache) return buildLyricInfo(lyricInfo)
    if (targetMusicInfo.id == musicInfo.id) void saveLyric(musicInfo, lyricInfo)
    else void saveLyric(targetMusicInfo, lyricInfo)

    return buildLyricInfo(lyricInfo)
  })
}
