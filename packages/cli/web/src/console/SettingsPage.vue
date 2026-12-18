<script setup lang="ts">
import { onMounted, ref } from 'vue';
import Button from '../ui/Button.vue';
import Input from '../ui/Input.vue';
import { errorText, useApi, type Settings } from './api';

const emit = defineEmits<{ changed: [] }>();
const api = useApi();
const settings = ref<Settings>();
const publicUrl = ref('');
const retention = ref('');
const busy = ref(false);
const message = ref('');
const error = ref('');

function show(next: Settings) {
  settings.value = next;
  publicUrl.value = next.publicUrlFromLaunch ?? next.publicUrl ?? '';
  retention.value = next.auditRetentionDays === null ? '' : String(next.auditRetentionDays);
}

async function load() {
  error.value = '';
  busy.value = true;
  try {
    show(await api.get<Settings>('/settings'));
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

async function save() {
  if (busy.value || !settings.value) return;
  error.value = '';
  message.value = '';
  busy.value = true;
  try {
    show(await api.put<Settings>('/settings', {
      ...(!settings.value.publicUrlFromLaunch && { publicUrl: publicUrl.value.trim() || null }),
      auditRetentionDays: retention.value ? Number(retention.value) : null,
    }));
    message.value = '服务设置已保存。';
    emit('changed');
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

onMounted(load);
</script>

<template>
  <header><h1>服务设置</h1></header>
  <p v-if="busy && !settings" class="muted" role="status">正在读取服务设置…</p>
  <form v-if="settings" class="panel panel-body grid max-w-2xl gap-5" @submit.prevent="save">
    <label class="field">
      对外连接地址
      <Input v-model="publicUrl" type="url" placeholder="https://actiondock.example.com" :readonly="!!settings.publicUrlFromLaunch" :disabled="busy" />
      <span class="muted text-xs">{{ settings.publicUrlFromLaunch ? '地址由服务启动参数指定。' : '用于生成 Profile、MCP 和智能体接入配置。' }}</span>
    </label>
    <label class="field">
      操作日志保留天数
      <Input v-model="retention" type="number" min="1" max="3650" step="1" :disabled="busy" />
      <span class="muted text-xs">最多保留最近 10,000 条。留空时仅按条数清理。</span>
    </label>
    <Button type="submit" class="justify-self-start" :disabled="busy">保存服务设置</Button>
  </form>
  <p v-if="error" class="notice error" role="alert">{{ error }}</p>
  <Button v-if="error && !settings" variant="outline" :disabled="busy" @click="load">重新读取</Button>
  <p v-if="message" class="notice success" role="status">{{ message }}</p>
</template>
