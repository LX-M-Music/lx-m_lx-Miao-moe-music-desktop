<template>
  <div :class="$style.controlBtn">
    <!-- <common-volume-bar /> -->
    <button :class="[$style.titleBtn, { [$style.added]: isExistInList }]" :aria-label="$t('player__add_music_to')" :aria-pressed="isExistInList" @click="addMusicTo">
      <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="90%" viewBox="0 0 512 512" space="preserve">
        <use xlink:href="#icon-add-2" />
      </svg>
      <svg v-if="isExistInList" :class="$style.addedBadge" viewBox="0 0 24 24" aria-hidden="true">
        <use xlink:href="#icon-check" />
      </svg>
    </button>
    <button :class="[$style.titleBtn, { [$style.active]: appSetting['desktopLyric.enable'] }]" :aria-label="toggleDesktopLyricBtnTitle" @click="toggleDesktopLyric" @contextmenu="toggleLockDesktopLyric">
      <svg xmlns="http://www.w3.org/2000/svg" height="100%" viewBox="0 0 512 512">
        <use :xlink:href="appSetting['desktopLyric.enable'] ? '#icon-desktop-lyric-on' : '#icon-desktop-lyric-off'" />
      </svg>
    </button>
    <common-toggle-mini-player-btn :class="[$style.titleBtn, { [$style.active]: appSetting['miniPlayer.enable'] }]" />
    <common-volume-btn />
    <common-toggle-play-mode-btn />
    <common-play-queue-btn />
    <common-list-add-modal v-model:show="isShowAddMusicTo" :music-info="playMusicInfo.musicInfo" />
  </div>
</template>

<script>
import { ref } from '@common/utils/vueTools'
import useToggleDesktopLyric from '@renderer/utils/compositions/useToggleDesktopLyric'
import useMusicExistInList from '@renderer/utils/compositions/useMusicExistInList'
import { musicInfo, playMusicInfo } from '@renderer/store/player/state'
import { appSetting } from '@renderer/store/setting'

export default {
  setup() {
    const isShowAddMusicTo = ref(false)
    const isExistInList = useMusicExistInList()
    const {
      toggleDesktopLyricBtnTitle,
      toggleDesktopLyric,
      toggleLockDesktopLyric,
    } = useToggleDesktopLyric()
    const addMusicTo = () => {
      if (!musicInfo.id) return
      isShowAddMusicTo.value = true
    }
    return {
      appSetting,
      isShowAddMusicTo,
      isExistInList,
      toggleDesktopLyricBtnTitle,
      toggleDesktopLyric,
      toggleLockDesktopLyric,
      addMusicTo,
      playMusicInfo,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.controlBtn {
  padding-left: 20px;
  padding-right: 10px;
  flex: none;
  display: flex;
  flex-flow: row nowrap;
  gap: 10px;

  button {
    color: var(--color-primary);
  }
}

.titleBtn {
  flex: none;
  height: 24px;
  margin: auto 0;
  width: 24px;
  position: relative;
  border-radius: var(--radius-sm);
  transition: var(--duration-fast) var(--ease-standard);
  transition-property: color, opacity, background-color, box-shadow, transform;
  // color: var(--color-button-font);
  display: flex;
  flex-flow: column nowrap;
  justify-content: center;
  align-items: center;
  background-color: transparent;
  border: none;
  padding: 0;

  opacity: 1;
  cursor: pointer;

  svg {
    filter: drop-shadow(0 0 1px rgba(0, 0, 0, 0.2));
  }
  &:hover {
    opacity: 1;
    background-color: var(--color-hover);
  }
  &:active {
    opacity: 1;
    transform: scale(.94);
  }
  &:focus-visible {
    opacity: 1;
    box-shadow: var(--focus-ring);
  }
  // 图标统一同一不透明色，开关状态只用背景块区分
  &.added {
    color: var(--color-primary);
  }
  &.active {
    color: var(--color-primary);
    background-color: var(--color-selected);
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
  filter: none;
}


</style>
