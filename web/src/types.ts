import type { DesktopBridge } from '../../shared/desktop'

export type LiveCallMode = 'audio' | 'video'

declare global {
  interface Window {
    digitalHumanDesktop?: DesktopBridge
  }
}

export interface LiveVoiceOption {
  id: string
  name: string
  language?: string
  description?: string
  source?: string
  state?: string
  demoAudio?: string
  cloneError?: string
  retryUnconfirmed?: boolean
}

export interface LiveRtcInfo {
  app_id?: string
  appId?: string
  channel_id?: string
  channelId?: string
  user_id?: string
  userId?: string
  gslb?: string[] | string
  nonce?: string
  token?: string
  timestamp?: number | string
  token_expire_at?: number | string
  tokenExpireAt?: number | string
}

export interface LiveCreateSessionInput {
  callMode: LiveCallMode
  persona: string
  imageUri: string
  voice?: string
  greetingInstruction?: string
  knowledgeTitle?: string
  knowledgeUri?: string
  knowledgeText?: string
  enableTranscription?: boolean
  contactId?: string
  idleTimeoutSeconds?: number
}

export interface LiveSession {
  sessionId: string
  liveId: string
  callMode: LiveCallMode
  persona?: string
  avatarUri?: string
  voice?: string
  status: string
  rtc?: LiveRtcInfo
  rtcAppId?: string
  rtcChannelId?: string
  rtcUserId?: string
  rtcToken?: string
  rtcTokenExpireAt?: number | string
  billedSeconds?: number
  syncSucceeded?: boolean
  billingConfirmed?: boolean
  canRetryHangup?: boolean
  contactId?: string | null
  transcriptStorage?: 'bridge' | 'local'
  contactName?: string | null
  contactExists?: boolean
  hasTranscript?: boolean
  hangupReason?: string
  errorMessage?: string
  createdAt?: string
  startedAt?: string
  endedAt?: string
}

export interface LiveSignalTicket {
  ticket: string
  expiresAt: string
  wsPath: string
}

export interface LiveVoiceCatalog {
  voices: LiveVoiceOption[]
  defaultVoiceId?: string
  defaultVoiceName?: string
  source?: string
  customVoiceSyncSucceeded?: boolean
}

export interface LiveTranscriptItem {
  id: string
  role: 'system' | 'user' | 'avatar'
  text: string
  at: number
}

export interface LiveContact {
  id: string
  name: string
  autoPersona?: boolean
  relation: string
  userNickname: string
  persona: string
  memory: string
  speechStyle: string
  voice: string
  avatarUri: string
  knowledgeTitle: string
  knowledgeUri: string
  knowledgeText?: string
  createdAt?: string
  updatedAt?: string
  lastMessage: string
  pinned?: boolean
}

export interface LiveContactMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  model?: string
  createdAt?: string
}

export interface LiveCreateContactInput {
  name: string
  relation?: string
  userNickname?: string
  persona?: string
  memory?: string
  speechStyle?: string
  voice?: string
  avatarUri?: string
  knowledgeTitle?: string
  knowledgeUri?: string
  knowledgeText?: string
  lastMessage?: string
  pinned?: boolean
}
