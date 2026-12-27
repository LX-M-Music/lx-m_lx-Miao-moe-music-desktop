import { getMusicInfo } from './musicInfo'
import { miguCoverUrl } from './coverUrl'

export default {
  async getPic(songInfo) {
    const direct = miguCoverUrl(songInfo.img)
    if (direct) return direct
    const info = await getMusicInfo(songInfo.copyrightId || songInfo.songmid)
    const url = miguCoverUrl(info?.img)
    if (!url) throw new Error('图片获取失败')
    return url
  },
}
