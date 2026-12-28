import { DOWNLOAD_STATUS, QUALITYS } from '@common/constants'
import { buildLyrics } from './lrcTool'
import { writeFileAtomic } from '@common/utils/atomicFile'
import { formatDownloadFileName } from '@common/utils/download/fileName'
import { isMusicFreeSource } from '@common/musicFree'
import { getDeclaredMusicType } from '@renderer/components/common/downloadQuality'

/**
 * 保存歌词文件
 */
export const saveLrc = async(lrcData: LX.Music.LyricInfo, info: {
  filePath: string
  format: LX.LyricFormat
  downloadLxlrc: boolean
  downloadTlrc: boolean
  downloadRlrc: boolean
}) => {
  const iconv = (await import('iconv-lite')).default
  const lrc = buildLyrics(lrcData, info.downloadLxlrc, info.downloadTlrc, info.downloadRlrc)
  const encoding = info.format === 'gbk' ? 'gbk' : 'utf8'
  await writeFileAtomic(info.filePath, iconv.encode(lrc, encoding, { addBOM: true }))
}

export const getExt = (type: string): LX.Download.FileExt => {
  switch (type) {
    case 'ape':
      return 'ape'
    case 'flac':
    case 'flac24bit':
    case 'hires':
    case 'atmos':
    case 'atmos_plus':
    case 'master':
      return 'flac'
    case 'wav':
      return 'wav'
    case '128k':
    case '192k':
    case '320k':
    default:
      return 'mp3'
  }
}

/**
 * 获取音乐音质
 * @param musicInfo
 * @param type
 * @param qualityList
 */
export const getMusicType = (musicInfo: LX.Music.MusicInfoOnline, type: LX.Quality, qualityList: LX.QualityList): LX.Quality => {
  // 未声明的源不要强行压成 128k：把用户选择的档位保留到下载时，交给
  // 负载均衡池（可能声明 FLAC）或自定义源自己决定，避免任务创建阶段就丢掉高音质。
  let list = qualityList[musicInfo.source]
  if (!list) return type
  // 自定义源（MusicFree 除外）声明的 qualitys 就是可用档位清单，不再用
  // 歌曲元数据 _qualitys 二次过滤；未声明所选档位时按 QUALITYS 顺序降级。
  if (!isMusicFreeSource(musicInfo.source)) return getDeclaredMusicType(type, list) as LX.Quality
  if (!list.includes(type)) type = list[list.length - 1]
  const rangeType = QUALITYS.slice(QUALITYS.indexOf(type))
  for (const type of rangeType) {
    if (type === 'master' || type === 'atmos_plus' || type === 'atmos' || type === 'hires') {
      if (!list.includes(type)) continue
      // 详情接口确认过的档位直接采用，不再要求歌曲带 24bit 标记
      if (musicInfo.meta._qualitys[type]) return type
      if (musicInfo.meta._qualitys.flac24bit) return type
      if (type === 'master' && musicInfo.meta._qualitys.flac) return type
    } else if (Boolean(musicInfo.meta._qualitys[type]) || list.includes(type)) {
      return type
    }
  }
  return '128k'
}

// const checkExistList = (list: LX.Download.ListItem[], musicInfo: LX.Music.MusicInfo, type: LX.Quality, ext: string): boolean => {
//   return list.some(s => s.id === musicInfo.id && (s.metadata.type === type || s.metadata.ext === ext))
// }

export const createDownloadInfo = (musicInfo: LX.Music.MusicInfoOnline, type: LX.Quality, fileName: string, qualityList: LX.QualityList, listId?: string) => {
  // QQ、酷我精确下载保留弹窗已选定的实际档位，不因排队期间音源变化而降档。
  if (musicInfo.source !== 'tx' && musicInfo.source !== 'kw') type = getMusicType(musicInfo, type, qualityList)
  let ext = getExt(type)
  const key = `${musicInfo.id}_${type}_${ext}`
  // if (checkExistList(list, musicInfo, type, ext)) return null
  const downloadInfo: LX.Download.ListItem = {
    id: key,
    isComplate: false,
    status: DOWNLOAD_STATUS.WAITING,
    statusText: '待下载',
    downloaded: 0,
    total: 0,
    progress: 0,
    speed: '',
    writeQueue: 0,
    metadata: {
      musicInfo,
      url: null,
      quality: type,
      ext,
      filePath: '',
      listId,
      fileName: formatDownloadFileName(fileName, musicInfo, type, ext),
    },
  }
  // downloadInfo.metadata.filePath = joinPath(savePath, downloadInfo.metadata.fileName)
  // commit('addTask', downloadInfo)

  // 删除同路径下的同名文件
  // TODO
  // void removeFile(downloadInfo.metadata.filePath)
  // .catch(err => {
  //   if (err.code !== 'ENOENT') {
  //     return commit('setStatusText', { downloadInfo, text: '文件删除失败' })
  //   }
  // })

  return downloadInfo
}
