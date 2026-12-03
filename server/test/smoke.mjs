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
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 向上查找提升安装的 tsx CLI（兼容 workspaces / 独立安装两种布局） */
function findTxCli() {
  let dir = __dirname
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs')
    if (fs.existsSync(candidate)) return candidate
    dir = path.dirname(dir)
  }
  throw new Error('未找到 tsx，请先在仓库根目录执行 npm install')
}
const TSX_CLI = findTxCli()

const MOCK_PORT = 9401
const SERVER_PORT = 9402
const MOCK_KEY = 'mock-vidu-key'
let MOCK_LIVE_ID = ''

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
    req.on('end', () => {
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
            status: 'ended',
            billed_seconds: 42,
            credits_cost: '4.20',
            hangup_reason: 'user_end',
            start_time: String(Math.floor(Date.now() / 1000) - 60),
            end_time: String(Math.floor(Date.now() / 1000)),
          },
        }))
        return
      }
      if (req.method === 'GET' && url === '/live/v1/voices') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ voices: [{ voice: 'MockVoice', language: 'zh' }] }))
        return
      }
      if (req.method === 'POST' && url === '/live/v1/voices/clone') {
        const payload = JSON.parse(body || '{}')
        res.writeHead(200, { 'Content-Type': 'application/json' })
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

  await new Promise(resolve => server.listen(MOCK_PORT, resolve))
  return server
}

// ---------------- 测试工具 ----------------
function startServer() {
  const child = spawn(process.execPath, [
    TSX_CLI,
    path.join(__dirname, '../src/index.ts'),
  ], {
    env: {
      ...process.env,
      PORT: String(SERVER_PORT),
      VIDU_API_KEY: MOCK_KEY,
      VIDU_BASE_URL: `http://localhost:${MOCK_PORT}`,
      VIDU_WS_BASE_URL: `ws://localhost:${MOCK_PORT}`,
      OPENAI_BASE_URL: `http://localhost:${MOCK_PORT}/openai/v1`,
      OPENAI_API_KEY: 'mock-chat-key',
      OPENAI_MODEL: 'mock-chat',
      DATA_DIR: path.join(__dirname, '../data/smoke-test'),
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
      const res = await fetch(`http://localhost:${SERVER_PORT}/api/health`)
      if (res.ok) return true
    } catch {
      // 未启动完成
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return false
}

async function api(path, options = {}) {
  const res = await fetch(`http://localhost:${SERVER_PORT}${path}`, {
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
  // 每轮冒烟使用全新数据目录，避免上一轮残留的活跃会话/自定义音色干扰断言
  const smokeDataDir = path.join(__dirname, '../data/smoke-test')
  fs.rmSync(smokeDataDir, { recursive: true, force: true })

  const mock = await startMock()
  const server = startServer()
  let client = null
  try {
    assert('健康检查', await waitForHealth())

    const boot = await api('/api/bootstrap')
    assert('bootstrap 配置', boot.envelope?.data?.provider === 'vidu' && boot.envelope?.data?.chatEnabled === true, JSON.stringify(boot.envelope?.data))

    // data URL 形式的头像（1x1 png）
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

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

    const dup = await api('/api/live/sessions', { body: { callMode: 'audio', persona: 'x', imageUri: tinyPng } })
    assert('单活跃会话拦截', dup.status === 400, dup.envelope?.message || '')

    const voices = await api('/api/live/voices')
    const voiceIds = (voices.envelope?.data?.voices || []).map(v => v.id)
    assert('音色目录合并（官方+上游）', voiceIds.includes('Tina') && voiceIds.includes('MockVoice'), voiceIds.join(','))

    const clone = await api('/api/live/voices/clone', { body: { audioUrl: 'https://example.com/ref.wav', voice: 'mock_clone_1', text: '大家好' } })
    assert('音色克隆', clone.status === 200 && clone.envelope?.data?.voiceId === 'mock_clone_1', clone.envelope?.message || '')

    const cloned = await api('/api/live/voices')
    const clonedVoice = (cloned.envelope?.data?.voices || []).find(v => v.id === 'mock_clone_1')
    assert('克隆音色落库可用', clonedVoice?.state === 'active', JSON.stringify(clonedVoice))

    // 单活跃会话窗口基于 client_last_seen_at，心跳后 dup 才会被拦；上面 dup 已验证存在活跃会话被拦
    const ticket = await api(`/api/live/sessions/${session.sessionId}/signal-ticket`, { method: 'POST' })
    const wsPath = ticket.envelope?.data?.wsPath
    assert('换取信令 ticket', ticket.status === 200 && Boolean(wsPath))

    client = new WebSocket(`ws://localhost:${SERVER_PORT}${wsPath}`)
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
    const reuse = new WebSocket(`ws://localhost:${SERVER_PORT}${wsPath}`)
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

    // 联系人 + 文字聊天
    const contact = await api('/api/live/contacts', { body: { name: '小测', relation: '助手', userNickname: '老板', memory: '喜欢简洁回复' } })
    const contactId = contact.envelope?.data?.id
    assert('创建联系人', contact.status === 200 && Boolean(contactId), contact.envelope?.message || '')

    const chat = await api(`/api/live/contacts/${contactId}/messages`, { body: { content: '在吗' } })
    assert('文字聊天（OpenAI 兼容）', chat.status === 200 && String(chat.envelope?.data?.content || '').includes('在吗'), chat.envelope?.data?.content || chat.envelope?.message)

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

    const badClone = await api('/api/live/voices/clone', { body: { audioUrl: 'data:image/png;base64,xxx', voice: 'bad' } })
    assert('克隆参数校验（data: 拒绝）', badClone.status === 400, badClone.envelope?.message || '')
  } finally {
    try {
      client?.close()
    } catch {
      // ignore
    }
    server.kill()
    mock.close()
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
