/**
 * 音色克隆参考音频处理（移植自生产版 boli-mobile utils/voice-clone-audio）：
 * 手机录音机/电脑录音产出的格式不统一（m4a / 3gp / amr / aac 等），而音色克隆只接受
 * 标准音频。这里统一在浏览器内解码，输出单声道 16bit 16kHz WAV，保证任何来源的录音
 * 都能直接上传（60 秒约 1.9MB）。
 */

export const VOICE_CLONE_MIN_SECONDS = 10
export const VOICE_CLONE_MAX_SECONDS = 60
export const VOICE_CLONE_MAX_BYTES = 10 * 1024 * 1024

const TARGET_SAMPLE_RATE = 16000
const DURATION_READ_TIMEOUT_MS = 15000
const SOURCE_MAX_BYTES = 64 * 1024 * 1024

const AUDIO_EXTENSIONS = ['wav', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'amr', '3gp', '3gpp', 'caf', 'opus', 'weba']
// 浏览器解不了时仍可直传的格式（上游原生支持）
const PASSTHROUGH_EXTENSIONS = ['wav', 'mp3', 'm4a']

type AudioContextCtor = typeof AudioContext
type OfflineAudioContextCtor = typeof OfflineAudioContext

export interface PreparedVoiceCloneAudio {
  file: Blob
  duration: number
  converted: boolean
  sourceName: string
}

export function audioFileExtension(file: File) {
  const parts = file.name.toLowerCase().split('.')
  return parts.length > 1 ? parts.pop() || '' : ''
}

export function isSupportedVoiceCloneAudio(file: File) {
  if ((file.type || '').toLowerCase().startsWith('audio/')) return true
  return AUDIO_EXTENSIONS.includes(audioFileExtension(file))
}

function createAudioContext() {
  const ctor = window.AudioContext
    || (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext
  if (!ctor) throw new Error('当前浏览器不支持音频处理，请换用 Chrome/Edge 或改用标准 WAV/MP3 文件')
  try {
    return new ctor({ sampleRate: TARGET_SAMPLE_RATE })
  } catch {
    return new ctor()
  }
}

function createOfflineAudioContext(channels: number, frames: number, sampleRate: number) {
  const ctor = window.OfflineAudioContext
    || (window as unknown as { webkitOfflineAudioContext?: OfflineAudioContextCtor }).webkitOfflineAudioContext
  if (!ctor) throw new Error('当前浏览器不支持音频转换，请换用 Chrome/Edge 或改用标准 WAV/MP3 文件')
  return new ctor(channels, frames, sampleRate)
}

function decodeAudioBuffer(file: File): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false
    const context = createAudioContext()
    const succeed = (buffer: AudioBuffer) => {
      if (settled) return
      settled = true
      void context.close().catch(() => undefined)
      resolve(buffer)
    }
    const fail = () => {
      if (settled) return
      settled = true
      void context.close().catch(() => undefined)
      reject(new Error('音频解码失败'))
    }
    file.arrayBuffer()
      .then(data => {
        const result = context.decodeAudioData(data, succeed, fail)
        if (result && typeof result.then === 'function') result.then(succeed, fail)
      })
      .catch(fail)
  })
}

function readAudioDuration(file: File) {
  return new Promise<number>((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const audio = document.createElement('audio')
    let settled = false
    const finish = (handler: () => void) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
      handler()
    }
    const timer = window.setTimeout(() => {
      finish(() => reject(new Error('读取参考音频超时，请换一段音频重试')))
    }, DURATION_READ_TIMEOUT_MS)
    audio.preload = 'metadata'
    audio.onloadedmetadata = () => {
      const duration = Number(audio.duration)
      if (!Number.isFinite(duration) || duration <= 0) {
        finish(() => reject(new Error('无法读取参考音频时长')))
        return
      }
      finish(() => resolve(duration))
    }
    audio.onerror = () => {
      finish(() => reject(new Error('参考音频读取失败，请确认文件未损坏')))
    }
    audio.src = url
  })
}

function renderMono(buffer: AudioBuffer, sampleRate: number) {
  const frames = Math.max(1, Math.ceil(buffer.duration * sampleRate))
  const offline = createOfflineAudioContext(1, frames, sampleRate)
  const source = offline.createBufferSource()
  source.buffer = buffer
  source.connect(offline.destination)
  source.start()
  return offline.startRendering()
}

function encodeWav16(samples: Float32Array, sampleRate: number) {
  const dataSize = samples.length * 2
  const view = new DataView(new ArrayBuffer(44 + dataSize))
  const writeText = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index))
  }
  writeText(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, dataSize, true)
  let offset = 44
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]))
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
    offset += 2
  }
  return new Blob([view.buffer], { type: 'audio/wav' })
}

export async function prepareVoiceCloneAudio(
  file: File,
  onConvert?: () => void,
): Promise<PreparedVoiceCloneAudio> {
  if (!isSupportedVoiceCloneAudio(file)) {
    throw new Error('请选择一段音频文件（支持 WAV、MP3、M4A、AAC 等）')
  }
  if (file.size > SOURCE_MAX_BYTES) {
    throw new Error('参考音频文件过大，请选择 60 秒以内的音频或重新录制')
  }
  try {
    const decoded = await decodeAudioBuffer(file)
    onConvert?.()
    const rendered = await renderMono(decoded, TARGET_SAMPLE_RATE)
    const blob = encodeWav16(rendered.getChannelData(0), TARGET_SAMPLE_RATE)
    return {
      file: new File([blob], `voice-clone-${Date.now()}.wav`, { type: 'audio/wav' }),
      duration: decoded.duration,
      converted: true,
      sourceName: file.name,
    }
  } catch (error) {
    if (!PASSTHROUGH_EXTENSIONS.includes(audioFileExtension(file))) {
      throw error instanceof Error && /不支持/.test(error.message)
        ? error
        : new Error('这段音频浏览器无法解析，请换一段音频或改用 WAV/MP3 文件')
    }
    const duration = await readAudioDuration(file).catch(() => 0)
    return { file, duration, converted: false, sourceName: file.name }
  }
}

/** 形象图压缩：最长边 1024px、JPEG，控制 base64 体积便于随创建请求直传上游 */
export async function compressAvatarImage(file: File, maxSize = 1024): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('图片读取失败'))
    reader.readAsDataURL(file)
  })
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片解析失败，请换一张图片'))
    img.src = dataUrl
  })
  const scale = Math.min(1, maxSize / Math.max(image.naturalWidth, image.naturalHeight))
  const width = Math.max(1, Math.round(image.naturalWidth * scale))
  const height = Math.max(1, Math.round(image.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return dataUrl
  context.fillStyle = '#111'
  context.fillRect(0, 0, width, height)
  context.drawImage(image, 0, 0, width, height)
  return canvas.toDataURL('image/jpeg', 0.92)
}
