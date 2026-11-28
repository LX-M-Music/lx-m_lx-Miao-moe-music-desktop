import { computed } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'

/**
 * 窗口控制按钮共享配置（主窗口侧栏 / 工具栏 / 播放详情标题栏通用）
 *
 * - enabled: 关闭自定义风格时恢复主题默认按钮
 * - style: default 中性灰圆点（图标常亮）/ traffic 红绿灯（未悬停纯色、悬停显示图标）
 * - iconMode: always 图标常亮 / hover 悬停显示（仅红绿灯风格需要选择；默认风格图标始终常亮）
 * - macosTitleBar（实验性）：开启后强制 红绿灯风格 + 控制按钮位于左侧（macOS 式标题栏），
 *   覆盖「窗口控制按钮风格」「图标模式」与「控制按钮位置」等设置。
 */
export const useWindowControls = () => {
  const isMacosTitleBar = computed(() => {
    return !!appSetting['experimental.enable'] && !!appSetting['ui.macosTitleBar']
  })
  const isCustomStyle = computed(() => {
    return isMacosTitleBar.value || !!appSetting['ui.windowControlsEnabled']
  })
  const isTrafficStyle = computed(() => {
    return isMacosTitleBar.value || (isCustomStyle.value && appSetting['ui.windowControlStyle'] == 'traffic')
  })
  const isIconAlways = computed(() => appSetting['ui.windowControlsIconMode'] == 'always')
  const controlBtnPosition = computed(() => {
    return isMacosTitleBar.value ? 'left' : appSetting['common.controlBtnPosition']
  })
  return { isCustomStyle, isTrafficStyle, isIconAlways, isMacosTitleBar, controlBtnPosition }
}
