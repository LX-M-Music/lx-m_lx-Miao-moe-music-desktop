// Only interpret line breaks; all other markup remains plain text in Vue.
export const playlistDescription = (text?: string | null) => (text ?? '')
  .replace(/(?:<|&(?:amp;)?(?:lt|#0*60|#x0*3c);)\s*br\s*\/?\s*(?:>|&(?:amp;)?(?:gt|#0*62|#x0*3e);)/gi, '\n')
  .replace(/\r\n?|\\r\\n|\\n/g, '\n')
  .trim()
