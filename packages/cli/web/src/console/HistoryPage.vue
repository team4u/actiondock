<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import Button from '../ui/Button.vue';
import Input from '../ui/Input.vue';
import { errorText, useApi, type Audit, type Page, type Run, type Token, type View } from './api';
import { formatDate } from './format';

const props = defineProps<{ route: 'runs' | 'audit'; managed: boolean; local?: boolean }>();
const audit = computed(() => props.route === 'audit');
const api = useApi();
const limit = 25;
const offset = ref(0);
const hasMore = ref(false);
const runs = ref<Run[]>([]);
const entries = ref<Audit[]>([]);
const views = ref<View[]>([]);
const tokens = ref<Token[]>([]);
const loading = ref(false);
const error = ref('');
const filterError = ref('');
const operation = ref('');
const target = ref('');
const result = ref('');
const since = ref('');
const until = ref('');
const view = ref('');
const tokenId = ref('');
const status = ref('');
const includeUnowned = ref(false);
const canIncludeUnowned = computed(() => props.managed && props.local === true);
watch(tokenId, (value) => { if (value.trim()) includeUnowned.value = false; });
let appliedFilters = new URLSearchParams();
const statuses: Record<string, string> = {
  running: '运行中', success: '成功', failed: '失败', cancelled: '已取消', timed_out: '超时', interrupted: '已中断',
};

function applyFilters() {
  const filters = new URLSearchParams();
  if (audit.value) {
    if (since.value && until.value && since.value > until.value) {
      error.value = '开始时间必须早于或等于结束时间。';
      return;
    }
    if (operation.value.trim()) filters.set('operation', operation.value.trim());
    if (target.value.trim()) filters.set('target', target.value.trim());
    if (result.value.trim()) filters.set('result', result.value.trim());
    if (since.value) filters.set('since', new Date(since.value).toISOString());
    if (until.value) filters.set('until', new Date(until.value).toISOString());
  } else {
    if (view.value) filters.set('view', view.value);
    if (tokenId.value.trim()) filters.set('tokenId', tokenId.value.trim());
    if (status.value) filters.set('status', status.value);
    if (canIncludeUnowned.value && includeUnowned.value && !filters.has('tokenId')) filters.set('includeUnowned', 'true');
  }
  void load(0, filters);
}

async function load(nextOffset: number, filters = appliedFilters) {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  const params = new URLSearchParams(filters);
  if (!canIncludeUnowned.value) params.delete('includeUnowned');
  params.set('limit', String(limit));
  params.set('offset', String(nextOffset));
  try {
    if (audit.value) {
      const page = await api.get<Page<Audit>>(`/audit?${params}`);
      entries.value = page.items;
      hasMore.value = page.hasMore;
    } else {
      const page = await api.get<Page<Run>>(`/runs?${params}`);
      runs.value = page.items;
      hasMore.value = page.hasMore;
    }
    appliedFilters = filters;
    offset.value = nextOffset;
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    loading.value = false;
  }
}

