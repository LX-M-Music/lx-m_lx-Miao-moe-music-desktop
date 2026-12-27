// 广场里的横幅、分区标题也有 logEvent.resourceId，但它不是歌单 ID。
export const playlistCards = (contents) => {
  const cards = new Map()
  const visit = items => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      if (item?.contents?.length) {
        visit(item.contents)
        continue
      }
      const id = String(item?.resId ?? '').trim()
      if (String(item?.resType) !== '2021' || !/^[1-9]\d*$/.test(id) || cards.has(id)) continue
      const name = String(item.txt ?? '').trim()
      if (!name) continue
      cards.set(id, {
        id,
        name,
        img: item.img ?? '',
        author: '',
        play_count: '',
        desc: item.txt2 ?? '',
        source: 'mg',
        resType: '2021',
      })
    }
  }
  visit(contents)
  return Array.from(cards.values())
}
