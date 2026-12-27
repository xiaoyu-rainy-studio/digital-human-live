/**
 * 端到端冒烟测试：内置一个「假 Vidu 上游」（REST + 信令 WS + OpenAI 兼容聊天），
 * 启动本服务后跑通全链路（除 RTC 媒体面外）：
 *   健康检查 → 创建会话 → 音色目录 → 音色克隆 → 信令 ticket → WS 桥（conn_init/text/hangup）
 *   → HTTP 挂断 → 上游状态同步 → 心跳 → 联系人 → 文字聊天 → 通话转写落库去重
 *
 * 运行：npm run smoke（仓库根目录）
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const MOCK_PORT = 9401
const SERVER_PORT = 9402
const MOCK_KEY = 'mock-vidu-key'
let MOCK_LIVE_ID = ''
let lastAvatar
let mockLiveStatus = 'ended'
let mockBilledSeconds = 42
let beforeCreateReply
let delayedVoiceState
const DELAYED_VOICE = 'mock_clone_delayed'
const UNCERTAIN_VOICE = 'mock_clone_uncertain'
let uncertainSubmissions = 0
let uncertainReady = false

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function assert(name, condition, detail = '') {
  record(name, Boolean(condition), detail)
  if (!condition) process.exitCode = 1
}

// ---------------- 假上游 ----------------

async function startMock() {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const url = req.url.split('?')[0]

      // OpenAI 兼容聊天（Bearer mock-chat-key）
      if (url.startsWith('/openai/')) {
        if ((req.headers.authorization || '') !== 'Bearer mock-chat-key') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'bad chat key' }))
          return
        }
        const payload = JSON.parse(body || '{}')
        const lastUser = [...(payload.messages || [])].reverse().find(m => m.role === 'user')
        if (lastUser?.content === '模拟聊天失败') {
          res.writeHead(503).end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          model: payload.model || 'mock-chat',
          choices: [{ message: { role: 'assistant', content: `收到：「${lastUser?.content ?? ''}」` } }],
        }))
        return
      }

      // Vidu Live API（Authorization: Token <key>）
      if ((req.headers.authorization || '') !== `Token ${MOCK_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'bad key' }))
        return
      }
      if (req.method === 'POST' && url === '/live/v1/lives') {
        lastAvatar = JSON.parse(body).avatar
        await beforeCreateReply?.()
        MOCK_LIVE_ID = 'mock-live-' + crypto.randomUUID().slice(0, 8)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          live: { id: MOCK_LIVE_ID, status: 'created' },
          rtc: { app_id: 'mock-app', channel_id: 'mock-channel', user_id: 'mock-user', token: 'mock-rtc-token', token_expire_at: Math.floor(Date.now() / 1000) + 3600 },
        }))
        return
      }
      if (req.method === 'GET' && url.startsWith('/live/v1/lives/')) {
        const liveId = url.split('/').pop()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          live: {
            id: liveId,
            status: mockLiveStatus,
            billed_seconds: mockBilledSeconds,
            credits_cost: '4.20',
            hangup_reason: 'user_end',
            start_time: String(Math.floor(Date.now() / 1000) - 60),
            end_time: String(Math.floor(Date.now() / 1000)),
          },
        }))
        return
      }
      if (req.method === 'GET' && url === '/live/v1/voices') {
        const voices = [
          { voice: 'MockVoice', language: 'zh' },
          { voice: 'Tina', demo_audio: 'https://example.com/tina.wav' },
        ]
        if (delayedVoiceState === 'active') voices.push({ voice: DELAYED_VOICE, state: delayedVoiceState })
        if (uncertainReady) voices.push({ voice: UNCERTAIN_VOICE, state: 'active' })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ voices }))
        return
      }
      if (req.method === 'POST' && url === '/live/v1/voices/clone') {
        const payload = JSON.parse(body || '{}')
        if (payload.voice === UNCERTAIN_VOICE) {
          uncertainSubmissions++
          res.writeHead(502).end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (payload.voice === DELAYED_VOICE) {
          delayedVoiceState = 'processing'
          res.end(JSON.stringify({ voice: payload.voice, state: delayedVoiceState }))
          return
        }
        res.end(JSON.stringify({ voice: payload.voice, demo_audio: 'https://example.com/demo.wav' }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
    })
  })

  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws, request) => {
    if ((request.headers.authorization || '') !== `Token ${MOCK_KEY}`) {
      ws.close(1008, 'unauthorized')
      return
    }
    ws.on('message', data => {
      let message
      try {
        message = JSON.parse(data.toString())
      } catch {
        return
      }
      if (message.type === 1) {
        ws.send(JSON.stringify({ type: 2, payload: { conn_init_ack: { success: true } } }))
      } else if (message.type === 99) {
        ws.send(JSON.stringify({ type: 98, payload: { text: `数字人收到：${message.payload?.text_msg?.content ?? ''}`, role: 'avatar' } }))
      } else if (message.type === 5) {
        ws.send(JSON.stringify({ type: 6, payload: { hangup: { hangup_reason: message.payload?.hangup?.hangup_reason || 'unknown' } } }))
        setTimeout(() => ws.close(1000, 'hangup'), 120)
      }
    })
  })

  await new Promise(resolve => server.listen(MOCK_PORT, '127.0.0.1', resolve))
  return server
}

// ---------------- 测试工具 ----------------
function startServer(dataDir) {
  // 直接管理持有 SQLite 文件的进程，Windows 上退出后再清理本次临时目录。
  const child = spawn(process.execPath, [
    '--import', 'tsx',
    path.join(__dirname, '../src/index.ts'),
  ], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      LIVE_PROVIDER: 'vidu',
      ACCESS_TOKEN: '',
      PORT: String(SERVER_PORT),
      VIDU_API_KEY: MOCK_KEY,
      VIDU_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
      VIDU_WS_BASE_URL: `ws://127.0.0.1:${MOCK_PORT}`,
      OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/openai/v1`,
      OPENAI_API_KEY: 'mock-chat-key',
      OPENAI_MODEL: 'mock-chat',
      DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', data => process.stdout.write(`  [server] ${data}`))
  child.stderr.on('data', data => process.stdout.write(`  [server!] ${data}`))
  return child
}

async function waitForHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/health`)
      if (res.ok) return true
    } catch {
      // 未启动完成
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return false
}

async function api(path, options = {}) {
  const res = await fetch(`http://127.0.0.1:${SERVER_PORT}${path}`, {
    method: options.method || (options.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const envelope = await res.json().catch(() => null)
  return { status: res.status, envelope }
}

function waitWsMessage(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage)
      reject(new Error('等待信令消息超时'))
    }, timeoutMs)
    const onMessage = data => {
      try {
        const message = JSON.parse(data.toString())
        if (predicate(message)) {
          clearTimeout(timer)
          ws.off('message', onMessage)
          resolve(message)
        }
      } catch {
        // 忽略非 JSON 帧
      }
    }
    ws.on('message', onMessage)
  })
}

// ---------------- 主流程 ----------------
async function main() {
  const mock = await startMock()
  const smokeDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digital-human-smoke-'))
  const server = startServer(smokeDataDir)
  let client = null
  try {
    assert('健康检查', await waitForHealth())

    const boot = await api('/api/bootstrap')
    assert('bootstrap 配置', boot.envelope?.data?.provider === 'vidu' && boot.envelope?.data?.chatEnabled === true, JSON.stringify(boot.envelope?.data))

    // data URL 形式的头像（1x1 png）
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

    // 两段正文合计恰好 50000 字，拼接知识库分隔符后才超限。
    const tooLong = await api('/api/live/sessions', {
      body: { persona: '甲'.repeat(49_999), knowledgeText: '乙', imageUri: tinyPng },
    })
    assert('人设与知识库合并超限时不请求上游', tooLong.status === 400 && !MOCK_LIVE_ID)
    for (const imageUri of ['data:image/png;base64,', 'data:image/png;base64,A', '/UPLOADS/x.png']) {
      const badImage = await api('/api/live/sessions', { body: { persona: '测试', imageUri } })
      assert(`图片数据无效时不请求上游 ${imageUri}`, badImage.status === 400 && !MOCK_LIVE_ID)
    }

    const created = await api('/api/live/sessions', {
      body: {
        callMode: 'audio',
        persona: '你是测试数字人',
        imageUri: tinyPng,
        voice: 'Tina',
        knowledgeText: '知识库内容A',
        knowledgeTitle: '测试知识库',
        enableTranscription: true,
      },
    })
    const session = created.envelope?.data
    assert('创建会话', created.status === 200 && session?.liveId?.startsWith('mock-live-') && session?.rtcToken === 'mock-rtc-token', `liveId=${session?.liveId}`)
    assert('知识库并入人设', typeof session?.persona === 'string' && session.persona.includes('【知识库内容】'))
    assert('不把知识库用作开场白', lastAvatar && !('greeting_instruction' in lastAvatar))

    const dup = await api('/api/live/sessions', { body: { callMode: 'audio', persona: 'x', imageUri: tinyPng } })
    assert('单活跃会话拦截', dup.status === 400, dup.envelope?.message || '')

    const voices = await api('/api/live/voices')
    const voiceIds = (voices.envelope?.data?.voices || []).map(v => v.id)
    assert('音色目录合并（官方+上游）', voiceIds.includes('Tina') && voiceIds.includes('MockVoice'), voiceIds.join(','))
    const tina = voices.envelope?.data?.voices?.filter(v => v.id === 'Tina')
    assert('同名官方音色仅展示一次并保留上游样音', tina?.length === 1 &&
      tina[0].source === 'official' && tina[0].demoAudio === 'https://example.com/tina.wav')

    const clone = await api('/api/live/voices/clone', { body: { audioUrl: 'https://example.com/ref.wav', voice: 'mock_clone_1', text: '大家好' } })
    assert('音色克隆', clone.status === 200 && clone.envelope?.data?.voiceId === 'mock_clone_1', clone.envelope?.message || '')

    const cloned = await api('/api/live/voices')
    const clonedVoice = (cloned.envelope?.data?.voices || []).find(v => v.id === 'mock_clone_1')
    assert('克隆音色落库可用', clonedVoice?.state === 'active', JSON.stringify(clonedVoice))

    for (const voice of ['tina', 'mock_clone_1']) {
      const collision = await api('/api/live/voices/clone', { body: { audioUrl: 'https://example.com/ref.wav', voice } })
      assert(`拒绝覆盖已有音色 ${voice}`, collision.status === 400)
    }

    // 单活跃会话窗口基于 client_last_seen_at，心跳后 dup 才会被拦；上面 dup 已验证存在活跃会话被拦
    const ticket = await api(`/api/live/sessions/${session.sessionId}/signal-ticket`, { method: 'POST' })
    const wsPath = ticket.envelope?.data?.wsPath
    assert('换取信令 ticket', ticket.status === 200 && Boolean(wsPath))

    client = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}${wsPath}`)
    await new Promise((resolve, reject) => {
      client.once('open', resolve)
      client.once('error', reject)
      client.once('close', (code) => reject(new Error(`连接被关闭 code=${code}`)))
    })
    assert('信令桥连接', client.readyState === WebSocket.OPEN)

    client.send(JSON.stringify({ type: 1, live_id: session.liveId, seq_id: 1, payload: { conn_init: { version: 1 } } }))
    const ack = await waitWsMessage(client, m => m?.payload?.conn_init_ack)
    assert('conn_init 经桥往返', ack?.payload?.conn_init_ack?.success === true)

    client.send(JSON.stringify({ type: 99, live_id: session.liveId, seq_id: 2, payload: { text_msg: { msg_id: 'm1', content: '你好数字人', timestamp: Date.now() } } }))
    const echo = await waitWsMessage(client, m => m?.payload?.text)
    assert('文本下发+转写回传', String(echo?.payload?.text).includes('你好数字人'), echo?.payload?.text)

    // 二次使用同一 ticket 必须被拒（服务端在连接后立即以 1003 关闭）
    const reuse = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}${wsPath}`)
    const reuseCode = await new Promise(resolve => {
      reuse.once('open', () => { /* 握手先完成属预期，等紧随其后的 close */ })
      reuse.once('close', code => resolve(code))
      reuse.once('error', () => resolve('error'))
    })
    assert('ticket 一次性消费', reuseCode === 1003, `close code=${reuseCode}`)

    const hb = await api(`/api/live/sessions/${session.sessionId}/heartbeat`, { method: 'POST', body: { networkType: 'wifi' } })
    assert('心跳', hb.envelope?.data?.alive === true)

    // 先挂 type6 监听再发挂断：type6 可能在 HTTP 响应返回之前就经桥到达
    const type6Promise = waitWsMessage(client, m => m?.type === 6, 5000).catch(() => null)
    const hangup = await api(`/api/live/sessions/${session.sessionId}/hangup`, { method: 'POST', body: { reason: 'user_end' } })
    assert('HTTP 挂断+上游同步', hangup.status === 200 && hangup.envelope?.data?.status === 'ended', `status=${hangup.envelope?.data?.status}`)
    assert('计费秒数同步（billed_seconds=42）', hangup.envelope?.data?.billedSeconds === 42, String(hangup.envelope?.data?.billedSeconds))

    const type6 = await type6Promise
    assert('服务端挂断 type6 回传客户端', Boolean(type6), type6 ? JSON.stringify(type6.payload) : '未收到')
    client.close()

    const listed = await api('/api/live/sessions?limit=10')
    assert('历史会话列表', (listed.envelope?.data || []).some(item => item.sessionId === session.sessionId && item.status === 'ended'))
    const summary = (await api('/api/live/sessions?limit=1&summary=1')).envelope?.data?.[0]
    assert('历史摘要不含形象、入会凭据或上游原始响应', summary?.billingConfirmed && summary.billedSeconds === 42 &&
      ['avatarUri', 'rtc', 'rtcToken', 'live', 'knowledgeText'].every(key => !(key in summary)))
    const afterEnd = await api(`/api/live/sessions/${session.sessionId}/heartbeat`, { body: {} })
    assert('结束后的心跳不会恢复通话', afterEnd.envelope?.data?.alive === false)

    // 联系人 + 文字聊天
    const contact = await api('/api/live/contacts', { body: { name: '小测', relation: '助手', userNickname: '老板', memory: '喜欢简洁回复' } })
    const contactId = contact.envelope?.data?.id
    assert('创建联系人', contact.status === 200 && Boolean(contactId), contact.envelope?.message || '')
    const contactUrl = `/api/live/contacts/${contactId}`
    const updated = (await api(contactUrl, {
      method: 'PUT', body: { memory: '喜欢详细解释', persona: contact.envelope?.data?.persona },
    })).envelope?.data
    assert('自动人设随档案更新并移除旧记忆', updated?.autoPersona &&
      updated.persona.includes('喜欢详细解释') && !updated.persona.includes('喜欢简洁回复'))
    const customPersona = '你是负责解答问题的图书管理员。'
    await api(contactUrl, { method: 'PUT', body: { persona: customPersona } })
    const edited = (await api(contactUrl, { method: 'PUT', body: { relation: '同事' } })).envelope?.data
    assert('修改档案时保留手写人设', edited?.relation === '同事' && edited.autoPersona === false && edited.persona === customPersona)

    const delayed = await api('/api/live/voices/clone', { body: { voice: DELAYED_VOICE, audioUrl: 'https://example.com/ref.wav' } })
    const queued = (await api('/api/live/voices')).envelope?.data?.voices?.find(v => v.id === DELAYED_VOICE)
    assert('已受理但尚未进入目录的音色仍在处理中', queued?.state === 'processing' && !queued.retryUnconfirmed)
    const dial = { persona: '第二通', imageUri: tinyPng, contactId, voice: DELAYED_VOICE }
    const blocked = await api('/api/live/sessions', { body: dial })
    assert('克隆处理中不能拨号且未向上游创建通话', delayed.envelope?.data?.activationState === 'processing' &&
      blocked.status === 400 && MOCK_LIVE_ID === session.liveId)
    delayedVoiceState = 'active'
    const refreshed = await api('/api/live/voices')
    assert('刷新音色目录可同步克隆完成状态', refreshed.envelope?.data?.voices?.some(v => v.id === DELAYED_VOICE && v.state === 'active'))

    // 假上游收到拨号请求后先模拟另一窗口删除联系人，再返回会话 ID，避免依赖固定延时。
    let deleteDuringDial
    beforeCreateReply = async () => { deleteDuringDial = await api(contactUrl, { method: 'DELETE' }).catch(() => null) }
    const next = await api('/api/live/sessions', { body: dial })
    beforeCreateReply = undefined
    assert('拨号尚未返回时不能删除关联联系人', deleteDuringDial?.status === 400)
    assert('激活后能使用同一音色拨号', next.status === 200 && lastAvatar?.voice === DELAYED_VOICE)
    const nextId = next.envelope?.data?.sessionId
    const newest = (await api('/api/live/sessions?limit=1&summary=1')).envelope?.data?.[0]
    const earlier = (await api(`/api/live/sessions?limit=1&summary=1&before=${nextId}`)).envelope?.data?.[0]
    assert('通话摘要带联系人且可无重复向前翻页', nextId && newest?.sessionId === nextId &&
      newest.contactName === '小测' && earlier?.sessionId === session.sessionId)
    mockBilledSeconds = undefined
    const unbilled = await api(`/api/live/sessions/${nextId}?sync=true`)
    assert('上游未提供时长时保持待确认', unbilled.envelope?.data?.billingConfirmed === false)
    mockBilledSeconds = 0
    const free = await api(`/api/live/sessions/${nextId}?sync=true`)
    assert('上游明确返回零秒时正常显示', free.envelope?.data?.billingConfirmed === true && free.envelope.data.billedSeconds === 0)

    const chat = await api(`/api/live/contacts/${contactId}/messages`, { body: { content: '在吗' } })
    assert('文字聊天（OpenAI 兼容）', chat.status === 200 && String(chat.envelope?.data?.content || '').includes('在吗'), chat.envelope?.data?.content || chat.envelope?.message)
    const rejected = await api(`/api/live/contacts/${contactId}/messages`, { body: { content: '模拟聊天失败' } })
    const conversation = await api(`/api/live/contacts/${contactId}/messages`)
    assert('上游失败不写入孤立提问', rejected.status >= 400 &&
      conversation.envelope?.data?.every(item => item.content !== '模拟聊天失败'))

    const historyBody = {
      sessionId: session.sessionId,
      callMode: 'audio',
      messages: [
        { id: 'tr1', role: 'user', content: '你好' },
        { id: 'tr2', role: 'avatar', content: '你好呀' },
      ],
    }
    const append1 = await api(`/api/live/contacts/${contactId}/call-history`, { body: historyBody })
    const append2 = await api(`/api/live/contacts/${contactId}/call-history`, { body: historyBody })
    assert('通话转写落库', append1.envelope?.data?.saved === 2, JSON.stringify(append1.envelope?.data))
    assert('转写幂等去重', append2.envelope?.data?.saved === 0, JSON.stringify(append2.envelope?.data))
    const messages = Array.from({ length: 105 }, (_, i) => ({ id: `long-${i}`, role: 'user', content: `第${i}条` }))
    const longCall = await api(`/api/live/contacts/${contactId}/call-history`, { body: { ...historyBody, messages } })
    const tail = (await api(`/api/live/contacts/${contactId}/messages?limit=3`)).envelope?.data
    assert('长通话保存完整并按原始顺序读取', longCall.envelope?.data?.saved === messages.length &&
      tail?.[0]?.content === '第103条' && tail?.[1]?.content === '第104条' && tail?.[2]?.role === 'system')
    const previous = (await api(`/api/live/contacts/${contactId}/messages?limit=2&before=${tail?.[0]?.id}`)).envelope?.data
    assert('转写翻页不重叠或跳过边界记录', previous?.[0]?.content === '第101条' && previous?.[1]?.content === '第102条')
    const another = await api('/api/live/contacts', { body: { name: '另一位联系人' } })
    const mismatch = await api(`/api/live/contacts/${another.envelope.data.id}/messages?before=${tail[0].id}`)
    assert('拒绝跨联系人使用分页位置', mismatch.status === 400)

    const legacy = await api(`${contactUrl}/call-history`, {
      body: { sessionId: nextId, messages: [{ id: 'tr_legacy', role: 'user', content: '旧版整段上传' }] },
    })
    await api(`/api/live/sessions/${nextId}?sync=true`)
    const legacyTail = (await api(`${contactUrl}/messages?limit=2`)).envelope.data
    assert('同步旧版关联通话不会另建桥接摘要', legacy.envelope.data.saved === 1 &&
      legacyTail[0]?.content === '旧版整段上传' && legacyTail[1]?.role === 'system')

    // 模拟网页只收到转写便关页，全程不由页面提交完整转写或调用挂断接口。
    const bound = (await api('/api/live/sessions', {
      body: { persona: '关页保留转写', imageUri: tinyPng, contactId, enableTranscription: true },
    })).envelope.data
    const transcriptPath = `${contactUrl}/messages?sessionId=${bound.sessionId}`
    const signal = await api(`/api/live/sessions/${bound.sessionId}/signal-ticket`, { method: 'POST' })
    client = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}${signal.envelope.data.wsPath}&transcript=bridge`)
    await once(client, 'open')
    const ready = waitWsMessage(client, data => data.payload?.conn_init_ack?.success)
    client.send(JSON.stringify({ type: 1, live_id: bound.liveId, seq_id: 1, payload: { conn_init: { version: 1 } } }))
    await ready
    const outgoing = waitWsMessage(client, data => data.type === 'dhl.text')
    const incoming = waitWsMessage(client, data => data.type === 98)
    const content = '保留完整转写'.repeat(1600)
    client.send(JSON.stringify({ type: 99, live_id: bound.liveId, seq_id: 2, payload: { text_msg: { msg_id: 'm1', content } } }))
    const [sent, received] = await Promise.all([outgoing, incoming])
    assert('桥接服务确认双方转写已提交', bound.transcriptStorage === 'bridge' && sent.receipt?.saved && received.receipt?.saved)
    const during = (await api(transcriptPath)).envelope.data
    assert('挂断前已能单独读取完整通话转写', during.length === 2 &&
      during[0].content === content && during[1].content === received.payload.text)
    const protectedContact = await api(contactUrl, { method: 'DELETE' })
    assert('其他窗口不能在通话中删除联系人', protectedContact.status === 400)
    // 让数据库中的状态不再触发心跳保护，单独验证活跃的信令连接。
    mockLiveStatus = 'unconfirmed'
    const uncertain = await api(`/api/live/sessions/${bound.sessionId}?sync=true`)
    mockLiveStatus = 'ended'
    const stillConnected = await api(contactUrl, { method: 'DELETE' })
    assert('数据库状态待核实但信令仍活跃时禁止删除', uncertain.envelope.data.status === 'unconfirmed' &&
      stillConnected.status === 400)
    const closed = once(client, 'close')
    client.close()
    await closed
    const after = (await api(transcriptPath)).envelope.data
    assert('关页后保留原记录', after.length === 2 && after.every((row, i) => row.id === during[i].id))
    const replay = {
      sessionId: bound.sessionId, recovery: true,
      messages: [sent, received].map(({ payload, receipt }) => ({
        id: receipt.id, role: payload.role, content: payload.text, at: receipt.at,
      })),
    }
    const duplicate = await api(`${contactUrl}/call-history`, { body: replay })
    const late = { id: `${bound.sessionId}:a:late`, at: Date.now(), role: 'avatar', content: '迟到的最后一句' }
    const extra = await api(`${contactUrl}/call-history`, { body: { ...replay, messages: [...replay.messages, late] } })
    const general = (await api(`${contactUrl}/messages`)).envelope.data
    const summaries = general.filter(item => item.id === `call-summary:${bound.sessionId}`)
    assert('重复补存不重复写入，迟到消息只更新同一摘要', duplicate.envelope.data.saved === 0 &&
      extra.envelope.data.saved === 1 && summaries.length === 1 && summaries[0].content.includes('3 条'))
    const wrongContact = `/api/live/contacts/${another.envelope.data.id}`
    const badRead = await api(`${wrongContact}/messages?sessionId=${bound.sessionId}`)
    const badWrite = await api(`${wrongContact}/call-history`, { body: replay })
    assert('拒绝跨联系人读取和补存通话转写', badRead.status === 400 && badWrite.status === 400)
    const removed = await api(contactUrl, { method: 'DELETE' })
    assert('信令正常收尾后可以删除联系人', removed.envelope?.data?.deleted === true)

    // 构造服务异常退出后仅有正文、没有内存中信令桥或关闭回调的持久化状态。
    const interruptedCall = (await api('/api/live/sessions', {
      body: { persona: '恢复摘要', imageUri: tinyPng, contactId: another.envelope.data.id, callMode: 'video' },
    })).envelope.data
    const interruptedId = interruptedCall.sessionId
    const syncPath = `/api/live/sessions/${interruptedId}?sync=true`
    mockLiveStatus = 'unconfirmed'
    await api(syncPath)
    const partial = await api(`${wrongContact}/call-history`, {
      body: { sessionId: interruptedId, recovery: true, messages: [
        { id: `${interruptedId}:r:first`, role: 'user', content: '已落库的正文', at: Date.now() },
      ] },
    })
    const pendingRows = (await api(`${wrongContact}/messages`)).envelope.data
    assert('待核实的通话仅保存正文，不提前生成结束摘要', partial.envelope.data.saved === 1 &&
      !pendingRows.some(item => item.role === 'system'))
    const laterChat = await api(`${wrongContact}/messages`, { body: { content: '较新的文字聊天' } })
    mockLiveStatus = 'ended'
    await api(syncPath)
    await api(syncPath)
    const recovered = (await api(`${wrongContact}/messages`)).envelope.data.filter(item => item.role === 'system')
    const preview = (await api(wrongContact)).envelope.data.lastMessage
    assert('同步到终态后只恢复一次摘要，并保留较新的聊天预览', recovered.length === 1 &&
      recovered[0].id === `call-summary:${interruptedId}` && recovered[0].content === '视频通话已结束，已保存 1 条对话记录' &&
      preview === laterChat.envelope.data.content)

    const badClone = await api('/api/live/voices/clone', { body: { audioUrl: 'data:image/png;base64,xxx', voice: 'bad' } })
    assert('克隆参数校验（data: 拒绝）', badClone.status === 400, badClone.envelope?.message || '')
    const uncertainInput = { voice: UNCERTAIN_VOICE, audioUrl: 'https://example.com/ref.wav' }
    const interrupted = await api('/api/live/voices/clone', { body: uncertainInput })
    const uncertainEntry = async () => (await api('/api/live/voices')).envelope?.data?.voices?.find(v => v.id === UNCERTAIN_VOICE)
    const pendingVoice = await uncertainEntry()
    const repeated = await api('/api/live/voices/clone', { body: uncertainInput })
    assert('克隆遇网关故障不自动重发，也不接受未经确认的重提', interrupted.status === 502 &&
      pendingVoice?.state === 'unknown' && repeated.status === 400 && uncertainSubmissions === 1)
    uncertainReady = true
    const restored = await uncertainEntry()
    assert('刷新后恢复上游实际已完成的音色', restored?.state === 'active' && !restored.cloneError && !restored.retryUnconfirmed)
  } finally {
    try {
      client?.close()
    } catch {
      // ignore
    }
    mock.close()
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit')
      server.kill()
      await exited
    }
    fs.rmSync(smokeDataDir, { recursive: true, force: true, maxRetries: 5 })
  }

  const failed = results.filter(item => !item.ok)
  console.log('')
  console.log(`冒烟测试完成：${results.length - failed.length}/${results.length} 项通过`)
  if (failed.length) process.exitCode = 1
}

main().catch(error => {
  console.error('冒烟测试异常退出：', error)
  process.exit(1)
})
