import type { DesktopAction } from '../../../shared/desktop'
import type {
  LiveContact, LiveContactMessage, LiveCreateContactInput, LiveCreateSessionInput,
  LiveSession, LiveVoiceCatalog,
} from '../types'
import { api, type ApiOptions, type BootstrapInfo } from './client'

function call<T>(action: DesktopAction, args: unknown[], url: string, options?: ApiOptions) {
  const desktop = window.digitalHumanDesktop
  if (!desktop) return api<T>(url, options)
  return desktop.invoke<T>(action, args).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error || '')
    const message = detail.replace(/^Error invoking remote method '[^']+':\s*(?:\w+Error:\s*|Error:\s*)?/, '')
    throw new Error(message || '桌面服务暂时不可用，请重新打开应用。')
  })
}

const sessionPath = (id: string) => `/api/live/sessions/${encodeURIComponent(id)}`
const contactPath = (id: string) => `/api/live/contacts/${encodeURIComponent(id)}`
const beforeParam = (id?: string) => id ? `&before=${encodeURIComponent(id)}` : ''

export const liveApi = {
  bootstrap: () => call<BootstrapInfo>('bootstrap', [], '/api/bootstrap'),
  verifyToken: (candidateToken: string) => api('/api/live/sessions?limit=1&summary=1', { candidateToken }),
  // 上游创建和克隆比本地查询耗时更长，给服务端的状态复核与限流重试留出时间。
  createSession: (body: LiveCreateSessionInput) => call<LiveSession>('createSession', [body], '/api/live/sessions', {
    body, timeoutMs: body.callMode === 'video' ? 420_000 : 150_000,
  }),
  getSession: (id: string, sync: boolean) => call<LiveSession>('getSession', [id, sync],
    `${sessionPath(id)}${sync ? '?sync=true' : ''}`, { timeoutMs: 55_000 }),
  listSessions: (limit: number, before?: string) => call<LiveSession[]>(
    'listSessions', [limit, true, before], `/api/live/sessions?limit=${limit}&summary=1${beforeParam(before)}`,
  ),
  heartbeat: (id: string, networkType: string) => call<{ alive: boolean }>(
    'heartbeat', [id, networkType], `${sessionPath(id)}/heartbeat`, { body: { networkType }, timeoutMs: 10_000 },
  ),
  hangup: (id: string, reason: string, retry = false) => call<LiveSession>(
    'hangup', [id, reason, retry], `${sessionPath(id)}/hangup`, { body: { reason, retry }, timeoutMs: retry ? 120_000 : 70_000 },
  ),
  listVoices: () => call<LiveVoiceCatalog>('listVoices', [], '/api/live/voices', { timeoutMs: 55_000 }),
  uploadAudio: (rawBody: ArrayBuffer, contentType: string) => call<{ url: string }>('uploadAudio', [rawBody, contentType], '/api/upload/audio', { rawBody, contentType, timeoutMs: 90_000 }),
  cloneVoice: (body: { audioUrl: string; voice: string; text?: string; retryUnconfirmed?: boolean }) =>
    call<{ activationState?: string }>('cloneVoice', [body], '/api/live/voices/clone', { body, timeoutMs: 555_000 }),
  listContacts: () => call<LiveContact[]>('listContacts', [], '/api/live/contacts'),
  getContact: (id: string) => call<LiveContact>('getContact', [id], contactPath(id)),
  createContact: (body: LiveCreateContactInput) => call<LiveContact>('createContact', [body], '/api/live/contacts', { body }),
  updateContact: (id: string, body: Partial<LiveCreateContactInput>) => call<LiveContact>('updateContact', [id, body], contactPath(id), { method: 'PUT', body }),
  deleteContact: (id: string) => call('deleteContact', [id], contactPath(id), { method: 'DELETE' }),
  listMessages: (id: string, limit: number, before?: string, sessionId?: string) => call<LiveContactMessage[]>(
    'listMessages', [id, limit, sessionId ? { sessionId, before } : before],
    `${contactPath(id)}/messages?limit=${limit}${beforeParam(before)}${sessionId ? '&sessionId=' + encodeURIComponent(sessionId) : ''}`,
  ),
  sendMessage: (id: string, content: string) => call<{ userMessage: LiveContactMessage; assistantMessage: LiveContactMessage }>(
    'sendMessage', [id, content], `${contactPath(id)}/messages`, { body: { content }, timeoutMs: 70_000 },
  ),
  appendCallHistory: (id: string, body: Record<string, unknown>) => call('appendCallHistory', [id, body], `${contactPath(id)}/call-history`, { body }),
}
