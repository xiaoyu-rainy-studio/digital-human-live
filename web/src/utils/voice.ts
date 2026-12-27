import type { LiveVoiceOption } from '../types'

export function isVoiceUnavailable(voice?: LiveVoiceOption) {
  return voice?.state === 'processing' || voice?.state === 'failed' || voice?.state === 'unknown'
}
