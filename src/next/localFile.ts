import { ipcRenderer } from 'electron'
import type { LocalMediaInfo } from '@renderer/utils/localFile'

/**
 * LX-M Next（Tauri）侧的本地文件实现。
 *
 * 渲染层在 WebView2 里没有 fs，也加载不了 file://（页面来源是 tauri://），所以：
 *   - 可播地址交给壳的本地文件服务（支持 Range，音频能拖进度）；
 *   - 标签由 Rust 侧读好再给过来。
 *
 * 加密音频暂时不支持：解密要整块读文件，等壳那边提供读文件的通道后再接。
 */

export const getPlayableFileUrl = async(path: string): Promise<string> => {
  return await ipcRenderer.invoke('winMain_get_local_file_url', path)
}

export const readLocalMediaInfo = async(path: string): Promise<LocalMediaInfo | null> => {
  try {
    return await ipcRenderer.invoke('winMain_read_local_media_info', path)
  } catch {
    return null
  }
}

/** Tauri 侧没有 fs，读不到原始标签 */
export const getFileMetadata = async(_path: string) => null

export const clearLocalMetadataCache = () => {}
export const getLocalMetadataCacheSize = () => 0
