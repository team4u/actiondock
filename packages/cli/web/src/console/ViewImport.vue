<script setup lang="ts">
import { ref, shallowRef } from 'vue';
import Button from '../ui/Button.vue';
import Modal from '../ui/Modal.vue';
import { errorText, useApi, type ViewDraft } from './api';

interface ImportResult {
  views: ViewDraft[];
  requiresTokenReissue: true;
  skippedDefault: boolean;
}

const emit = defineEmits<{ close: []; changed: [message: string] }>();
const api = useApi();
const input = ref('');
const stage = shallowRef<{ views: object; result: ImportResult }>();
const busy = ref(false);
const error = ref('');

async function preview() {
  if (busy.value) return;
  stage.value = undefined;
  error.value = '';
  let views: unknown;
  try { views = JSON.parse(input.value); }
  catch { error.value = '请输入有效的 JSON。'; return; }
  if (views === null || typeof views !== 'object') {
    error.value = '请输入视图字典、视图数组或包含 server.views 的 JSON 对象。';
    return;
  }
  busy.value = true;
  try {
    const result = await api.post<ImportResult>('/views/import', { views, preview: true });
    stage.value = { views, result };
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

async function apply() {
  if (busy.value || !stage.value?.result.views.length) return;
  busy.value = true;
  error.value = '';
  try {
    const { views, skippedDefault } = await api.post<ImportResult>('/views/import', { views: stage.value.views, preview: false });
    input.value = '';
    stage.value = undefined;
    emit('changed', `已导入 ${views.length} 个角色视图。${skippedDefault ? '已跳过默认视图。' : ''}请为导入的视图重新签发令牌。`);
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal title="导入角色视图" :busy="busy" wide @close="emit('close')">
    <form class="grid gap-4" @submit.prevent="preview">
      <label class="field">声明式视图 JSON
        <textarea v-model="input" class="control font-mono" rows="9" placeholder="粘贴视图字典、视图数组或包含 server.views 的对象"
          autocomplete="off" spellcheck="false" required :disabled="busy" @input="stage = undefined" />
      </label>
      <p class="notice">导入会跳过默认视图。导入后请重新签发令牌。</p>
      <section v-if="stage" class="overflow-hidden rounded-lg border border-border" aria-live="polite">
        <div class="panel-head">
          <h3>导入预览 · {{ stage.result.views.length }} 个视图</h3>
          <span v-if="stage.result.skippedDefault" class="badge caution">已跳过默认视图</span>
        </div>
        <p v-if="!stage.result.views.length" class="empty">此次输入没有可导入的视图。</p>
        <div v-else class="max-h-64 overflow-auto">
          <table class="data-table">
            <thead><tr><th scope="col">视图</th><th scope="col">整包规则</th><th scope="col">单独动作</th><th scope="col">服务能力</th></tr></thead>
            <tbody>
              <tr v-for="view in stage.result.views" :key="view.name">
                <td class="font-semibold">{{ view.name }}</td>
                <td class="max-w-52 break-all">{{ view.packageAllowlist?.join('、') || '无' }}</td>
                <td class="max-w-64 break-all">{{ view.actionAllowlist?.join('、') || '无' }}</td>
                <td class="whitespace-nowrap">{{ [view.enableMcp ? 'MCP' : '', view.enableManagement ? '管理 API' : ''].filter(Boolean).join('、') || '无' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <p v-if="error" class="notice error" role="alert">{{ error }}</p>
      <div class="flex flex-wrap gap-2">
        <Button type="submit" :variant="stage?.result.views.length ? 'outline' : 'default'" :disabled="busy || !input.trim()">预览导入</Button>
        <Button v-if="stage?.result.views.length" :disabled="busy" @click="apply">确认导入</Button>
      </div>
    </form>
  </Modal>
</template>
