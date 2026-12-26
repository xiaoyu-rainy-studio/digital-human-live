import { randomUUID } from 'node:crypto'
import { readDialogue, type TranscriptReceipt } from '../../shared/transcript'
import type { ContactService } from './contact-service'
import type { SessionRecord } from './live-service'

function eventId(value: unknown) {
  return typeof value === 'string' && value.length <= 128 && value.trim() ? value : undefined
}

/** 每条信令连接一个记录器。只使用服务端已验证的会话绑定，客户端不能在帧里指定联系人。 */
export function createCallTranscript(contacts: ContactService, session: SessionRecord) {
  if (!session.contactId) return
  const { sessionId, userId, callMode } = session
  const contactId = session.contactId
  const sent = new Set<string>()
  let dirty = false

  function record(id: string, role: 'user' | 'avatar', content: string): TranscriptReceipt {
    const at = Date.now()
    dirty = true
    try {
      contacts.recordCallMessage(userId, contactId, sessionId, { id, role, content, at })
      return { id, at, saved: true }
    } catch {
      // 保存失败不能切断音视频。界面收到未确认回执后，按同一 ID 暂存、补交。
      console.warn(`[live] 联系人转写暂未写入，sessionId=${sessionId}`)
      return { id, at, saved: false }
    }
  }

  return {
    // 只在已经向上游发送后确认文字插话，不能仅凭浏览器 send() 返回推断送达。
    outgoing(frame: any) {
      if (frame?.type !== 99) return
      const text = frame.payload?.text_msg
      if (typeof text?.content !== 'string' || !text.content.trim()) return
      const msgId = eventId(text.msg_id) ?? randomUUID()
      sent.add(msgId)
      const content = text.content.trim()
      const receipt = record(`${sessionId}:u:${msgId}`, 'user', content)
      return JSON.stringify({ type: 'dhl.text', payload: { role: 'user', text: content, msg_id: msgId }, receipt })
    },

    incoming(frame: any, raw: string) {
      const dialogue = readDialogue(frame)
      if (!dialogue) return raw
      const { role, content } = dialogue
      const msgId = eventId(frame.payload.msg_id)
      // 部分网关会回显用户插话。重复说出的相同句子不能按内容合并。
      const echoed = role === 'user' && msgId && sent.has(msgId)
      const event = eventId(frame.payload.event_id) ?? eventId(frame.event_id) ?? randomUUID()
      const id = echoed ? `${sessionId}:u:${msgId}` : `${sessionId}:${role === 'user' ? 'r' : 'a'}:${event}`
      return JSON.stringify({ ...frame, receipt: record(id, role, content) })
    },

    finish() {
      if (!dirty) return
      try {
        contacts.finishCallHistory(userId, contactId, sessionId, callMode)
        dirty = false
      } catch {
        // 正文已逐条提交。即使摘要失败，下一次关闭回调也可以再尝试。
        console.warn(`[live] 联系人转写摘要暂未写入，sessionId=${sessionId}`)
      }
    },
  }
}
