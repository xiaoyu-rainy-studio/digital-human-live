<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { stateText, type useLiveSession } from '../composables/useLiveSession'

const props = defineProps<{ live: ReturnType<typeof useLiveSession>; contactName?: string }>()
const emit = defineEmits<{ configure: [] }>()
const stage = ref<HTMLElement>()
const remoteVideo = ref<HTMLVideoElement>()
const localVideo = ref<HTMLVideoElement>()
const transcriptBox = ref<HTMLElement>()
const followLatest = ref(true)
const textDraft = ref('')
const elapsed = ref(0)
const isVideo = computed(() => props.live.form.callMode === 'video')
const inCall = props.live.inCall
const state = props.live.state
const connected = computed(() => state.value === 'ready')
const nameAtStart = ref('')
const copyStatus = ref('')
const identity = computed(() => props.contactName || props.live.form.voice || '数字人')
const hasDialogue = computed(() => props.live.transcripts.value.some(item => item.role !== 'system'))
const lastTitle = computed(() => {
  return ['上次通话', nameAtStart.value].filter(Boolean).join(' · ')
})

async function copyDialogue() {
  const items = props.live.transcripts.value
  const text = items.filter(item => item.role !== 'system')
    .map(item => `[${item.role === 'user' ? '我' : '数字人'}] ${item.text}`).join('\n')
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    if (items === props.live.transcripts.value) copyStatus.value = '已复制'
  } catch {
    if (items === props.live.transcripts.value) copyStatus.value = '请选中文字手动复制'
  }
}

watch(() => props.live.transcripts.value.length, count => {
  if (!count) followLatest.value = true
  if (followLatest.value) scrollLatest()
}, { flush: 'post' })

function scrollLatest() {
  const box = transcriptBox.value
  if (box) box.scrollTop = box.scrollHeight
  followLatest.value = true
}

function trackScroll() {
  const box = transcriptBox.value
  if (box) followLatest.value = box.scrollHeight - box.scrollTop - box.clientHeight < 24
}

let timer: number | undefined
watch(connected, ready => {
  window.clearInterval(timer)
  if (!ready) return
  const started = Date.now()
  elapsed.value = 0
  timer = window.setInterval(() => { elapsed.value = Math.floor((Date.now() - started) / 1000) }, 1000)
})
onBeforeUnmount(() => window.clearInterval(timer))

const duration = computed(() => {
  const seconds = elapsed.value
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
})

function startCall() {
  if (!props.live.canStart.value) return
  nameAtStart.value = identity.value
  copyStatus.value = ''
  textDraft.value = ''
  void props.live.start(remoteVideo.value, localVideo.value)
}

async function sendText(event?: KeyboardEvent) {
  if (event?.isComposing || event?.keyCode === 229) return
  const draft = textDraft.value
  if (await props.live.sendText(draft) && textDraft.value === draft) textDraft.value = ''
}

defineExpose({ startCall, scrollIntoView: () => stage.value?.scrollIntoView({ block: 'start' }) })
</script>

