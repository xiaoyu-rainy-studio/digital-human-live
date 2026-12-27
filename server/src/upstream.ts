import { loadConfig, upstreamLabel, type UpstreamConfig } from './config'

/** 上游 REST 调用失败（非 2xx / 网络异常 / 重试耗尽） */
export class UpstreamError extends Error {
  status: number
  constructor(message: string, status = 502, readonly outcomeUnknown = false) {
    super(message)
    this.status = status
  }
}

const RETRY_ATTEMPTS = 3
const RETRY_DELAY_MS = 500

function isRetryableStatus(status: number) {
  return status === 429 || status === 502 || status === 503 || status === 504
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

// Web 和桌面端使用相同的提示。避免把网关 HTML、整段请求或鉴权字段带到界面和本地记录。
function responseError(label: string, status: number, body: string, post: boolean) {
  const unknown = post && (status >= 500 || status === 408)
  let detail = ''
  let trace = ''
  try {
    const data = JSON.parse(body)
    const message = data?.error?.message ?? data?.message ?? data?.error
    if (typeof message === 'string') detail = message.slice(0, 240).trim()
    if (typeof data?.trace_id === 'string') trace = data.trace_id.slice(0, 100)
  } catch { /* 网关可能返回 HTML 错误页。 */ }

  if (unknown) detail = '请求结果待确认，请先核对上游记录，避免重复提交。'
  else if (status === 401 || status === 403) detail = '请检查 API Key 是否有效，以及该账号是否有调用权限。'
  else if (status === 429) detail = '请求过于频繁，请稍后再试。'
  else if (/voice is not valid|"fields"\s*:\s*"voice"/i.test(body)) detail = '所选音色不可用，请刷新音色目录或更换音色。'
  const message = [`${label} 返回 HTTP ${status}`, detail, trace && `追踪号 ${trace}`].filter(Boolean).join(' ')
  return new UpstreamError(message, 502, unknown)
}

export interface UpstreamJsonOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  timeoutMs?: number
}

/**
 * 上游 JSON 调用（对齐 Java 版语义）：
 * - 鉴权头按配置拼接（Vidu 为 `Authorization: Token <key>`）
 * - 查询可自动重试。创建通话和克隆音色仅在收到明确限流响应时重试。
 * - 非 2xx 抛 UpstreamError，保留简短错误信息和追踪号
 */
export async function upstreamJson<T = any>(
  cfg: UpstreamConfig,
  urlPath: string,
  options: UpstreamJsonOptions = {},
): Promise<T> {
  if (!cfg.apiKey) {
    throw new UpstreamError(
      cfg.name === 'vidu'
        ? 'Vidu API Key 未配置，请在 .env 中设置 VIDU_API_KEY'
        : '自定义上游 API Key 未配置，请在 .env 中设置 CUSTOM_LIVE_API_KEY',
      500,
    )
  }
  if (!cfg.baseUrl) {
    throw new UpstreamError('上游 BASE URL 未配置，请检查 .env 配置', 500)
  }
  const url = cfg.baseUrl + urlPath
  const method = options.method || 'GET'
  const timeoutMs = Math.max(options.timeoutMs || 15_000, 1_000)
  const label = upstreamLabel(cfg)
  const headers: Record<string, string> = {
    [cfg.authHeader || 'Authorization']: `${cfg.authPrefix ?? ''}${cfg.apiKey}`,
    Accept: 'application/json',
  }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'

  let lastError: unknown = null
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(url, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      })
      const text = await response.text()
      if ((method === 'GET' || response.status === 429) && isRetryableStatus(response.status) && attempt < RETRY_ATTEMPTS) {
        console.warn(`[live] 上游 ${method} 返回 HTTP ${response.status}，重试 ${attempt}/${RETRY_ATTEMPTS}`)
        await sleep(RETRY_DELAY_MS * attempt)
        continue
      }
      if (response.status < 200 || response.status >= 300) {
        throw responseError(label, response.status, text, method === 'POST')
      }
      return (text ? JSON.parse(text) : {}) as T
    } catch (error) {
      if (error instanceof UpstreamError) throw error
      // 请求可能已经成功，不能因超时、断网或响应解析失败重复创建收费资源。
      if (method === 'POST') throw new UpstreamError(`${label} 请求结果未确认，请先核对上游记录再重试`, 502, true)
      lastError = error
      if (attempt >= RETRY_ATTEMPTS) break
      const reason = error instanceof Error ? error.message : String(error)
      console.warn(`[live] 上游 ${method} 失败 (${attempt}/${RETRY_ATTEMPTS}): ${reason}，重试中`)
      await sleep(RETRY_DELAY_MS * attempt)
    } finally {
      clearTimeout(timer)
    }
  }
  const detail = lastError instanceof Error && lastError.message ? lastError.message : '上游连接失败'
  throw new UpstreamError(`${label} 请求失败（已重试 ${RETRY_ATTEMPTS} 次）：${detail}`, 502)
}

/** 计时工具：audio 30s / video 120s / clone 180s / 查询 15s */
export const UPSTREAM_TIMEOUT = {
  createAudio: 30_000,
  createVideo: 120_000,
  cloneVoice: 180_000,
  query: 15_000,
}

export function currentUpstream(): UpstreamConfig {
  return loadConfig().upstream
}
