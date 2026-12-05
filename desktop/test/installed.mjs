import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { WebSocketServer } from 'ws'

const testKey = 'vda_ci_mock_only'
const liveId = 'desktop-mock-live'
let hangups = 0
let uploadedBytes = 0

function json(response, data) {
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
}

const mock = http.createServer(async (request, response) => {
  const { url, method, headers } = request
  if (url === '/upload' && headers.authorization === 'Bearer desktop-upload-test') {
    for await (const chunk of request) uploadedBytes += chunk.length
    return json(response, { success: true, data: { url: 'https://example.test/reference.wav' } })
  }
  if (url === '/openai/v1/chat/completions' && headers.authorization === 'Bearer desktop-chat-test') {
    request.resume()
    return json(response, { model: 'desktop-chat', choices: [{ message: { content: '桌面端聊天测试' } }] })
  }
  if (headers.authorization === `Token ${testKey}`) {
    if (url === '/live/v1/voices') return json(response, { voices: [{ voice: 'DesktopSmokeVoice', language: 'zh' }] })
    if (url === '/live/v1/lives' && method === 'POST') {
      request.resume()
      return json(response, {
        live: { id: liveId, status: 'created' },
        rtc: { token: 'mock-rtc-token', user_id: 'desktop-ci', channel_id: 'desktop', app_id: 'smoke' },
      })
    }
    if (url === `/live/v1/lives/${liveId}`) return json(response, { live: { id: liveId, status: 'ended', billed_seconds: 3 } })
    if (url === '/live/v1/voices/clone' && method === 'POST') {
      request.resume()
      return json(response, { voice: 'DesktopClonedVoice', demo_audio: 'https://example.test/demo.wav' })
    }
  }
  response.writeHead(404).end()
})

const mockSignal = new WebSocketServer({ server: mock })
mockSignal.on('connection', (socket, request) => {
  if (request.headers.authorization !== `Token ${testKey}` || !request.url.startsWith('/live/ws/live/connect?')) {
    socket.close(1008, 'unauthorized')
    return
  }
  socket.on('message', raw => {
    const frame = JSON.parse(raw.toString())
    if (frame.type === 1) socket.send(JSON.stringify({ type: 2, payload: { conn_init_ack: { success: true } } }))
    if (frame.type === 5) hangups += 1
    if (frame.type === 99) socket.send(JSON.stringify({ type: 98, payload: { text: '桌面信令已收到', role: 'avatar' } }))
  })
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')
const mockUrl = `http://127.0.0.1:${mock.address().port}`

async function launchInstalledApp() {
  const app = await electron.launch({
    executablePath: process.env.DHL_INSTALLED_EXE,
    args: ['--use-fake-device-for-media-stream'],
    env: {
      ...process.env,
      LIVE_PROVIDER: 'vidu',
      VIDU_API_KEY: '',
      VIDU_BASE_URL: mockUrl,
      VIDU_WS_BASE_URL: '',
      DHL_AUDIO_UPLOAD_URL: `${mockUrl}/upload`,
      DHL_AUDIO_UPLOAD_TOKEN: 'desktop-upload-test',
      OPENAI_BASE_URL: `${mockUrl}/openai/v1`,
      OPENAI_API_KEY: 'desktop-chat-test',
      OPENAI_MODEL: 'desktop-chat',
    },
    timeout: 30_000,
  })
  try {
    const page = await app.firstWindow({ timeout: 30_000 })
    page.on('pageerror', error => console.error(`Renderer error: ${error.message}`))
    await page.getByText('Realtime Digital Human · 开源自部署').waitFor()
    return { app, page }
  } catch (error) {
    await app.close()
    throw error
  }
}

try {
  const first = await launchInstalledApp()
  let contactId
  try {
    const { app, page } = first
    assert.equal(page.url(), 'dhl://app/')
    assert.equal(await page.evaluate(() => window.isSecureContext), true)
    await assert.rejects(page.evaluate(() => window.digitalHumanDesktop.invoke('toString', [])), /无效的桌面操作/)

    const mediaTracks = await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
      const tracks = stream.getTracks()
      const kinds = tracks.map(track => track.kind).sort()
      tracks.forEach(track => track.stop())
      return kinds
    })
    assert.deepEqual(mediaTracks, ['audio', 'video'])

    const settingsReady = app.waitForEvent('window', { timeout: 10_000 })
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('settings-vidu').click())
    const settings = await settingsReady
    await settings.getByLabel('Vidu API Key', { exact: true }).fill(testKey)
    await settings.getByRole('button', { name: '保存' }).click()
    await page.locator('select option').filter({ hasText: 'DesktopSmokeVoice' }).first().waitFor({ state: 'attached' })
    const userData = await app.evaluate(({ app }) => app.getPath('userData'))
    const encrypted = await readFile(path.join(userData, 'vidu-key.bin'))
    assert.ok(encrypted.length > 0 && !encrypted.includes(Buffer.from(testKey)))

    const features = await page.evaluate(async () => {
      const api = window.digitalHumanDesktop
      const upload = await api.invoke('uploadAudio', [new Uint8Array([1, 2, 3, 4]).buffer, 'audio/wav'])
      const cloned = await api.invoke('cloneVoice', [{ audioUrl: upload.url, voice: 'DesktopClonedVoice' }])
      const contact = await api.invoke('createContact', [{ name: 'Desktop Smoke Contact' }])
      const messages = await api.invoke('sendMessage', [contact.id, '你好'])
      return { contactId: contact.id, voiceId: cloned.voiceId, response: messages.assistantMessage.content }
    })
    contactId = features.contactId
    assert.ok(contactId)
    assert.equal(features.voiceId, 'DesktopClonedVoice')
    assert.equal(features.response, '桌面端聊天测试')
    assert.equal(uploadedBytes, 4)

    const rendererNetwork = []
    page.on('request', request => { if (/^https?:/.test(request.url())) rendererNetwork.push(request.url()) })
    page.on('websocket', socket => rendererNetwork.push(socket.url()))
    await page.evaluate(() => {
      window.AliRtcEngine = {
        createClient: () => ({ joinChannel() {}, leaveChannel() {}, publishLocalAudioStream() {} }),
      }
    })
    await page.getByPlaceholder('上传图片，或直接粘贴公网图片地址 https://…').fill(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9tkAAAAASUVORK5CYII=',
    )
    await page.getByTitle('发起通话').click()
    await page.locator('.status-pill[data-state="ready"]').waitFor()
    await page.getByPlaceholder('向数字人发送文字（由数字人念出）').fill('信令测试')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByText('桌面信令已收到').waitFor()
    await page.getByTitle('挂断').click()
    await page.locator('.status-pill[data-state="ended"]').waitFor()
    assert.equal(hangups, 1)
    assert.deepEqual(rendererNetwork, [])
  } finally {
    await first.app.close()
  }

  const second = await launchInstalledApp()
  try {
    const saved = await second.page.evaluate(async (id) => {
      const api = window.digitalHumanDesktop
      const bootstrap = await api.invoke('bootstrap', [])
      const contact = await api.invoke('getContact', [id])
      const history = await api.invoke('listSessions', [10])
      return { configured: bootstrap.providerConfigured, contact: contact.name, ended: history[0]?.status }
    }, contactId)
    assert.deepEqual(saved, { configured: true, contact: 'Desktop Smoke Contact', ended: 'ended' })
  } finally {
    await second.app.close()
  }
  console.log('Installed Electron app passed IPC, capture, mock call, upload, cloning, key storage and restart checks.')
} finally {
  for (const socket of mockSignal.clients) socket.terminate()
  mockSignal.close()
  mock.close()
}
