<template>
  <details v-if="updateRows.length" :class="$style.panel">
    <summary>自定义音源更新{{ available ? `（${available} 个可更新）` : '' }}</summary>
    <p>支持 GitHub Raw、Gist Raw、jsDelivr 和 Gitee 的 HTTPS .js 直链。自动检查默认关闭，仅比对版本；安装前仍需确认。</p>
    <section v-for="{ api, state } in updateRows" :key="api.id">
      <strong>{{ api.name }} · {{ api.version || '版本未知' }}</strong>
      <input type="url" :aria-label="`${api.name} 更新地址`" :value="state.url" placeholder="https://raw.githubusercontent.com/…/plugin.js" :disabled="state.busy" autocomplete="off" maxlength="2048" @input="editUpdateUrl(api, $event.target.value)">
      <div :class="$style.actions">
        <base-checkbox :id="`source_auto_update_${api.id}`" :model-value="state.auto" :disabled="state.busy || !state.url || !api.version" label="每日检查" @update:model-value="toggleAutoCheck(api, $event)" />
        <base-btn min :disabled="state.busy || !state.url || !api.version" @click="checkSource(api)">立即检查</base-btn>
        <base-btn v-if="state.candidate && state.candidate.current === api.version" min :disabled="state.busy" @click="checkSource(api, true)">更新至 {{ state.candidate.version }}</base-btn>
      </div>
      <p v-if="state.status" role="status">{{ state.status }}</p>
    </section>
  </details>
</template>

<script>
import { computed } from '@common/utils/vueTools'
import { updateRows, checkSource, toggleAutoCheck, editUpdateUrl } from '@renderer/core/userApiUpdates'

export default {
  setup() {
    const available = computed(() => updateRows.value.filter(({ api, state }) => state.candidate && state.candidate.current === api.version).length)
    return { available, updateRows, checkSource, toggleAutoCheck, editUpdateUrl }
  },
}
</script>

<style lang="less" module>
.panel {
  margin: 8px 12px;
  flex: none;
  max-height: 210px;
  overflow: auto;
  color: var(--color-font);
  line-height: 1.5;
  font-size: 13px;
  summary { color: var(--color-primary); cursor: pointer; }
  section { padding: 7px 0; }
  p { opacity: .8; overflow-wrap: anywhere; }
  input {
    width: 100%;
    box-sizing: border-box;
    margin: 4px 0;
    padding: 5px;
    background: transparent;
    color: inherit;
    border: 1px solid var(--color-primary);
    border-radius: 4px;
  }
}
.actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
</style>
