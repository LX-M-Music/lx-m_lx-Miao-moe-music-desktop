const fs = require('fs').promises
const path = require('node:path')
const { execFileSync } = require('node:child_process')

// Electron exits before main.js when the executable inherits a low integrity label.
// Only adjust the generated application directory, never its parents or the source tree.
const checkWindowsOutput = (dir) => {
  if (process.platform !== 'win32') return
  const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe')
  const acl = execFileSync(icacls, [dir], { encoding: 'utf8', windowsHide: true })
  if (/Mandatory Label\\Low Mandatory Level:|S-1-16-4096:/i.test(acl)) {
    execFileSync(icacls, [dir, '/setintegritylevel', '(OI)(CI)M'], { windowsHide: true })
  }
}

// https://github.com/electron-userland/electron-builder/issues/4630
// https://github.com/electron-userland/electron-builder/issues/4630#issuecomment-782020139

module.exports = async(context) => {
  const { electronPlatformName, appOutDir } = context
  if (electronPlatformName === 'win32') {
    checkWindowsOutput(appOutDir)
    const { stageUpdateTools } = require('./portable-update.cjs')
    await stageUpdateTools(appOutDir)
    return
  }
  if (electronPlatformName !== 'darwin') return
  const {
    productFilename,
    info: {
      _metadata: { macLanguagesInfoPlistStrings },
    },
  } = context.packager.appInfo

  const resPath = `${appOutDir}/${productFilename}.app/Contents/Resources`

  // 创建APP语言包文件
  return Promise.all(
    Object.entries(macLanguagesInfoPlistStrings).map(([lang, config]) => {
      let infos = Object.entries(config).map(([k, v]) => `"${k}" = "${v}";`).join('\n')
      return fs.writeFile(`${resPath}/${lang}.lproj/InfoPlist.strings`, infos)
    }),
  )
}
