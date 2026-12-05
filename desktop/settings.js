const form = document.querySelector('form')
const input = document.querySelector('input')
const submit = document.querySelector('button')
const result = document.querySelector('output')

form.addEventListener('submit', async event => {
  event.preventDefault()
  submit.disabled = true
  result.textContent = ''
  try {
    await window.desktopSettings.saveViduKey(input.value)
    input.value = ''
    result.textContent = '已保存'
    window.close()
  } catch (error) {
    result.textContent = error.message
  } finally {
    submit.disabled = false
  }
})
