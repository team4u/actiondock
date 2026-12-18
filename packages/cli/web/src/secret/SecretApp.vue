<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { takeFragmentTicket } from '../ticket';
import Button from '../ui/Button.vue';
import ThemeButton from '../ui/ThemeButton.vue';

let ticket = takeFragmentTicket();
const context = ref<{ targetLabel: string; key: string }>();
const value = ref('');
const masked = ref(true);
const canMask = CSS.supports('-webkit-text-security', 'disc') || CSS.supports('text-security', 'disc');
const phase = ref<'loading' | 'ready' | 'saving' | 'cancelling' | 'saved' | 'cancelled' | 'failed' | 'unknown'>(
  ticket ? 'loading' : 'failed',
);
const message = ref(ticket ? '' : '缺少临时凭据。请在终端重新启动浏览器录入。');

function finish(next: 'saved' | 'cancelled' | 'failed' | 'unknown', detail: string) {
  value.value = '';
  ticket = null;
  phase.value = next;
  message.value = detail;
}

onMounted(async () => {
  if (!ticket) return;
  try {
    const response = await fetch('/context', {
      mode: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { Authorization: `Bearer ${ticket}` },
    });
    const data = await response.json();
    if (!response.ok || typeof data?.targetLabel !== 'string' || typeof data?.key !== 'string') {
      throw new Error('Invalid context');
    }
    context.value = { targetLabel: data.targetLabel, key: data.key };
    phase.value = 'ready';
  } catch {
    finish('failed', '无法读取配置项。请查看终端中的录入会话状态。');
  }
});

async function send(action: 'submit' | 'cancel') {
  if (!ticket || phase.value !== 'ready') return;
  phase.value = action === 'submit' ? 'saving' : 'cancelling';
  masked.value = true;
  message.value = '';

  try {
    const payload = action === 'submit' ? { ticket, value: value.value } : { ticket };
    const response = await fetch(`/${action}`, {
      method: 'POST',
      mode: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok === true) {
      if (action === 'submit') finish('saved', '配置已更新。可以关闭此标签页。');
      else finish('cancelled', '录入已取消。可以关闭此标签页。');
    } else if (action === 'submit' && [400, 413].includes(response.status)) {
      phase.value = 'ready';
      message.value = response.status === 413
        ? '配置值体积超出上限（请求最大 64 KiB）。请缩减内容后重新提交。'
        : '配置值不符合要求。请修正后重新提交。';
    } else if (data?.error?.code === 'SERVICE_RESULT_UNKNOWN' || data?.code === 'SERVICE_RESULT_UNKNOWN' ||
      response.status === 409 || response.status >= 500 || response.ok) {
      finish('unknown', '无法确认此次操作的结果。请查看终端输出。');
    } else {
      finish('failed', action === 'submit' ? '保存配置失败。请查看终端输出。' : '取消录入失败。请查看终端输出。');
    }
  } catch {
    finish('unknown', '浏览器未收到操作结果。请查看终端输出，确认状态后再操作。');
  }
}
</script>

<template>
  <div class="entry-shell">
    <header class="entry-head"><span class="wordmark">ActionDock</span><ThemeButton /></header>
    <main class="entry-card">
      <div>
        <h1>敏感配置录入</h1>
        <p class="muted mt-2">在浏览器中为指定配置项录入新值。</p>
      </div>
      <dl v-if="context" class="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 rounded-md border border-border bg-background p-4">
        <dt>保存范围</dt><dd>{{ context.targetLabel }}</dd>
        <dt>配置项</dt><dd><code>{{ context.key }}</code></dd>
      </dl>
      <p v-if="phase === 'loading'" class="muted" role="status">正在读取配置项…</p>
      <form v-if="phase === 'ready' || phase === 'saving' || phase === 'cancelling'" class="grid gap-4" @submit.prevent="send('submit')">
        <fieldset class="grid gap-4" :disabled="phase !== 'ready'">
          <div>
            <div class="mb-2 flex items-center justify-between gap-3">
              <label for="secret-value" class="font-medium">新的配置值</label>
              <Button variant="outline" size="sm" aria-controls="secret-value" @click="masked = !masked">
                {{ masked ? '显示明文' : '遮罩内容' }}
              </Button>
            </div>
            <textarea id="secret-value" v-model="value" class="control font-mono" rows="6" required
              :class="masked ? (canMask ? 'secret-mask' : 'secret-mask-fallback') : ''"
              autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="secret-help" />
            <p id="secret-help" class="muted mt-2 text-xs">支持多行，换行按 LF 保存。请在终端会话结束前提交。</p>
          </div>
          <div class="flex flex-wrap gap-2">
            <Button type="submit">{{ phase === 'saving' ? '正在保存…' : '保存配置' }}</Button>
            <Button variant="outline" @click="send('cancel')">{{ phase === 'cancelling' ? '正在取消…' : '取消录入' }}</Button>
          </div>
        </fieldset>
      </form>
      <p v-if="message" class="notice" :class="{ success: phase === 'saved' || phase === 'cancelled', warning: phase === 'unknown', error: phase === 'failed' || phase === 'ready' }" role="status">{{ message }}</p>
    </main>
  </div>
</template>
