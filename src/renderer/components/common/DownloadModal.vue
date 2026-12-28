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
        <h2>{{ info.name }}<small>{{ info.singer }}</small></h2>
        <div :class="$style.qualityList" :aria-busy="refreshingQuality">
          <base-btn v-for="quality in qualitys" :key="quality.type" :disabled="starting || !!pendingQuality" @click="handleClick(quality.type)">
            <span :class="$style.row">
              <span>{{ getTypeName(quality.type) }}</span>
              <span :class="$style.size">{{ getQualitySizeLabel(quality) }}</span>
            </span>
          </base-btn>
        </div>
        <p v-if="refreshingQuality || !qualitys.length" :class="$style.hint" role="status">{{ $t(refreshingQuality ? 'loading' : 'download__quality_lookup_failed') }}</p>
      </template>
    </main>
  </material-modal>
</template>

<script>
import { qualityList } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { markRaw } from '@common/utils/vueTools'
import { createDownloadTasks, findDownloadTask, getDownloadList, redownloadDownloadTask } from '@renderer/store/download/action'
import { resolveDownloadQuality } from '@renderer/utils/qualityDetail'
import { getCachedDetailedSong, primeQualityRows, recordDetailedQuality } from '@renderer/core/music/qualityProbe'
import { getDownloadTiers } from '@renderer/core/downloadLoadBalance'
import { formatQualitySize, getDownloadQualityOptions, normalizeKwMusicInfo, qualityLabel } from './downloadQuality'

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
      qualityReady: null,
      resolvedMusicInfo: null,
      qualityLookupController: null,
      // 命中的重复下载任务；非空时弹窗顶部展示“是否重新下载”
      duplicateTask: null,
      pendingQuality: null,
      // ask：允许覆盖重下；notice：开启了跳过同名文件，只说明已下载过
      duplicateMode: 'ask',
    }
  },
  computed: {
    lookupTarget() {
      return this.show ? this.musicInfo : null
    },
    info() {
      if (this.resolvedMusicInfo) return this.resolvedMusicInfo
      if (['kg', 'wy'].includes(this.musicInfo?.source)) return getCachedDetailedSong(this.musicInfo)
      return normalizeKwMusicInfo(this.musicInfo) || {}
    },
    sourceQualityList() {
      const source = this.musicInfo?.source
      return this.show && source ? getDownloadTiers(source, this.qualityList[source]) : []
    },
    qualitys() {
      if (this.refreshingQuality && ['kg', 'wy'].includes(this.info.source) && this.info === this.musicInfo) return []
      // eslint-disable-next-line @typescript-eslint/unbound-method
      return this.sourceQualityList.length ? getDownloadQualityOptions(this.info, this.sourceQualityList) : []
    },
  },
  watch: {
    lookupTarget: { immediate: true, handler: 'resetQuality' },
  },
  beforeUnmount() {
    this.cancelQualityLookup()
  },
  methods: {
    cancelQualityLookup() {
      this.qualityLookupController?.abort()
      this.qualityLookupController = null
      this.qualityReady = null
      this.refreshingQuality = false
    },
    resetQuality(musicInfo) {
      this.cancelQualityLookup()
      this.duplicateTask = null
      this.pendingQuality = null
      this.duplicateMode = 'ask'
      this.resolvedMusicInfo = null
      if (!musicInfo || musicInfo.source === 'local') return
      const controller = new AbortController()
      this.qualityLookupController = controller
      this.refreshingQuality = true
      this.qualityReady = this.refreshQuality(musicInfo, controller)
    },
    async refreshQuality(musicInfo, controller) {
      // 详情只用于此次下载和本机缓存，避免打开弹窗触发整首歌的跨设备覆盖。
      const original = JSON.parse(JSON.stringify(musicInfo))
      let resolved
      if (['kg', 'wy'].includes(original.source)) {
        await primeQualityRows([original])
        if (controller.signal.aborted) return
        resolved = getCachedDetailedSong(original)
      }
      if (!resolved || resolved === original) resolved = await resolveDownloadQuality(original, controller.signal).catch(() => original)
      if (controller.signal.aborted || !this.show || this.musicInfo !== musicInfo) return
      this.refreshingQuality = false
      if (resolved === original) return
      this.resolvedMusicInfo = markRaw(resolved)
      recordDetailedQuality(resolved)
    },
    getQualitySizeLabel(quality) {
      if (quality.size) return formatQualitySize(quality.size)
      return this.$t(this.refreshingQuality ? 'loading' : 'download__size_unknown')
    },
    async handleClick(quality) {
      if (this.starting || this.pendingQuality || !this.qualitys.some(item => item.type === quality)) return
      // 用户在详情返回前就点击时，等待同一次查询，不取消它也不拿旧 MID 建任务。
      const controller = this.qualityLookupController
      this.pendingQuality = quality
      await Promise.all([this.qualityReady, getDownloadList().catch(() => {})])
      if (controller?.signal.aborted || !this.show) return
      this.pendingQuality = null
      if (!this.qualitys.some(item => item.type === quality)) return
      // 同一首歌同一音质已在下载列表时，先让用户确认是否覆盖重下
      const duplicate = findDownloadTask(this.info, quality)
      if (duplicate) {
        this.pendingQuality = quality
        this.duplicateTask = duplicate
        // 音质不符是在分配文件之前失败的，没有同名文件需要覆盖。
        if (duplicate.failure?.code === 'DOWNLOAD_QUALITY_MISMATCH' && !duplicate.downloaded && !duplicate.metadata.fileAllocated) {
          await this.confirmRedownload()
          return
        }
        // 开启「跳过同名文件」时不会重新下载，只提示已下载过
        this.duplicateMode = appSetting['download.skipExistFile'] ? 'notice' : 'ask'
        return
      }
      await this.startDownload(quality)
    },
    getTaskMusicInfo() {
      const musicInfo = JSON.parse(JSON.stringify(this.info))
      const { meta } = musicInfo
      meta.qualitys ||= []
      meta._qualitys ||= {}
      for (const { type, size } of this.qualitys) {
        const row = meta.qualitys.find(item => item.type === type)
        meta._qualitys[type] = { ...meta._qualitys[type], size }
        if (row) row.size = size
        else meta.qualitys.push({ type, size })
      }
      return musicInfo
    },
    async startDownload(quality) {
      this.starting = true
      try {
        const musicInfo = this.getTaskMusicInfo()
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
        if (await redownloadDownloadTask(this.duplicateTask, { rename, musicInfo: this.getTaskMusicInfo() })) this.$emit('update:show', false)
      } finally { this.restarting = false }
    },
    handleClose() {
      if (this.starting || this.restarting) return
      this.cancelQualityLookup()
      this.$emit('update:show', false)
    },
    getTypeName(quality) {
      const name = qualityLabel(quality, this.info.source)
      if (quality === 'atmos' || quality === 'atmos_plus') return this.$t('download__spatial') + ' ' + name
      if (quality === 'master') return this.$t('download__master') + ' ' + name
      if (name === 'Hi-Res') return this.$t('download__lossless') + ' Hi-Res 24-Bit'
      if (quality === '320k') return this.$t('download__high_quality') + ' ' + name
      if (quality === '128k' || quality === '192k') return this.$t('download__normal') + ' ' + name
      return this.$t('download__lossless') + ' ' + name
    },
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.main {
  padding: 15px;
  max-width: 400px;
  width: min(330px, 75vw);
  max-height: 70vh;
  overflow-y: auto;
  display: flex;
  flex-flow: column nowrap;
  > :not(.qualityList) { flex-shrink: 0; }
  h2 {
    overflow-wrap: anywhere;
    font-size: 15px;
    small {
      display: block;
      margin-top: 4px;
      color: var(--color-font-label);
    }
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
.qualityList {
  display: grid;
  gap: 8px;
  max-height: 330px;
  overflow-y: auto;
  > * { min-height: 36px; }
  + * { margin-top: 10px; }
}
.row {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  text-align: left;
  small {
    display: block;
    font-size: 11px;
    margin-top: 2px;
  }
}
.size {
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

</style>
