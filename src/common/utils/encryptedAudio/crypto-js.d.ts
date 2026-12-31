// crypto-js 没有随包提供子模块的类型声明，这里按 ncm.ts 的用法补一个最小的。

declare module 'crypto-js/aes' {
  interface WordArray {
    words: number[]
    sigBytes: number
    toString: (encoder?: unknown) => string
  }
  const AES: {
    encrypt: (message: unknown, key: unknown, cfg?: { mode?: unknown, padding?: unknown }) => { ciphertext: WordArray }
    decrypt: (cipher: unknown, key: unknown, cfg?: { mode?: unknown, padding?: unknown }) => WordArray
  }
  export default AES
}

declare module 'crypto-js/pad-pkcs7' {
  const PKCS7: unknown
  export default PKCS7
}

declare module 'crypto-js/mode-ecb' {
  const ModeECB: unknown
  export default ModeECB
}

declare module 'crypto-js/lib-typedarrays' {
  const WordArray: {
    create: (bytes?: Uint8Array | number[]) => {
      words: number[]
      sigBytes: number
      toString: (encoder?: unknown) => string
    }
  }
  export default WordArray
}

declare module 'crypto-js/enc-base64' {
  const Base64: {
    parse: (text: string) => unknown
    stringify: (wordArray: unknown) => string
  }
  export default Base64
}

declare module 'crypto-js/enc-utf8' {
  const Utf8: {
    parse: (text: string) => unknown
    toString: (wordArray: unknown) => string
  }
  export default Utf8
}

declare module 'crypto-js/enc-hex' {
  const Hex: {
    parse: (text: string) => unknown
  }
  export default Hex
}
