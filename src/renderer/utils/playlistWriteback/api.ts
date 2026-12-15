import { parseQQWebCookie } from '@common/qqWebCookie'
import { buildQQPlaylistBody, hasQQLoginRejection, QQ_WEB_CGI_URL, qqWebHeaders } from '@common/qqWebProtocol'
import { qqLoginVersion } from '@renderer/store/loginStatus'
import { getMusicInfos } from '@renderer/utils/musicSdk/tx/musicInfo'
import { zzcSign } from '../musicSdk/tx/utils/crypto'
import { QQAuthenticationError, qqCookieTag, recoverQQCredential } from '../qqAccount'
import { qqPlaylistId, readQQPlaylist } from '../qqPlaylist'
import { getCookie, getCookieValue } from '../cookieManager'
import { CookieLoginError, fetchResponse, filterQQPlaylistSongs, getKugouAuth, getQQOwnedPlaylistsOnce, getRemotePlaylists, requestKugou, wyEapiRequest } from '../cookiePlaylistApi'
import { getQQLoginContext, updateSetting } from '../ipc'
import { queuePlatformRequest } from '../syncQueue'
import { WritebackError, type LocalPlaylist, type RemoteSession, type Snapshot, type Track, type WritebackSource } from './types'

// Protocol references: NeteaseCloudMusicApiEnhanced/api-enhanced,
// L-1124/QQMusicApi, MakcRe/KuGouMusicApi, Domdkw/miguMusic-api-enhanced.
const unsupported = async(): Promise<void> => { throw new WritebackError('unsupported') }
const numberId = (value: unknown) => {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new WritebackError('identity')
  const text = String(value ?? '')
  if (!/^\d+$/.test(text)) throw new WritebackError('identity')
  return text
}
const safeNumber = (value: unknown) => {
  const num = Number(numberId(value))
  if (!Number.isSafeInteger(num)) throw new WritebackError('identity')
  return num
}
const complete = (tracks: Track[], total: unknown) => {
  if (!Number.isSafeInteger(Number(total)) || Number(total) < 0 || tracks.length !== Number(total) ||
    tracks.some(track => !track.key) || new Set(tracks.map(track => track.key)).size !== tracks.length) throw new WritebackError('incomplete')
  return tracks
}

