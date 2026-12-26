const form = document.querySelector('form')
const input = document.querySelector('input')
const submit = document.querySelector('button')
const result = document.querySelector('output')

form.addEventListener('submit', async event => {
  event.preventDefault()
  if (submit.disabled) return
  const key = input.value.trim()
  if (!/^[\x21-\x7e]{1,512}$/.test(key)) {
    result.textContent = '请粘贴完整的 API Key，检查是否包含空格或多余字符。'
    input.focus()
    return
  }
  input.disabled = submit.disabled = true
  submit.textContent = '保存中…'
  result.textContent = ''
  try {
    await window.desktopSettings.saveViduKey(key)
    input.value = ''
    window.close()
  } catch {
    result.textContent = '无法在本机加密保存密钥，请检查配置目录的写入权限后重试。'
    input.disabled = submit.disabled = false
    submit.textContent = '保存'
    input.focus()
  }
})
