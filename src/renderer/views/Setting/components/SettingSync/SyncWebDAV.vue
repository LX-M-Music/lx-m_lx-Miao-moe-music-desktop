<template>
  <dd>
    <h3 id="sync_webdav">{{ $t('setting__sync_webdav') }}</h3>
    <div :class="$style.panel">
      <base-checkbox id="setting_sync_webdav_enable" :disabled="disabled" :model-value="appSetting['sync.webdav.enable']" :label="$t('setting__sync_webdav_enable')" @update:model-value="updateOption('sync.webdav.enable', $event)" />
      <div :class="$style.fields">
        <label for="setting_sync_webdav_url">{{ $t('setting__sync_webdav_url') }}</label>
        <base-input id="setting_sync_webdav_url" v-model="form.url" :disabled="disabled" placeholder="https://dav.example.com/dav/" :auto-paste="false" />
        <label for="setting_sync_webdav_username">{{ $t('setting__sync_webdav_username') }}</label>
        <base-input id="setting_sync_webdav_username" v-model="form.username" :disabled="disabled" :trim="false" :auto-paste="false" autocomplete="off" />
        <label for="setting_sync_webdav_password">{{ $t('setting__sync_webdav_password') }}</label>
        <base-input id="setting_sync_webdav_password" v-model="form.password" type="password" :disabled="disabled" :trim="false" :auto-paste="false" autocomplete="new-password" />
        <label for="setting_sync_webdav_directory">{{ $t('setting__sync_webdav_directory') }}</label>
        <base-input id="setting_sync_webdav_directory" v-model="form.directory" :disabled="disabled" placeholder="lx-music" :auto-paste="false" />
        <label for="setting_sync_webdav_playlists_directory">{{ $t('setting__sync_webdav_playlists_directory') }}</label>
        <base-input id="setting_sync_webdav_playlists_directory" v-model="form.playlistsDirectory" :disabled="disabled" placeholder="LX_Music" :auto-paste="false" />
      </div>
      <div class="p" :class="$style.buttons">
        <base-btn min :disabled="disabled || !form.url.trim()" @click="saveConnection()">{{ $t('setting__sync_webdav_test_save') }}</base-btn>
        <span v-if="dirty" class="small">{{ $t('setting__sync_webdav_unsaved') }}</span>
        <span v-else-if="saved" class="small">{{ $t('setting__sync_webdav_saved') }}</span>
      </div>
      <p v-if="saveError" class="p small" role="alert">{{ saveError }}</p>

      <h3 id="sync_webdav_items">{{ $t('setting__sync_webdav_items') }}<svg-icon class="help-icon" name="help-circle-outline" :aria-label="$t('setting__sync_webdav_download_tip') + '\n' + $t('setting__sync_webdav_settings_tip') + '\n' + $t('setting__sync_webdav_mobile_tip') + (sectionEnabled('cookies') ? '\n' + $t('setting__sync_webdav_cookie_tip') : '')" /></h3>
      <div :class="$style.sharedOptions">
        <span aria-hidden="true"></span>
        <span>{{ $t('setting__sync_webdav_with_mobile') }}</span>
        <template v-for="section in mobileSections" :key="section">
          <base-checkbox :id="'setting_sync_webdav_' + section" :disabled="disabled" :model-value="sectionEnabled(section)" :label="$t('setting__sync_webdav_item_' + section)" @update:model-value="updateOption('sync.webdav.' + section, $event)" />
          <base-checkbox :id="'setting_sync_webdav_' + section + '_mobile'" :disabled="disabled || !sectionEnabled(section)" :model-value="appSetting[`sync.webdav.${section}WithMobile`]" :class="$style.mobileChoice" :aria-label="$t('setting__sync_webdav_item_' + section) + ' · ' + $t('setting__sync_webdav_with_mobile')" @update:model-value="updateOption('sync.webdav.' + section + 'WithMobile', $event)" />
        </template>
      </div>
      <div :class="$style.options">
        <base-checkbox
          v-for="section in ordinarySections" :id="'setting_sync_webdav_' + section" :key="section" :disabled="disabled"
          :model-value="sectionEnabled(section)" :label="$t('setting__sync_webdav_item_' + section)"
          @update:model-value="updateOption('sync.webdav.' + section, $event)"
        />
      </div>

      <div v-if="ignoredKeys.length" class="p" :class="$style.buttons">
        <base-btn min :disabled="disabled" @click="ignoreOpen = true">{{ $t('setting__sync_webdav_ignored_count', { count: ignoredKeys.length }) }} ›</base-btn>
      </div>
      <p v-if="ignoreNotice" class="p small" role="status">{{ ignoreNotice }}</p>
      <div class="p">
        <base-checkbox id="setting_sync_webdav_auto" :disabled="disabled" :model-value="appSetting['sync.webdav.autoSync']" :label="$t('setting__sync_webdav_auto')" @update:model-value="updateOption('sync.webdav.autoSync', $event)" />
        <common-setting-reveal :show="appSetting['sync.webdav.autoSync']" depends="setting_sync_webdav_auto">
          <div class="p" :class="$style.automatic">
            <label for="setting_sync_webdav_interval">{{ $t('setting__sync_webdav_interval') }}</label>
            <base-input id="setting_sync_webdav_interval" v-model="intervalInput" :class="$style.interval" type="number" min="1" max="1440" :disabled="disabled" @change="setInterval" />
          </div>
        </common-setting-reveal>
      </div>
      <div class="p" :class="$style.buttons">
        <base-btn min :disabled="disabled || !canSync" @click="run('sync')">{{ $t('setting__sync_webdav_sync') }}</base-btn>
        <base-btn min :disabled="disabled || !canSync" @click="run('upload')">{{ $t('setting__sync_webdav_upload') }}</base-btn>
        <base-btn min :disabled="disabled || !canSync" @click="run('download')">{{ $t('setting__sync_webdav_download') }}</base-btn>
      </div>
      <div class="p small" :class="$style.status" role="status" aria-live="polite">
        <div :class="$style.buttons">
          <span>{{ statusText }}</span>
          <base-btn v-if="pendingCount" min :disabled="disabled || !canSync || dirty" @click="inspectConflicts">{{ $t('setting__sync_webdav_handle_conflicts', { count: pendingCount }) }}</base-btn>
        </div>
        <span v-if="!webdav.busy && (lastTime || lastSuccessTime)">
          <template v-if="lastTime">{{ $t('setting__sync_webdav_last_time', { time: lastTime }) }}</template>
          <template v-if="lastSuccessTime"> · {{ $t('setting__sync_status_last_success', { time: lastSuccessTime }) }}</template>
        </span>
      </div>


    </div>
    <material-modal :show="ignoreOpen" :bg-close="!webdav.busy" teleport="#view" width="480px" max-width="90%" max-height="85%" @close="ignoreOpen = false">
      <div :class="$style.conflictDialog">
        <h2>{{ $t('setting__sync_webdav_ignored_count', { count: ignoredKeys.length }) }}</h2>
        <div :class="$style.conflictBody">
          <div v-for="key in ignoredKeys" :key="key" class="p" :class="$style.buttons">
            <span>{{ settingName(key) }}</span>
            <base-btn min :disabled="webdav.busy" @click="changeIgnored(key, false)">{{ $t('setting__sync_webdav_unignore') }}</base-btn>
          </div>
          <p v-if="ignoreNotice" role="status">{{ ignoreNotice }}</p>
        </div>
        <base-btn :disabled="webdav.busy" @click="ignoreOpen = false">{{ $t('setting__sync_webdav_conflict_later') }}</base-btn>
      </div>
    </material-modal>
    <material-modal :show="conflictOpen"  :bg-close="!webdav.busy" teleport="#view" width="640px" max-width="90%" max-height="85%" @close="closeConflicts" @after-enter="focusConflictDialog">
      <form ref="conflictDialog" :class="$style.conflictDialog" role="dialog" aria-modal="true" aria-labelledby="webdav_conflict_title" tabindex="-1" @keydown.esc.prevent.stop="closeConflicts" @submit.prevent="resolveConflicts">
        <h2 id="webdav_conflict_title">{{ $t('setting__sync_webdav_conflict_title') }}</h2>
        <div :class="$style.conflictBody">
          <p v-if="conflictNotice" :class="$style.conflictNotice" role="status">{{ conflictNotice }}</p>
          <section v-if="playlistConflicts.length" :class="$style.conflictGroup" aria-labelledby="webdav_playlist_conflicts">
            <h3 id="webdav_playlist_conflicts">{{ $t('setting__sync_webdav_item_playlists') }}</h3>
            <p>{{ $t('setting__sync_webdav_playlist_conflict_hint') }}</p>
            <p v-if="playlistRemaining" aria-live="polite">{{ $t('setting__sync_webdav_playlist_remaining', { count: playlistRemaining }) }}</p>
            <p v-if="playlistMergeSummaryText">{{ playlistMergeSummaryText }}</p>
            <SyncDiffPanel :diff="preview?.diff" :title="$t('setting__sync_webdav_diff_title')" :expanded="preview?.diff?.changes.some(change => change.detailKind === 'metadata') === true" />
            <fieldset v-for="(conflict, index) in playlistConflicts" :key="conflict.id" :class="$style.conflictGroup" :disabled="webdav.busy">
              <legend>{{ conflict.title }} · {{ $t('setting__sync_webdav_playlist_kind_' + conflict.kind) }}</legend>
              <div :class="$style.conflictSides">
                <label v-for="side in conflictSides" :key="side" :class="[$style.conflictSide, { [$style.chosen]: playlistChoices[conflict.id] === side }]">
                  <span :class="$style.conflictSideTitle">
                    <input type="radio" :name="'webdav-playlist-conflict-' + index" :checked="playlistChoices[conflict.id] === side" @change="playlistChoices[conflict.id] = side" />
                    {{ $t('setting__sync_webdav_conflict_' + side) }}
                  </span>
                  <span :class="$style.playlistChoiceDetail">{{ conflict[side] }}</span>
                </label>
              </div>
              <p v-if="conflict.kind === 'order'">{{ $t('setting__sync_webdav_playlist_order_hint') }}</p>
            </fieldset>
          </section>
          <section v-if="cookieConflicts.length" :class="$style.conflictGroup">
            <h3>{{ $t('setting__sync_webdav_item_cookies') }}</h3>
            <fieldset v-for="row in cookieConflicts" :key="row.platform" :class="$style.conflictGroup" :disabled="webdav.busy">
              <legend>{{ $t('source_' + row.platform) }}</legend>
              <div :class="$style.conflictSides">
                <label v-for="side in conflictSides" :key="side" :class="[$style.conflictSide, { [$style.chosen]: cookieChoices[row.platform] === side }]">
                  <span :class="$style.conflictSideTitle">
                    <input type="radio" :name="'webdav-cookie-' + row.platform" :checked="cookieChoices[row.platform] === side" :disabled="side === 'local' ? row.localMissing : row.remoteMissing" @change="cookieChoices[row.platform] = side" />
                    {{ $t('setting__sync_webdav_conflict_' + side) }}
                  </span>
                  <span>{{ row[side] }}</span>
                </label>
              </div>
            </fieldset>
          </section>
          <fieldset v-for="group in conflictGroups" :key="group[0]" :class="$style.conflictGroup" :disabled="webdav.busy">
            <legend>{{ group.map(section => $t('setting__sync_webdav_item_' + section)).join(' / ') }}</legend>
            <p v-if="group[0] === 'playlists' && !preview?.conflictSnapshot?.items.playlists?.remoteMissing">{{ $t('setting__sync_webdav_playlist_no_base') }}</p>
            <template v-if="group[0] === 'settings'">
              <p>{{ $t('setting__sync_webdav_ignore_scope') }}</p>
              <div v-for="row in visibleSettingConflicts" :key="row.key" :class="$style.conflictGroup">
                <div :class="$style.buttons">
                  <span>{{ settingName(row.key) }}</span>
                  <base-btn min type="button" :disabled="webdav.busy" @click="changeIgnored(row.key, true)">{{ $t('setting__sync_webdav_ignore') }}</base-btn>
                </div>
                <p>{{ $t('setting__sync_webdav_conflict_local') }}: {{ settingValue(row.key, row.local) }}</p>
                <p>{{ $t('setting__sync_webdav_conflict_remote') }}: {{ settingValue(row.key, row.remote) }}</p>
              </div>
              <base-btn v-if="!allSettings && (preview?.settingConflicts?.length ?? 0) > 25" min type="button" @click="allSettings = true">{{ $t('setting__sync_webdav_expand_settings') }}</base-btn>
            </template>
            <div :class="$style.conflictSides">
              <label v-for="side in conflictSides" :key="side" :class="[$style.conflictSide, { [$style.chosen]: choices[group[0]] === side }]">
                <span :class="$style.conflictSideTitle">
                  <input type="radio" :name="'webdav-conflict-' + group[0]" :value="side" :checked="choices[group[0]] === side" :disabled="side === 'remote' && group.some(section => preview?.conflictSnapshot?.items[section]?.remoteMissing)" @change="chooseConflict(group, side)" />
                  {{ $t('setting__sync_webdav_conflict_' + side) }}
                </span>
                <span v-if="side === 'remote' && group.some(section => preview?.conflictSnapshot?.items[section]?.remoteMissing)">{{ $t('setting__sync_webdav_conflict_missing') }}</span>
                <template v-else>
                  <template v-for="section in group" :key="section">
                    <span v-if="group.length > 1">{{ $t('setting__sync_webdav_item_' + section) }}</span>
                    <ul v-if="section !== 'settings' && preview?.conflictDetails?.[section]?.[side]?.length">
                      <li v-for="(summary, index) in preview?.conflictDetails?.[section]?.[side]" :key="index">{{ summary }}</li>
                    </ul>
                  </template>
                </template>
              </label>
            </div>
            <SyncDiffPanel v-if="group[0] === 'playlists'" :diff="preview?.diff" :title="$t('setting__sync_webdav_diff_title')" :expanded="preview?.diff?.changes.some(change => change.detailKind === 'order' || change.detailKind === 'metadata') === true" />
          </fieldset>
        </div>
        <div :class="$style.conflictActions">
          <span v-if="chosenSections.length" :class="$style.resolutionScope">{{ $t('setting__sync_webdav_conflict_apply_scope', { items: sectionNames(chosenSections) }) }}</span>
          <base-btn type="button" :disabled="webdav.busy" @click="closeConflicts">{{ $t('setting__sync_webdav_conflict_later') }}</base-btn>
          <base-btn type="submit" :disabled="webdav.busy || !choiceCount">{{ $t('setting__sync_webdav_conflict_apply', { count: choiceCount }) }}</base-btn>
        </div>
      </form>
    </material-modal>
  </dd>
