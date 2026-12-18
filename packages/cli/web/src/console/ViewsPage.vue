<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import Button from '../ui/Button.vue';
import Input from '../ui/Input.vue';
import { errorText, useApi, type View } from './api';
import { matches } from './format';
import ViewEditor from './ViewEditor.vue';
import ViewImport from './ViewImport.vue';

const props = defineProps<{ managed: boolean }>();
const api = useApi();
const views = ref<View[]>([]);
const loading = ref(false);
const error = ref('');
const announcement = ref('');
const query = ref('');
const status = ref('');
const editor = ref<{ view?: View; template?: View }>();
const importing = ref(false);
const filtered = computed(() => views.value.filter((view) =>
  matches(query.value, view.name, view.description, view.id) &&
  (!status.value || (view.enabled !== false) === (status.value === 'enabled')),
));

async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    views.value = await api.get<View[]>('/views');
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    loading.value = false;
  }
}

function changed(message: string) {
  editor.value = undefined;
  importing.value = false;
  announcement.value = message;
  void load();
}

onMounted(load);
</script>

<template>
  <header class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h1>角色视图</h1>
      <p class="muted mt-2">为不同角色设置可用的包、动作与服务能力。</p>
    </div>
    <div v-if="props.managed" class="flex flex-wrap gap-2">
      <Button variant="outline" @click="importing = true">导入视图</Button>
      <Button @click="editor = {}">新建视图</Button>
    </div>
  </header>
  <p v-if="announcement" class="notice success" role="status">{{ announcement }}</p>
  <p v-if="error" class="notice error" role="alert">{{ error }}</p>
  <section class="panel" aria-label="视图列表">
    <div class="panel-head">
      <div class="toolbar">
        <label class="field">搜索视图<Input v-model="query" placeholder="名称、描述或 ID" type="search" /></label>
        <label class="field">状态<select v-model="status" class="control">
          <option value="">全部状态</option><option value="enabled">已启用</option><option value="disabled">已停用</option>
        </select></label>
      </div>
      <Button variant="outline" size="sm" :disabled="loading" @click="load">刷新列表</Button>
    </div>
    <p v-if="loading && !views.length" class="empty" role="status">正在读取视图…</p>
    <p v-else-if="!filtered.length" class="empty">{{ error ? '视图列表暂不可用。' : '没有符合条件的角色视图。' }}</p>
    <div v-else class="overflow-x-auto">
      <table class="data-table">
        <thead><tr><th scope="col">视图</th><th scope="col">授权范围</th><th scope="col">服务能力</th><th scope="col">令牌</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="view in filtered" :key="view.id">
            <td class="min-w-44"><span class="font-semibold">{{ view.name }}</span><p v-if="view.description" class="muted mt-1 max-w-xs break-words text-xs">{{ view.description }}</p></td>
            <td class="whitespace-nowrap">{{ view.packageAllowlist.includes('*') ? '全部包' : `${view.packageAllowlist.length} 个整包` }} · {{ view.actionAllowlist.length }} 个单独动作</td>
            <td class="whitespace-nowrap">{{ [view.enableMcp ? 'MCP' : '', view.enableManagement ? '管理 API' : ''].filter(Boolean).join('、') || '无' }}</td>
            <td class="tabular-nums">{{ view.tokenCount }}</td>
            <td><span class="badge" :class="view.enabled !== false ? 'good' : 'neutral'">{{ view.enabled !== false ? '已启用' : '已停用' }}</span></td>
            <td><div class="flex gap-2">
              <Button variant="outline" size="sm" @click="editor = { view }">{{ managed ? '编辑' : '查看' }}</Button>
              <Button v-if="managed" variant="ghost" size="sm" @click="editor = { template: view }">复制</Button>
            </div></td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
  <ViewEditor v-if="editor" :view="editor.view" :template="editor.template" :managed="managed" @close="editor = undefined" @changed="changed" />
  <ViewImport v-if="importing && managed" @close="importing = false" @changed="changed" />
</template>
