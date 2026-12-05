import { fileURLToPath } from 'node:url'
import { startServer } from './app'
import { loadConfig } from './config'

async function main() {
  const config = loadConfig()
  const host = process.env.HOST?.trim() || '127.0.0.1'
  const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url))
  const { port } = await startServer({ host, webDist })
  const chatReady = config.chat.baseUrl && config.chat.apiKey
  console.log('')
  console.log('  实时数字人对话 · digital-human-live')
  console.log(`  ├─ 服务地址     http://localhost:${port}`)
  console.log(`  ├─ 上游 Provider ${config.upstream.name === 'vidu' ? 'Vidu S1 Live API' : '自定义'}（${config.upstream.baseUrl || '未配置 baseUrl'}）`)
  console.log(`  ├─ 上游密钥     ${config.upstream.apiKey ? '已配置' : '⚠️ 未配置（创建通话会失败）'}`)
  console.log(`  ├─ 访问口令     ${config.accessToken ? '已开启（Bearer ACCESS_TOKEN）' : '未开启（完全开放）'}`)
  console.log(`  ├─ 音色克隆     ${config.publicBaseUrl ? `已开启（${config.publicBaseUrl}）` : '未开启（需配置 PUBLIC_BASE_URL）'}`)
  console.log(`  ├─ 文字聊天     ${chatReady ? `已开启（${config.chat.baseUrl}）` : '未开启（需配置 OPENAI_* ）'}`)
  console.log(`  └─ 数据目录     ${config.dataDir}`)
  console.log('')
}

void main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
