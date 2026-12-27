<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { MAX_PERSONA_CHARS } from '../../../shared/call-input'
import type { useLiveSession } from '../composables/useLiveSession'
import type { BootstrapInfo } from '../api/client'
import { isVoiceUnavailable } from '../utils/voice'
import AvatarPicker from './AvatarPicker.vue'

const props = defineProps<{
  live: ReturnType<typeof useLiveSession>
  bootstrap: BootstrapInfo
  contactName?: string
  modified: boolean
  saving: boolean
  profileNotice: string
}>()

const emit = defineEmits<{ 'go-voices': []; 'save-contact': []; 'update-profile': []; 'restore-profile': []; start: [] }>()
const form = computed(() => props.live.form)
const longKnowledge = computed(() => (form.value.knowledgeText?.trim().length || 0) > 30_000)
const canUpdate = computed(() => !props.saving && !props.live.imageBusy.value && !props.live.imageInvalid.value
  && !longKnowledge.value && !!form.value.persona.trim()
  && !isVoiceUnavailable(props.live.voiceOptions.value.find(option => option.id === form.value.voice)))
const desktop = window.digitalHumanDesktop
const openingSettings = ref(false)
const settingsError = ref('')

async function openViduSettings() {
  if (!desktop || props.bootstrap.provider !== 'vidu' || openingSettings.value) return
  openingSettings.value = true
  settingsError.value = ''
  try {
    await desktop.openViduSettings()
  } catch {
    settingsError.value = '无法打开设置，请从菜单「设置 → Vidu API Key」重试。'
  } finally {
    openingSettings.value = false
  }
}

const more = ref(false)
watch(() => form.value.contactId, () => {
  more.value = Boolean(form.value.knowledgeText || form.value.knowledgeTitle || form.value.knowledgeUri || form.value.greetingInstruction)
})
</script>

