<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import Button from '../ui/Button.vue';
import Input from '../ui/Input.vue';
import Modal from '../ui/Modal.vue';
import { errorText, useApi, type Catalog, type View, type ViewDraft } from './api';
import { matches } from './format';

const props = defineProps<{ view?: View; template?: View; managed: boolean }>();
const emit = defineEmits<{ close: []; changed: [message: string] }>();
const api = useApi();
const source = props.view ?? props.template;
const draft = reactive<ViewDraft>({
  name: props.view?.name ?? '', description: source?.description ?? '',
  packageAllowlist: [...(source?.packageAllowlist ?? [])],
  actionAllowlist: [...(source?.actionAllowlist ?? [])],
  enableMcp: source?.enableMcp ?? true, enableManagement: source?.enableManagement ?? false,
  enabled: source?.enabled !== false,
});
const title = props.view ? (props.managed ? '编辑角色视图' : '查看角色视图') : props.template ? '复制角色视图' : '新建角色视图';
const catalog = ref<Catalog>();
const error = ref('');
const catalogError = ref('');
const busy = ref(false);
const query = ref('');
const confirmation = ref(false);
const preview = ref<{ signature: string; actions: { id: string }[] }>();
const allPackages = computed(() => draft.packageAllowlist.includes('*'));
const validPreview = computed(() => preview.value?.signature === JSON.stringify(payload()) ? preview.value : undefined);
const groups = computed(() => {
  const lookup = new Map<string, { id: string; name?: string; actions: Catalog['actions'] }>();
  for (const pkg of catalog.value?.packages ?? []) lookup.set(pkg.id, { ...pkg, actions: [] });
  for (const action of catalog.value?.actions ?? []) {
    const packageId = action.packageId ?? action.id.slice(0, action.id.lastIndexOf('/'));
    const group = lookup.get(packageId) ?? { id: packageId, actions: [] };
    group.actions.push(action);
    lookup.set(packageId, group);
  }
  return [...lookup.values()].map((group) => ({
    ...group,
    shown: matches(query.value, group.id, group.name)
      ? group.actions
      : group.actions.filter((action) => matches(query.value, action.id, action.actionId, action.description)),
  })).filter((group) => group.shown.length || matches(query.value, group.id, group.name));
});
const missingPackages = computed(() => {
  const present = new Set(catalog.value?.packages.map(({ id }) => id));
  return draft.packageAllowlist.filter((id) => id !== '*' && !present.has(id));
});
const missingActions = computed(() => {
  const present = new Set(catalog.value?.actions.map(({ id }) => id));
  return draft.actionAllowlist.filter((id) => !present.has(id));
});

async function loadCatalog() {
  catalogError.value = '';
  try { catalog.value = await api.get<Catalog>('/catalog'); }
  catch (cause) { catalogError.value = errorText(cause); }
}

function selectCurrentActions(actions: Catalog['actions']) {
  draft.actionAllowlist = [...new Set([...draft.actionAllowlist, ...actions.map(({ id }) => id)])];
}

function clearCurrentActions(actions: Catalog['actions']) {
  const ids = new Set(actions.map(({ id }) => id));
  draft.actionAllowlist = draft.actionAllowlist.filter((id) => !ids.has(id));
}

function payload(): ViewDraft {
  return { ...draft, name: draft.name.trim(), description: draft.description?.trim() };
}

