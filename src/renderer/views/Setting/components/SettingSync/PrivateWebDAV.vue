<template>
  <section :class="$style.panel">
    <h3>账号与音源 · 手动加密同步</h3>
    <p class="p small">仅使用已保存的 HTTPS 连接。每次单独选择一项，不参与自动同步或普通备份。</p>
    <div :class="$style.row">
      <label for="dav-private-item">同步内容</label>
      <select id="dav-private-item" v-model="subject" :disabled="disabled || busy" @change="reset">
        <option value="">请选择</option>
        <optgroup label="平台账号 Cookie">
          <option value="wy">网易云音乐 Cookie</option>
          <option value="tx">QQ 音乐 Cookie</option>
          <option value="kg">酷狗 Cookie</option>
          <option value="kw">酷我 Cookie</option>
          <option value="mg">咪咕 Cookie</option>
        </optgroup>
        <optgroup label="音源插件">
          <option value="lx">LX 自定义源</option>
          <option value="musicfree">MusicFree 插件</option>
        </optgroup>
      </select>
    </div>
    <template v-if="subject">
      <p v-if="subject === 'lx' || subject === 'musicfree'" class="p small">只传输脚本和必要信息，不含插件变量。恢复时跳过已有项，新脚本需手动启用。</p>
      <p v-else class="p small">Cookie 可以直接登录账号。只同步所选平台，不包含 WebDAV 连接凭据。</p>
      <p class="p small">端到端加密口令至少 12 个字符，不能与 WebDAV 密码相同。口令不会保存，遗失无法找回。</p>
      <div :class="$style.row">
        <label for="dav-private-secret">独立口令</label>
        <input id="dav-private-secret" v-model="secret" type="password" maxlength="256" autocomplete="new-password" :disabled="disabled || busy">
        <base-btn min :disabled="!ready" @click="transfer('download')">从云端恢复</base-btn>
      </div>
      <div :class="$style.row">
        <label for="dav-private-repeat">上传确认</label>
        <input id="dav-private-repeat" v-model="repeat" type="password" maxlength="256" placeholder="上传时请再次输入口令" autocomplete="new-password" :disabled="disabled || busy">
        <base-btn min :disabled="!ready || repeat !== secret" @click="transfer('upload')">加密上传</base-btn>
      </div>
    </template>
    <p class="p small" role="status">{{ busy ? '正在处理…' : message }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from '@common/utils/vueTools'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { rendererInvoke } from '@common/rendererIpc'

const props = defineProps<{ disabled: boolean }>()
const subject = ref<LX.WebDAV.PrivateSubject | ''>('')
const secret = ref('')
const repeat = ref('')
const busy = ref(false)
const message = ref('')
const ready = computed(() => !props.disabled && !busy.value && subject.value && secret.value.trim().length >= 12)
const reset = () => { secret.value = repeat.value = message.value = '' }
watch(() => props.disabled, disabled => { if (disabled) reset() })
const messages = {
  busy: '另一个同步任务正在运行，请稍后再试。',
  cancelled: '已取消。',
  config: '请检查 HTTPS 连接和独立口令。',
  empty: '本机没有可上传的内容。',
  missing: '云端没有此项备份。',
  invalid: '口令错误或备份无效，未恢复。',
  failed: '处理失败，请检查连接、存储及数据大小后重试。',
}
const transfer = async(direction: LX.WebDAV.PrivateAction['direction']) => {
  if (!ready.value || !subject.value || (direction === 'upload' && secret.value !== repeat.value)) return
  const action: LX.WebDAV.PrivateAction = { direction, subject: subject.value, passphrase: secret.value }
  busy.value = true
  reset()
  subject.value = ''
  try {
    const result = await rendererInvoke<LX.WebDAV.PrivateAction, LX.WebDAV.PrivateResult>(WIN_MAIN_RENDERER_EVENT_NAME.webdav_action, action)
    if (result.status !== 'ok') message.value = messages[result.status]
    else if (direction === 'upload') message.value = '已加密上传。'
    else if (action.subject === 'lx' || action.subject === 'musicfree') message.value = `新增 ${result.count} 个音源，未启用。重启后可在自定义源管理中查看。`
    else message.value = '已恢复该平台的 Cookie。'
  } catch { message.value = messages.failed } finally { busy.value = false }
}
</script>

<style lang="less" module>
.panel { margin-top: 20px; line-height: 1.6; }
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 8px 0;
  font-size: 13px;
  select, input { border: 1px solid currentColor; border-radius: 4px; padding: 5px 8px; width: 200px; }
}
</style>
