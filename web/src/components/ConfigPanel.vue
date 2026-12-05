<script setup lang="ts">
import { computed, ref } from 'vue'
import type { useLiveSession } from '../composables/useLiveSession'
import type { BootstrapInfo } from '../api/client'
import { compressAvatarImage } from '../utils/media'

const props = defineProps<{
  live: ReturnType<typeof useLiveSession>
  bootstrap: BootstrapInfo | null
}>()

const emit = defineEmits<{ (e: 'go-voices' | 'provider-configured'): void }>()

const live = computed(() => props.live)
const form = computed(() => props.live.form)
const imageError = ref('')
const imageInput = ref<HTMLInputElement | null>(null)
const desktop = window.digitalHumanDesktop
const viduKey = ref('')
const savingKey = ref(false)
const keyStatus = ref('')

async function saveKey() {
  if (!desktop || savingKey.value) return
  savingKey.value = true
  keyStatus.value = ''
  try {
    await desktop.saveViduKey(viduKey.value)
    viduKey.value = ''
    keyStatus.value = '已保存 Vidu API Key'
    emit('provider-configured')
  } catch (error) {
    keyStatus.value = error instanceof Error ? error.message : '保存密钥失败'
  } finally {
    savingKey.value = false
  }
}

async function onImageFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  imageError.value = ''
  try {
    form.value.imageUri = await compressAvatarImage(file)
  } catch (error: any) {
    imageError.value = error?.message || '图片处理失败'
  }
}

function clearImage() {
  form.value.imageUri = ''
  imageError.value = ''
}

const canStart = computed(() => Boolean(form.value.persona.trim() && form.value.imageUri) && live.value.canStart.value)
</script>

<template>
  <div>
    <details v-if="desktop && bootstrap?.provider === 'vidu'" :open="!bootstrap.providerConfigured" class="notice">
      <summary>设置 Vidu API Key</summary>
      <form @submit.prevent="saveKey">
        <label class="field">
          <span class="field-label">Vidu API Key</span>
          <input v-model="viduKey" class="input" type="password" autocomplete="off" maxlength="512" required />
        </label>
        <button class="btn small" type="submit" :disabled="savingKey || !viduKey.trim() || live.inCall.value">保存密钥</button>
        <div v-if="keyStatus" role="status">{{ keyStatus }}</div>
      </form>
    </details>
    <div v-else-if="bootstrap && !bootstrap.providerConfigured" class="notice">
      上游 API Key 尚未配置：请在服务端 <code>.env</code> 中设置
      <code>{{ bootstrap.provider === 'vidu' ? 'VIDU_API_KEY' : 'CUSTOM_LIVE_API_KEY' }}</code>
      后重启服务，否则无法发起通话。
    </div>

    <div class="field">
      <div class="field-label">通话模式</div>
      <div class="segmented">
        <button :class="{ active: form.callMode === 'audio' }" @click="form.callMode = 'audio'">🎙️ 语音通话</button>
        <button :class="{ active: form.callMode === 'video' }" @click="form.callMode = 'video'">📷 视频通话</button>
      </div>
    </div>

    <div class="field">
      <div class="field-label">
        数字人形象
        <span class="hint">正半身照效果更佳</span>
      </div>
      <div class="avatar-picker">
        <label class="avatar-preview" title="点击上传图片">
          <img v-if="form.imageUri" :src="form.imageUri" alt="形象预览" />
          <span v-else>上传</span>
          <input ref="imageInput" type="file" accept="image/*" style="display: none" @change="onImageFile" />
        </label>
        <div style="flex: 1; min-width: 0">
          <textarea
            v-model="form.imageUri"
            class="textarea"
            style="min-height: 84px; font-size: 12px"
            placeholder="上传图片，或直接粘贴公网图片地址 https://…"
          />
          <div style="display: flex; gap: 8px; margin-top: 6px">
            <button class="btn small" @click="imageInput?.click()">选择图片</button>
            <button v-if="form.imageUri" class="btn small ghost" @click="clearImage">清除</button>
          </div>
          <div v-if="imageError" style="color: var(--danger); font-size: 12px; margin-top: 6px">{{ imageError }}</div>
        </div>
      </div>
    </div>

    <div class="field">
      <div class="field-label">人设（Persona）</div>
      <textarea
        v-model="form.persona"
        class="textarea"
        rows="4"
        placeholder="数字人的身份、性格、语气……"
      />
    </div>

    <div class="field">
      <div class="field-label">
        音色
        <a class="hint" style="cursor: pointer; color: var(--accent)" @click="emit('go-voices')">管理 / 克隆音色 →</a>
      </div>
      <select v-model="form.voice" class="select">
        <option v-for="voice in live.voiceOptions.value" :key="voice.id" :value="voice.id">
          {{ voice.name }}（{{ voice.id }}）
        </option>
      </select>
    </div>

    <div class="field">
      <div class="field-label">开场白指令 <span class="hint">可选，数字人接通后先说什么</span></div>
      <input v-model="form.greetingInstruction" class="input" placeholder="例：你好呀，很高兴见到你" />
    </div>

    <div class="field">
      <div class="field-label">知识库 <span class="hint">可选，最多 12000 字，会附加到人设</span></div>
      <input v-model="form.knowledgeTitle" class="input" style="margin-bottom: 8px" placeholder="资料标题" />
      <textarea v-model="form.knowledgeText" class="textarea" rows="4" placeholder="粘贴知识库文本内容……" />
    </div>

    <div class="field" style="display: flex; align-items: center; justify-content: space-between">
      <label class="switch">
        <input v-model="form.enableTranscription" type="checkbox" />
        开启实时转写字幕
      </label>
    </div>

    <button class="btn primary block" :disabled="!canStart" @click="live.start()">
      {{ live.canStart.value ? '发起实时通话' : '通话进行中…' }}
    </button>
    <p style="color: var(--text-faint); font-size: 12px; line-height: 1.6; margin-top: 10px">
      提示：从「联系人」页签选择角色可一键带入人设与形象；通话结束后可在「历史」查看时长记录。
    </p>
  </div>
</template>
