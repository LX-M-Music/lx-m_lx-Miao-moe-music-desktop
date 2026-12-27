import { eapiRequest } from './utils/index'
import { getCookie } from '../../cookieManager'
import { dateFormat } from '../../index'
import musicDetailApi from './musicDetail'

export default {
  /**
   * 通过专辑 id 获取专辑信息
   * @param {*} id
   */
  getAlbumInfo(id) {
    return eapiRequest(`/api/v1/album/${id}`, {}, getCookie('wy')).promise.then(({ body }) => {
      if (!body || body.code != 200 || !body.album) throw new Error('get album info faild.')

      const album = body.album
      return {
        name: album.name ?? '',
        author: album.artist?.name ?? '',
        img: album.picUrl ?? '',
        desc: album.description ?? '',
        time: album.publishTime ? dateFormat(album.publishTime, 'Y-M-D') : '',
        total: album.size,
      }
    })
  },

  /**
   * 获取专辑歌曲列表（EntityDetail 精确专辑详情调用）
   * 使用 eapi /api/v1/album/<id>，复用本文件的登录 Cookie。
   */
  getAlbumListDetail(id, page = 1, limit = 1000) {
    return eapiRequest(`/api/v1/album/${id}`, {}, getCookie('wy')).promise.then(({ body }) => {
      if (!body || body.code != 200 || !Array.isArray(body.songs)) throw new Error('get album songs faild.')
      const tracks = body.songs
      const privileges = tracks.map(item => item.privilege).filter(Boolean)
      const list = musicDetailApi.filterList({ songs: tracks, privileges })
      const all = Math.ceil((tracks.length || list.length) / limit) || 1
      const current = Math.min(Math.max(1, page), all)
      const slice = list.slice((current - 1) * limit, current * limit)
      return {
        list: slice,
        page: current,
        limit,
        total: list.length,
        source: 'wy',
        info: {
          name: body.album?.name ?? '',
          img: body.album?.picUrl ?? '',
          desc: body.album?.description ?? '',
          author: body.album?.artist?.name ?? '',
          play_count: '',
        },
      }
    })
  },
  getAlbumDetail(id, page = 1, limit = 1000) {
    return this.getAlbumListDetail(id, page, limit)
  },
}