export const openRemotePlaylist = async(local: LocalPlaylist, mode?: 'refresh'): Promise<RemoteSession> => {
  const source: WritebackSource = local.source
  const id = numberId(local.remoteId)
  let cookie = getCookie(source)
  if (!cookie.trim()) throw new WritebackError('login')
  let guard = () => {}
  let checkCookie = (value: string) => {
    if (value !== cookie) throw new WritebackError('login')
  }
  const assertActive = () => {
    guard()
    checkCookie(getCookie(source))
  }
  const request = async(url: string, options: Record<string, any> = {}) => {
    assertActive()
    return queuePlatformRequest(source, async() => {
      assertActive()
      return fetchResponse(url, { ...options, timeout: 15000 })
    })
  }
  const batches = async<T>(items: T[], action: (batch: T[]) => Promise<void>, size = 100) => {
    for (let offset = 0; offset < items.length; offset += size) {
      assertActive()
      await action(items.slice(offset, offset + size))
    }
  }
  const common = { assertActive, setGuard: (check: () => void) => { guard = check }, rename: unsupported, order: unsupported }

  if (source === 'wy') {
    if (!getCookieValue(cookie, 'MUSIC_U')) throw new WritebackError('login')
    const wy = async(api: string, params: Record<string, unknown>) => {
      assertActive()
      try {
        const body = await queuePlatformRequest(source, async() => { assertActive(); return wyEapiRequest(cookie, api, params) })
        assertActive()
        return body
      } catch (error) {
        if (error instanceof CookieLoginError) throw new WritebackError('login')
        throw error
      }
    }
    const account = await wy('/api/nuser/account/get', {})
    const ownerId = String(account?.account?.id ?? account?.profile?.userId ?? '')
    if (!ownerId) throw new WritebackError('login')
    let hasSnapshot = false
    const read = async(): Promise<Snapshot> => {
      hasSnapshot = false
      const body = await wy('/api/v3/playlist/detail', { id, n: 0, s: 0 })
      const playlist = body?.playlist
      if (String(playlist?.creator?.userId) !== ownerId) throw new WritebackError('owner')
      // The special "liked songs" list uses a separate API. Only ordinary owned lists qualify.
      if (playlist.specialType !== 0) throw new WritebackError('unsupported')
      if (!Array.isArray(playlist.trackIds)) throw new WritebackError('incomplete')
      const tracks = playlist.trackIds.map((item: any) => ({ key: numberId(item.id), songId: numberId(item.id) }))
      const next = complete(tracks, playlist.trackCount)
      hasSnapshot = true
      return { name: String(playlist.name), tracks: next }
    }
    const write = async(path: string, data: Record<string, unknown>) => {
      if (!hasSnapshot) throw new WritebackError('incomplete')
      await wy(`/api${path}`, data)
    }
    const manipulate = async(op: string, tracks: Track[]) => {
      const ids = tracks.map(track => numberId(track.key))
      await batches(ids, async batch => write('/playlist/manipulate/tracks', { op, pid: id, trackIds: JSON.stringify(batch), imme: 'true' }))
    }
    return {
      ...common,
      ownerId,
      capabilities: { rename: true, order: true },
      read,
      add: async tracks => manipulate('add', tracks),
      remove: async tracks => manipulate('del', tracks),
      rename: async name => write('/playlist/update/name', { id, name }),
      order: async keys => write('/playlist/manipulate/tracks', { pid: id, op: 'update', trackIds: JSON.stringify(keys.map(numberId)) }),
    }
  }

  if (source === 'tx') {
    const { accountId: ownerId, key, platform, identityUncertain } = parseQQWebCookie(cookie)
    if (!ownerId || !key || identityUncertain) throw new WritebackError('login')
    let credentialKey = { cookie, key }
    const readKey = (value: string) => {
      if (value === credentialKey.cookie) return credentialKey.key
      const current = parseQQWebCookie(value)
      if (!current.key || current.identityUncertain || current.accountId !== ownerId || current.platform !== platform) throw new WritebackError('login')
      return current.key
    }
    const readQQContext = async(version?: number) => {
      const context = await getQQLoginContext()
      guard()
      // Also reject if the renderer observed a newer epoch while this IPC reply was pending.
      if (context.pending || qqLoginVersion.value > context.version ||
        (version !== undefined && context.version !== version)) throw new WritebackError('login')
      return context
    }
    // Pin the epoch before waiting for the request queue. The actual request gets a fresh credential.
    const auth = await readQQContext()
    if (getCookie('tx') !== cookie || auth.cookieTag !== qqCookieTag(cookie)) throw new WritebackError('login')
    checkCookie = value => {
      if (qqLoginVersion.value > auth.version) throw new WritebackError('login')
      readKey(value)
    }
    const assertQQSession = async() => {
      await readQQContext(auth.version)
      assertActive()
    }
    const getQQRequest = async() => {
      const context = await readQQContext(auth.version)
      const currentCookie = getCookie('tx')
      if (context.cookieTag !== qqCookieTag(currentCookie)) throw new WritebackError('login')
      const currentKey = readKey(currentCookie)
      credentialKey = { cookie: currentCookie, key: currentKey }
      return { context, cookie: currentCookie, key: currentKey }
    }
    const qqRequest = async<T>(send: (cookie: string, key: string) => Promise<T>, mode: 'write' | 'read' | 'ownership') => queuePlatformRequest(source, async() => {
      const credentials = await getQQRequest()
      const attempt = async(current: typeof credentials) => {
        // Check again synchronously after the credential helper resolves, before sending.
        guard()
        if (qqLoginVersion.value > current.context.version || current.cookie !== getCookie('tx')) throw new WritebackError('login')
        let authRejected = false
        try {
          return await send(current.cookie, current.key)
        } catch (error) {
          authRejected = error instanceof QQAuthenticationError
          throw error
        } finally {
          // Detail pages are accepted only after the authoritative check of the complete playlist.
          if (mode === 'read' && !authRejected) assertActive()
          else await assertQQSession()
        }
      }
      try {
        return await attempt(credentials)
      } catch (error) {
        if (!(error instanceof QQAuthenticationError)) throw error
        const recovery = recoverQQCredential(credentials.context)
        if (mode === 'write') void recovery
        else {
          const renewed = await recovery
          const current = await getQQRequest()
          const canRetry = mode === 'ownership'
            ? renewed?.state === 'valid' && renewed.version === auth.version &&
              renewed.cookieTag !== credentials.context.cookieTag && renewed.cookieTag === current.context.cookieTag
            : current.key !== credentials.key
          if (canRetry) {
            try { return await attempt(current) } catch (retryError) {
              if (!(retryError instanceof QQAuthenticationError)) throw retryError
            }
          }
        }
        throw new WritebackError('login')
      }
    })
    // This endpoint is specifically the current user's created lists, excluding subscriptions.
    const own = await qqRequest(getQQOwnedPlaylistsOnce, 'ownership')
    if (!own.some(playlist => playlist.id === id)) throw new WritebackError('owner')
    const cgi = async(module: string, method: string, param: Record<string, unknown>, readOnly = false) => qqRequest(async(currentCookie, key) => {
      const payload = buildQQPlaylistBody(ownerId, key, platform === 'wechat' ? 1 : 2, module, method, param)
      let url = QQ_WEB_CGI_URL
      if (module === 'music.musicasset.PlaylistDetailWrite' &&
        (method === 'AddSonglist' || method === 'DelSonglist') && param.dirId === 201) {
        // Local synchronous signing does not create another account-check boundary.
        url = `https://u.y.qq.com/cgi-bin/musics.fcg?sign=${zzcSign(payload)}`
      }
      const { body } = await fetchResponse(url, {
        method: 'post',
        timeout: 15000,
        qqAuth: true,
        sensitive: true,
        follow_max: 0,
        headers: qqWebHeaders(currentCookie),
        body: payload,
      })
      if (hasQQLoginRejection(body?.code, body?.req?.code)) throw new QQAuthenticationError()
      if (body?.code !== 0 || body?.req?.code !== 0 || !body.req.data) throw new WritebackError('failed')
      return body.req.data
    }, readOnly ? 'read' : 'write')
    let dirId: number | undefined
    const tid = qqPlaylistId(id)
    const readDetail = async() => {
      const page = await readQQPlaylist(tid, async param => cgi('music.srfDissInfo.DissInfo', 'CgiGetDiss', param, true), { previousDirectory: dirId })
      await assertQQSession()
      const tracks = page.songs.map(song => {
        const type: unknown = song.type ?? song.songtype
        return {
          key: String(song.mid ?? song.songmid ?? ''),
          songId: (song.id ?? song.songid) == null ? undefined : numberId(song.id ?? song.songid),
          songType: type == null ? undefined : safeNumber(type),
        }
      })
      // Never use a directory taken from a partial or inconsistent read for a later write.
      // eslint-disable-next-line require-atomic-updates
      dirId = page.directory
      return { snapshot: { name: page.name, tracks }, songs: page.songs }
    }
    const read = async(): Promise<Snapshot> => (await readDetail()).snapshot
    const readForRefresh = async() => {
      const { snapshot, songs } = await readDetail()
      const music = filterQQPlaylistSongs(songs)
      const mids = new Set(music.map(song => song.source === 'tx' ? song.meta.songId : undefined))
      if (music.length !== snapshot.tracks.length || snapshot.tracks.some(track => !mids.has(track.key))) throw new WritebackError('incomplete')
      return { snapshot, songs: music }
    }
    const write = async(method: string, tracks: Track[]) => {
      if (dirId === undefined) throw new WritebackError('incomplete')
      const mids = [...new Set(tracks.filter(track => track.songId == null).map(track => track.key))]
      if (mids.includes('') || mids.includes('undefined')) throw new WritebackError('identity')
      const details = new Map<string, { songId: unknown, songType: unknown }>()
      await batches(mids, async batch => {
        await assertQQSession()
        for (const song of await getMusicInfos(batch)) details.set(song.songmid as string, song)
      }, 10)
      const songs = tracks.map(track => {
        const detail = track.songId == null ? details.get(track.key) : undefined
        const songId = qqPlaylistId(track.songId ?? detail?.songId)
        return { songId, songType: safeNumber(track.songType ?? detail?.songType ?? 0) }
      })
      await batches(songs, async batch => {
        const data = await cgi('music.musicasset.PlaylistDetailWrite', method, { dirId, tid, bFmtUtf8: true, v_songInfo: batch })
        if (data.retCode !== 0) throw new WritebackError('failed')
      })
    }
    return { ...common, ownerId, capabilities: { rename: false, order: false }, read, readForRefresh, add: async tracks => write('AddSonglist', tracks), remove: async tracks => write('DelSonglist', tracks) }
  }

  if (source === 'kg') {
    const auth = getKugouAuth(cookie)
    const own = await queuePlatformRequest(source, async() => getRemotePlaylists('kg', cookie))
    if (!own.some(playlist => playlist.id === id)) throw new WritebackError('owner')
    const name = own.find(playlist => playlist.id === id)!.name
    const kg = async(path: string, data: Record<string, unknown>, extra: Record<string, string | number> = {}) => {
      assertActive()
      return queuePlatformRequest(source, async() => { assertActive(); return requestKugou(path, 'cloudlist.service.kugou.com', { ...data, userid: auth.userid, token: auth.token }, auth, extra) })
    }
    const read = async(): Promise<Snapshot> => {
      const tracks: Track[] = []
      let total: number | undefined
      for (let page = 1; page <= 1000; page++) {
        const data = await kg('/v4/get_list_all_file', { listid: id, page, pagesize: 100, area_code: 1, allplatform: 1, type: 0 })
        if (!Array.isArray(data?.info)) throw new WritebackError('incomplete')
        if (total !== undefined && total !== Number(data.count)) throw new WritebackError('incomplete')
        total = Number(data.count)
        for (const song of data.info) {
          const hash = String(song.hash ?? song.FileHash ?? '').toLowerCase()
          if (!/^[a-f0-9]{32}$/.test(hash)) throw new WritebackError('identity')
          tracks.push({ key: hash, hash, fileId: numberId(song.fileid), name: song.name ?? song.filename })
        }
        if (!data.info.length || tracks.length >= total) break
      }
      return { name, tracks: complete(tracks, total) }
    }
    return {
      ...common,
      ownerId: auth.userid,
      capabilities: { rename: false, order: false },
      read,
      add: async tracks => {
        const resources = tracks.map(track => {
          if (!track.hash || !/^[a-f0-9]{32}$/i.test(track.hash) || !track.name) throw new WritebackError('identity')
          // LX's audio_id is not a mixsongid. The API accepts name/hash with optional album information.
          return { number: 1, name: track.name, hash: track.hash, size: 0, sort: 0, timelen: 0, bitrate: 0, album_id: safeNumber(track.albumId ?? 0), mixsongid: 0 }
        })
        await batches(resources, async batch => {
          await kg('/cloudlist.service/v6/add_song', { listid: id, list_ver: 0, type: 0, slow_upload: 1, scene: 'false;null', data: batch }, { last_time: Math.floor(Date.now() / 1000), last_area: 'gztx' })
        })
      },
      remove: async tracks => {
        const resources = tracks.map(track => ({ fileid: safeNumber(track.fileId) }))
        await batches(resources, async batch => { await kg('/v4/delete_songs', { listid: id, list_ver: 0, type: 0, data: batch }) })
      },
    }
  }

  let pacmtoken = getCookieValue(cookie, 'pacmtoken') ?? getCookieValue(cookie, 'mg_auth_pacmtoken')
  const ownerId = getCookieValue(cookie, 'mg_auth_uid') ?? getCookieValue(cookie, 'USER_ID')
  if (!pacmtoken || !ownerId) throw new WritebackError('login')
  let hasSnapshot = false
  const mg = async(path: string, data?: Record<string, unknown>) => {
    if (data && !hasSnapshot) throw new WritebackError('incomplete')
    const response = await request(`https://app.c.nf.migu.cn${path}`, {
      method: data ? 'post' : 'get',
      headers: { Cookie: `pacmtoken=${pacmtoken}`, Referer: 'https://music.migu.cn/', 'Content-Type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    })
    assertActive()
    const setCookies = response.headers?.['set-cookie'] ?? []
    const nextToken = (Array.isArray(setCookies) ? setCookies : [setCookies]).map((item: string) => /(?:^|;\s*)pacmtoken=([^;]+)/.exec(item)?.[1]).find(Boolean)
    if (nextToken && nextToken !== pacmtoken) {
      pacmtoken = nextToken
      cookie = cookie.split(';').map(item => item.trim()).filter(item => !/^(pacmtoken|mg_auth_pacmtoken)=/.test(item)).concat(`pacmtoken=${nextToken}`, `mg_auth_pacmtoken=${nextToken}`).join('; ')
      await updateSetting({ 'cookie.mg': cookie })
    }
    if (String(response.body?.code) !== '000000') throw new WritebackError('failed')
    return response.body
  }
  const getOwnedPlaylist = async() => {
    const home = await mg('/pc/user/home-page/v2.0')
    const playlists = home?.data?.myCreatedMusicLists?.createdMusicLists
    const playlist = Array.isArray(playlists) && playlists.find((item: any) => String(item.musicListId ?? item.id) === id)
    if (!playlist) throw new WritebackError('owner')
    return playlist
  }
  // Import uses its own reader, which needs any token rotated by the home request first.
  if (mode === 'refresh') await getOwnedPlaylist()
  const read = async(): Promise<Snapshot> => {
    hasSnapshot = false
    const playlist = await getOwnedPlaylist()
    const tracks: Track[] = []
    let total: number | undefined
    for (let page = 1; page <= 1000; page++) {
      const body = await mg(`/MIGUM3.0/resource/playlist/song/v2.0?pageNo=${page}&pageSize=100&playlistId=${id}`)
      const data = body.data
      if (!Array.isArray(data?.songList)) throw new WritebackError('incomplete')
      if (total !== undefined && total !== Number(data.totalCount)) throw new WritebackError('incomplete')
      total = Number(data.totalCount)
      for (const song of data.songList) tracks.push({ key: numberId(song.songId), songId: numberId(song.songId), contentId: numberId(song.contentId), copyrightId: song.copyrightId })
      if (!data.songList.length || tracks.length >= total) break
    }
    const next = complete(tracks, total)
    hasSnapshot = true
    return { name: String(playlist.title ?? playlist.name), tracks: next }
  }
  return {
    ...common,
    ownerId,
    capabilities: { rename: true, order: false },
    read,
    add: async tracks => {
      const contentIds: string[] = []
      for (const track of tracks) {
        if (track.contentId) contentIds.push(numberId(track.contentId))
        else {
          if (!track.copyrightId) throw new WritebackError('identity')
          const body = await mg(`/MIGUM2.0/v1.0/content/resourceinfo.do?resourceType=2&copyrightId=${encodeURIComponent(track.copyrightId)}`)
          const song = body.resource?.find((item: any) => String(item.songId) === track.key && item.copyrightId === track.copyrightId)
          contentIds.push(numberId(song?.contentId))
        }
      }
      await batches(contentIds, async batch => { await mg('/pc/user/api/add-music-list-song/v1.0', { id, contentIds: batch }) })
    },
    remove: async tracks => {
      const contentIds = tracks.map(track => numberId(track.contentId))
      await batches(contentIds, async batch => { await mg('/pc/user/h5-import-musiclist/v1.0', { id, channel: '23', songflag: '2', contentId: batch[0] }) }, 1)
    },
    rename: async title => { await mg('/pc/user/h5-import-musiclist/v1.0', { id, title, channel: '23', songflag: '0' }) },
  }
}
