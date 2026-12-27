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
        <base-btn min :disabled="disabled || !form.url.trim()" @click="importSources">{{ $t('setting__sync_webdav_import_sources') }}</base-btn>
        <span v-if="dirty" class="small">{{ $t('setting__sync_webdav_unsaved') }}</span>
        <span v-else-if="saved" class="small">{{ $t('setting__sync_webdav_saved') }}</span>
      </div>
      <p v-if="saveError" class="p small" role="alert">{{ saveError }}</p>
      <p v-if="sourceStatus" class="p small scroll" :class="$style.sourceStatus" role="status" aria-live="polite">{{ sourceStatus }}</p>

      <h3 id="sync_webdav_items">{{ $t('setting__sync_webdav_items') }}<svg-icon class="help-icon" name="help-circle-outline" :aria-label="$t('setting__sync_webdav_download_tip') + '\n' + $t('setting__sync_webdav_settings_tip')" /></h3>
      <div :class="$style.options">
        <base-checkbox
          v-for="section in sections" :id="'setting_sync_webdav_' + section" :key="section" :disabled="disabled"
          :model-value="sectionEnabled(section)" :label="$t('setting__sync_webdav_item_' + section)"
          @update:model-value="updateOption('sync.webdav.' + section, $event)"
        />
      </div>
      <p class="p small" :class="$style.warning">{{ $t('setting__sync_webdav_plain_tip') }}</p>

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
        <span v-if="!webdav.busy && webdav.result?.time">
          {{ $t('setting__sync_webdav_last_time', { time: lastTime }) }}
          <template v-if="lastSuccessTime"> · {{ $t('setting__sync_status_last_success', { time: lastSuccessTime }) }}</template>
        </span>
      </div>

    </div>
    <material-modal :show="conflictOpen" :bg-close="!webdav.busy" teleport="#view" width="640px" max-width="90%" max-height="85%" @close="closeConflicts" @after-enter="focusConflictDialog">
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
              <legend>{{ conflict.title }} · {{ $t(conflict.removedOn ? 'setting__sync_webdav_removed_' + conflict.removedOn : 'setting__sync_webdav_playlist_kind_' + conflict.kind) }}</legend>
              <div :class="$style.conflictSides">
                <label v-for="side in conflictSides" :key="side" :class="[$style.conflictSide, { [$style.chosen]: playlistChoices[conflict.id] === side }]">
                  <span :class="$style.conflictSideTitle">
                    <input type="radio" :name="'webdav-playlist-conflict-' + index" :value="side" :checked="playlistChoices[conflict.id] === side" @change="playlistChoices[conflict.id] = side" />
                    {{ $t('setting__sync_webdav_conflict_' + side) }}
                  </span>
                  <span :class="$style.playlistChoiceDetail">{{ conflict.removedOn ? removalLabel(conflict.removedOn, side) : conflict[side] }}</span>
                </label>
              </div>
              <p v-if="conflict.kind === 'order'">{{ $t('setting__sync_webdav_playlist_order_hint') }}</p>
            </fieldset>
          </section>
          <fieldset v-for="group in conflictGroups" :key="group[0]" :class="$style.conflictGroup" :disabled="webdav.busy">
            <legend>{{ group.map(section => $t('setting__sync_webdav_item_' + section)).join(' / ') }}</legend>
            <p v-if="group[0] === 'playlists' && !preview?.conflictSnapshot?.items.playlists?.remoteMissing">{{ $t('setting__sync_webdav_playlist_no_base') }}</p>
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
                    <ul v-if="preview?.conflictDetails?.[section]?.[side]?.length">
                      <li v-for="(summary, index) in preview?.conflictDetails?.[section]?.[side]" :key="index">{{ section === 'settings' ? settingSummary(summary) : summary }}</li>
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
import { formatError, getErrorInfo } from '@common/utils/errorMessage'
import { computed, reactive, ref, shallowRef, watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { importWebDAVSourceBackup } from '@renderer/core/customSourceImport'
import { getWebDAVLastResult, readWebDAVSourceBackup, updateSetting } from '@renderer/utils/ipc'
import { webdav, runWebDAVAction, buildWebDAVResolution, webdavErrorMessage } from '@renderer/store/webdav'
import { useI18n } from '@renderer/plugins/i18n'
import { dialog } from '@renderer/plugins/Dialog'
import SyncDiffPanel from '@renderer/components/common/SyncDiffPanel.vue'

const t = useI18n()
const sections = ['playlists', 'downloadHistory', 'downloadTasks', 'settings', 'cookies', 'userApi', 'musicfree', 'dislike'] as const
const connectionKeys = ['url', 'username', 'password', 'directory', 'playlistsDirectory'] as const
const form = reactive({ url: '', username: '', password: '', directory: '', playlistsDirectory: '' })
for (const key of connectionKeys) watch(() => appSetting[`sync.webdav.${key}`], value => { form[key] = value }, { immediate: true })
const saving = ref(false)
const sourceImporting = ref(false)
const sourceStatus = ref('')
const saved = ref(false)
const saveError = ref('')
const intervalInput = ref<string | number>(5)
watch(() => appSetting['sync.webdav.interval'], value => { intervalInput.value = value }, { immediate: true })
const lastTime = computed(() => webdav.result ? new Date(webdav.result.time).toLocaleString() : '')
const lastSuccessTime = computed(() => {
  const result = webdav.result
  return result?.operation !== 'test' && result?.lastSuccess && result.lastSuccess !== result.time
    ? new Date(result.lastSuccess).toLocaleString()
    : ''
})
const disabled = computed(() => saving.value || webdav.busy || sourceImporting.value)
const dirty = computed(() => connectionKeys.some(key => form[key] != appSetting[`sync.webdav.${key}`]))
const selected = computed(() => sections.filter(section => appSetting[`sync.webdav.${section}`]))
const sectionEnabled = (section: LX.WebDAV.Section) => appSetting[`sync.webdav.${section}`]
const canSync = computed(() => appSetting['sync.webdav.enable'] && selected.value.length && form.url.trim())
const sectionNames = (items: readonly LX.WebDAV.Section[]) => items.map(section => t(`setting__sync_webdav_item_${section}`)).join(t('sync_diff__list_separator'))

// Switching directories or toggling a section should show only that target's pending choices.
watch(() => [...connectionKeys.map(key => appSetting[`sync.webdav.${key}`]), ...selected.value], async(_, __, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  const previous = webdav.result
  const result = await getWebDAVLastResult().catch(() => undefined)
  if (!current || webdav.busy || webdav.result !== previous || result === undefined) return
  const pending = result?.conflictSnapshot
  webdav.pending = pending && Object.keys(pending.items).length ? pending : null
}, { immediate: true })

const describeError = (result: LX.WebDAV.Result) => {
  if ((result.error === 'local_changed' || result.error === 'remote_changed') && result.sections?.length === 1 && result.sections[0] === 'playlists') {
    return t('setting__sync_webdav_playlist_changed')
  }
  const message = webdavErrorMessage(result)
  if (result.diagnostic) return formatError(result.diagnostic, message, 'WEBDAV_LOCAL_ERROR')
  return formatError({ code: result.statusCode ? `HTTP_${result.statusCode}` : `WEBDAV_${(result.error ?? 'local_error').toUpperCase()}`, message }, result.sections?.length ? sectionNames(result.sections) : '')
}
const describeFailures = (result: LX.WebDAV.Result) => result.failures?.length ? result.failures.map(({ sections, error }) => describeError({
  ...result, sections, error, diagnostic: undefined, statusCode: undefined, request: undefined,
})).join('\n') : undefined
const pendingCount = computed(() => Object.keys(webdav.pending?.items ?? {}).length)
const statusText = computed(() => {
  if (webdav.busy) return t('setting__sync_webdav_working')
  const result = webdav.result
  if (!result) return t('setting__sync_webdav_idle')
  if (result.operation === 'test' && result.success) return t('setting__sync_webdav_test_success')
  const count = result.operation === 'test' ? 0 : pendingCount.value
  const merged = result.playlistsMerged === true
  const totals = {
    uploaded: result.uploaded.length,
    downloaded: result.downloaded.length,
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
  if (!result.success) return failures ?? describeError(result)
  if (!totals.uploaded && !totals.downloaded) return merged ? withMerged('') : t('setting__sync_webdav_up_to_date')
  return withMerged(t('setting__sync_webdav_success', totals))
})

const settingLabels = {
  'common.font': 'setting__basic_font',
  'common.fontSize': 'setting__basic_font_size',
  'common.langId': 'setting__basic_lang',
  'common.randomAnimate': 'setting__basic_animation',
  'player.volume': 'mini_player__volume',
  'player.volumeNormalization': 'setting__play_volume_normalization',
  'desktopLyric.style.font': 'setting__desktop_lyric_font',
} as const
const settingSummary = (summary: string) => {
  const split = summary.indexOf(': ')
  if (split < 0) return summary
  const key = summary.slice(0, split) as keyof typeof settingLabels
  return Object.hasOwn(settingLabels, key) ? t(settingLabels[key]) + summary.slice(split) : summary
}

const conflictSides = ['local', 'remote'] as const
const removalLabel = (removedOn: LX.WebDAV.ConflictSide, choice: LX.WebDAV.ConflictSide) => {
  if (choice !== removedOn) return t(`setting__sync_webdav_restore_to_${removedOn}`)
  return t(removedOn === 'local' ? 'setting__sync_webdav_remove_from_remote' : 'setting__sync_webdav_remove_from_local')
}
const conflictOpen = ref(false)
const conflictDialog = ref<HTMLFormElement>()
const preview = shallowRef<LX.WebDAV.Result>()
const playlistMergeSummaryText = computed(() => {
  if (preview.value?.playlistConflicts?.some(item => item.removedOn)) return t('setting__sync_webdav_removal_hint')
  const summary = preview.value?.playlistMergeSummary
  return summary ? t('setting__sync_webdav_playlist_auto_summary', summary) : ''
})
const choices = ref<LX.WebDAV.Resolution['selection']>({})
const playlistChoices = ref<Partial<Record<string, LX.WebDAV.ConflictSide>>>({})
const conflictNotice = ref('')
const playlistConflicts = computed(() => preview.value?.conflictSnapshot?.items.playlists ? preview.value.playlistConflicts ?? [] : [])
const playlistRemaining = computed(() => playlistConflicts.value.filter(({ id }) => playlistChoices.value[id] === undefined).length)
const conflictSections = computed(() => sections.filter(section => (section !== 'playlists' || !playlistConflicts.value.length) &&
  preview.value?.conflictSnapshot?.items[section] && preview.value.conflictDetails?.[section]))
const conflictGroups = computed(() => {
  const items = conflictSections.value
  if (!preview.value?.conflictSnapshot?.coupledDownloads || !items.includes('downloadHistory') || !items.includes('downloadTasks')) return items.map(section => [section])
  return items.filter(section => section !== 'downloadTasks').map(section => section === 'downloadHistory'
    ? [section, 'downloadTasks' as const]
    : [section])
})
const chooseConflict = (group: LX.WebDAV.Section[], side: typeof conflictSides[number]) => {
  for (const section of group) choices.value[section] = side
}
const submission = computed(() => buildWebDAVResolution(preview.value, choices.value, playlistChoices.value))
const chosenSections = computed(() => sections.filter(section => submission.value?.selection[section] !== undefined ||
  (section === 'playlists' && submission.value?.playlistChoices !== undefined)))
const choiceCount = computed(() => chosenSections.value.length)
const focusConflictDialog = () => { conflictDialog.value?.focus() }
const closeConflicts = () => {
  if (webdav.busy) return
  conflictOpen.value = false
  preview.value = undefined
  choices.value = {}
  playlistChoices.value = {}
  conflictNotice.value = ''
}
const showConflicts = (result: LX.WebDAV.Result) => {
  preview.value = !result.success && result.error !== 'conflict' && !result.conflictDetails ? undefined : result
  choices.value = {}
  playlistChoices.value = {}
  conflictOpen.value = true
  conflictNotice.value = result.success || result.error === 'conflict' ? '' : (describeFailures(result) ?? describeError(result))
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
  saved.value = false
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

const sourceReadErrors = ['auth', 'invalid_config', 'network', 'timeout', 'http', 'too_large', 'redirect', 'remote_changed'] as const
const importSources = async() => {
  if (disabled.value) return
  sourceImporting.value = true
  sourceStatus.value = t('setting__sync_webdav_importing_sources')
  try {
    const { imported, errors } = await importWebDAVSourceBackup(await readWebDAVSourceBackup(dirty.value ? { ...form } : undefined))
    sourceStatus.value = [t('user_api__imported', { count: imported.length }), ...errors].join('\n')
  } catch (error) {
    const { code } = getErrorInfo(error)
    const readError = sourceReadErrors.find(key => key === code)
    const message = code === 'missing_remote'
      ? t('setting__sync_webdav_missing_source_backup')
      : readError ? t(`setting__sync_webdav_error_${readError}`) : ''
    sourceStatus.value = message ? formatError({ code: `WEBDAV_${code.toUpperCase()}`, message }) : formatError(error, '', 'SOURCE_IMPORT_FAILED')
  } finally { sourceImporting.value = false }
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
.options {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-bottom: 8px;
}
.warning { margin-top: 0; line-height: 1.6; }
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
.sourceStatus {
  max-height: 120px;
  overflow: auto;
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
