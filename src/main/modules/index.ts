import registerUserApi from './userApi'
import registerWinMain from './winMain'
import registerHotKey from './hotKey'
import registerTray from './tray'
import registerAppMenu from './appMenu'
import registerWinLyric from './winLyric'
import registerMiniPlayer from './winMiniPlayer'
import registerCommonRenderers from './commonRenderers'
import registerQmc from './qmc'

let isRegistered = false
export default () => {
  if (isRegistered) return
  registerUserApi()
  registerQmc()
  registerCommonRenderers()
  registerWinMain()
  registerHotKey()
  registerTray()
  registerAppMenu()
  registerWinLyric()
  registerMiniPlayer()
  isRegistered = true
}