<template>
  <div>
    <div v-if="!bootstrap.providerConfigured" class="notice">
      <template v-if="desktop && bootstrap.provider === 'vidu'">
        <div class="card-row">
          <span class="card-main">首次通话前请先设置密钥。</span>
          <button class="btn small primary" :disabled="openingSettings" @click="openViduSettings">配置 Vidu API Key</button>
        </div>
        <div v-if="settingsError" class="field-error" role="alert">{{ settingsError }}</div>
      </template>
      <template v-else>
        请在 <code>.env</code> 中配置
        <code>{{ bootstrap.provider === 'vidu' ? 'VIDU_API_KEY' : 'CUSTOM_LIVE_BASE_URL 和 CUSTOM_LIVE_API_KEY' }}</code>
        后重启应用。
      </template>
    </div>

    <fieldset class="call-settings" :disabled="live.inCall.value">
      <div v-if="form.contactId" class="notice">
        <div class="card-row">
          <span v-if="live.contactMissing.value" class="card-main" role="alert">找不到联系人「{{ contactName }}」，已保留当前设置。</span>
          <span v-else class="card-main">对话将实时保存至「{{ contactName || '所选联系人' }}」</span>
          <button class="btn small ghost" title="保留当前设置，不再自动保存到该联系人" @click="form.contactId = ''">解除关联</button>
        </div>
        <div v-if="modified && !live.inCall.value && !live.contactMissing.value" class="profile-actions">
          <span>{{ longKnowledge ? '档案知识库最多 30000 字' : '档案尚未更新' }}</span>
          <button class="link-btn" :disabled="!canUpdate" @click="emit('update-profile')">{{ saving ? '更新中…' : '更新联系人' }}</button>
          <button class="btn small ghost" :disabled="saving" @click="emit('restore-profile')">恢复档案</button>
        </div>
        <div v-if="profileNotice && !live.contactMissing.value" role="status">{{ profileNotice }}</div>
      </div>
      <div class="field">
        <div class="field-label">通话模式</div>
        <div class="segmented">
          <button :class="{ active: form.callMode === 'audio' }" :aria-pressed="form.callMode === 'audio'" @click="form.callMode = 'audio'">🎙️ 语音通话</button>
          <button :class="{ active: form.callMode === 'video' }" :aria-pressed="form.callMode === 'video'" @click="form.callMode = 'video'">📷 视频通话</button>
        </div>
      </div>
      <div class="field">
        <div class="field-label">数字人形象 <span class="hint">建议使用正面半身照</span></div>
        <AvatarPicker :key="form.contactId" v-model="form.imageUri" @busy="live.imageBusy.value = $event"
          @invalid="live.imageInvalid.value = $event" @preview="live.imagePreview.value = $event" />
      </div>
      <div class="field">
        <label for="persona" class="field-label">人设</label>
        <textarea id="persona" v-model="form.persona" class="textarea" rows="3" :maxlength="MAX_PERSONA_CHARS" placeholder="数字人的身份、性格、语气……" />
      </div>
      <div class="field">
        <div class="field-label">
          <label for="voice">音色</label>
          <button class="link-btn" @click="emit('go-voices')">管理音色 →</button>
        </div>
        <select id="voice" v-model="form.voice" class="select">
          <option v-if="form.voice && !live.voiceOptions.value.some(v => v.id === form.voice)" :value="form.voice">
            {{ form.voice }}（未在目录中找到）
          </option>
          <option v-for="voice in live.voiceOptions.value" :key="voice.id" :value="voice.id" :disabled="isVoiceUnavailable(voice)">
            {{ voice.name }}{{ isVoiceUnavailable(voice) ? '（暂不可用）' : '' }}
          </option>
        </select>
      </div>
      <details class="field" :open="more" @toggle="more = ($event.target as HTMLDetailsElement).open">
        <summary>开场白与知识库 <span class="hint">可选</span></summary>
        <div class="field">
          <label for="greeting" class="field-label">开场白指令</label>
          <input id="greeting" v-model="form.greetingInstruction" class="input" maxlength="2000" placeholder="接通后，先向对方问好" />
        </div>
        <label for="knowledge" class="field-label">知识库 <span class="hint">资料会附加到人设</span></label>
        <input v-model="form.knowledgeTitle" aria-label="资料标题" class="input" style="margin-bottom: 8px" placeholder="资料标题" />
        <div v-if="form.knowledgeUri" class="card-row knowledge-source">
          <span class="card-main">来源 {{ form.knowledgeUri }}</span>
          <button class="link-btn" @click="form.knowledgeUri = ''">移除来源</button>
        </div>
        <textarea id="knowledge" v-model="form.knowledgeText" class="textarea" rows="4" placeholder="粘贴知识库文本内容……" />
        <div v-if="live.prompt.value.prompt.length >= MAX_PERSONA_CHARS * 0.8" class="form-hint">
          人设与知识库合计 {{ live.prompt.value.prompt.length }} / {{ MAX_PERSONA_CHARS }}
        </div>
      </details>
      <div class="field transcription-settings">
        <label class="switch">
          <input v-model="form.enableTranscription" type="checkbox" />
          {{ form.contactId ? '开启实时转写字幕' : '实时转写并保存到本机历史' }}
        </label>
        <button v-if="!form.contactId && form.imageUri && !live.inCall.value" class="link-btn"
          :disabled="live.imageBusy.value || live.imageInvalid.value" @click="emit('save-contact')">保存为联系人</button>
      </div>
    </fieldset>
    <button class="btn primary block" :disabled="!live.canStart.value" @click="emit('start')">
      {{ live.inCall.value ? '通话进行中…' : '发起实时通话' }}
    </button>
    <p class="form-hint" role="status">
      {{ live.inCall.value ? '通话结束后可修改设置' : live.startIssue.value || (form.callMode === 'video' ? '接通时将开启麦克风和摄像头' : '接通时将开启麦克风') }}
    </p>
  </div>
</template>

<style scoped>
.notice .card-main, .notice [role="status"], .knowledge-source { overflow-wrap: anywhere; }
.profile-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 8px; }
.knowledge-source { font-size: 12px; color: var(--text-dim); margin-bottom: 8px; }
</style>
