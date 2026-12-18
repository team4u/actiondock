<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import Button from '../ui/Button.vue';
import Input from '../ui/Input.vue';
import { errorText, useApi, type Overview, type Token, type View } from './api';
import { formatDate, matches } from './format';
import TokenEditor from './TokenEditor.vue';
import ConnectionPanel from './ConnectionPanel.vue';

defineProps<{ overview?: Overview }>();
const api = useApi();
const views = ref<View[]>([]);
const tokens = ref<Token[]>([]);
const loading = ref(false);
const error = ref('');
const notice = ref('');
const query = ref('');
const viewFilter = ref('');
const statusFilter = ref('');
const selected = ref<string[]>([]);
const editor = ref<{ type: 'create' | 'edit' | 'batch'; token?: Token }>();
const connection = ref<Token>();
const viewById = computed(() => new Map(views.value.map((view) => [view.id, view])));

function state(token: Token) {
  if (!token.enabled) return 'disabled';
  return token.expiresAt && Date.parse(token.expiresAt) <= Date.now() ? 'expired' : 'enabled';
}
const states = { enabled: '已启用', disabled: '已停用', expired: '已过期' };
const filtered = computed(() => tokens.value.filter((token) =>
  matches(query.value, token.name, token.id) && (!viewFilter.value || viewFilter.value === token.viewId) &&
  (!statusFilter.value || statusFilter.value === state(token)),
));
const allSelected = computed(() => filtered.value.length > 0 && filtered.value.every(({ id }) => selected.value.includes(id)));

function togglePage(checked: boolean) {
  const ids = new Set(filtered.value.map(({ id }) => id));
  selected.value = checked ? [...new Set([...selected.value, ...ids])] : selected.value.filter((id) => !ids.has(id));
}

async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const [newTokens, newViews] = await Promise.all([api.get<Token[]>('/tokens'), api.get<View[]>('/views')]);
    tokens.value = newTokens;
    views.value = newViews;
    const ids = new Set(newTokens.map(({ id }) => id));
    selected.value = selected.value.filter((id) => ids.has(id));
    if (viewFilter.value && !viewById.value.has(viewFilter.value)) viewFilter.value = '';
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    loading.value = false;
  }
}

function changed(message: string) {
  editor.value = undefined;
  notice.value = message;
  void load();
}

onMounted(load);
</script>

<template>
  <header class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h1>访问令牌</h1>
      <p class="muted mt-2">按角色视图签发令牌，并为智能体生成连接配置。</p>
    </div>
    <Button :disabled="loading || !views.length" @click="editor = { type: 'create' }">创建令牌</Button>
  </header>
  <p v-if="notice" class="notice success" role="status">{{ notice }}</p>
  <p v-if="error" class="notice error" role="alert">{{ error }}</p>
  <p v-else-if="!loading && !views.length" class="notice">请先<a href="#views" class="font-semibold underline">创建角色视图</a>，再签发令牌。</p>
  <section class="panel" aria-label="令牌列表">
    <div class="panel-head">
      <div class="toolbar">
        <label class="field">搜索令牌<Input v-model="query" type="search" placeholder="名称或 ID" /></label>
        <label class="field">角色视图<select v-model="viewFilter" class="control">
          <option value="">全部视图</option><option v-for="view in views" :key="view.id" :value="view.id">{{ view.name }}</option>
        </select></label>
        <label class="field">状态<select v-model="statusFilter" class="control">
          <option value="">全部状态</option><option v-for="(label, key) in states" :key="key" :value="key">{{ label }}</option>
        </select></label>
      </div>
      <Button variant="outline" size="sm" :disabled="loading" @click="load">刷新列表</Button>
    </div>
    <div v-if="selected.length" class="flex flex-wrap items-center gap-3 border-b border-border bg-accent px-5 py-3">
      <p role="status">已选择 {{ selected.length }} 个令牌（含其他筛选结果中的选择）</p>
      <Button variant="outline" size="sm" @click="editor = { type: 'batch' }">批量调整</Button>
      <Button variant="ghost" size="sm" @click="selected = []">清除选择</Button>
    </div>
    <p v-if="loading && !tokens.length" class="empty" role="status">正在读取令牌…</p>
    <p v-else-if="!filtered.length" class="empty">{{ error ? '令牌列表暂不可用。' : '没有符合条件的访问令牌。' }}</p>
    <div v-else class="overflow-x-auto">
      <table class="data-table">
        <thead><tr>
          <th scope="col"><input type="checkbox" aria-label="选择筛选结果中的全部令牌" :checked="allSelected" @change="togglePage(($event.target as HTMLInputElement).checked)"></th>
          <th scope="col">令牌名称</th><th scope="col">角色视图</th><th scope="col">状态</th>
          <th scope="col">有效期</th><th scope="col">最近使用</th><th scope="col">操作</th>
        </tr></thead>
        <tbody>
          <tr v-for="token in filtered" :key="token.id">
            <td><input v-model="selected" type="checkbox" :value="token.id" :aria-label="`选择令牌 ${token.name}`"></td>
            <td class="min-w-40"><span class="font-semibold">{{ token.name }}</span><p class="muted mt-1 max-w-48 break-all font-mono text-xs">{{ token.id }}</p></td>
            <td>{{ viewById.get(token.viewId)?.name ?? token.viewId }}</td>
            <td><span class="badge" :class="state(token) === 'enabled' ? 'good' : state(token) === 'expired' ? 'caution' : 'neutral'">{{ states[state(token)] }}</span></td>
            <td class="whitespace-nowrap tabular-nums">{{ token.expiresAt ? formatDate(token.expiresAt) : '长期有效' }}</td>
            <td class="whitespace-nowrap tabular-nums">{{ formatDate(token.lastUsedAt) }}</td>
            <td><div class="flex gap-2">
              <Button variant="outline" size="sm" @click="connection = token">连接与复制</Button>
              <Button variant="ghost" size="sm" @click="editor = { type: 'edit', token }">编辑</Button>
            </div></td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
  <TokenEditor v-if="editor" :type="editor.type" :token="editor.token" :ids="selected" :views="views"
    @close="editor = undefined" @changed="changed" />
  <ConnectionPanel v-if="connection" :token="connection" :view="viewById.get(connection.viewId)" :overview="overview"
    @close="connection = undefined" />
</template>
