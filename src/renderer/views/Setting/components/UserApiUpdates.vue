<template lang="pug">
material-modal(:show="show" bg-close teleport="#view" @close="handleClose")
  main.scroll(:class="$style.main" data-user-api-updates)
    h2(:class="$style.title") 自定义音源更新{{ available ? `（${available} 个可更新）` : '' }}
    p(:class="$style.hint") 更新检查与安装支持公网 HTTPS 地址，可带路径和查询参数（不要求 .js 后缀）。链接导入时保存的来源地址可为公网 HTTP(S)，但实际检查/下载只使用 HTTPS。自动检查默认关闭，仅比对版本，安装前仍需在主窗口确认。
    ul(v-if="updateRows.length" :class="$style.list")
      li(v-for="{ api, state } in updateRows" :key="api.id" :data-source-id="api.id" :class="$style.item")
        div(:class="$style.itemHead")
          strong(:class="$style.name") {{ api.name }}
          span(:class="$style.version") {{ api.version || '版本未知' }}
          span(v-if="isMusicFreeSource(api.id)" :class="$style.tag") MusicFree
        input(
          type="url"
          :aria-label="`${api.name} 更新地址`"
          :value="state.url"
          placeholder="https://example.com/script?key=…"
          :disabled="state.busy"
          autocomplete="off"
          maxlength="2048"
          @input="editUpdateUrl(api, $event.target.value)"
          @change="saveUpdateUrl(api)"
        )
        div(:class="$style.actions")
          base-checkbox(:id="`source_auto_update_${api.id}`" :model-value="state.auto" :disabled="state.busy || !state.url || !api.version" label="每日检查" @update:model-value="toggleAutoCheck(api, $event)")
          base-btn(min :disabled="state.busy || !state.url || !api.version" @click="checkSource(api)") 立即检查
          base-btn(v-if="state.candidate && state.candidate.current === api.version" min :disabled="state.busy" @click="checkSource(api, true)") 更新至 {{ state.candidate.version }}
        p(v-if="state.status" role="status" :class="$style.status") {{ state.status }}
    div(v-else :class="$style.empty") 暂无可更新的自定义音源
    div(:class="$style.footer")
      base-btn(:class="$style.closeBtn" @click="handleClose") {{ $t('close') }}
</template>

<script>
import { computed } from '@common/utils/vueTools'
import { isMusicFreeSource } from '@common/musicFree'
import { updateRows, checkSource, toggleAutoCheck, editUpdateUrl, saveUpdateUrl } from '@renderer/core/userApiUpdates'

export default {
  props: {
    show: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['update:show'],
  setup(props, { emit }) {
    const available = computed(() => updateRows.value.filter(({ api, state }) => state.candidate && state.candidate.current === api.version).length)
    const handleClose = () => { emit('update:show', false) }
    return { available, updateRows, checkSource, toggleAutoCheck, editUpdateUrl, saveUpdateUrl, isMusicFreeSource, handleClose }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.main {
  display: flex;
  flex-flow: column nowrap;
  min-height: 0;
  width: min(560px, 78vw);
  min-width: 280px;
  max-height: 100%;
  padding: 15px 16px 12px;
  color: var(--color-font);
  line-height: 1.5;
  font-size: 13px;
  overscroll-behavior: contain;
}
.title {
  flex: none;
  font-size: 16px;
  line-height: 1.3;
  text-align: center;
  margin-bottom: 8px;
}
.hint {
  flex: none;
  opacity: .8;
  font-size: 12px;
  margin-bottom: 8px;
}
.list {
  flex: 1 1 auto;
  min-height: 80px;
  overflow: auto;
  padding-right: 4px;
}
.item {
  padding: 10px 0;
  border-top: 1px solid var(--color-border);
  &:first-child { border-top: none; }
}
.itemHead {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 4px;
}
.name { overflow-wrap: anywhere; }
.version, .tag {
  font-size: 12px;
  color: var(--color-font-label);
}
input {
  width: 100%;
  box-sizing: border-box;
  margin: 4px 0;
  padding: 6px 8px;
  background: var(--color-content-background);
  color: inherit;
  border: 1px solid var(--color-primary);
  border-radius: var(--radius-sm);
  outline: none;
  &:focus { border-color: var(--color-primary-font-active); }
  &:disabled { opacity: .5; }
}
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}
.status {
  opacity: .86;
  overflow-wrap: anywhere;
  margin-top: 5px;
  font-size: 12px;
}
.empty {
  flex: none;
  padding: 36px 0;
  text-align: center;
  color: var(--color-font-label);
  font-size: 15px;
}
.footer {
  flex: none;
  display: flex;
  justify-content: flex-end;
  padding-top: 12px;
}
.closeBtn { min-width: 88px; }
</style>
