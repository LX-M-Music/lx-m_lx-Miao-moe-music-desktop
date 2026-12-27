<template>
  <material-modal :show="show" :bg-close="bgClose && !starting && !restarting" :teleport="teleport" @close="handleClose">
    <main :class="$style.main">
      <template v-if="duplicateTask">
        <h2>{{ duplicateMode === 'notice' ? $t('download__duplicate_skip_title') : $t('download__duplicate_title') }}</h2>
        <p :class="$style.hint" role="status">
          <template v-if="duplicateMode === 'notice'">
            {{ $t('download__duplicate_skip_desc', { name: info.name, quality: getTypeName(pendingQuality), setting: $t('setting__download_skip_exist_file') }) }}
          </template>
          <template v-else>
            {{ $t('download__duplicate_desc', { name: info.name, quality: getTypeName(pendingQuality) }) }}
          </template>
        </p>
        <template v-if="duplicateMode === 'notice'">
          <base-btn :class="$style.btn" @click="cancelRedownload">{{ $t('download__duplicate_skip_ok') }}</base-btn>
        </template>
        <template v-else>
          <base-btn :class="$style.btn" :disabled="restarting" @click="confirmRedownload(false)">{{ $t('download__redownload') }}</base-btn>
          <base-btn :class="$style.btn" :disabled="restarting" @click="confirmRedownload(true)">{{ $t('download__redownload_rename') }}</base-btn>
          <base-btn :class="$style.btn" :disabled="restarting" @click="cancelRedownload">{{ $t('btn_cancel') }}</base-btn>
        </template>
      </template>
      <template v-else>
        <h2>{{ info.name }}<br>{{ info.singer }}</h2>
        <base-btn v-for="quality in qualitys" :key="quality.type" :class="$style.btn" :disabled="starting" @click="handleClick(quality.type)">
          {{ getTypeName(quality.type) }}{{ getQualitySizeLabel(quality) }}
        </base-btn>
        <base-btn v-if="isQualityPending" :class="$style.btn" disabled>{{ $t('loading') }}</base-btn>
        <div v-else-if="unconfirmedQualities.length" :class="$style.hint" role="status">
          {{ $t('download__quality_unconfirmed') }}
          <div :class="$style.tiers">
            <span v-for="type in unconfirmedQualities" :key="type">{{ type === 'flac24bit' ? 'FLAC 24Bit' : type.replace('_', ' ').toUpperCase() }}</span>
          </div>
        </div>
        <p v-if="qualityLookupFailed" :class="$style.hint" role="status">{{ $t('download__quality_lookup_failed') }}</p>
        <base-btn v-if="canRetrySizes" min :class="$style.btn" @click="refreshQuality(true)">{{ $t('reload') }}</base-btn>
      </template>
    </main>
  </material-modal>
</template>

<script>
import { qualityList } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { createDownloadTasks, findDownloadTask, redownloadDownloadTask } from '@renderer/store/download/action'
import { toNewMusicInfo, toOldMusicInfo } from '@renderer/utils'
import musicSdk from '@renderer/utils/musicSdk'
import { fetchPlatformDetailedQuality } from '@renderer/utils/qualityDetail'
import { recordDetailedQuality } from '@renderer/core/music/qualityProbe'
import { getMusicUrl as getStoredMusicUrl } from '@renderer/utils/ipc'
import { getAudioFileSize } from '@renderer/utils/request'
import { awaitRequest, getRequestSignal, withRequestDeadline } from '@renderer/utils/requestContext'
import { sizeFormate } from '@common/utils/common'
import { getDownloadQualityOptions, getUnconfirmedQualities, isExtraDownloadQuality, mergeMatchedSearchQuality, shouldRefreshDownloadQuality } from './downloadQuality'

