import { loadConfig, upstreamLabel, type UpstreamConfig } from './config'

/** 上游 REST 调用失败（非 2xx / 网络异常 / 重试耗尽） */
export class UpstreamError extends Error {
  status: number
  constructor(message: string, status = 502) {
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

function truncate(value: string, max = 600) {
  return value.length > max ? value.slice(0, max) : value
}

export interface UpstreamJsonOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  timeoutMs?: number
}

/**
 * 上游 JSON 调用（对齐 Java 版语义）：
 * - 鉴权头按配置拼接（Vidu 为 `Authorization: Token <key>`）
 * - 429/502/503/504 与网络异常自动重试 3 次（延迟 500ms * 次数）
 * - 非 2xx 抛 UpstreamError，响应体截断到 600 字符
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
      if (isRetryableStatus(response.status) && attempt < RETRY_ATTEMPTS) {
        console.warn(`[live] 上游 ${method} 返回 HTTP ${response.status}，重试 ${attempt}/${RETRY_ATTEMPTS}`)
        await sleep(RETRY_DELAY_MS * attempt)
        continue
      }
      if (response.status < 200 || response.status >= 300) {
        throw new UpstreamError(`${label} 返回 ${response.status}: ${truncate(text || '')}`, 502)
      }
      return (text ? JSON.parse(text) : {}) as T
    } catch (error) {
      if (error instanceof UpstreamError) throw error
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
