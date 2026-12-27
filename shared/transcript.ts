/** 网页和桥接服务只识别对话帧，避免把连接状态、错误通知写入联系人。 */
export function readDialogue(frame: any) {
  const payload = frame?.payload
  if (!payload || frame.type === 6 || payload.conn_init_ack || payload.role === 'system') return
  const content = [payload.text, payload.transcript, payload.content]
    .find((value): value is string => typeof value === 'string' && !!value.trim())
  if (!content) return
  const role = payload.role === 'user' ? 'user' as const : 'avatar' as const
  return { role, content: content.trim() }
}

export function validTranscriptId(sessionId: string, role: string, id: unknown): id is string {
  const prefix = `${sessionId}:`
  if (typeof id !== 'string' || !id.startsWith(prefix)) return false
  const event = id.slice(prefix.length)
  const msgId = event.slice(2)
  return (role === 'avatar' ? event.startsWith('a:') : role === 'user' && /^[ur]:/.test(event))
    && !!msgId.trim() && msgId.length <= 128
}

/** 只在服务与自带界面之间传递，不发送给数字人上游。 */
export interface TranscriptReceipt {
  id: string
  at: number
  saved: boolean
}
