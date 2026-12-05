import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 加载 .env（不覆盖已存在的环境变量），零依赖实现 */
export function loadDotEnv(explicitPath?: string) {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = explicitPath
    ? [explicitPath]
    : [
        path.resolve(process.cwd(), '.env'),
        path.resolve(here, '../../../.env'),
        path.resolve(here, '../../.env'),
      ]
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      let value = line.slice(eq + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      if (!(key in process.env)) process.env[key] = value
    }
    return file
  }
  return null
}

export interface UpstreamConfig {
  /** 供应商标识：vidu（官方）/ custom（自定义兼容端点） */
  name: 'vidu' | 'custom'
  /** REST 基地址，如 https://api.vidu.cn */
  baseUrl: string
  /** 信令 WebSocket 基地址，如 wss://api.vidu.cn */
  wsBaseUrl: string
  apiKey: string
  /** 鉴权头名，最终发送 `${authHeader}: ${authPrefix}${apiKey}` */
  authHeader: string
  authPrefix: string
}

function trimTrailingSlash(value: string) {
  let result = (value || '').trim()
  while (result.endsWith('/')) result = result.slice(0, -1)
  return result
}

function httpToWs(url: string, fallback: string) {
  if (!url) return fallback
  if (url.startsWith('https://')) return 'wss://' + url.slice('https://'.length)
  if (url.startsWith('http://')) return 'ws://' + url.slice('http://'.length)
  return fallback
}

export interface AppConfig {
  port: number
  dataDir: string
  uploadsDir: string
  dbFile: string
  accessToken: string
  publicBaseUrl: string
  upstream: UpstreamConfig
  chat: { baseUrl: string; apiKey: string; model: string }
}

let cached: AppConfig | null = null

export function loadConfig(environment?: NodeJS.ProcessEnv): AppConfig {
  if (cached) return cached
  if (!environment) loadDotEnv()
  const env = environment ?? process.env
  const dataDir = path.resolve(env.DATA_DIR?.trim() || './data')
  const uploadsDir = path.join(dataDir, 'uploads')

  const providerName = (env.LIVE_PROVIDER || 'vidu').trim().toLowerCase() === 'custom'
    ? 'custom' as const
    : 'vidu' as const

  let upstream: UpstreamConfig
  if (providerName === 'custom') {
    upstream = {
      name: 'custom',
      baseUrl: trimTrailingSlash(env.CUSTOM_LIVE_BASE_URL || ''),
      wsBaseUrl: trimTrailingSlash(env.CUSTOM_LIVE_WS_BASE_URL || ''),
      apiKey: (env.CUSTOM_LIVE_API_KEY || '').trim(),
      authHeader: (env.CUSTOM_LIVE_AUTH_HEADER || 'Authorization').trim(),
      authPrefix: env.CUSTOM_LIVE_AUTH_PREFIX ?? 'Token ',
    }
  } else {
    const baseUrl = trimTrailingSlash(env.VIDU_BASE_URL || '') || 'https://api.vidu.cn'
    upstream = {
      name: 'vidu',
      baseUrl,
      wsBaseUrl: trimTrailingSlash(env.VIDU_WS_BASE_URL || '') || httpToWs(baseUrl, 'wss://api.vidu.cn'),
      apiKey: (env.VIDU_API_KEY || '').trim(),
      authHeader: 'Authorization',
      authPrefix: 'Token ',
    }
  }

  cached = {
    port: Number.parseInt(env.PORT || '8787', 10) || 8787,
    dataDir,
    uploadsDir,
    dbFile: path.join(dataDir, 'digital-human-live.db'),
    accessToken: (env.ACCESS_TOKEN || '').trim(),
    publicBaseUrl: trimTrailingSlash(env.PUBLIC_BASE_URL || ''),
    upstream,
    chat: {
      baseUrl: trimTrailingSlash(env.OPENAI_BASE_URL || ''),
      apiKey: (env.OPENAI_API_KEY || '').trim(),
      model: (env.OPENAI_MODEL || '').trim(),
    },
  }
  return cached
}

/** 上游供应商的中文名（用于错误提示） */
export function upstreamLabel(cfg: UpstreamConfig) {
  return cfg.name === 'vidu' ? 'Vidu' : '上游服务'
}

export function getBootstrap(config = loadConfig()) {
  return {
    authRequired: Boolean(config.accessToken),
    provider: config.upstream.name,
    providerLabel: config.upstream.name === 'vidu' ? 'Vidu S1 Live API' : '自定义上游',
    providerConfigured: Boolean(config.upstream.apiKey && config.upstream.baseUrl),
    cloneEnabled: Boolean(config.publicBaseUrl),
    chatEnabled: Boolean(config.chat.baseUrl && config.chat.apiKey),
  }
}