export default {
  props: {
    show: {
      type: Boolean,
      default: false,
    },
    musicInfo: {
      type: [Object, null],
      required: true,
    },
    listId: {
      type: String,
      default: '',
    },
    resolveQualityFromSearch: {
      type: Boolean,
      default: false,
    },
    bgClose: {
      type: Boolean,
      default: true,
    },
    teleport: {
      type: String,
      default: '#root',
    },
  },
  emits: ['update:show'],
  setup() {
    return {
      qualityList,
    }
  },
  data() {
    return {
      starting: false,
      restarting: false,
      refreshingQuality: false,
      qualityLookupFailed: false,
      resolvedMusicInfo: null,
      qualityLookupController: null,
      qualitySizes: {},
      qualitySizeLoading: {},
      // 命中的重复下载任务；非空时弹窗顶部展示“是否重新下载”
      duplicateTask: null,
      pendingQuality: null,
      // ask：允许覆盖重下；notice：开启了跳过同名文件，只说明已下载过
      duplicateMode: 'ask',
    }
  },
  computed: {
    info() {
      return this.resolvedMusicInfo || this.musicInfo || {}
    },
    sourceQualityList() {
      return this.qualityList[this.musicInfo?.source] || []
    },
    canRetrySizes() {
      return !this.refreshingQuality && !Object.values(this.qualitySizeLoading).some(Boolean) &&
        (this.qualityLookupFailed || this.qualitys.some(item => !item.size))
    },
    unconfirmedQualities() {
      // Vue unwraps these computed properties to arrays on the component instance.
      // eslint-disable-next-line @typescript-eslint/unbound-method
      return getUnconfirmedQualities(this.sourceQualityList, this.qualitys)
    },
    isQualityPending() {
      // 正在查询/补全音质时，未确认的高档位先不展示，留一个加载占位
      return this.refreshingQuality
    },
    qualitys() {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const options = getDownloadQualityOptions(this.info, this.sourceQualityList).map(quality => ({
        ...quality,
        size: quality.size || this.qualitySizes[quality.type] || null,
      }))
      if (!this.isQualityPending) return options
      // 未声明档位的源仍需等元数据补全；自定义源声明的档位已知，立即展示可选，
      // 元数据查询只用来补充大小，不再临时隐藏高档位。
      if (this.sourceQualityList.length) return options
      return options.filter(quality => !isExtraDownloadQuality(quality.type))
    },
  },
  watch: {
    show: {
      immediate: true,
      handler(show) {
        this.duplicateTask = null
        this.pendingQuality = null
        this.duplicateMode = 'ask'
        if (show) void this.refreshQuality()
        else this.cancelQualityLookup()
      },
    },
    musicInfo() {
      if (this.show) void this.refreshQuality()
    },
    sourceQualityList() {
      if (this.show) void this.refreshQuality()
    },
  },
  beforeUnmount() {
    this.cancelQualityLookup()
  },
  methods: {
    cancelQualityLookup() {
      this.qualityLookupController?.abort()
      this.qualityLookupController = null
      this.refreshingQuality = false
    },
    async refreshQuality(forceRefresh = false) {
      this.cancelQualityLookup()
      this.resolvedMusicInfo = null
      this.qualityLookupFailed = false
      this.qualitySizes = {}
      this.qualitySizeLoading = {}
      const musicInfo = this.musicInfo
      if (!this.show || !musicInfo) return
      const controller = new AbortController()
      this.qualityLookupController = controller
      let resolved = musicInfo
      if (forceRefresh || shouldRefreshDownloadQuality(musicInfo, this.sourceQualityList, this.listId || this.resolveQualityFromSearch)) {
        const searchSource = musicSdk[musicInfo.source]?.musicSearch
        const search = searchSource?.search
        if (typeof search == 'function') {
          this.refreshingQuality = true
          try {
            const query = `${musicInfo.name} ${musicInfo.singer || ''}`.trim()
            const matchedInfo = await withRequestDeadline(8000, async() => {
              const result = await search.call(searchSource, query, 1, 30, { refresh: forceRefresh })
              let info = mergeMatchedSearchQuality(musicInfo, result.list.map(toNewMusicInfo))
              if (info === musicInfo && musicInfo.singer) {
                const byName = await search.call(searchSource, musicInfo.name, 1, 50, { refresh: forceRefresh })
                info = mergeMatchedSearchQuality(musicInfo, byName.list.map(toNewMusicInfo))
              }
              return info
            }, controller.signal)
            if (this.qualityLookupController !== controller || !this.show) return
            resolved = matchedInfo
            if (matchedInfo === musicInfo) this.qualityLookupFailed = true
          } catch {
            if (this.qualityLookupController === controller && !controller.signal.aborted) this.qualityLookupFailed = true
          } finally {
            if (this.qualityLookupController === controller) this.refreshingQuality = false
          }
        }
      }
      if (this.qualityLookupController !== controller || !this.show) return
      this.resolvedMusicInfo = resolved
      const missing = getDownloadQualityOptions(resolved, this.sourceQualityList).some(item => !item.size)
      if (['wy', 'tx', 'kg', 'mg'].includes(resolved.source) && (missing || !this.sourceQualityList.length || forceRefresh)) {
        const baseInfo = resolved
        if (this.qualityLookupController === controller) this.refreshingQuality = true
        resolved = await withRequestDeadline(8000, async() => fetchPlatformDetailedQuality(baseInfo, forceRefresh || missing), controller.signal).catch(() => baseInfo)
        if (this.qualityLookupController !== controller || !this.show) return
        if (resolved !== baseInfo && resolved.meta?._full) this.qualityLookupFailed = false
        if (this.qualityLookupController === controller) this.refreshingQuality = false
      }
      if (this.qualityLookupController !== controller || !this.show) return
      this.resolvedMusicInfo = resolved
      recordDetailedQuality(resolved)
      void this.refreshExtendedSizes(controller)
    },
    async refreshExtendedSizes(controller) {
      const musicInfo = this.info
      const missing = getDownloadQualityOptions(musicInfo, this.sourceQualityList)
        .filter(quality => !quality.size)
      this.qualitySizeLoading = Object.fromEntries(missing.map(({ type }) => [type, true]))
      // Limit concurrency to 2 so probing HEAD sizes never hammers the custom source
      // or delays download dialog opening; stop early on abort or close.
      const queue = [...missing]
      // Vue proxies nested in types/_types cannot be structured-cloned by Electron IPC.
      const song = queue.length ? JSON.parse(JSON.stringify(toOldMusicInfo(musicInfo))) : null
      const workers = Array.from({ length: Math.min(2, queue.length) }, async() => {
        while (queue.length) {
          if (controller.signal.aborted || this.qualityLookupController !== controller || !this.show) return
          const { type } = queue.shift()
          let bytes = null
          try {
            bytes = await withRequestDeadline(8000, async() => {
              const reqSignal = getRequestSignal()
              const cachedUrl = await awaitRequest(getStoredMusicUrl(musicInfo, type)).catch(() => null)
              if (reqSignal.aborted) return null
              if (cachedUrl) {
                const cachedSize = await getAudioFileSize(cachedUrl, reqSignal).catch(() => null)
                if (cachedSize) return cachedSize
              }
              // For active custom sources, request via their API (not only musicSdk default routing)
              // so extended tiers are probed against the configured source.
              const result = await awaitRequest(musicSdk[musicInfo.source].getMusicUrl(song, type))
              if (!result?.url || (result.type && result.type !== type)) return null
              if (result.sizeBytes > 0) return result.sizeBytes
              return getAudioFileSize(result.url, reqSignal)
            }, controller.signal)
          } catch {}
          if (this.qualityLookupController !== controller || !this.show) return
          if (bytes) this.qualitySizes = { ...this.qualitySizes, [type]: sizeFormate(bytes) }
          this.qualitySizeLoading = { ...this.qualitySizeLoading, [type]: false }
        }
      })
      await Promise.all(workers)
    },
    getQualitySizeLabel(quality) {
      if (quality.size) return ` - ${String(quality.size).toUpperCase()}`
      return ` - ${this.$t(this.refreshingQuality || this.qualitySizeLoading[quality.type] ? 'loading' : 'download__size_unknown')}`
    },
    async handleClick(quality) {
      if (this.starting) return
      // 同一首歌同一音质已在下载列表时，先让用户确认是否覆盖重下
      const duplicate = findDownloadTask(this.info, quality)
      if (duplicate) {
        this.pendingQuality = quality
        this.duplicateTask = duplicate
        // 开启「跳过同名文件」时不会重新下载，只提示已下载过
        this.duplicateMode = appSetting['download.skipExistFile'] ? 'notice' : 'ask'
        return
      }
      await this.startDownload(quality)
    },
    async startDownload(quality) {
      this.starting = true
      try {
        const musicInfo = JSON.parse(JSON.stringify(this.info))
        // Preserve probed sizes (qualitySizes) into meta._qualitys so the download
        // size check can compare against them when enabled.
        for (const [type, size] of Object.entries(this.qualitySizes || {})) {
          if (!size) continue
          if (!musicInfo.meta) musicInfo.meta = {}
          if (!musicInfo.meta._qualitys) musicInfo.meta._qualitys = {}
          musicInfo.meta._qualitys[type] = { ...musicInfo.meta._qualitys[type], size }
          const row = musicInfo.meta.qualitys?.find(item => item.type === type)
          if (row) row.size = size
          else if (Array.isArray(musicInfo.meta.qualitys)) musicInfo.meta.qualitys.push({ type, size })
        }
        if (await createDownloadTasks([musicInfo], quality, this.listId)) this.$emit('update:show', false)
      } finally { this.starting = false }
    },
    cancelRedownload() {
      if (this.restarting) return
      this.duplicateTask = null
      this.pendingQuality = null
      this.duplicateMode = 'ask'
    },
    async confirmRedownload(rename = false) {
      if (this.restarting || !this.duplicateTask) return
      this.restarting = true
      try {
        if (await redownloadDownloadTask(this.duplicateTask, { rename })) this.$emit('update:show', false)
      } finally { this.restarting = false }
    },
    handleClose() {
      if (this.starting || this.restarting) return
      this.$emit('update:show', false)
    },
    getTypeName(quality) {
      switch (quality) {
        case 'flac24bit':
          return this.$t('download__lossless') + ' FLAC 24Bit'
        case 'atmos_plus':
          return this.$t('download__lossless') + ' ATMOS PLUS'
        case 'hires':
        case 'atmos':
        case 'master':
        case 'flac':
        case 'ape':
        case 'wav':
          return this.$t('download__lossless') + ' ' + quality.toUpperCase()
        case '320k':
          return this.$t('download__high_quality') + ' ' + quality.toUpperCase()
        case '192k':
        case '128k':
          return this.$t('download__normal') + ' ' + quality.toUpperCase()
      }
    },
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.main {
  padding: 15px;
  max-width: 400px;
  min-width: 200px;
  max-height: 70vh;
  overflow-y: auto;
  display: flex;
  flex-flow: column nowrap;
  > * { flex-shrink: 0; }
  h2 {
    font-size: 13px;
    color: var(--color-font);
    line-height: 1.3;
    text-align: center;
    margin-bottom: 15px;
  }
}

.btn {
  display: block;
  margin-bottom: 15px;
  &:last-child {
    margin-bottom: 0;
  }
}
.hint {
  margin-bottom: 8px;
  color: var(--color-font-label);
  font-size: 12px;
  text-align: center;
}
.tiers {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 8px;
  span {
    padding: 3px 6px;
    border: 1px solid currentColor;
    border-radius: 4px;
  }
}

</style>
