const TOKEN_KEY = 'dhl_token'

export function getToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || ''
  } catch {
    return ''
  }
}

export function setToken(token: string) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // ignore
  }
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

interface ApiOptions {
  method?: string
  body?: unknown
  rawBody?: Blob | ArrayBuffer
  contentType?: string
}

/** 统一 API 调用：自动携带访问口令，解析 {success, data|message} 信封 */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let body: BodyInit | undefined
  if (options.rawBody != null) {
    body = options.rawBody
    if (options.contentType) headers['Content-Type'] = options.contentType
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body)
    headers['Content-Type'] = 'application/json'
  }
  const response = await fetch(path, { method: options.method || (body != null ? 'POST' : 'GET'), headers, body })
  let envelope: any = null
  try {
    envelope = await response.json()
  } catch {
    envelope = null
  }
  if (response.status === 401) {
    window.dispatchEvent(new CustomEvent('dhl:unauthorized'))
    throw new ApiError(envelope?.message || '未登录或访问口令无效', 401)
  }
  if (!response.ok || !envelope?.success) {
    throw new ApiError(envelope?.message || `请求失败（HTTP ${response.status}）`, response.status)
  }
  return envelope.data as T
}

/** 把 /api/... 信令路径转成同源 ws(s) 地址 */
export function wsUrl(path: string) {
  const base = window.location.origin.replace(/^http/i, 'ws')
  return `${base}${path}`
}

export interface BootstrapInfo {
  authRequired: boolean
  provider: 'vidu' | 'custom'
  providerLabel: string
  providerConfigured: boolean
  cloneEnabled: boolean
  chatEnabled: boolean
}

export function fetchBootstrap() {
  return api<BootstrapInfo>('/api/bootstrap')
}