<template>
  <section ref="stage" class="stage" aria-label="实时通话">
    <div class="stage-view">
      <video v-show="isVideo && inCall" ref="remoteVideo" class="stage-video" autoplay playsinline />
      <video v-show="isVideo && inCall && live.cameraEnabled.value" ref="localVideo" class="local-video" :class="{ connecting: !live.rtcReady.value }" autoplay playsinline muted />

      <div v-if="!isVideo || !inCall" class="stage-idle">
        <div class="avatar-ring" :data-speaking="connected">
          <div class="inner">
            <img v-if="live.imagePreview.value" :src="live.imagePreview.value" alt="数字人形象" referrerpolicy="no-referrer" />
            <span v-else class="placeholder" aria-hidden="true">👤</span>
          </div>
        </div>
        <div class="stage-caption">
          <strong>{{ contactName || inCall ? identity : stateText[state] }}</strong>
          <div v-if="connected">通话时长 {{ duration }}</div>
          <div v-else-if="inCall">{{ stateText[state] }}</div>
          <div v-else-if="!inCall">{{ live.startIssue.value || (isVideo ? '视频通话 · 麦克风和摄像头' : '语音通话 · 仅麦克风') }}</div>
        </div>
      </div>

      <div v-if="isVideo && inCall" class="stage-meta">
        <span class="chip stage-name">{{ identity }}</span>
        <span class="chip">{{ connected ? duration : stateText[state] }}</span>
        <span v-if="live.rtcReady.value && !live.cameraEnabled.value" class="chip">摄像头已关闭</span>
      </div>
    </div>
    <div v-if="live.errorText.value" class="error-banner" role="alert">{{ live.errorText.value }}</div>
    <div v-else-if="live.connectionLost.value" class="error-banner" role="status">暂时无法连接服务，正在重试。请检查网络。</div>

    <div v-if="live.transcripts.value.length" class="transcript-panel">
      <div v-if="!inCall" class="transcript-title">
        <span class="card-main" :title="lastTitle">{{ lastTitle }}</span>
        <button v-if="hasDialogue" class="link-btn" aria-live="polite" @click="copyDialogue">{{ copyStatus || '复制本次转写' }}</button>
      </div>
      <div ref="transcriptBox" class="transcript" role="log" aria-label="实时转写与通话状态" @scroll="trackScroll">
        <div v-for="item in live.transcripts.value" :key="item.id" class="tr-line" :data-role="item.role">
          <span class="tr-role">{{ item.role === 'avatar' ? '数字人' : item.role === 'user' ? '我' : '系统' }}</span>
          <span class="tr-text">{{ item.text }}</span>
        </div>
      </div>
      <button v-if="!followLatest" class="btn small scroll-latest" @click="scrollLatest">回到最新 ↓</button>
    </div>

    <div v-if="inCall" class="controls">
      <button
        class="ctrl-btn" :class="{ off: !live.micEnabled.value }"
        :disabled="!live.rtcReady.value || live.micBusy.value"
        :title="live.micEnabled.value ? '关闭麦克风' : '开启麦克风'"
        :aria-label="live.micEnabled.value ? '关闭麦克风' : '开启麦克风'"
        @click="live.toggleDevice('mic')"
      >{{ live.micEnabled.value ? '🎙️' : '🔇' }}</button>
      <button
        v-if="isVideo" class="ctrl-btn" :class="{ off: !live.cameraEnabled.value }"
        :disabled="!live.rtcReady.value || live.cameraBusy.value"
        :title="live.cameraEnabled.value ? '关闭摄像头' : '开启摄像头'"
        :aria-label="live.cameraEnabled.value ? '关闭摄像头' : '开启摄像头'"
        @click="live.toggleDevice('camera')"
      >{{ live.cameraEnabled.value ? '📷' : '🚫' }}</button>
      <button class="btn" :disabled="!live.canInteract.value" title="打断数字人当前说话" @click="live.interrupt()">打断</button>
      <div class="text-input">
        <input
          v-model="textDraft" class="input" :disabled="!live.canInteract.value" aria-label="让数字人念出文字"
          placeholder="向数字人发送文字（由数字人念出）" @keydown.enter="sendText"
        />
        <button class="btn" :disabled="!live.canInteract.value || live.sendingText.value || !textDraft.trim()" @click="sendText()">
          {{ live.sendingText.value ? '发送中…' : '发送' }}
        </button>
      </div>
      <button class="btn hangup" title="挂断" :disabled="state === 'ending'" @click="live.hangup()">
        {{ state === 'ending' ? '挂断中…' : connected ? '挂断' : '取消' }}
      </button>
    </div>
    <div v-else class="controls idle-controls">
      <button class="btn ghost" @click="emit('configure')">通话设置</button>
      <button class="btn primary" title="发起通话" :disabled="!live.canStart.value" @click="startCall">
        {{ isVideo ? '发起视频通话' : '发起语音通话' }}
      </button>
    </div>
  </section>
</template>
