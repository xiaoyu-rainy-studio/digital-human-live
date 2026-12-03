<script setup lang="ts">
import { ref } from 'vue'
import { api, getToken, setToken } from '../api/client'

const emit = defineEmits<{ (e: 'unlocked'): void }>()

const token = ref(getToken())
const errorText = ref('')
const checking = ref(false)

async function unlock() {
  errorText.value = ''
  const value = token.value.trim()
  if (!value) {
    errorText.value = '请输入访问口令'
    return
  }
  checking.value = true
  const previous = getToken()
  setToken(value)
  try {
    await api('/api/live/sessions?limit=1')
    emit('unlocked')
  } catch (error: any) {
    setToken(previous)
    errorText.value = error?.message || '口令校验失败'
  } finally {
    checking.value = false
  }
}
</script>

<template>
  <div class="gate">
    <div class="gate-card">
      <div class="lock">🔒</div>
      <h2>本服务已开启访问口令</h2>
      <p>
        服务端通过 <code>ACCESS_TOKEN</code> 开启了口令校验。<br />
        输入部署时设置的访问口令即可开始使用。
      </p>
      <div class="field">
        <input
          v-model="token"
          class="input"
          type="password"
          placeholder="访问口令"
          autocomplete="current-password"
          @keydown.enter="unlock"
        />
      </div>
      <div v-if="errorText" class="error-banner" style="margin: 0 0 12px">{{ errorText }}</div>
      <button class="btn primary block" :disabled="checking" @click="unlock">
        {{ checking ? '校验中…' : '进入' }}
      </button>
    </div>
  </div>
</template>
