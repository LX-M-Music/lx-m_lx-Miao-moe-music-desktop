/**
 * 用户源脚本可用的全局接口（协议 v3.0.0）。
 *
 * 这份类型是**公开**的：任何人都可以把它拷进自己的脚本项目，获得
 * `globalThis.lx` 的完整类型提示。协议规范见 `doc/user-api-protocol-v3.md`。
 *
 * 协议是开放的：宿主只校验声明的合法性，不按平台猜测能力上限；
 * 未使用 `declare` 的 v2 脚本仍按老路运行。
 */

/** 音源支持的平台 */
export type LXUserApiSource = 'kw' | 'kg' | 'tx' | 'wy' | 'mg' | 'local'

/** 音源支持的动作 */
export type LXUserApiAction = 'musicUrl' | 'lyric' | 'pic'

/** 合法音质档位（全局；平台差异由音源自己声明） */
export type LXUserApiQuality =
  | '128k'
  | '320k'
  | 'flac'
  | 'flac24bit'
  | 'hires'
  | 'atmos'
  | 'atmos_plus'
  | 'master'

/** 单个平台的声明 */
export interface LXUserApiSourceDeclaration {
  /** 这个源在该平台支持的动作 */
  actions: LXUserApiAction[]
  /** 这个源在该平台支持的音质（local 没有音质档位） */
  qualitys: LXUserApiQuality[]
}

/** `lx.declare()` 的参数 */
export interface LXUserApiDeclaration {
  sources: Partial<Record<LXUserApiSource, LXUserApiSourceDeclaration>>
}

/** `lx.request()` 的参数 */
export interface LXUserApiRequestOptions {
  method?: 'get' | 'post' | 'put' | 'delete' | 'head' | 'patch'
  timeout?: number
  headers?: Record<string, string>
  body?: string | Uint8Array
  form?: Record<string, string | number | boolean>
  formData?: Record<string, string | number | boolean>
}

/** `lx.request()` 的结果 */
export interface LXUserApiResponse {
  statusCode: number
  statusMessage: string
  headers: Record<string, string>
  body: Buffer
}

/** 宿主传来的请求 */
export interface LXUserApiRequest {
  source: LXUserApiSource
  action: LXUserApiAction
  info: {
    type: LXUserApiQuality
    musicInfo: any
    [key: string]: any
  }
}

/** 脚本自身的信息（宿主从脚本头注释与 declare 里整理） */
export interface LXUserApiScriptInfo {
  id: string
  name: string
  description: string
  version: string
  author: string
  homepage: string
  rawScript: string
}

/** `lx.utils` */
export interface LXUserApiUtils {
  crypto: {
    aesEncrypt(buffer: Buffer, mode: string, key: Buffer, iv: Buffer): Buffer
    aesDecrypt(buffer: Buffer, mode: string, key: Buffer, iv: Buffer): Buffer
    rsaEncrypt(buffer: Buffer, key: string): Buffer
    randomBytes(size: number): Buffer
    md5(str: string): string
  }
  buffer: {
    from(...args: any[]): Buffer
    bufToString(buf: Buffer | Uint8Array, format: string): string
  }
  zlib: {
    inflate(buf: Buffer | Uint8Array): Promise<Buffer>
    deflate(data: Buffer | Uint8Array): Promise<Buffer>
  }
}

/** `lx` 全局对象 */
export interface LXUserApi {
  EVENT_NAMES: {
    request: 'request'
    inited: 'inited'
    updateAlert: 'updateAlert'
  }
  /** 发起 HTTP 请求（由宿主代发，不受浏览器 CORS 限制） */
  request(
    url: string,
    options: LXUserApiRequestOptions,
    callback?: (error: Error | null, response: LXUserApiResponse | null, body: Buffer | null) => void,
  ): Promise<LXUserApiResponse>
  /** 报告事件：`inited` 表示初始化完成，`updateAlert` 提示更新 */
  send(eventName: 'inited' | 'updateAlert', data?: any): Promise<void>
  /** 注册请求处理器 */
  on(eventName: 'request', handler: (request: LXUserApiRequest) => any): Promise<void>
  /** v3：声明这个源支持哪些平台 / 动作 / 音质 */
  declare(declaration: LXUserApiDeclaration): Promise<void>
  utils: LXUserApiUtils
  currentScriptInfo: LXUserApiScriptInfo
  /** 协议版本：'3.0.0' 起有 declare */
  version: string
  env: 'desktop'
}