function metadata(value: unknown): string {
  if (value == null || value === '') return '无';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function runOrigin(value: unknown) {
  if (typeof value !== 'object' || value === null) return typeof value === 'string' ? `${value} · 未归属` : '未归属';
  const { channel, viewName, tokenId } = value as Record<string, unknown>;
  return [channel, viewName, typeof tokenId === 'string' && tokenId ? tokenId : '未归属'].filter((part) => typeof part === 'string' && part).join(' · ');
}

onMounted(() => {
  void load(0);
  if (audit.value) return;
  void api.get<View[]>('/views').then((items) => { views.value = items; }).catch((cause) => { filterError.value = errorText(cause); });
  if (props.managed) void api.get<Token[]>('/tokens').then((items) => { tokens.value = items; }).catch((cause) => { filterError.value = errorText(cause); });
});
</script>

<template>
  <header>
    <h1>{{ audit ? '操作审计' : '运行记录' }}</h1>
    <p class="muted mt-2">{{ audit ? '查看控制台管理操作及结果。' : '按视图、令牌或状态查询动作运行元数据。' }}</p>
  </header>
  <p v-if="error" class="notice error" role="alert">{{ error }}</p>
  <p v-if="filterError" class="notice warning" role="alert">筛选选项读取失败。{{ filterError }}</p>
  <section class="panel" :aria-label="audit ? '审计列表' : '运行列表'">
    <div class="panel-head">
      <form v-if="audit" class="toolbar" @submit.prevent="applyFilters">
        <label class="field">操作<Input v-model="operation" type="search" placeholder="全部操作" :disabled="loading" /></label>
        <label class="field">目标<Input v-model="target" type="search" placeholder="全部目标" :disabled="loading" /></label>
        <label class="field">结果<Input v-model="result" type="search" placeholder="全部结果" :disabled="loading" /></label>
        <label class="field">开始时间<Input v-model="since" type="datetime-local" :disabled="loading" /></label>
        <label class="field">结束时间<Input v-model="until" type="datetime-local" :disabled="loading" /></label>
        <Button type="submit" variant="outline" :disabled="loading">应用筛选</Button>
      </form>
      <form v-else class="toolbar" @submit.prevent="applyFilters">
        <label class="field">角色视图<select v-model="view" class="control" :disabled="loading">
          <option value="">全部视图</option>
          <option v-if="!views.some(({ name }) => name === 'default')" value="default">default</option>
          <option v-for="item in views" :key="item.id" :value="item.name">{{ item.name }}</option>
        </select></label>
        <label class="field">令牌 ID<Input v-model="tokenId" list="run-token-ids" type="search" placeholder="全部令牌" :disabled="loading" /></label>
        <datalist id="run-token-ids"><option v-for="token in tokens" :key="token.id" :value="token.id">{{ token.name }}</option></datalist>
        <label class="field">状态<select v-model="status" class="control" :disabled="loading">
          <option value="">全部状态</option><option v-for="(label, key) in statuses" :key="key" :value="key">{{ label }}</option>
        </select></label>
        <label v-if="canIncludeUnowned" class="check min-h-9"><input v-model="includeUnowned" type="checkbox" :disabled="loading || !!tokenId.trim()">包含旧记录</label>
        <Button type="submit" variant="outline" :disabled="loading">应用筛选</Button>
      </form>
      <Button variant="outline" size="sm" :disabled="loading" @click="load(offset)">刷新列表</Button>
    </div>
    <p v-if="loading && !runs.length && !entries.length" class="empty" role="status">正在读取记录…</p>
    <p v-else-if="audit ? !entries.length : !runs.length" class="empty">{{ error ? '记录暂不可用。' : '没有符合条件的记录。' }}</p>
    <div v-else class="overflow-x-auto">
      <table v-if="audit" class="data-table">
        <thead><tr><th scope="col">时间</th><th scope="col">操作</th><th scope="col">目标</th><th scope="col">结果</th><th scope="col">详情</th></tr></thead>
        <tbody>
          <tr v-for="entry in entries" :key="entry.id">
            <td class="whitespace-nowrap tabular-nums">{{ formatDate(entry.at) }}</td>
            <td class="font-semibold">{{ entry.operation }}</td><td class="break-all">{{ entry.target }}</td>
            <td><span class="badge">{{ entry.result }}</span></td>
            <td class="max-w-sm break-all">{{ metadata(entry.detail) }}</td>
          </tr>
        </tbody>
      </table>
      <table v-else class="data-table">
        <thead><tr><th scope="col">动作 / 运行 ID</th><th scope="col">状态</th><th scope="col">开始时间</th><th scope="col">耗时</th><th scope="col">来源</th></tr></thead>
        <tbody>
          <tr v-for="run in runs" :key="run.id">
            <td class="min-w-48"><p class="font-semibold break-all">{{ run.packageId }}/{{ run.actionId }}</p><p class="muted mt-1 font-mono text-xs break-all">{{ run.id }}</p></td>
            <td><span class="badge" :class="run.status === 'success' ? 'good' : run.status === 'running' ? '' : 'caution'">{{ statuses[run.status] ?? run.status }}</span></td>
            <td class="whitespace-nowrap tabular-nums">{{ formatDate(run.startedAt) }}</td>
            <td class="whitespace-nowrap tabular-nums">{{ run.durationMs == null ? '无' : `${run.durationMs} 毫秒` }}</td>
            <td class="max-w-xs break-all">{{ runOrigin(run.origin) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3">
      <p class="muted text-xs" role="status">{{ loading ? '正在读取记录…' : `第 ${Math.floor(offset / limit) + 1} 页` }}</p>
      <div class="flex gap-2">
        <Button variant="outline" size="sm" :disabled="loading || offset === 0" @click="load(Math.max(0, offset - limit))">上一页</Button>
        <Button variant="outline" size="sm" :disabled="loading || !hasMore" @click="load(offset + limit)">下一页</Button>
      </div>
    </div>
  </section>
</template>
