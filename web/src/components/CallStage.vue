<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { useLiveSession } from '../composables/useLiveSession'

const props = defineProps<{
  live: ReturnType<typeof useLiveSession>
}>()

const live = computed(() => props.live)
const remoteVideo = ref<HTMLVideoElement | null>(null)
const localVideo = ref<HTMLVideoElement | null>(null)
const transcriptBox = ref<HTMLElement | null>(null)
const textDraft = ref('')
const elapsed = ref(0)
let timer: number | null = null

watch(
  () => props.live.transcripts.value.length,
  () => {
    const box = transcriptBox.value
    if (box) box.scrollTop = box.scrollHeight
  },
)

const stateText: Record<string, string> = {
  idle: '待开始',
  creating: '正在创建通话…',
  connecting_signal: '正在建立信令…',
  joining_rtc: '正在加入 RTC 通道…',
  waiting_ready: '数字人渲染准备中…',
  ready: '通话中',
  ending: '正在挂断…',
  ended: '已结束',
  failed: '发起失败',
}

const showStage = computed(() => !['idle', 'ended', 'failed'].includes(props.live.state.value))
const isVideo = computed(() => props.live.form.callMode === 'video')

watch(
  () => props.live.inCall.value,
  active => {
    if (active) {
      elapsed.value = 0
      timer = window.setInterval(() => {
        elapsed.value += 1
      }, 1000)
    } else if (timer != null) {
      window.clearInterval(timer)
      timer = null
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  if (timer != null) window.clearInterval(timer)
})

function formatDuration(seconds: number) {
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

async function startCall() {
  await props.live.start(remoteVideo.value, localVideo.value)
}

async function toggleMic() {
  try {
    await props.live.setMicEnabled(!props.live.micEnabled.value)
  } catch {
    // 错误已写入 errorText 与转写
  }
}

async function toggleCamera() {
  try {
    await props.live.setCameraEnabled(!props.live.cameraEnabled.value)
  } catch {
    // 错误已写入 errorText 与转写
  }
}

function sendText() {
  const content = textDraft.value.trim()
  if (!content) return
  props.live.sendText(content)
  textDraft.value = ''
}
</script>

<template>
  <section class="stage">
    <div class="stage-view">
      <video
        v-show="isVideo && showStage"
        ref="remoteVideo"
        class="stage-video"
        autoplay
        playsinline
      />
      <video
        v-show="isVideo && showStage"
        ref="localVideo"
        class="local-video"
        autoplay
        playsinline
        muted
      />

      <div v-if="!isVideo || !showStage" class="stage-idle">
        <div class="avatar-ring" :data-speaking="String(live.state.value === 'ready')">
          <div class="inner">
            <img v-if="live.form.imageUri" :src="live.form.imageUri" alt="数字人形象" />
            <span v-else class="placeholder">👤</span>
          </div>
        </div>
        <div style="text-align: center">
          <div style="font-size: 16px; font-weight: 600">
            {{ stateText[live.state.value] || live.state.value }}
          </div>
          <div v-if="live.inCall.value" style="margin-top: 6px; font-size: 13px; color: var(--text-faint)">
            通话时长 {{ formatDuration(elapsed) }}
          </div>
          <div v-else style="margin-top: 6px; font-size: 13px; color: var(--text-faint)">
            在左侧配置形象与人设后发起通话
          </div>
        </div>
      </div>

      <div class="stage-meta" v-if="showStage">
        <span class="chip">模式：{{ isVideo ? '视频' : '语音' }}</span>
        <span v-if="live.session?.value?.liveId" class="chip">Live {{ live.session.value.liveId.slice(0, 8) }}…</span>
        <span v-if="live.inCall.value" class="chip">{{ formatDuration(elapsed) }}</span>
        <span class="chip" :style="{ color: live.wsReady.value ? 'var(--ok)' : 'var(--text-faint)' }">
          信令 {{ live.wsReady.value ? '已连接' : '未连接' }}
        </span>
      </div>
    </div>

    <div v-if="live.errorText.value" class="error-banner">{{ live.errorText.value }}</div>

    <div class="transcript" ref="transcriptBox">
      <div
        v-for="item in live.transcripts.value"
        :key="item.id"
        class="tr-line"
        :data-role="item.role"
      >
        <span class="tr-role">{{ item.role === 'avatar' ? '数字人' : item.role === 'user' ? '我' : '系统' }}</span>
        <span class="tr-text">{{ item.text }}</span>
      </div>
    </div>

    <div class="controls">
      <button
        class="ctrl-btn"
        :class="{ off: !live.micEnabled.value }"
        :disabled="!live.rtcReady.value"
        :title="live.micEnabled.value ? '关闭麦克风' : '开启麦克风'"
        @click="toggleMic"
      >
        {{ live.micEnabled.value ? '🎙️' : '🔇' }}
      </button>
      <button
        v-if="isVideo"
        class="ctrl-btn"
        :class="{ off: !live.cameraEnabled.value }"
        :disabled="!live.rtcReady.value"
        :title="live.cameraEnabled.value ? '关闭摄像头' : '开启摄像头'"
        @click="toggleCamera"
      >
        {{ live.cameraEnabled.value ? '📷' : '🚫' }}
      </button>
      <button
        class="ctrl-btn"
        :disabled="!live.canInteract.value"
        title="打断数字人当前说话"
        @click="live.interrupt()"
      >
        ✋
      </button>
      <div class="text-input">
        <input
          v-model="textDraft"
          class="input"
          :disabled="!live.canInteract.value"
          placeholder="向数字人发送文字（由数字人念出）"
          @keydown.enter="sendText"
        />
        <button class="btn" :disabled="!live.canInteract.value || !textDraft.trim()" @click="sendText">发送</button>
      </div>
      <button
        v-if="live.inCall.value"
        class="ctrl-btn hangup"
        title="挂断"
        @click="live.hangup()"
      >
        📵
      </button>
      <button v-else class="ctrl-btn" style="background: var(--accent-strong); border-color: transparent" title="发起通话" :disabled="!live.canStart.value" @click="startCall">
        📞
      </button>
    </div>
  </section>
</template>
