<script setup lang="ts">
import Button from '../ui/Button.vue';
import type { Overview } from './api';

defineProps<{ overview?: Overview; overviewError: string }>();
defineEmits<{ refreshOverview: [] }>();
</script>

<template>
  <header class="flex flex-wrap items-center justify-between gap-3">
    <h1>服务概览</h1>
    <Button v-if="overview && !overviewError" variant="outline" @click="$emit('refreshOverview')">刷新概览</Button>
  </header>
  <div v-if="overviewError" class="flex items-center gap-3">
    <p class="notice error" role="alert">{{ overviewError }}</p>
    <Button variant="outline" @click="$emit('refreshOverview')">刷新概览</Button>
  </div>
  <p v-else-if="!overview" class="panel empty" role="status">正在读取服务信息…</p>
  <template v-if="overview">
    <section class="panel grid gap-6 overflow-hidden bg-[linear-gradient(116deg,var(--panel),var(--tint))] p-6 lg:grid-cols-[minmax(0,1fr)_auto] lg:p-7" aria-label="实例信息">
      <div class="grid gap-3">
        <h2 class="text-xl">{{ overview.name || 'ActionDock 服务' }}</h2>
        <p class="muted break-all font-mono text-sm">{{ overview.publicUrl || '未配置公开地址' }}</p>
      </div>
      <dl class="grid grid-cols-2 gap-x-8 gap-y-2 self-center lg:min-w-52">
        <div><dt class="text-xs">运行模式</dt><dd class="mt-1 font-medium">{{ overview.mode }}</dd></div>
        <div><dt class="text-xs">版本</dt><dd class="mt-1 font-mono font-medium">{{ overview.version }}</dd></div>
      </dl>
    </section>
    <section class="panel panel-body" aria-label="运行状态">
      <dl class="grid grid-cols-2 gap-4 sm:grid-cols-5">
        <div><dt>运行时间</dt><dd class="mt-1 font-mono">{{ overview.uptime }} 秒</dd></div>
        <div><dt>活跃任务</dt><dd class="mt-1 font-mono">{{ overview.activeRuns }}</dd></div>
        <div><dt>活跃请求</dt><dd class="mt-1 font-mono">{{ overview.activeRequests }}</dd></div>
        <div><dt>活跃事件流</dt><dd class="mt-1 font-mono">{{ overview.activeStreams }}</dd></div>
        <div><dt>有状态 MCP 会话</dt><dd class="mt-1 font-mono">{{ overview.mcpSessions }}</dd></div>
      </dl>
    </section>
    <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <section class="panel panel-body">
        <h2 class="muted text-sm font-medium">可用包</h2>
        <p class="mt-2 text-3xl font-semibold tabular-nums">{{ overview.packages }}</p>
      </section>
      <section class="panel panel-body">
        <h2 class="muted text-sm font-medium">可用动作</h2>
        <p class="mt-2 text-3xl font-semibold tabular-nums">{{ overview.actions }}</p>
      </section>
      <section class="panel panel-body">
        <h2 class="muted text-sm font-medium">MCP</h2>
        <span class="badge mt-3" :class="overview.mcp ? 'good' : 'neutral'">{{ overview.mcp ? '已启用' : '已停用' }}</span>
      </section>
      <section class="panel panel-body">
        <h2 class="muted text-sm font-medium">REST API</h2>
        <span class="badge mt-3" :class="overview.rest ? 'good' : 'neutral'">{{ overview.rest ? '已启用' : '已停用' }}</span>
      </section>
    </div>
  </template>
</template>
