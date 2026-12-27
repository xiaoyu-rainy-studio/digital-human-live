/**
 * 音色克隆参考音频处理（移植自生产版 boli-mobile utils/voice-clone-audio）：
 * 手机录音机/电脑录音产出的格式不统一（m4a / 3gp / amr / aac 等），而音色克隆只接受
 * 标准音频。优先在浏览器内转为单声道 16bit 16kHz WAV（60 秒约 1.9MB）。
 */

export const VOICE_CLONE_MIN_SECONDS = 10
export const VOICE_CLONE_MAX_SECONDS = 60
export const VOICE_CLONE_MAX_BYTES = 10 * 1024 * 1024

const TARGET_SAMPLE_RATE = 16000
const DURATION_READ_TIMEOUT_MS = 15000
const SOURCE_MAX_BYTES = 64 * 1024 * 1024

const AUDIO_EXTENSIONS = ['wav', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'amr', '3gp', '3gpp', 'caf', 'opus', 'weba']
// 浏览器解不了时仍可直传的格式（上游原生支持）
const PASSTHROUGH_TYPES = new Map([['wav', 'audio/wav'], ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4']])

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
    const finish = (buffer?: AudioBuffer) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      void context.close().catch(() => undefined)
      if (buffer) resolve(buffer)
      else reject(new Error('音频解码失败'))
    }
    const fail = () => finish()
    const timer = window.setTimeout(fail, DURATION_READ_TIMEOUT_MS)
    file.arrayBuffer()
      .then(data => {
        if (settled) return
        const result = context.decodeAudioData(data, finish, fail)
        if (result && typeof result.then === 'function') result.then(finish, fail)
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
      audio.onloadedmetadata = null
      audio.onerror = null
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
  if (!file.size) throw new Error('参考音频为空，请重新选择文件')
  if (file.size > SOURCE_MAX_BYTES) throw new Error('原始音频不能超过 64 MB，请裁剪后重试')

  // 先用容器时长排除明显超长的录音，避免把整段音频解码进内存。
  // 部分录音没有可靠的元数据，临近上限也可能有编码填充，最终以实际解码结果为准。
  const metadata = await readAudioDuration(file).catch(() => null)
  const durationError = (seconds: number) =>
    new Error(`请选择 ${VOICE_CLONE_MIN_SECONDS}～${VOICE_CLONE_MAX_SECONDS} 秒的录音，当前约 ${seconds.toFixed(1)} 秒`)
  if (metadata != null && metadata > VOICE_CLONE_MAX_SECONDS + 1) throw durationError(metadata)
  const decoded = await decodeAudioBuffer(file).catch(() => null)
  const duration = decoded?.duration ?? metadata
  if (duration == null || !Number.isFinite(duration) || duration <= 0) throw new Error('无法读取参考音频时长')
  if (duration < VOICE_CLONE_MIN_SECONDS || duration > VOICE_CLONE_MAX_SECONDS) throw durationError(duration)

  let audio: Blob = file
  if (decoded) {
    onConvert?.()
    try {
      const rendered = await renderMono(decoded, TARGET_SAMPLE_RATE)
      audio = encodeWav16(rendered.getChannelData(0), TARGET_SAMPLE_RATE)
    } catch {
      // 转码失败时只允许直传上游支持的格式。
    }
  }
  const converted = audio !== file
  if (!converted) {
    const type = PASSTHROUGH_TYPES.get(audioFileExtension(file))
    if (!type) throw new Error('无法转换这段音频，请换用 WAV、MP3 或 M4A 文件')
    audio = file.slice(0, file.size, type)
  }
  if (audio.size > VOICE_CLONE_MAX_BYTES) throw new Error('上传音频不能超过 10 MB，请压缩后重试')
  return { file: audio, duration, converted, sourceName: file.name }
}

/** 形象图压缩：最长边 1024px、JPEG，控制 base64 体积便于随创建请求直传上游 */
export async function compressAvatarImage(file: File, maxSize = 1024): Promise<string> {
  if (!file.size) throw new Error('图片文件为空，请重新选择')
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('无法解析图片，请检查文件或换一张图片'))
      image.src = url
    })
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('无法读取图片尺寸，请换一张图片')
    const scale = Math.min(1, maxSize / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法处理图片，请稍后重试')
    context.fillStyle = '#111'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.92)
  } finally {
    URL.revokeObjectURL(url)
  }
}
