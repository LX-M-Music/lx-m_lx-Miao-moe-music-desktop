<template lang="pug">
dt#experimental
  | {{ $t('setting__experimental') }}
  svg-icon.help-icon(name="help-circle-outline" :aria-label="$t('setting__experimental_tip')")

dd
  h3#experimental_enable {{ $t('setting__experimental_enable') }}
  .gap-top
    base-checkbox(
      id="setting_experimental_enable"
      :model-value="appSetting['experimental.enable']"
      :label="$t('setting__experimental_enable_label')"
      @update:model-value="updateSetting({ 'experimental.enable': $event })"
    )
    svg-icon.help-icon(name="help-circle-outline" :aria-label="$t('setting__experimental_enable_tip')")
  p.p.gap-top(v-if="!appSetting['experimental.enable']" role="note" style="color: var(--color-500); font-size: 12px; line-height: 1.6;")
    | {{ $t('setting__experimental_locked_hint') }}

common-setting-reveal(tag="dd" :show="appSetting['experimental.enable']" depends="setting_experimental_enable")
  h3#experimental_macos_title_bar {{ $t('setting__experimental_macos_title_bar') }}
  .gap-top
    base-checkbox(
      id="setting_experimental_macos_title_bar"
      :model-value="appSetting['ui.macosTitleBar']"
      :label="$t('setting__experimental_macos_title_bar_label')"
      @update:model-value="updateSetting({ 'ui.macosTitleBar': $event })"
    )
    svg-icon.help-icon(name="help-circle-outline" :aria-label="$t('setting__experimental_macos_title_bar_tip')")
  p.p.gap-top(style="color: var(--color-500); font-size: 12px; line-height: 1.6;")
    | {{ $t('setting__experimental_macos_title_bar_desc') }}

common-setting-reveal(tag="dd" :show="appSetting['experimental.enable']" depends="setting_experimental_enable")
  h3#experimental_new_home {{ $t('setting__experimental_new_home') }}
  .gap-top
    base-checkbox(
      id="setting_experimental_new_home"
      :model-value="appSetting['experimental.newHome']"
      :label="$t('setting__experimental_new_home_label')"
      @update:model-value="updateSetting({ 'experimental.newHome': $event })"
    )
    svg-icon.help-icon(name="help-circle-outline" :aria-label="$t('setting__experimental_new_home_tip')")

</template>

<script>
import { appSetting, updateSetting } from '@renderer/store/setting'

export default {
  name: 'SettingExperimental',
  setup() {
    return { appSetting, updateSetting }
  },
}
</script>
