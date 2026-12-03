import type { NextFunction, Request, Response } from 'express'
import { loadConfig } from './config'
import { DEFAULT_USER } from './db'

/** 当前请求所属用户。单租户版恒为 'local'，鉴权只区分「是否持有效访问口令」。 */
export function requestUser(_req: Request): string {
  return DEFAULT_USER
}

export function tokenValid(req: Request): boolean {
  const expected = loadConfig().accessToken
  if (!expected) return true
  const auth = req.headers.authorization || ''
  if (!auth.startsWith('Bearer ')) return false
  const provided = auth.slice(7).trim()
  if (provided.length !== expected.length) return false
  // 常量时间比较，避免时序侧信道
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i)
  return diff === 0
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (tokenValid(req)) {
    next()
    return
  }
  res.status(401).json({ success: false, message: '未登录或访问口令无效' })
}
