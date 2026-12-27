export class WebDAVError extends Error {
  request?: string

  constructor(public readonly code: LX.WebDAV.ErrorCode, public readonly sections?: LX.WebDAV.Section[], public readonly statusCode?: number, public readonly cause?: unknown, public readonly uncertainWrite = false) {
    super(code)
  }
}