</template>

<script setup lang="ts">
import { formatError } from '@common/utils/errorMessage'
import { computed, reactive, ref, shallowRef, watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { updateSetting, webdavIgnoredSettings } from '@renderer/utils/ipc'
import { webdav, runWebDAVAction, buildWebDAVResolution, initWebDAVStatus, webdavErrorMessage } from '@renderer/store/webdav'
import { useI18n } from '@renderer/plugins/i18n'
import { dialog } from '@renderer/plugins/Dialog'
import SyncDiffPanel from '@renderer/components/common/SyncDiffPanel.vue'

const t = useI18n()
void initWebDAVStatus(true).catch(() => {})
const mobileSections = ['playlists', 'userApis', 'cookies'] as const
const ordinarySections = ['downloadHistory', 'downloadTasks', 'settings', 'dislike'] as const
const sections = [...mobileSections, ...ordinarySections] as const
const connectionKeys = ['url', 'username', 'password', 'directory', 'playlistsDirectory'] as const
const form = reactive({ url: '', username: '', password: '', directory: '', playlistsDirectory: '' })
for (const key of connectionKeys) watch(() => appSetting[`sync.webdav.${key}`], value => { form[key] = value }, { immediate: true })
const saving = ref(false)
const saved = ref(false)
const saveError = ref('')
const intervalInput = ref<string | number>(5)
watch(() => appSetting['sync.webdav.interval'], value => { intervalInput.value = value }, { immediate: true })
const lastTime = computed(() => webdav.result?.time ? new Date(webdav.result.time).toLocaleString() : '')
const lastSuccessTime = computed(() => {
  const result = webdav.result
  return result?.operation !== 'test' && result?.lastSuccess && result.lastSuccess !== result.time
    ? new Date(result.lastSuccess).toLocaleString()
    : ''
})
const disabled = computed(() => saving.value || webdav.busy)
const dirty = computed(() => connectionKeys.some(key => form[key] != appSetting[`sync.webdav.${key}`]))
const selected = computed(() => sections.filter(section => appSetting[`sync.webdav.${section}`]))
const sectionEnabled = (section: LX.WebDAV.Item) => appSetting[`sync.webdav.${section}`]
const canSync = computed(() => appSetting['sync.webdav.enable'] && selected.value.length && form.url.trim())
const sectionNames = (items: readonly LX.WebDAV.Item[]) => items.map(section => t(`setting__sync_webdav_item_${section}`)).join(t('sync_diff__list_separator'))

const describeError = (result: LX.WebDAV.Result) => {
  if ((result.error === 'local_changed' || result.error === 'remote_changed') && result.sections?.length === 1 && result.sections[0] === 'playlists') {
    return t('setting__sync_webdav_playlist_changed')
  }
  const message = webdavErrorMessage(result)
  if (result.error === 'cookie_direction' && result.cookieSkipped?.length)
    return result.cookieSkipped.map(platform => t(`source_${platform}`)).join(t('sync_diff__list_separator')) + ': ' + message
  if (result.diagnostic) return formatError(result.diagnostic, message, 'WEBDAV_LOCAL_ERROR')
  return formatError({ code: result.statusCode ? `HTTP_${result.statusCode}` : `WEBDAV_${(result.error ?? 'local_error').toUpperCase()}`, message }, result.sections?.length ? sectionNames(result.sections) : '')
}
const describeFailures = (result: LX.WebDAV.Result) => result.failures?.length ? [
  ...result.failures.map(({ sections, error }) => describeError({
    ...result, sections, error, diagnostic: undefined, statusCode: undefined, request: undefined,
  })),
  result.request,
].filter(Boolean).join('\n') : undefined
const pendingCount = computed(() => Object.keys(webdav.pending?.items ?? {}).length)
const statusText = computed(() => {
  if (webdav.busy) return t('setting__sync_webdav_working')
  const result = webdav.result
  if (!result) return t('setting__sync_webdav_idle')
  if (result.operation === 'test' && result.success) return t('setting__sync_webdav_test_success')
  const count = pendingCount.value
  const merged = result.playlistsMerged === true
  const totals = {
    uploaded: result.uploaded.filter(section => !merged || section !== 'playlists').length,
    downloaded: result.downloaded.filter(section => !merged || section !== 'playlists').length,
    count,
  }
  const withMerged = (message: string) => [merged ? t('setting__sync_webdav_playlist_merged') : '', message].filter(Boolean).join('\n')
  const failures = describeFailures(result)
  if (count || (!result.success && (merged || totals.uploaded || totals.downloaded))) {
    const summary = count
      ? t('setting__sync_webdav_conflict_summary', totals)
      : t('setting__sync_webdav_partial_summary', totals)
    const error = failures ?? (!result.success && result.error !== 'conflict' ? describeError(result) : '')
    return withMerged(error ? summary + '\n' + error : summary)
  }
  if (!result.success) return failures ?? (result.error === 'conflict' && !count ? t('setting__sync_webdav_idle') : describeError(result))
  if (!totals.uploaded && !totals.downloaded) return merged ? withMerged('') : t('setting__sync_webdav_up_to_date')
  return withMerged(t('setting__sync_webdav_success', totals))
})

type TranslationKey = Parameters<ReturnType<typeof useI18n>>[0]
const settingLabels: Readonly<Partial<Record<string, TranslationKey>>> = {
  'common.controlBtnPosition': 'setting__basic_control_btn_position',
  'common.font': 'setting__basic_font',
  'common.fontSize': 'setting__basic_font_size',
  'common.isShowAnimation': 'setting__basic_show_animation',
  'common.langId': 'setting__basic_lang',
  'common.playBarProgressStyle': 'setting__basic_playbar_progress_style',
  'common.randomAnimate': 'setting__basic_animation',
  'common.showChangeLog': 'setting__update_show_change_log',
  'common.showErrorDialog': 'setting__advanced_show_error_dialog',
  'common.sourceNameType': 'setting__basic_sourcename',
  'common.startInFullscreen': 'setting__basic_start_in_fullscreen',
  'common.transparentWindow': 'setting__other_transparent_window',
  'common.tryAutoUpdate': 'setting__update_try_auto_update',
  'common.useUpdateMirror': 'setting__update_use_mirror',
  'desktopLyric.audioVisualization': 'setting__desktop_lyric_audio_visualization',
  'desktopLyric.backgroundOpacity': 'setting__desktop_lyric_background_opacity',
  'desktopLyric.direction': 'setting__desktop_lyric_direction',
  'desktopLyric.enable': 'setting__desktop_lyric_enable',
  'desktopLyric.fullscreenHide': 'setting__desktop_lyric_fullscreen_hide',
  'desktopLyric.isAlwaysOnTop': 'setting__desktop_lyric_always_on_top',
  'desktopLyric.isAlwaysOnTopLoop': 'setting__desktop_lyric_always_on_top_loop',
  'desktopLyric.isDelayScroll': 'setting__desktop_lyric_delay_scroll',
  'desktopLyric.isHoverHide': 'setting__desktop_lyric_hover_hide',
  'desktopLyric.isLock': 'setting__desktop_lyric_lock',
  'desktopLyric.isLockScreen': 'setting__desktop_lyric_lock_screen',
  'desktopLyric.isShowTaskbar': 'setting__desktop_lyric_show_taskbar',
  'desktopLyric.isSingleLine': 'setting__desktop_lyric_single_line',
  'desktopLyric.pauseHide': 'setting__desktop_lyric_pause_hide',
  'desktopLyric.scrollAlign': 'setting__desktop_lyric_scroll_align',
  'desktopLyric.style.align': 'setting__desktop_lyric_align',
  'desktopLyric.style.ellipsis': 'setting__desktop_lyric_ellipsis',
  'desktopLyric.style.font': 'setting__desktop_lyric_font',
  'desktopLyric.style.fontSize': 'setting__basic_font_size',
  'desktopLyric.style.isFontWeightExtended': 'setting__desktop_lyric_font_weight_extended',
  'desktopLyric.style.isFontWeightFont': 'setting__desktop_lyric_font_weight_font',
  'desktopLyric.style.isFontWeightLine': 'setting__desktop_lyric_font_weight_line',
  'desktopLyric.style.isZoomActiveLrc': 'desktop_lyric__lrc_active_zoom_on',
  'desktopLyric.style.lineGap': 'setting__desktop_lyric_line_gap',
  'desktopLyric.style.lyricPlayedColor': 'setting__desktop_lyric_played_color',
  'desktopLyric.style.lyricShadowColor': 'setting__desktop_lyric_shadow_color',
  'desktopLyric.style.lyricUnplayColor': 'setting__desktop_lyric_unplay_color',
  'download.autoResume': 'setting__download_auto_resume',
  'download.enable': 'setting__download_enable',
  'download.fileName': 'setting__download_name',
  'download.isDownloadLrc': 'setting__download_lyric',
  'download.isDownloadLxLrc': 'setting__download_lxlyric',
  'download.isDownloadRLrc': 'setting__download_rlyric',
  'download.isDownloadTLrc': 'setting__download_tlyric',
  'download.isEmbedLyric': 'setting__download_embed_lyric',
  'download.isEmbedLyricLx': 'setting__download_embed_lxlyric',
  'download.isEmbedLyricR': 'setting__download_embed_rlyric',
  'download.isEmbedLyricT': 'setting__download_embed_tlyric',
  'download.isEmbedPic': 'setting__download_embed_pic',
  'download.isSavePathGroupByListName': 'setting_download_save_group_list_name',
  'download.isUseOtherSource': 'setting__download_use_other_source',
  'download.lrcFormat': 'setting__download_lyric_format',
  'download.maxBatchSizeMiB': 'setting__download_batch_size_limit',
  'download.maxDownloadNum': 'setting__download_max_num',
  'download.maxTaskSizeMiB': 'setting__download_task_size_limit',
  'download.rateLimit': 'setting__download_rate_limit',
  'download.skipExistFile': 'setting__download_skip_exist_file',
  'experimental.enable': 'setting__experimental_enable_label',
  'experimental.newHome': 'setting__experimental_new_home',
  'ui.macosTitleBar': 'setting__experimental_macos_title_bar',
  'list.actionButtonsVisible': 'setting__list_action_btn',
  'list.addMusicLocationType': 'setting__list_add_music_location_type',
  'list.coverSize': 'setting__list_cover_size',
  'list.isClickPlayList': 'setting__list_click_action',
  'list.isSaveScrollLocation': 'setting__list_scroll',
  'list.isShowSearchBar': 'setting__list_search_bar',
  'list.isShowSource': 'setting__list_source',
  'list.loadingMode': 'setting__list_loading_mode',
  'miniPlayer.autoHideControls': 'mini_player__hide_controls',
  'miniPlayer.backgroundOpacity': 'setting__mini_player_background_opacity',
  'miniPlayer.enable': 'setting__mini_player_enable',
  'miniPlayer.fullscreenHide': 'setting__mini_player_fullscreen_hide',
  'miniPlayer.isAlwaysOnTop': 'mini_player__pin',
  'miniPlayer.isAlwaysOnTopLoop': 'setting__mini_player_top_loop',
  'miniPlayer.isLock': 'mini_player__lock',
  'miniPlayer.isLockScreen': 'setting__mini_player_lock_screen',
  'miniPlayer.isShowTaskbar': 'setting__mini_player_taskbar',
  'miniPlayer.showBorder': 'mini_player__show_border',
  'odc.isAutoClearSearchInput': 'setting__odc_clear_search_input',
  'odc.isAutoClearSearchList': 'setting__odc_clear_search_list',
  'playDetail.isDelayScroll': 'setting__play_detail_lyric_delay_scroll',
  'playDetail.isLyricFade': 'setting__advanced_background_lyric_fade',
  'playDetail.isShowLyricProgressSetting': 'setting__play_detail_lyric_progress',
  'playDetail.isZoomActiveLrc': 'setting__play_detail_font_zoom',
  'playDetail.style.align': 'setting__play_detail_align',
  'playDetail.style.fontSize': 'setting__play_detail_font_size',
  'playDetail.style.fontWeight': 'setting__play_detail_font_weight',
  'player.audioVisualization': 'audio_visualization',
  'player.autoSkipOnError': 'setting__play_auto_skip_on_error',
  'player.fadeDuration': 'setting__advanced_play_fade_duration',
  'player.fadeInFadeOut': 'setting__advanced_play_fade',
  'player.gaplessPlayback': 'setting__advanced_play_gapless',
  'player.isAutoCleanPlayedList': 'setting__play_auto_clean_played_list',
  'player.isMaxOutputChannelCount': 'setting__play_max_output_channel_count',
  'player.isMediaDeviceRemovedStopPlay': 'setting__play_mediaDevice_remove_stop_play',
  'player.isMute': 'mini_player__mute',
  'player.isPlayLxlrc': 'setting__play_lyric_lxlrc',
  'player.isS2t': 'setting__play_lyric_s2t',
  'player.isSavePlayTime': 'setting__play_save_play_time',
  'player.isShowLyricRoma': 'setting__play_lyric_roma',
  'player.isShowLyricTranslation': 'setting__play_lyric_transition',
  'player.isShowStatusBarLyric': 'setting__play_statusbar_lyric',
  'player.isShowTaskProgess': 'setting__play_task_bar',
  'player.isSwapLyricTranslationAndRoma': 'setting__player_swap_lyric_trans_roma',
  'player.maxVolume': 'setting__play_max_volume',
  'player.playQuality': 'setting__play_playQuality',
  'player.playbackRate': 'player__playback_rate',
  'player.powerSaveBlocker': 'setting__play_power_save_blocker',
  'player.preservesPitch': 'player__playback_preserves_pitch',
  'player.soundEffect.convolution.mainGain': 'player__sound_effect_convolution_main_gain',
  'player.soundEffect.convolution.sendGain': 'player__sound_effect_convolution_send_gain',
  'player.soundEffect.panner.enable': 'player__sound_effect_panner',
  'player.soundEffect.panner.soundR': 'player__sound_effect_panner_sound_r',
  'player.soundEffect.panner.speed': 'player__sound_effect_panner_sound_speed',
  'player.soundEffect.pitchShifter.playbackRate': 'player__sound_effect_pitch_shifter',
  'player.startupAutoPlay': 'setting__play_startup_auto_play',
  'player.togglePlayMethod': 'setting__sync_webdav_play_mode',
  'player.volume': 'mini_player__volume',
  'player.volumeNormalization': 'setting__play_volume_normalization_enable',
  'player.waitPlayEndStop': 'play_timeout_end',
  'plugin.useMirror': 'setting__plugins_mirror',
  'search.isFocusSearchBox': 'setting__search_focus_search_box',
  'search.isShowHistorySearch': 'setting__search_history',
  'search.isShowHotSearch': 'setting__search_hot',
  'theme.id': 'setting__basic_theme',
  'tray.enable': 'setting__basic_to_tray',
  'tray.themeId': 'setting__other_tray_theme',
  'ui.ambientBackground': 'setting__advanced_background_enabled',
  'ui.ambientBackgroundAutoContrast': 'setting__advanced_background_auto_contrast',
  'ui.ambientBackgroundPlayDetailMask': 'setting__advanced_background_play_detail_mask',
  'ui.ambientBackgroundQuality': 'setting__advanced_background_quality',
  'ui.animationSpeed': 'setting__advanced_ui_anim_speed',
  'ui.sidebar.locked': 'sidebar__lock',
  'ui.sidebar.showHome': 'home',
  'ui.sidebar.showSearch': 'search',
  'ui.sidebar.showSongList': 'song_list',
  'ui.sidebar.showLeaderboard': 'leaderboard',
  'ui.sidebar.showList': 'my_list',
  'ui.sidebar.order': 'sidebar__navigation',
  'ui.sidebar.width': 'sidebar__resize',
  'ui.smoothAnimation': 'setting__advanced_ui_smooth_anim',
  'ui.windowControlStyle': 'setting__advanced_window_controls',
  'ui.windowControlsEnabled': 'setting__advanced_window_controls_enabled',
  'ui.windowControlsIconMode': 'setting__advanced_window_controls',
}
const settingOptions: Readonly<Partial<Record<string, Readonly<Partial<Record<string, TranslationKey>>>>>> = {
  'common.controlBtnPosition': { 'left': 'setting__basic_control_btn_position_left', 'right': 'setting__basic_control_btn_position_right' },
  'common.fontSize': { '14': 'setting__basic_font_size_14px', '15': 'setting__basic_font_size_15px', '16': 'setting__basic_font_size_16px', '17': 'setting__basic_font_size_17px', '18': 'setting__basic_font_size_18px', '19': 'setting__basic_font_size_19px' },
  'common.playBarProgressStyle': { 'full': 'setting__basic_playbar_progress_style_full', 'middle': 'setting__basic_playbar_progress_style_middle', 'mini': 'setting__basic_playbar_progress_style_mini' },
  'common.sourceNameType': { 'alias': 'setting__basic_sourcename_alias', 'real': 'setting__basic_sourcename_real' },
  'desktopLyric.direction': { 'horizontal': 'setting__desktop_lyric_direction_horizontal', 'vertical': 'setting__desktop_lyric_direction_vertical' },
  'desktopLyric.scrollAlign': { 'center': 'setting__desktop_lyric_scroll_align_center', 'top': 'setting__desktop_lyric_scroll_align_top' },
  'desktopLyric.style.align': { 'center': 'setting__desktop_lyric_align_center', 'left': 'setting__desktop_lyric_align_left', 'right': 'setting__desktop_lyric_align_right' },
  'download.lrcFormat': { 'gbk': 'setting__download_lyric_format_gbk', 'utf8': 'setting__download_lyric_format_utf8' },
  'list.addMusicLocationType': { 'bottom': 'setting__list_add_music_location_type_bottom', 'top': 'setting__list_add_music_location_type_top' },
  'list.loadingMode': { 'immediate': 'setting__list_loading_mode_immediate', 'progressive': 'setting__list_loading_mode_progressive', 'together': 'setting__list_loading_mode_together' },
  'playDetail.style.align': { 'center': 'setting__play_detail_align_center', 'left': 'setting__play_detail_align_left', 'right': 'setting__play_detail_align_right' },
  'player.togglePlayMethod': { 'list': 'player__play_toggle_mode_list', 'listLoop': 'player__play_toggle_mode_list_loop', 'off': 'player__play_toggle_mode_off', 'random': 'player__play_toggle_mode_random', 'singleLoop': 'player__play_toggle_mode_single_loop' },
  'tray.themeId': { '-1': 'setting__other_tray_theme_auto', '0': 'setting__other_tray_theme_native', '1': 'setting__other_tray_theme_origin', '2': 'setting__other_tray_theme_black' },
  'ui.ambientBackgroundQuality': { 'full': 'setting__advanced_background_full', 'gentle': 'setting__advanced_background_gentle', 'static': 'setting__advanced_background_static' },
  'ui.windowControlStyle': { 'default': 'setting__advanced_window_controls_default', 'traffic': 'setting__advanced_window_controls_traffic' },
  'ui.windowControlsIconMode': { 'always': 'setting__advanced_window_controls_icon_always', 'hover': 'setting__advanced_window_controls_icon_hover' },
}
const settingName = (key: string) => {
  const band = /^player\.soundEffect\.biquadFilter\.hz(\d+)$/.exec(key)
  if (band) return t('player__sound_effect_biquad_filter') + ' · ' + band[1] + ' Hz'
  const label = settingLabels[key]
  return label ? t(label, { num: '' }).replace(/[:：]\s*%?$/, '').trim() : key
}
const settingValue = (key: string, value: string) => {
  if (typeof appSetting[key as keyof LX.AppSetting] === 'boolean' && (value === 'true' || value === 'false')) return t(value === 'true' ? 'smart_playlist__yes' : 'smart_playlist__no')
  const label = settingOptions[key]?.[value]
  return label ? t(label) : value
}
const ignoredKeys = ref<string[]>([])
const ignoreOpen = ref(false)
const ignoreNotice = ref('')
const allSettings = ref(false)
void webdavIgnoredSettings().then(result => { ignoredKeys.value = result.keys }).catch(() => {})


const conflictSides = ['local', 'remote'] as const
const conflictOpen = ref(false)
const conflictDialog = ref<HTMLFormElement>()
const preview = shallowRef<LX.WebDAV.Result>()
const playlistMergeSummaryText = computed(() => {
  const summary = preview.value?.playlistMergeSummary
  return summary ? t('setting__sync_webdav_playlist_auto_summary', summary) : ''
})
const choices = ref<LX.WebDAV.Resolution['selection']>({})
const visibleSettingConflicts = computed(() => (preview.value?.settingConflicts ?? []).slice(0, allSettings.value ? undefined : 25))
const playlistChoices = ref<Partial<Record<string, LX.WebDAV.ConflictSide>>>({})
const cookieChoices = ref<NonNullable<LX.WebDAV.Resolution['cookieChoices']>>({})
const cookieConflicts = computed(() => preview.value?.cookieConflicts ?? [])
const conflictNotice = ref('')
const playlistConflicts = computed(() => preview.value?.conflictSnapshot?.items.playlists ? preview.value.playlistConflicts ?? [] : [])
const playlistRemaining = computed(() => playlistConflicts.value.filter(({ id }) => playlistChoices.value[id] === undefined).length)
const conflictSections = computed(() => sections.filter(section => section !== 'cookies' && (section !== 'playlists' || !playlistConflicts.value.length) &&
  preview.value?.conflictSnapshot?.items[section] && preview.value.conflictDetails?.[section]))
const conflictGroups = computed(() => {
  const items = conflictSections.value
  if (!preview.value?.conflictSnapshot?.coupledDownloads || !items.includes('downloadHistory') || !items.includes('downloadTasks')) return items.map(section => [section])
  return items.filter(section => section !== 'downloadTasks').map(section => section === 'downloadHistory'
    ? [section, 'downloadTasks' as const]
    : [section])
})
const chooseConflict = (group: LX.WebDAV.Item[], side: typeof conflictSides[number]) => {
  for (const section of group) choices.value[section] = side
}
const submission = computed(() => buildWebDAVResolution(preview.value, choices.value, playlistChoices.value, cookieChoices.value))
const chosenSections = computed(() => sections.filter(section => submission.value?.selection[section] !== undefined ||
  (section === 'playlists' && submission.value?.playlistChoices !== undefined) || (section === 'cookies' && submission.value?.cookieChoices !== undefined)))
const choiceCount = computed(() => chosenSections.value.length)
const focusConflictDialog = () => { conflictDialog.value?.focus() }
const closeConflicts = () => {
  if (webdav.busy) return
  conflictOpen.value = false
  preview.value = undefined
  choices.value = {}
  playlistChoices.value = {}
  cookieChoices.value = {}
  conflictNotice.value = ''
}
const showConflicts = (result: LX.WebDAV.Result) => {
  allSettings.value = false
  const prior = preview.value
  const source = result.conflictSnapshot?.items.userApis
  if (source && !result.conflictDetails?.userApis && prior?.conflictDetails?.userApis &&
      JSON.stringify(source) === JSON.stringify(prior.conflictSnapshot?.items.userApis)) {
    result = { ...result, conflictDetails: { ...result.conflictDetails, userApis: prior.conflictDetails.userApis } }
  }
  preview.value = result.success || result.conflictDetails || result.cookieConflicts?.length || Object.keys(result.conflictSnapshot?.items ?? {}).length ? result : undefined
  choices.value = {}
  playlistChoices.value = {}
  cookieChoices.value = {}
  conflictOpen.value = true
  conflictNotice.value = result.success || result.error === 'conflict' ? '' : (describeFailures(result) ?? describeError(result))
}
const changeIgnored = async(key: string, ignored: boolean) => {
  if (webdav.busy) return
  webdav.busy = true
  try {
    const result = await webdavIgnoredSettings({ key, ignored })
    ignoredKeys.value = result.keys
    const update = (snapshot: LX.WebDAV.ConflictSnapshot | undefined | null) => {
      if (!snapshot) return snapshot
      const items = { ...snapshot.items }
      delete items.settings
      if (result.settings) items.settings = result.settings
      return { ...snapshot, items }
    }
    webdav.pending = update(webdav.pending) ?? null
    if (webdav.result) webdav.result = { ...webdav.result, conflictSnapshot: update(webdav.result.conflictSnapshot) ?? undefined }
    if (preview.value) {
      const snapshot = update(preview.value.conflictSnapshot)
      preview.value = { ...preview.value, conflictSnapshot: snapshot ?? undefined, settingConflicts: result.rows }
      delete choices.value.settings
      if (!Object.keys(snapshot?.items ?? {}).length) conflictOpen.value = false
    }
    if (!ignoredKeys.value.length) ignoreOpen.value = false
    ignoreNotice.value = ignored ? t('setting__sync_webdav_ignored_notice') : ''
    conflictNotice.value = ignoreNotice.value
  } catch {
    ignoreNotice.value = t('setting__sync_webdav_error_local_error')
    conflictNotice.value = ignoreNotice.value
  } finally { webdav.busy = false }
}
const inspectConflicts = async() => {
  if (disabled.value || dirty.value || !canSync.value) return
  const result = await runWebDAVAction('inspect')
  if (!result) return
  if (Object.keys(result.conflictSnapshot?.items ?? {}).length || !result.success) showConflicts(result)
}
const resolveConflicts = async() => {
  if (webdav.busy || !submission.value) return
  const result = await runWebDAVAction('resolve', submission.value)
  if (!result) return
  if (Object.keys(result.conflictSnapshot?.items ?? {}).length || !result.success) showConflicts(result)
  else closeConflicts()
}

const saveConnection = async() => {
  if (saving.value) return false
  saving.value = true
  saveError.value = ''
  try {
    const config = {
      url: form.url.trim(),
      username: form.username,
      password: form.password,
      directory: form.directory.trim(),
      playlistsDirectory: form.playlistsDirectory.trim(),
    }
    const result = await runWebDAVAction('test', undefined, config)
    if (!result?.success) return false
    if (dirty.value) await updateSetting(Object.fromEntries(connectionKeys.map(key => [`sync.webdav.${key}`, config[key]])))
    saved.value = true
    return true
  } catch (error) {
    saveError.value = formatError(error, t('setting__sync_webdav_error_local_error'), 'WEBDAV_CONFIG_FAILED')
    return false
  } finally { saving.value = false }
}

const updateOption = async(key: string, value: boolean | number) => {
  saveError.value = ''
  try { await updateSetting({ [key]: value }) } catch (error) { saveError.value = formatError(error, t('setting__sync_webdav_error_local_error'), 'WEBDAV_CONFIG_FAILED') }
}
const setInterval = (value: string) => {
  intervalInput.value = Math.max(1, Math.min(1440, Math.round(Number(value)) || 5))
  void updateOption('sync.webdav.interval', intervalInput.value)
}
const run = async(operation: 'sync' | 'upload' | 'download') => {
  if (disabled.value) return
  if (operation == 'upload' || operation == 'download') {
    if (!await dialog.confirm({
      message: t(`setting__sync_webdav_confirm_${operation}`, { items: sectionNames(selected.value) }),
      confirmButtonText: t(`setting__sync_webdav_${operation}`),
      cancelButtonText: t('cancel_button_text'),
    })) return
  }
  if (dirty.value && !await saveConnection()) return
  const result = await runWebDAVAction(operation)
  if (operation === 'sync' && result && Object.keys(result.conflictSnapshot?.items ?? {}).length) await inspectConflicts()
}
</script>

<style lang="less" module>
.panel {
  max-width: 780px;
}
.fields {
  display: grid;
  grid-template-columns: max-content minmax(180px, 1fr);
  align-items: center;
  gap: 12px 16px;
  margin: 12px 0;
  font-size: 13px;

  input { min-width: 0; }
}
.buttons, .automatic {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.sharedOptions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  max-width: 510px;
  gap: 8px 16px;
  align-items: center;
  margin-bottom: 8px;
}
.mobileChoice { justify-self: center; }
.options {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-bottom: 8px;
}
.automatic { font-size: 13px; }
.interval { width: 65px; }
.status {
  display: flex;
  flex-direction: column;
  gap: 8px;
  line-height: 1.6;
  overflow-wrap: anywhere;
  white-space: pre-line;
}
.conflictDialog {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 0 24px 20px;
  line-height: 1.6;
  h2 { flex: none; margin-bottom: 12px; font-size: 18px; }
}
.conflictBody {
  min-height: 0;
  overflow: auto;
  padding: 2px;
}
.conflictGroup {
  min-width: 0;
  margin: 0 0 12px;
  padding: 8px 0 0;
  border: 0;
  border-top: 1px solid var(--color-border);
  legend { padding-right: 8px; font-weight: 600; }
}
.conflictSides {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.conflictSide {
  display: block;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  overflow-wrap: anywhere;
  &:focus-within { box-shadow: var(--focus-ring); }
  &.chosen { background-color: var(--color-primary-background-hover); }
  &:has(input:disabled) { opacity: .7; cursor: default; }
  ul { padding-left: 20px; }
}
.conflictSideTitle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}
.conflictNotice, .playlistChoiceDetail { white-space: pre-line; }
.resolutionScope { align-self: center; margin-right: auto; overflow-wrap: anywhere; }
.conflictActions {
  flex: none;
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
</style>
