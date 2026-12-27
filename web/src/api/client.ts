const TOKEN_KEY = 'dhl_token'
let tabToken: string | undefined

export function getToken(): string {
  if (tabToken !== undefined) return tabToken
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
    tabToken = undefined
  } catch {
    // 隐私模式可能禁止写入本地存储，口令仍可用于本次打开的页面。
    tabToken = token
  }
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export interface ApiOptions {
  method?: string
  body?: unknown
  rawBody?: Blob | ArrayBuffer
  contentType?: string
  timeoutMs?: number
  // 验证中的口令仅用于这一次请求，成功后才替换各窗口共享的口令。
  candidateToken?: string
}

/** 统一 API 调用：自动携带访问口令，解析 {success, data|message} 信封 */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {}
  const token = options.candidateToken ?? getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let body: BodyInit | undefined
  if (options.rawBody != null) {
    body = options.rawBody
    if (options.contentType) headers['Content-Type'] = options.contentType
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body)
    headers['Content-Type'] = 'application/json'
  }
  const method = options.method || (body != null ? 'POST' : 'GET')
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000)
  let response: Response
  let envelope: any
  try {
    response = await fetch(path, { method, headers, body, signal: controller.signal })
    envelope = await response.json().catch(error => {
      if (controller.signal.aborted) throw error
      return null
    })
  } catch {
    const reason = controller.signal.aborted ? '请求超时' : '无法连接服务'
    throw new ApiError(method === 'GET' ? `${reason}，请检查网络后重试` : `${reason}，请先核对操作结果再重试`, 0)
  } finally {
    window.clearTimeout(timeout)
  }
  if (response.status === 401) {
    if (options.candidateToken === undefined && getToken() === token) window.dispatchEvent(new CustomEvent('dhl:unauthorized'))
    throw new ApiError(envelope?.message || '未登录或访问口令无效', 401)
  }
  if (!response.ok || !envelope?.success) {
    const fallback = response.status === 413 ? '提交的内容过大，请缩小文件或减少文本后重试' : `请求失败（HTTP ${response.status}）`
    throw new ApiError(envelope?.message || fallback, response.status)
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
