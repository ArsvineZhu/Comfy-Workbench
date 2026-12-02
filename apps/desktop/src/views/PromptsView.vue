<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import type { PromptInput, PromptWork, SearchTag } from '../api/types'
import { api, errorText, sendToRun, studio } from '../state/studio'

const works = ref<PromptWork[]>([])
const form = reactive<PromptInput>({ id: null, title: '', positive: '', negative: '', notes: '', linkedAssets: [] })
const query = ref('')
const results = ref<SearchTag[]>([])
const message = ref('')
const busy = ref(false)
let searchTimer: ReturnType<typeof setTimeout> | undefined
let searchVersion = 0
function newWork() { Object.assign(form, { id: null, title: '', positive: '', negative: '', notes: '', linkedAssets: [] }); message.value = '' }
function edit(work: PromptWork) { Object.assign(form, { ...work, linkedAssets: [...work.linkedAssets] }); message.value = '' }
async function refresh() {
  try {
    const [prompts, instances] = await Promise.all([api().prompts(), api().instances()])
    works.value = prompts.works; studio.instances = instances.instances
    if (!studio.activeInstanceUrl) studio.activeInstanceUrl = instances.instances.find(item => item.online)?.url ?? ''
  } catch (error) { message.value = errorText(error) }
}
async function save() {
  busy.value = true
  try {
    const result = await api().savePrompt({ ...form })
    edit(result.work); await refresh(); message.value = '作品已保存'
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
async function remove() {
  if (!form.id || !window.confirm('删除这个提示词作品？')) return
  try { await api().deletePrompt(form.id); newWork(); await refresh(); message.value = '作品已删除' }
  catch (error) { message.value = errorText(error) }
}
async function push() {
  if (!studio.activeInstanceUrl) { message.value = '请先选择在线实例'; return }
  busy.value = true
  try {
    const result = await api().pushPrompt({ instanceUrl: studio.activeInstanceUrl, positive: form.positive, negative: form.negative, title: form.title || null })
    message.value = result.detail || (result.ok ? '已同步至 ComfyUI' : '同步失败')
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
function insert(tag: string) { form.positive = [form.positive.trim().replace(/,\s*$/, ''), tag].filter(Boolean).join(', ') }
watch(query, value => {
  if (searchTimer) clearTimeout(searchTimer)
  const version = ++searchVersion
  if (!value.trim() || !studio.connected) { results.value = []; return }
  searchTimer = setTimeout(async () => {
    try { const response = await api().searchTags(value.trim()); if (version === searchVersion) results.value = response.items }
    catch (error) { if (version === searchVersion) message.value = errorText(error) }
  }, 250)
})
watch(() => studio.draft, draft => {
  if (!draft) return
  Object.assign(form, { ...draft, linkedAssets: [...draft.linkedAssets] }); studio.draft = null
}, { immediate: true })
watch(() => [studio.connected, studio.activeTab], ([connected, tab]) => {
  if (connected && tab === 1) void refresh()
}, { immediate: true })
</script>

<template>
  <section class="view">
    <header class="view-header"><div><h1>提示词</h1><p>整理并使用你的创作灵感</p></div>
      <button type="button" @click="newWork">新建作品</button></header>
    <div class="editor-layout">
      <aside class="work-list" aria-label="提示词作品">
        <button v-for="work in works" :key="work.id" type="button" class="work-item" :class="{ selected: form.id === work.id }" @click="edit(work)">
          <strong>{{ work.title || '未命名作品' }}</strong><span>{{ work.positive || '暂无正向提示词' }}</span>
        </button>
        <p v-if="!works.length" class="muted">还没有保存的作品</p>
      </aside>
      <div class="stack editor">
        <label>标题<input v-model="form.title" type="text" placeholder="作品名称"></label>
        <label>正向提示词<textarea v-model="form.positive" rows="6" placeholder="描述你想要的画面"></textarea></label>
        <label>负向提示词<textarea v-model="form.negative" rows="4" placeholder="描述要避免的内容"></textarea></label>
        <label>备注<textarea v-model="form.notes" rows="3" placeholder="记录灵感或设置"></textarea></label>
        <div class="search-area"><label>查找标签<input v-model="query" type="search" placeholder="搜索中文或英文标签"></label>
          <div v-if="results.length" class="search-results"><button v-for="tag in results" :key="tag.tag" type="button" class="search-result" @click="insert(tag.tag)">
            <span>{{ tag.tag }} <small v-if="tag.chinese">{{ tag.chinese }}</small></span><em v-if="tag.isNsfw" class="nsfw">NSFW</em>
          </button></div></div>
        <label>同步目标<select v-model="studio.activeInstanceUrl"><option value="">选择实例</option>
          <option v-for="instance in studio.instances" :key="instance.id" :value="instance.url" :disabled="!instance.online">{{ instance.name }}{{ instance.online ? '' : '（离线）' }}</option>
        </select></label>
        <div class="actions wrap"><button type="button" class="primary-button" :disabled="busy" @click="save">保存作品</button>
          <button type="button" :disabled="busy" @click="push">同步至 ComfyUI</button><button type="button" @click="sendToRun({ ...form })">去出图</button>
          <button v-if="form.id" type="button" @click="remove">删除作品</button></div>
        <p v-if="message" class="feedback" role="status">{{ message }}</p>
      </div>
    </div>
  </section>
</template>
