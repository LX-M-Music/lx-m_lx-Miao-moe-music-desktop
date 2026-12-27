declare namespace LX {
  namespace UserApi {
    type UserApiSourceInfoType = 'music'
    type UserApiSourceInfoActions = 'musicUrl' | 'lyric' | 'pic'

    interface UserApiSourceInfo {
      name: string
      type: UserApiSourceInfoType
      actions: UserApiSourceInfoActions[]
      qualitys: LX.Quality[]
    }

    type UserApiSources = Record<LX.Source, UserApiSourceInfo>


    interface UserApiInfoFull {
      id: string
      name: string
      description: string
      script: string
      allowShowUpdateAlert: boolean
      author?: string
      homepage?: string
      version?: string
      sources?: UserApiSources
      /** Original import / update link. Persisted so checks do not depend on localStorage. */
      sourceUrl?: string
    }

    type UserApiInfo = Omit<UserApiInfoFull, 'script'>

    interface UserApiStatus {
      status: boolean
      message?: string
      apiInfo?: UserApiInfo
    }

    interface UserApiUpdateInfo {
      /** id and version of the source that is currently running and reported the update. */
      id: string
      name: string
      description: string
      log: string
      updateUrl?: string
      version?: string
    }

    interface UserApiRequestParams {
      requestKey: string
      data: any
      /** Optional explicit source id for download load balancing. */
      apiId?: string
    }

    interface MusicUrlData {
      type: LX.Quality
      url: string
      sizeBytes?: number
      ekey?: string
      format?: string
      extra?: {
        quality?: LX.Quality
      }
      quality?: LX.Quality
    }

    type UserApiRequestCancelParams = string
    type UserApiSetApiParams = string

    interface UserApiSetAllowUpdateAlertParams {
      id: string
      enable: boolean
    }

    interface ImportUserApi {
      apiInfo: UserApiInfo
      apiList: UserApiInfo[]
    }

  }
}
