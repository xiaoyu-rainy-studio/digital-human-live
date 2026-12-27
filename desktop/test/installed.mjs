import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { WebSocketServer } from 'ws'

const testKey = 'vda_ci_mock_only'
const liveId = 'desktop-mock-live'
const exitText = `退出前的消息 ${randomUUID()}`
const exitReply = `已收到：${exitText}`
let createdCalls = 0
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
      createdCalls++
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
    if (frame.type === 99) {
      const sent = frame.payload.text_msg.content
      const text = sent === '信令测试' ? '桌面信令已收到' : `已收到：${sent}`
      socket.send(JSON.stringify({ type: 98, payload: { text, role: 'avatar' } }))
    }
  })
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')
const mockUrl = `http://127.0.0.1:${mock.address().port}`

function installMockRtc(page) {
  return page.evaluate(() => {
    window.rtcLeaves = 0
    window.AliRtcEngine = {
      createClient: () => ({ joinChannel() {}, leaveChannel() { window.rtcLeaves++ }, publishLocalAudioStream() {} }),
    }
  })
}

async function openLatestHistory(page) {
  await page.getByRole('button', { name: '历史', exact: true }).click()
  await page.locator('.history-row').first().click()
}

async function checkTranscriptExport(page, scope, sessionId, expected) {
  // 只捕获界面交给下载链接的文件，不弹出系统对话框，也不写入下载目录。
  await page.evaluate(() => {
    const create = URL.createObjectURL
    const click = HTMLAnchorElement.prototype.click
    const files = new Map()
    URL.createObjectURL = function (file) {
      const url = create.call(URL, file)
      files.set(url, file)
      return url
    }
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download.endsWith('.txt')) return click.call(this)
      window.exportedTranscript = { name: this.download, file: files.get(this.href) }
    }
    window.restoreDownload = () => {
      URL.createObjectURL = create
      HTMLAnchorElement.prototype.click = click
      delete window.exportedTranscript
      delete window.restoreDownload
    }
  })
  try {
    await scope.getByRole('button', { name: '导出 TXT' }).click()
    await scope.getByText('已请求下载', { exact: true }).waitFor()
    const output = await page.evaluate(async () => {
      const { name, file } = window.exportedTranscript
      return { name, text: await file.text() }
    })
    assert.equal(output.name, `通话转写-${sessionId}.txt`)
    assert.equal(output.text, expected.join('\r\n'))
  } finally {
    await page.evaluate(() => window.restoreDownload())
  }
}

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

    const configured = await page.evaluate(async () => (await window.digitalHumanDesktop.invoke('bootstrap', [])).providerConfigured)
    const settingsReady = app.waitForEvent('window', { timeout: 10_000 })
    if (!configured) await page.getByRole('button', { name: '配置 Vidu API Key' }).click()
    else await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('settings-vidu').click())
    const settings = await settingsReady
    await settings.getByLabel('Vidu API Key', { exact: true }).fill(testKey)
    await settings.getByRole('button', { name: '保存' }).click()
    await page.locator('select option').filter({ hasText: 'DesktopSmokeVoice' }).first().waitFor({ state: 'attached' })
    await page.getByRole('button', { name: '配置 Vidu API Key' }).waitFor({ state: 'hidden' })
    const userData = await app.evaluate(({ app }) => app.getPath('userData'))
    const encrypted = await readFile(path.join(userData, 'vidu-key.bin'))
    assert.ok(encrypted.length > 0 && !encrypted.includes(Buffer.from(testKey)))

    const features = await page.evaluate(async () => {
      const api = window.digitalHumanDesktop
      const upload = await api.invoke('uploadAudio', [new Uint8Array([1, 2, 3, 4]).buffer, 'audio/wav'])
      const voice = 'Desktop_' + crypto.randomUUID().replaceAll('-', '')
      const cloned = await api.invoke('cloneVoice', [{ audioUrl: upload.url, voice }])
      const contact = await api.invoke('createContact', [{ name: 'Desktop Smoke Contact' }])
      const messages = await api.invoke('sendMessage', [contact.id, '你好'])
      return { contactId: contact.id, voice, voiceId: cloned.voiceId, response: messages.assistantMessage.content }
    })
    contactId = features.contactId
    assert.ok(contactId)
    assert.equal(features.voiceId, features.voice)
    assert.equal(features.response, '桌面端聊天测试')
    assert.equal(uploadedBytes, 4)

    const rendererNetwork = []
    page.on('request', request => { if (/^https?:/.test(request.url())) rendererNetwork.push(request.url()) })
    page.on('websocket', socket => rendererNetwork.push(socket.url()))
    await installMockRtc(page)
    assert.equal(await page.getByTitle('发起通话').isDisabled(), true)
    await page.getByPlaceholder('上传图片，或直接粘贴公网图片地址 https://…').fill(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9tkAAAAASUVORK5CYII=',
    )
    await page.getByRole('button', { name: '保存为联系人' }).click()
    const editor = page.getByRole('dialog', { name: '保存为联系人' })
    await editor.getByLabel('姓名').fill('桌面通话联系人')
    await editor.getByRole('button', { name: '保存并关联' }).click()
    await page.getByRole('button', { name: '解除关联' }).waitFor()
    await page.getByTitle('发起通话').click()
    await page.locator('.status-pill[data-state="ready"]').waitFor()
    await page.getByPlaceholder('向数字人发送文字（由数字人念出）').fill('信令测试')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByText('桌面信令已收到').waitFor()
    await page.getByTitle('挂断').click()
    await page.locator('.status-pill[data-state="ended"]').waitFor()
    assert.equal(hangups, 1)
    assert.equal(await page.evaluate(() => window.rtcLeaves), 1)
    await page.waitForFunction(async () => {
      const api = window.digitalHumanDesktop
      const [call] = await api.invoke('listSessions', [1])
      if (!call?.contactId) return false
      const messages = await api.invoke('listMessages', [call.contactId, 10])
      return messages.some(item => item.content === '桌面信令已收到')
    })

    // 从另一个入口重拨，模拟对方挂断。只退出本轮 RTC，不回发第二次挂断。
    const secondConnection = once(mockSignal, 'connection')
    await page.getByRole('button', { name: '发起实时通话' }).click()
    await page.locator('.status-pill[data-state="ready"]').waitFor()
    const [socket] = await secondConnection
    socket.send(JSON.stringify({ type: 6, payload: { hangup: { hangup_reason: 'remote_end' } } }))
    await page.locator('.status-pill[data-state="ended"]').waitFor()
    assert.equal(await page.evaluate(() => window.rtcLeaves), 2)
    assert.equal(hangups, 1)

    // 第三通看到双方文字后直接退出，不点挂断、不等待额外的保存请求。
    await page.getByTitle('发起通话').click()
    await page.locator('.status-pill[data-state="ready"]').waitFor()
    await page.getByPlaceholder('向数字人发送文字（由数字人念出）').fill(exitText)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const log = page.getByRole('log', { name: '实时转写与通话状态' })
    await log.getByText(exitText, { exact: true }).waitFor()
    await log.getByText(exitReply, { exact: true }).waitFor()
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
      // 第三通的上游状态可能待同步，原有的结束状态和计费断言仍核对前两通。
      const [interrupted, , original] = await api.invoke('listSessions', [3])
      const { sessionId, contactId } = interrupted
      const dialogue = await api.invoke('listMessages', [contactId, 50, { sessionId }])
      const messages = await api.invoke('listMessages', [contactId, 50])
      const history = await api.invoke('listSessions', [1, true, sessionId])
      const earlier = await api.invoke('listSessions', [1, true, history[0].sessionId])
      const latest = await api.invoke('listMessages', [id, 1])
      const prior = await api.invoke('listMessages', [id, 1, latest[0].id])
      return { configured: bootstrap.providerConfigured, contact: contact.name, ended: history[0]?.status,
        confirmed: history[0]?.billingConfirmed, previous: earlier[0]?.status, question: prior[0]?.content,
        sameContact: contactId === original.contactId,
        dialogue: dialogue.map(item => [item.role, item.content]),
        summaries: messages.filter(item => item.id === `call-summary:${sessionId}`).map(item => item.role) }
    }, contactId)
    assert.deepEqual(saved, { configured: true, contact: 'Desktop Smoke Contact', ended: 'ended',
      confirmed: true, previous: 'ended', question: '你好', sameContact: true,
      dialogue: [['user', exitText], ['assistant', exitReply]], summaries: ['system'] })

    // 模拟关闭前只来得及暂存一条消息。重新加载后自动补存，成功才删除临时副本。
    const page = second.page
    const pending = await page.evaluate(async () => {
      const [call] = await window.digitalHumanDesktop.invoke('listSessions', [1])
      const { contactId, sessionId, callMode } = call
      const id = `${sessionId}:a:${crypto.randomUUID()}`
      const key = `dhl:transcript:v1:${contactId}:${sessionId}:${id}`
      localStorage.setItem(key, JSON.stringify({
        contactId, sessionId, callMode, recovery: true,
        message: { id, role: 'avatar', content: '重启后补存的消息', at: Date.now() },
      }))
      return key
    })
    await page.reload()
    await page.waitForFunction(key => localStorage.getItem(key) === null, pending)
    await openLatestHistory(page)
    await page.getByRole('button', { name: '查看本次转写' }).click()
    const transcript = page.getByRole('dialog', { name: /本次通话转写/ })
    await transcript.getByText('重启后补存的消息', { exact: true }).waitFor()
    assert.deepEqual(await transcript.locator('.chat-msg').allTextContents(), [exitText, exitReply, '重启后补存的消息'])
    assert.equal(await transcript.getByRole('textbox').count(), 0)
    await transcript.getByRole('button', { name: '关闭' }).click()

    // 超过一页时导出整通，保持同毫秒消息的顺序，不混入其他通话或摘要。
    const [bound] = await page.evaluate(() => window.digitalHumanDesktop.invoke('listSessions', [1, true]))
    const extraLines = await page.evaluate(async ({ contactId, sessionId }) => {
      const at = Date.now()
      const messages = Array.from({ length: 103 }, (_, i) => ({
        id: `${sessionId}:a:export-${i}`, role: 'avatar', content: `连续转写 ${i}`, at,
      }))
      await window.digitalHumanDesktop.invoke('appendCallHistory', [contactId, { sessionId, recovery: true, messages }])
      return messages.map(item => `[数字人] ${item.content}`)
    }, bound)
    await page.getByRole('button', { name: '查看本次转写' }).click()
    await transcript.getByText('已加载 50 条').waitFor()
    await checkTranscriptExport(page, transcript, bound.sessionId, [
      `[我] ${exitText}`, `[数字人] ${exitReply}`, '[数字人] 重启后补存的消息', ...extraLines,
    ])
    assert.equal(await transcript.locator('.chat-msg').count(), 50)
    await transcript.getByRole('button', { name: '关闭' }).click()

    // 载入历史中的联系人只填表，不应产生新通话。
    await installMockRtc(page)
    const readBoundMessages = () => page.evaluate(id => window.digitalHumanDesktop.invoke('listMessages', [id, 50]), bound.contactId)
    const before = await readBoundMessages()
    const callsBefore = createdCalls
    await page.getByRole('button', { name: '带入通话设置' }).click()
    await page.locator('.stage-caption').getByText('桌面通话联系人', { exact: true }).waitFor()
    await page.getByText('已载入形象图片', { exact: true }).waitFor()
    assert.equal(await page.locator('.status-pill').getAttribute('data-state'), 'idle')
    assert.equal(createdCalls, callsBefore)

    // 仅填写开场白也属于临时输入，取消载入后原设置不变。
    await page.locator('.call-settings summary').click()
    const greeting = page.getByLabel('开场白指令')
    await greeting.fill('先问我今天过得怎么样')
    await openLatestHistory(page)
    await page.evaluate(() => {
      const confirm = window.confirm
      window.confirm = message => {
        window.confirm = confirm
        window.draftWarning = message
        return false
      }
    })
    await page.getByRole('button', { name: '带入通话设置' }).click()
    await page.waitForFunction(() => window.draftWarning?.includes('临时修改'))
    await page.getByRole('button', { name: '通话', exact: true }).click()
    assert.equal(await greeting.inputValue(), '先问我今天过得怎么样')
    await greeting.fill('')

    // 解除关联后重新拨号，收到双方文字就直接刷新页面。
    await page.getByRole('button', { name: '解除关联' }).click()
    await page.getByRole('checkbox', { name: '实时转写并保存到本机历史' }).check()
    await page.getByTitle('发起通话').click()
    await page.locator('.status-pill[data-state="ready"]').waitFor()
    assert.equal(createdCalls, callsBefore + 1)
    const localText = `只存在本机 ${randomUUID()}`
    const localReply = `已收到：${localText}`
    await page.getByPlaceholder('向数字人发送文字（由数字人念出）').fill(localText)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByRole('log', { name: '实时转写与通话状态' }).getByText(localReply, { exact: true }).waitFor()
    await page.reload()
    await openLatestHistory(page)
    await page.getByRole('button', { name: '查看本机转写' }).click()
    const local = page.getByRole('dialog', { name: /本机.*本次通话转写/ })
    await local.getByText(localReply, { exact: true }).waitFor()
    assert.deepEqual(await local.locator('.chat-msg').allTextContents(), [localText, localReply])
    assert.equal(await local.getByRole('textbox').count(), 0)
    const [unbound] = await page.evaluate(() => window.digitalHumanDesktop.invoke('listSessions', [1, true]))
    await checkTranscriptExport(page, local, unbound.sessionId, [`[我] ${localText}`, `[数字人] ${localReply}`])
    await local.getByRole('button', { name: '关闭' }).click()
    assert.equal(unbound.contactId, null)
    assert.equal(unbound.hasTranscript, false)
    assert.deepEqual(await readBoundMessages(), before)

    // 等假上游确认结束后清除本机转写，再刷新核对通话本身和原联系人记录仍在。
    await page.getByRole('button', { name: '同步状态和计费时长' }).click()
    await page.getByText('已同步上游记录', { exact: true }).waitFor()
    await page.evaluate(() => {
      const originalConfirm = window.confirm
      window.confirm = message => {
        window.confirm = originalConfirm
        return /清除.*本机.*转写/.test(message)
      }
    })
    await page.getByRole('button', { name: '清除本机转写' }).click()
    await page.getByText('已清除本次转写', { exact: true }).waitFor()
    await page.reload()
    await openLatestHistory(page)
    await page.getByText(`会话 ID ${unbound.sessionId}`, { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '查看本机转写' }).count(), 0)
    assert.deepEqual(await readBoundMessages(), before)
  } finally {
    await second.app.close()
  }
  console.log('Installed Electron app passed IPC, capture, mock call, upload, cloning, key storage and restart checks.')
} finally {
  for (const socket of mockSignal.clients) socket.terminate()
  mockSignal.close()
  mock.close()
}
