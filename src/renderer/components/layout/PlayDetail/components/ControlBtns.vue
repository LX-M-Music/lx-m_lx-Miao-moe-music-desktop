<template lang="pug">
div(:class="$style.footerLeftControlBtns")
  button(:class="[$style.footerLeftControlBtn, $style.lrcBtn, { [$style.active]: appSetting['desktopLyric.enable'] }]" :aria-label="toggleDesktopLyricBtnTitle" @click="toggleDesktopLyric" @contextmenu="toggleLockDesktopLyric")
    svg(xmlns="http://www.w3.org/2000/svg" height="125%" viewBox="0 0 512 512")
      use(:xlink:href="appSetting['desktopLyric.enable'] ? '#icon-desktop-lyric-on' : '#icon-desktop-lyric-off'")
  common-sound-effect-btn
  common-plugin-contributions(name="playDetailControls" :class="$style.footerLeftControlBtn")
  button(:class="[$style.footerLeftControlBtn, { [$style.active]: isShowLrcSelectContent }]" :aria-label="$t('lyric__select')" @click="toggleVisibleLrc")
    svg(version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="95%" viewBox="0 0 24 24" space="preserve")
      use(xlink:href="#icon-text")
  button(:class="[$style.footerLeftControlBtn, {[$style.active]: isShowPlayComment}]" :aria-label="$t('comment__show')" @click="toggleVisibleComment")
    svg(version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="95%" viewBox="0 0 24 24" space="preserve")
      use(xlink:href="#icon-comment")
  common-playback-rate-btn
  common-toggle-mini-player-btn(:class="[$style.footerLeftControlBtn, { [$style.active]: appSetting['miniPlayer.enable'] }]")
  common-volume-btn
  common-toggle-play-mode-btn(:class="$style.playModeBtn")
  common-play-queue-btn
  button(:class="[$style.footerLeftControlBtn, { [$style.added]: isExistInList }]" :aria-label="$t('player__add_music_to')" :aria-pressed="isExistInList" @click="isShowAddMusicTo = true")
    svg(version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" viewBox="0 0 512 512" space="preserve")
      use(xlink:href="#icon-add-2")
    svg(v-if="isExistInList" :class="$style.addedBadge" viewBox="0 0 24 24" aria-hidden="true")
      use(xlink:href="#icon-check")
  common-list-add-modal(v-model:show="isShowAddMusicTo" :music-info="playMusicInfo.musicInfo")

</template>

<script>
import { ref } from '@common/utils/vueTools'

import {
  isShowLrcSelectContent,
  isShowPlayComment,
  playMusicInfo,
} from '@renderer/store/player/state'
import {
  setShowPlayLrcSelectContentLrc,
  setShowPlayComment,
} from '@renderer/store/player/action'

import useNextTogglePlay from '@renderer/utils/compositions/useNextTogglePlay'
import useToggleDesktopLyric from '@renderer/utils/compositions/useToggleDesktopLyric'
import useMusicExistInList from '@renderer/utils/compositions/useMusicExistInList'
import { appSetting } from '@renderer/store/setting'

export default {
  setup() {
    // const setting = useRefGetter('setting')
    // const saveMediaDeviceId = useCommit('setMediaDeviceId')

    const toggleVisibleLrc = () => {
      setShowPlayLrcSelectContentLrc(!isShowLrcSelectContent.value)
    }
    const toggleVisibleComment = () => {
      setShowPlayComment(!isShowPlayComment.value)
    }
    const {
      nextTogglePlayName,
      toggleNextPlayMode,
    } = useNextTogglePlay()

    const {
      toggleDesktopLyricBtnTitle,
      toggleDesktopLyric,
      toggleLockDesktopLyric,
    } = useToggleDesktopLyric()

    const isShowAddMusicTo = ref(false)
    const isExistInList = useMusicExistInList()

    return {
      appSetting,
      isShowLrcSelectContent,
      toggleVisibleLrc,
      isShowPlayComment,
      toggleVisibleComment,
      nextTogglePlayName,
      toggleNextPlayMode,
      toggleDesktopLyricBtnTitle,
      toggleDesktopLyric,
      toggleLockDesktopLyric,
      isShowAddMusicTo,
      isExistInList,
      playMusicInfo,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.footerLeftControlBtns {
  display: flex;
  flex-flow: row nowrap;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;

  button {
    width: 20px;
    color: var(--color-primary);
  }

  .footerLeftControlBtn {
    // width: 18px;
    // height: 18px;
    opacity: 1;
    cursor: pointer;
    transition: opacity @transition-normal;
    display: flex;
    align-items: center;
    justify-content: center;
    background-color: transparent;
    border: none;
    padding: 0;
    position: relative;
    border-radius: var(--radius-sm);

    &:hover {
      opacity: 1;
    }

    // 图标统一同一不透明色，开关状态只用背景块区分
    &.active {
      color: var(--color-primary);
      background-color: var(--color-selected);
      opacity: 1;
    }

    &.added {
      color: var(--color-primary);
    }
  }

  .lrcBtn {
    width: 20px;
  }

  // 播放模式图标本身随模式变化，颜色保持与其它控件一致
  .playModeBtn > button {
    color: var(--color-primary) !important;
  }
}

.addedBadge {
  position: absolute;
  top: -3px;
  right: -3px;
  width: 9px;
  height: 9px;
  padding: 1px;
  box-sizing: content-box;
  border-radius: 50%;
  color: var(--color-main-background);
  background-color: var(--color-primary);
  box-shadow: 0 0 0 1px var(--color-main-background);
}

</style>
