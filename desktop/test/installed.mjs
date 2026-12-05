import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { _electron as electron } from 'playwright'

const testKey = 'vda_ci_mock_only'
const mock = http.createServer((request, response) => {
  if (request.url !== '/live/v1/voices' || request.headers.authorization !== `Token ${testKey}`) {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify({ voices: [{ voice: 'DesktopSmokeVoice', language: 'zh' }] }))
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')

async function launchInstalledApp() {
  const app = await electron.launch({
    executablePath: process.env.DHL_INSTALLED_EXE,
    args: ['--use-fake-device-for-media-stream'],
    env: {
      ...process.env,
      LIVE_PROVIDER: 'vidu',
      VIDU_API_KEY: '',
      VIDU_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
      VIDU_WS_BASE_URL: '',
    },
    timeout: 30_000,
  })
  try {
    const page = await app.firstWindow({ timeout: 30_000 })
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
    const appOrigin = new URL(page.url()).origin
    assert.match(appOrigin, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal((await fetch(`${appOrigin}/api/health`)).status, 403)

    const mediaTracks = await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
      const tracks = stream.getTracks()
      const kinds = tracks.map(track => track.kind).sort()
      tracks.forEach(track => track.stop())
      return kinds
    })
    assert.deepEqual(mediaTracks, ['audio', 'video'])

    const signalClose = await page.evaluate(() => new Promise((resolve, reject) => {
      const ws = new WebSocket(`${location.origin.replace('http:', 'ws:')}/api/live/sessions/missing/signal?ticket=invalid`)
      const timeout = setTimeout(() => reject(new Error('Signal handshake timed out')), 5000)
      ws.onclose = (event) => {
        clearTimeout(timeout)
        resolve(event.code)
      }
    }))
    assert.equal(signalClose, 1003, 'The packaged renderer must reach the WebSocket ticket check')

    await page.getByLabel('Vidu API Key', { exact: true }).fill(testKey)
    await page.getByRole('button', { name: '保存密钥' }).click()
    await page.locator('select').first().locator('option').filter({ hasText: 'DesktopSmokeVoice' }).waitFor({ state: 'attached' })
    const userData = await app.evaluate(({ app }) => app.getPath('userData'))
    const encrypted = await readFile(path.join(userData, 'vidu-key.bin'))
    assert.ok(encrypted.length > 0 && !encrypted.includes(Buffer.from(testKey)))

    contactId = await page.evaluate(async () => {
      const response = await fetch('/api/live/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Desktop Smoke Contact' }),
      })
      return (await response.json()).data?.id
    })
    assert.ok(contactId, 'The installed backend must be able to write to SQLite')
  } finally {
    await first.app.close()
  }

  const second = await launchInstalledApp()
  try {
    const { page } = second
    const saved = await page.evaluate(async (id) => {
      const bootstrap = await fetch('/api/bootstrap').then(res => res.json())
      const contact = await fetch(`/api/live/contacts/${id}`).then(res => res.json())
      return { configured: bootstrap.data?.providerConfigured, contact: contact.data?.name }
    }, contactId)
    assert.deepEqual(saved, { configured: true, contact: 'Desktop Smoke Contact' })
  } finally {
    await second.app.close()
  }
  console.log('Installed Electron app passed launch, loopback access, signaling, key storage and persistence checks.')
} finally {
  mock.close()
}
