export type PreloadQueueItem = LX.Music.MusicInfo | LX.Download.ListItem

export interface PreloadCandidateOptions {
  list: PreloadQueueItem[]
  currentId: string
  currentIndex: number
  count: number
  wrap: boolean
}

/**
 * Return up to `count` online songs that come after the current song in the
 * playback queue order. Local files and download-list entries are skipped
 * (they do not need a remote playback URL), and the current song itself is
 * never included. `wrap` controls whether listLoop cycles back to the top.
 */
export const getPreloadNextCandidates = ({
  list,
  currentId,
  currentIndex,
  count,
  wrap,
}: PreloadCandidateOptions): LX.Music.MusicInfoOnline[] => {
  if (!Array.isArray(list) || !currentId || !Number.isFinite(count) || count < 1) return []
  let index = currentIndex
  if (index < 0 || index >= list.length || list[index]?.id !== currentId) {
    index = list.findIndex(item => item?.id === currentId)
  }
  if (index < 0) return []

  const candidates: LX.Music.MusicInfoOnline[] = []
  const seen = new Set([currentId])
  for (let step = 1; step <= list.length && candidates.length < count; step++) {
    let nextIndex = index + step
    if (nextIndex >= list.length) {
      if (!wrap) break
      nextIndex %= list.length
    }
    const item = list[nextIndex]
    if (!item || 'progress' in item) continue
    if (!item.source || item.source === 'local') continue
    if (seen.has(item.id)) continue
    seen.add(item.id)
    candidates.push(item)
  }
  return candidates
}
