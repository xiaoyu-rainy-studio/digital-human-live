export type DesktopAction =
  | 'bootstrap' | 'createSession' | 'getSession' | 'listSessions' | 'heartbeat' | 'hangup'
  | 'listVoices' | 'uploadAudio' | 'cloneVoice'
  | 'listContacts' | 'getContact' | 'createContact' | 'updateContact' | 'deleteContact'
  | 'listMessages' | 'sendMessage' | 'appendCallHistory'

export type DesktopSignalEvent =
  | { id: string; type: 'message'; payload: string }
  | { id: string; type: 'close'; code: number; reason: string }

export interface DesktopBridge {
  invoke<T>(action: DesktopAction, args: unknown[]): Promise<T>
  openViduSettings(): Promise<void>
  openSignal(id: string, sessionId: string): Promise<void>
  sendSignal(id: string, payload: string): void
  closeSignal(id: string): void
  onSignal(listener: (event: DesktopSignalEvent) => void): () => void
  onProviderChanged(listener: () => void): () => void
}
