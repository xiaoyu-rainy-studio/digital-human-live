import type { DesktopAction } from '../../../shared/desktop'
import type {
  LiveContact, LiveContactMessage, LiveCreateContactInput, LiveCreateSessionInput,
  LiveSession, LiveVoiceCatalog,
} from '../types'
import { api, type ApiOptions, type BootstrapInfo } from './client'

function call<T>(action: DesktopAction, args: unknown[], url: string, options?: ApiOptions) {
  const desktop = window.digitalHumanDesktop
  return desktop ? desktop.invoke<T>(action, args) : api<T>(url, options)
}

const sessionPath = (id: string) => `/api/live/sessions/${encodeURIComponent(id)}`
const contactPath = (id: string) => `/api/live/contacts/${encodeURIComponent(id)}`

export const liveApi = {
  bootstrap: () => call<BootstrapInfo>('bootstrap', [], '/api/bootstrap'),
  createSession: (body: LiveCreateSessionInput) => call<LiveSession>('createSession', [body], '/api/live/sessions', { body }),
  getSession: (id: string, sync: boolean) => call<LiveSession>('getSession', [id, sync], `${sessionPath(id)}${sync ? '?sync=true' : ''}`),
  listSessions: (limit: number) => call<LiveSession[]>('listSessions', [limit], `/api/live/sessions?limit=${limit}`),
  heartbeat: (id: string, networkType: string) => call('heartbeat', [id, networkType], `${sessionPath(id)}/heartbeat`, { body: { networkType } }),
  hangup: (id: string, reason: string) => call<LiveSession>('hangup', [id, reason], `${sessionPath(id)}/hangup`, { body: { reason } }),
  listVoices: () => call<LiveVoiceCatalog>('listVoices', [], '/api/live/voices'),
  uploadAudio: (rawBody: ArrayBuffer, contentType: string) => call<{ url: string }>('uploadAudio', [rawBody, contentType], '/api/upload/audio', { rawBody, contentType }),
  cloneVoice: (body: { audioUrl: string; voice: string; text?: string }) => call<Record<string, unknown>>('cloneVoice', [body], '/api/live/voices/clone', { body }),
  listContacts: () => call<LiveContact[]>('listContacts', [], '/api/live/contacts'),
  createContact: (body: LiveCreateContactInput) => call<LiveContact>('createContact', [body], '/api/live/contacts', { body }),
  updateContact: (id: string, body: LiveCreateContactInput) => call<LiveContact>('updateContact', [id, body], contactPath(id), { method: 'PUT', body }),
  deleteContact: (id: string) => call('deleteContact', [id], contactPath(id), { method: 'DELETE' }),
  listMessages: (id: string, limit: number) => call<LiveContactMessage[]>('listMessages', [id, limit], `${contactPath(id)}/messages?limit=${limit}`),
  sendMessage: (id: string, content: string) => call<{ userMessage: LiveContactMessage; assistantMessage: LiveContactMessage }>(
    'sendMessage', [id, content], `${contactPath(id)}/messages`, { body: { content } },
  ),
  appendCallHistory: (id: string, body: Record<string, unknown>) => call('appendCallHistory', [id, body], `${contactPath(id)}/call-history`, { body }),
}
