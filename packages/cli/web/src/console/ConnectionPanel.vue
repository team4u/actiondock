<script setup lang="ts">
import { computed, ref } from 'vue';
import Button from '../ui/Button.vue';
import Modal from '../ui/Modal.vue';
import { errorText, useApi, type Overview, type Token, type View } from './api';
import { copyText } from './format';

const props = defineProps<{ token: Token; view?: View; overview?: Overview }>();
const emit = defineEmits<{ close: [] }>();
const api = useApi();
const message = ref('');
const error = ref('');
const revealing = ref(false);
const manualToken = ref('');
const serverUrl = computed(() => {
  try {
    const base = new URL(props.overview?.publicUrl ?? location.origin);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || !props.view) return '';
    return `${base.href.replace(/\/$/, '')}/views/${encodeURIComponent(props.view.name)}`;
  } catch {
    return '';
  }
});
const profile = computed(() => `actiondock-${props.view?.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'remote'}`);
const envName = computed(() => `${profile.value.toUpperCase().replaceAll('-', '_')}_TOKEN`);
const canMcp = computed(() => props.view?.enableMcp === true && props.overview?.mcp !== false);
const snippets = computed(() => {
  if (!serverUrl.value) return [];
  const url = serverUrl.value;
  const envReference = '${' + envName.value + '}';
  const profileCommand = `ad profile add ${profile.value} --server '${url.replaceAll("'", "'\"'\"'")}' --token-env ${envName.value}`;
  const agentInstructions = [
    `使用 ActionDock Profile ${profile.value} 访问角色视图 ${props.view?.name}。`,
    `从进程环境变量 ${envName.value} 获取令牌。`,
    `初始化 Profile 的命令为 ${profileCommand}`,
  ];
  if (props.overview?.rest !== false) agentInstructions.push(`用 ad list --profile ${profile.value} 查看可用动作，再用 ad describe 查看参数。`);
  else if (canMcp.value) agentInstructions.push(`用 ad mcp --profile ${profile.value} 建立 STDIO MCP 连接。`);

  const result = [
    { label: 'Profile 命令', text: profileCommand },
    { label: '智能体提示词', text: agentInstructions.join('\n') },
  ];
  if (canMcp.value) {
    result.push({
      label: 'STDIO MCP',
      text: JSON.stringify({ mcpServers: { [profile.value]: {
        command: 'ad', args: ['mcp', '--server', url], env: { ACTIONDOCK_TOKEN: envReference },
      } } }, null, 2),
    }, {
      label: 'HTTP MCP',
      text: JSON.stringify({ mcpServers: { [profile.value]: {
        type: 'http', url: `${url}/mcp`, headers: { Authorization: `Bearer ${envReference}` },
      } } }, null, 2),
    });
  }
  return result;
});

async function copy(label: string, text: string) {
  error.value = '';
  message.value = '';
  try {
    await copyText(text);
    message.value = `已复制${label}。`;
  } catch {
    error.value = '浏览器无法访问剪贴板。请选择并手动复制对应文本。';
  }
}

async function reveal() {
  if (revealing.value) return;
  revealing.value = true;
  manualToken.value = '';
  error.value = '';
  message.value = '';
  try {
    const result = await api.post<{ token: string }>(`/tokens/${encodeURIComponent(props.token.id)}/reveal`);
    if (typeof result?.token !== 'string' || !result.token) {
      error.value = '服务未返回可复制的令牌。';
      return;
    }
    await copy('长期令牌', result.token);
    if (error.value) manualToken.value = result.token;
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    revealing.value = false;
  }
}
</script>

<template>
  <Modal :title="`连接与复制 · ${token.name}`" :busy="revealing" wide @close="emit('close')">
    <div class="grid gap-4">
      <div v-if="serverUrl" class="grid gap-2">
        <p class="muted break-all"><span>{{ overview?.publicUrl ? '公开连接地址' : '当前浏览器地址' }}</span> <code>{{ serverUrl }}</code></p>
        <p>将长期令牌注入客户端进程的 <code>{{ envName }}</code> 环境变量。对于 MCP，请使用客户端支持的环境变量引用语法。</p>
        <p v-if="!canMcp" class="muted">当前服务或视图未启用 MCP。</p>
      </div>
      <p v-else class="notice warning" role="status">无法生成连接配置。请检查公开地址和令牌绑定的视图。</p>
      <div v-if="snippets.length" class="grid gap-3 lg:grid-cols-2">
        <section v-for="snippet in snippets" :key="snippet.label" class="panel panel-body grid min-w-0 content-start gap-2">
          <div class="flex items-center justify-between gap-2">
            <h3>{{ snippet.label }}</h3>
            <Button variant="outline" size="sm" :disabled="revealing" @click="copy(snippet.label, snippet.text)">复制{{ snippet.label }}</Button>
          </div>
          <pre class="code-block">{{ snippet.text }}</pre>
        </section>
      </div>
      <div class="flex flex-wrap items-center gap-3 border-t border-border pt-4">
        <Button variant="outline" :disabled="revealing" @click="reveal">{{ revealing ? '正在获取令牌…' : '复制长期令牌' }}</Button>
        <span class="muted text-xs">长期令牌具有此视图授予的权限，请通过凭据管理器分发。</span>
      </div>
      <label v-if="manualToken" class="field">长期令牌（手动复制）
        <textarea :value="manualToken" class="control font-mono" readonly rows="2" autocomplete="off" spellcheck="false" />
      </label>
      <p v-if="error" class="notice error" role="alert">{{ error }}</p>
      <p v-if="message" class="notice success" role="status">{{ message }}</p>
    </div>
  </Modal>
</template>
