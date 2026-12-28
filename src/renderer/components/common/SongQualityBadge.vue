<template>
  <span v-show="label" v-quality-row="song" class="no-select badge badge-theme-primary">{{ label ? $t(label) : '' }}</span>
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { qualityList } from '@renderer/store'
import { getVerifiedMaxQuality, qualityRow as vQualityRow } from '@renderer/core/music/qualityProbe'

const props = defineProps<{ song: LX.Music.MusicInfo }>()
const label = computed(() => {
  const { song } = props
  if (song.source === 'local') return ''
  switch (getVerifiedMaxQuality(song, qualityList.value[song.source] ?? [])) {
    case 'master': return 'tag__master'
    case 'atmos_plus': return 'tag__atmos_plus'
    case 'atmos': return 'tag__atmos'
    case 'hires': return 'tag__hires'
    case 'flac24bit': return 'tag__lossless_24bit'
    case 'flac':
    case 'ape':
    case 'wav': return 'tag__lossless'
    case '320k': return 'tag__high_quality'
    default: return ''
  }
})
</script>
