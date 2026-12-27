/** 联系人可以暂时没有头像，拨号时由调用方单独校验必填。 */
export function imageIssue(uri: string): string {
  const value = uri.trim()
  if (!value) return ''
  if (/^data:/i.test(value)) {
    if (value.length > 3 * 1024 * 1024) return '图片数据过大，请通过「选择图片」重新载入并压缩'
    const data = value.slice(value.indexOf(',') + 1)
    const remainder = data.length % 4
    if (/^data:image\/[\w.+-]+;base64,/i.test(value) && /^[a-z0-9+/]+={0,2}$/i.test(data) &&
        remainder !== 1 && (!data.endsWith('=') || remainder === 0)) return ''
    return '图片数据不完整，请重新选择图片'
  }
  if (value.startsWith('/uploads/') && /^[\w-][\w.-]*\.(png|jpe?g|webp)$/i.test(value.slice(9))) return ''
  if (/^https?:\/\/[^/\s\\]/i.test(value) && !/[\s\\]/.test(value)) {
    try {
      const url = new URL(value)
      if (url.hostname && !url.username && !url.password) return ''
    } catch { /* 输入中的地址可能尚未完整。 */ }
  }
  return '请选择图片，或填写完整的 HTTP / HTTPS 图片地址'
}

export const MAX_PERSONA_CHARS = 50_000

/** 界面字数与实际发送内容一致，包含资料标题、来源及分隔符。 */
export function buildCallPrompt(persona: string, title?: string | null, uri?: string | null, content?: string | null) {
  const parts: string[] = []
  if (title?.trim()) parts.push('【知识库】' + title.trim())
  if (uri?.trim()) parts.push('来源：' + uri.trim())
  if (content?.trim()) parts.push(content.trim())
  const knowledge = parts.join('\n')
  const prompt = persona.trim() + (knowledge ? '\n\n【知识库内容】\n' + knowledge : '')
  const over = prompt.length - MAX_PERSONA_CHARS
  return { prompt, knowledge, issue: over > 0 ? '人设与知识库合计超出 ' + over + ' 个字符，请精简后再拨号' : '' }
}
