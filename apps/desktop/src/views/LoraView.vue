<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import type { LoraDetail, LoraItem, LoraProject, TrainPlan } from '../api/types'
import { api, errorText, studio } from '../state/studio'

const projects = ref<LoraProject[]>([])
const selectedName = ref('')
const detail = ref<LoraDetail | null>(null)
const creating = ref(false)
const newProject = reactive<{ name: string; preset: 'locon' | 'lora'; triggerWord: string }>({ name: '', preset: 'locon', triggerWord: '' })
const groupFolder = ref('default')
const targetSteps = ref(1600)
const message = ref('')
const busy = ref(false)
const plan = ref<TrainPlan | null>(null)
const planLabels: Record<string, string> = { preset: '类型', imageCount: '图片数', batchSize: '批次大小', gradAccum: '梯度累积', stepsPerEpoch: '每轮步数', maxTrainEpochs: '训练轮数', totalSteps: '总步数', lrWarmupSteps: '预热步数', saveEveryNEpochs: '保存间隔（轮）', trainConfigPath: '配置文件' }
const selectedProject = computed(() => projects.value.find(project => project.name === selectedName.value))
async function refreshProjects() {
  try {
    projects.value = (await api().projects()).projects
    if (!projects.value.some(project => project.name === selectedName.value)) selectedName.value = projects.value[0]?.name ?? ''
    if (selectedName.value) await loadProject()
    else detail.value = null
  } catch (error) { message.value = errorText(error) }
}
async function loadProject() {
  if (!selectedName.value) { detail.value = null; return }
  try { detail.value = await api().project(selectedName.value); plan.value = detail.value.planSummary }
  catch (error) { message.value = errorText(error) }
}
async function createProject() {
  busy.value = true
  try {
    const result = await api().createProject({ ...newProject })
    creating.value = false; newProject.name = ''; newProject.triggerWord = ''
    selectedName.value = result.project.name; await refreshProjects(); message.value = '项目已创建'
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
async function addAsset() {
  if (!selectedName.value || !studio.loraAssetSha256) return
  busy.value = true
  try {
    await api().saveItem(selectedName.value, { sha256: studio.loraAssetSha256, groupFolder: groupFolder.value, captionOverride: null, excluded: false })
    studio.loraAssetSha256 = ''; await refreshProjects(); message.value = '素材已加入项目'
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
async function saveItem(item: LoraItem) {
  try {
    await api().saveItem(selectedName.value, { sha256: item.sha256, groupFolder: item.groupFolder, captionOverride: item.captionOverride, excluded: item.excluded })
    message.value = '素材设置已保存'
  } catch (error) { message.value = errorText(error); await loadProject() }
}
async function action(kind: 'tag' | 'audit' | 'prepare' | 'plan') {
  if (!selectedName.value) return
  busy.value = true; message.value = '正在处理，请稍候…'
  try {
    if (kind === 'tag') {
      const result = await api().tagProject(selectedName.value)
      message.value = `新增 ${result.newlyTagged}，已缓存 ${result.cachedHits}，失败 ${result.failed}`
    } else if (kind === 'audit') {
      const result = await api().auditProject(selectedName.value)
      if (detail.value) detail.value.auditReport = result.auditReport
      message.value = '审计报告已生成'
    } else if (kind === 'prepare') {
      const result = await api().prepareProject(selectedName.value)
      if (detail.value) detail.value.auditReport = result.auditReport
      message.value = `已准备 ${result.preparedCount} 张图片`
    } else {
      const result = await api().planProject(selectedName.value, selectedProject.value?.preset ?? 'locon', targetSteps.value)
      plan.value = result.plan; message.value = '训练配置已生成'
    }
    if (kind === 'tag') await loadProject()
  } catch (error) { message.value = errorText(error) }
  finally { busy.value = false }
}
watch(selectedName, () => { void loadProject() })
watch(() => [studio.connected, studio.activeTab], ([connected, tab]) => {
  if (connected && tab === 3) void refreshProjects()
}, { immediate: true })
</script>

<template>
  <section class="view">
    <header class="view-header"><div><h1>LoRA 工坊</h1><p>整理素材，准备训练集与配置</p></div>
      <button type="button" @click="creating = !creating">新建 LoRA 项目</button></header>
    <form v-if="creating" class="panel create-project" @submit.prevent="createProject">
      <label>项目名称<input v-model="newProject.name" required placeholder="英文字母、数字或 . _ -"></label>
      <label>类型<select v-model="newProject.preset"><option value="locon">LoCon</option><option value="lora">LoRA</option></select></label>
      <label>触发词<input v-model="newProject.triggerWord" placeholder="触发词"></label>
      <div class="actions"><button type="button" @click="creating = false">取消</button><button type="submit" class="primary-button" :disabled="busy">创建项目</button></div>
    </form>
    <div class="project-bar"><label>当前项目<select v-model="selectedName"><option value="">选择项目</option>
      <option v-for="project in projects" :key="project.name" :value="project.name">{{ project.name }}</option></select></label>
      <span v-if="selectedProject" class="muted">{{ selectedProject.preset.toUpperCase() }} · {{ selectedProject.triggerWord }} · {{ selectedProject.itemCount }} 张</span></div>
    <div v-if="studio.loraAssetSha256" class="notice"><span>待加入素材 {{ studio.loraAssetSha256.slice(0, 12) }}</span>
      <label>分组文件夹<input v-model="groupFolder" type="text"></label><button type="button" :disabled="busy || !selectedName" @click="addAsset">加入项目</button>
      <button type="button" @click="studio.loraAssetSha256 = ''">取消</button></div>
    <template v-if="detail">
      <div class="actions wrap lora-actions"><button type="button" :disabled="busy" @click="action('tag')">DirectML 增量打标</button>
        <button type="button" :disabled="busy" @click="action('audit')">生成审计报告</button>
        <button type="button" :disabled="busy" @click="action('prepare')">准备训练集</button>
        <label class="inline-field">目标步数<input v-model.number="targetSteps" type="number" min="1"></label>
        <button type="button" class="primary-button" :disabled="busy" @click="action('plan')">生成训练配置</button></div>
      <p v-if="message" class="feedback" role="status">{{ message }}</p>
      <div v-if="detail.items.length" class="lora-grid"><article v-for="item in detail.items" :key="item.sha256" class="lora-item">
        <img :src="api().imageUrl(item.imageUrl)" alt="项目素材">
        <div class="stack compact"><p class="tag-preview">{{ Array.isArray(item.tagsPreview) ? item.tagsPreview.join(', ') : item.tagsPreview }}</p>
          <label>分组文件夹<input v-model="item.groupFolder" @change="saveItem(item)"></label>
          <label>自定义描述<textarea :value="item.captionOverride ?? ''" rows="3" placeholder="留空使用标签"
            @change="item.captionOverride = ($event.target as HTMLTextAreaElement).value || null; saveItem(item)"></textarea></label>
          <label class="check"><input v-model="item.excluded" type="checkbox" @change="saveItem(item)">排除</label></div>
      </article></div><p v-else class="muted">从素材与视觉页面将图片加入项目。</p>
      <div v-if="detail.auditReport || plan" class="report-grid">
        <section v-if="detail.auditReport" class="panel"><h2>审计报告</h2><pre class="report">{{ detail.auditReport }}</pre></section>
        <section v-if="plan" class="panel"><h2>训练配置</h2><dl class="plan-list"><template v-for="(value, key) in plan" :key="key">
          <dt>{{ planLabels[key] || key }}</dt><dd>{{ value }}</dd></template></dl></section>
      </div>
    </template><p v-else-if="message" class="feedback" role="status">{{ message }}</p>
    <p v-else-if="!creating" class="muted">新建或选择项目开始整理素材。</p>
  </section>
</template>