async function submit(action: 'save' | 'preview' | 'delete') {
  if (busy.value || !props.managed) return;
  const view = props.view;
  const data = payload();
  if (action === 'delete' && (!view || view.tokenCount > 0)) return;
  if (action !== 'delete' && !data.name) {
    error.value = '请输入视图名称。';
    return;
  }
  const url = view ? `/views/${encodeURIComponent(view.id)}` : '/views';
  busy.value = true;
  error.value = '';
  try {
    if (action === 'preview') {
      preview.value = undefined;
      const result = await api.post<{ actions: { id: string }[] }>('/preview', data);
      preview.value = { signature: JSON.stringify(data), actions: result.actions };
    } else if (action === 'delete') {
      await api.remove(url);
      emit('changed', '视图已删除。');
    } else {
      if (view) await api.put(url, { ...data, revision: view.revision });
      else await api.post('/views', data);
      emit('changed', view ? '视图已更新。' : '视图已创建。');
    }
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

onMounted(() => { if (props.managed) void loadCatalog(); });
</script>

<template>
  <Modal :title="title" :busy="busy" wide @close="emit('close')">
    <form class="grid gap-5" @submit.prevent="submit('save')">
      <fieldset class="grid gap-4" :disabled="busy || !managed || confirmation">
        <div class="grid gap-4 sm:grid-cols-2">
          <label class="field">视图名称<Input v-model="draft.name" :readonly="!!view" required /></label>
          <label class="field">描述<Input v-model="draft.description" placeholder="可选" /></label>
        </div>
        <div class="flex flex-wrap gap-x-6 gap-y-2">
          <label class="check"><input v-model="draft.enabled" type="checkbox">启用视图</label>
          <label class="check"><input v-model="draft.enableMcp" type="checkbox">允许 MCP</label>
          <label class="check"><input v-model="draft.enableManagement" type="checkbox">允许管理 API</label>
        </div>
        <section class="rounded-lg border border-border" aria-label="授权范围">
          <header class="panel-head">
            <div>
              <h3>授权范围</h3>
              <p v-if="managed" class="muted mt-1 text-xs">整包授权涵盖包级能力和未来新增动作。全选当前动作只添加此刻的动作清单。</p>
            </div>
            <label v-if="managed" class="check"><input v-model="draft.packageAllowlist" type="checkbox" value="*">授权全部包</label>
          </header>
          <div v-if="managed" class="grid gap-3 p-4">
            <p v-if="allPackages" class="notice" role="status">已授权全部包。下方可保留独立规则，在关闭全部包授权后继续生效。</p>
            <p v-if="catalogError" class="notice error" role="alert">{{ catalogError }} <Button variant="outline" size="sm" @click="loadCatalog">刷新目录</Button></p>
            <p v-else-if="!catalog" class="muted" role="status">正在读取动作目录…</p>
            <template v-else>
              <label class="field">筛选授权目录<Input v-model="query" type="search" placeholder="包名、动作或描述" /></label>
              <p v-if="!groups.length" class="muted">没有符合条件的包或动作。</p>
              <div v-else class="max-h-80 divide-y divide-border overflow-auto rounded-md border border-border">
                <details v-for="group in groups" :key="group.id" :open="query.trim() ? true : undefined" class="p-3">
                  <summary class="rounded-sm font-medium">
                    {{ group.name || group.id || '未分组动作' }}
                    <span v-if="group.name && group.name !== group.id" class="muted font-mono text-xs">{{ group.id }}</span>
                    <span class="muted ml-2 text-xs">{{ group.actions.length }} 个动作</span>
                    <span v-if="draft.packageAllowlist.includes(group.id)" class="badge ml-2">整包授权</span>
                    <span v-else-if="group.actions.some(({ id }) => draft.actionAllowlist.includes(id))" class="badge ml-2">单独授权</span>
                  </summary>
                  <div class="mt-3 grid gap-2 pl-4">
                    <div class="flex flex-wrap items-center gap-2">
                      <label v-if="group.id" class="check mr-2"><input v-model="draft.packageAllowlist" :value="group.id" type="checkbox">整包授权</label>
                      <Button variant="outline" size="sm" :disabled="!group.actions.length" @click="selectCurrentActions(group.actions)">全选当前动作</Button>
                      <Button variant="ghost" size="sm" :disabled="!group.actions.length" @click="clearCurrentActions(group.actions)">清除单独授权</Button>
                    </div>
                    <label v-for="action in group.shown" :key="action.id" class="check items-start py-0.5">
                      <input v-model="draft.actionAllowlist" :value="action.id" type="checkbox">
                      <span><code class="text-xs break-all">{{ action.id }}</code><span v-if="action.description" class="muted block text-xs">{{ action.description }}</span></span>
                    </label>
                  </div>
                </details>
              </div>
            </template>
            <div v-if="missingPackages.length || missingActions.length" class="grid gap-2">
              <h3 class="text-sm">{{ catalog ? '目录外的已有规则' : '已有规则' }}</h3>
              <label v-for="id in missingPackages" :key="`pkg-${id}`" class="check"><input v-model="draft.packageAllowlist" :value="id" type="checkbox"><code class="break-all">{{ id }}</code>（整包）</label>
              <label v-for="id in missingActions" :key="`action-${id}`" class="check"><input v-model="draft.actionAllowlist" :value="id" type="checkbox"><code class="break-all">{{ id }}</code></label>
            </div>
          </div>
          <div v-else class="grid gap-2 p-4">
            <p>整包授权 <span class="muted">{{ allPackages ? '全部包' : draft.packageAllowlist.join('、') || '无' }}</span></p>
            <p class="break-all">单独授权 <span class="muted">{{ draft.actionAllowlist.join('、') || '无' }}</span></p>
          </div>
        </section>
      </fieldset>
      <section v-if="validPreview" class="grid gap-2 rounded-lg border border-border p-4" aria-live="polite">
        <h3>授权预览 · {{ validPreview.actions.length }} 个动作</h3>
        <ul v-if="validPreview.actions.length" class="grid max-h-40 gap-1 overflow-auto font-mono text-xs break-all sm:grid-cols-2">
          <li v-for="action in validPreview.actions" :key="action.id">{{ action.id }}</li>
        </ul>
        <p v-else class="muted">当前草案未授权目录中的任何动作。</p>
      </section>
      <p v-if="error" class="notice error" role="alert">{{ error }}</p>
      <p v-if="managed && view && view.tokenCount > 0" class="notice">请先在<a class="font-semibold underline" href="#tokens">访问令牌</a>中迁移或删除 {{ view.tokenCount }} 个关联令牌，再删除此视图。</p>
      <div v-if="managed && confirmation" class="notice warning grid gap-3">
        <p>删除视图「{{ view?.name }}」？关联令牌数量为 {{ view?.tokenCount }}。</p>
        <div class="flex flex-wrap gap-2">
          <Button variant="destructive" :disabled="busy" @click="submit('delete')">确认删除</Button>
          <Button variant="outline" :disabled="busy" @click="confirmation = false">返回编辑</Button>
        </div>
      </div>
      <div v-else-if="managed" class="flex flex-wrap gap-2">
        <Button type="submit" :disabled="busy">保存视图</Button>
        <Button variant="outline" :disabled="busy" @click="submit('preview')">预览授权</Button>
        <Button v-if="view" variant="ghost" class="ml-auto" :disabled="busy || view.tokenCount > 0" @click="confirmation = true">删除视图</Button>
      </div>
    </form>
  </Modal>
</template>
