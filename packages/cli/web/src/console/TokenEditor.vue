<script setup lang="ts">
import { computed, ref } from 'vue';
import Button from '../ui/Button.vue';
import Input from '../ui/Input.vue';
import Modal from '../ui/Modal.vue';
import { errorText, useApi, type Token, type View } from './api';
import { formatDate } from './format';

const props = defineProps<{ type: 'create' | 'edit' | 'batch'; token?: Token; ids: string[]; views: View[] }>();
const emit = defineEmits<{ close: []; changed: [message: string] }>();
const api = useApi();
const initialExpiry = toLocalDateTime(props.token?.expiresAt);
const expiry = ref(initialExpiry);
const names = ref(props.token?.name ?? '');
const selectedView = ref(props.token?.viewId ?? (props.type === 'create' ? props.views.find((view) => view.enabled !== false)?.id ?? props.views[0]?.id ?? '' : ''));
const enabled = ref(props.token?.enabled ?? true);
const batchState = ref('');
const busy = ref(false);
const error = ref('');
const confirmation = ref<'reset' | 'delete'>();
const title = computed(() => ({ create: '创建访问令牌', edit: '编辑访问令牌', batch: '批量调整令牌' }[props.type]));

function toLocalDateTime(value?: string | null) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

async function save() {
  if (busy.value || confirmation.value) return;
  const tokenNames = names.value.split('\n').map((name) => name.trim()).filter(Boolean);
  const url = props.token ? `/tokens/${encodeURIComponent(props.token.id)}` : '/tokens';
  error.value = '';
  if (props.type !== 'batch' && (!tokenNames.length || !selectedView.value)) {
    error.value = '请输入令牌名称并选择一个视图。';
    return;
  }
  if (tokenNames.length !== new Set(tokenNames).size) {
    error.value = '令牌名称重复。请为每行填写不同的名称。';
    return;
  }
  if (props.type === 'batch' && (!props.ids.length || (!selectedView.value && !batchState.value))) {
    error.value = '请选择要修改的视图或状态。';
    return;
  }
  busy.value = true;
  try {
    if (props.type === 'batch') {
      await api.put(url, {
        ids: props.ids,
        viewId: selectedView.value || undefined,
        enabled: batchState.value ? batchState.value === 'enabled' : undefined,
      });
      emit('changed', `已更新 ${props.ids.length} 个令牌。`);
      return;
    }
    const expiresAt = expiry.value ? new Date(expiry.value).toISOString() : null;
    if (props.type === 'create') {
      await api.post(url, { names: tokenNames, viewId: selectedView.value, expiresAt });
      emit('changed', `已创建 ${tokenNames.length} 个令牌。可在对应条目的「连接与复制」中复制长期令牌。`);
    } else {
      await api.put(url, {
        name: tokenNames[0], viewId: selectedView.value, enabled: enabled.value,
        expiresAt: expiry.value === initialExpiry ? undefined : expiresAt,
      });
      emit('changed', '令牌已更新。');
    }
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

async function confirm() {
  if (busy.value || !props.token || !confirmation.value) return;
  const url = `/tokens/${encodeURIComponent(props.token.id)}`;
  busy.value = true;
  error.value = '';
  try {
    if (confirmation.value === 'reset') {
      await api.post(`${url}/reset`);
      emit('changed', '令牌已重置。请从「连接与复制」获取新令牌。');
    } else {
      await api.remove(url);
      emit('changed', '令牌已删除。');
    }
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal :title="title" :busy="busy" @close="emit('close')">
    <form class="grid gap-5" @submit.prevent="save">
      <fieldset class="grid gap-4" :disabled="busy || !!confirmation">
        <label v-if="type === 'create'" class="field">令牌名称（每行一个）
          <textarea v-model="names" class="control" rows="4" placeholder="输入一个或多个令牌名称" required />
        </label>
        <label v-else-if="type === 'edit'" class="field">令牌名称<Input v-model="names" required /></label>
        <p v-else class="muted">将批量调整 {{ ids.length }} 个令牌。</p>
        <label class="field">角色视图
          <select v-model="selectedView" class="control" :required="type !== 'batch'">
            <option value="">{{ type === 'batch' ? '保留现有视图' : '选择视图' }}</option>
            <option v-if="token && !views.some(({ id }) => id === token?.viewId)" :value="token.viewId">{{ token.viewId }}</option>
            <option v-for="view in views" :key="view.id" :value="view.id">{{ view.name }}{{ view.enabled === false ? '（已停用）' : '' }}</option>
          </select>
        </label>
        <label v-if="type !== 'batch'" class="field">到期时间（浏览器本地时区，留空为长期有效）
          <Input v-model="expiry" type="datetime-local" />
        </label>
        <label v-if="type === 'edit'" class="check"><input v-model="enabled" type="checkbox">启用令牌</label>
        <label v-else-if="type === 'batch'" class="field">令牌状态<select v-model="batchState" class="control">
          <option value="">保留现有状态</option><option value="enabled">启用</option><option value="disabled">停用</option>
        </select></label>
      </fieldset>
      <dl v-if="token" class="grid grid-cols-2 gap-3 rounded-md border border-border bg-background p-3 text-xs">
        <div><dt>创建时间</dt><dd class="mt-1">{{ formatDate(token.createdAt) }}</dd></div>
        <div><dt>更新时间</dt><dd class="mt-1">{{ formatDate(token.updatedAt) }}</dd></div>
      </dl>
      <p v-if="error" class="notice error" role="alert">{{ error }}</p>
      <div v-if="confirmation" class="notice warning grid gap-3">
        <p>{{ confirmation === 'reset' ? `重置「${token?.name}」将使旧令牌失效。` : `删除「${token?.name}」将使令牌立即失效。` }}</p>
        <div class="flex gap-2">
          <Button variant="destructive" :disabled="busy" @click="confirm">{{ confirmation === 'reset' ? '确认重置' : '确认删除' }}</Button>
          <Button variant="outline" :disabled="busy" @click="confirmation = undefined">返回编辑</Button>
        </div>
      </div>
      <div v-else class="flex flex-wrap gap-2">
        <Button type="submit" :disabled="busy">{{ type === 'create' ? '创建' : '保存调整' }}</Button>
        <template v-if="type === 'edit'">
          <Button variant="outline" :disabled="busy" @click="confirmation = 'reset'">重置令牌</Button>
          <Button variant="ghost" class="ml-auto" :disabled="busy" @click="confirmation = 'delete'">删除令牌</Button>
        </template>
      </div>
    </form>
  </Modal>
</template>
