<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, provide, ref } from 'vue';
import { takeFragmentTicket } from '../ticket';
import Button from '../ui/Button.vue';
import Input from '../ui/Input.vue';
import ThemeButton from '../ui/ThemeButton.vue';
import { apiKey, createApi, errorText, type Overview, type Session } from './api';
import OverviewPage from './OverviewPage.vue';

const HistoryPage = defineAsyncComponent(() => import('./HistoryPage.vue'));
const SettingsPage = defineAsyncComponent(() => import('./SettingsPage.vue'));
const TokensPage = defineAsyncComponent(() => import('./TokensPage.vue'));
const ViewsPage = defineAsyncComponent(() => import('./ViewsPage.vue'));

let initialTicket = takeFragmentTicket();
const pages = {
  overview: '服务概览',
  views: '角色视图',
  tokens: '访问令牌',
  runs: '运行记录',
  audit: '操作审计',
  settings: '服务设置',
} as const;
type Route = keyof typeof pages;
const routes = Object.keys(pages) as Route[];
const session = ref<Session>();
const overview = ref<Overview>();
const overviewError = ref('');
const loginInput = ref('');
const busy = ref(true);
const error = ref('');
const sessionWarning = ref('');
const hash = ref(location.hash.slice(1));
const allowedRoutes = computed(() => session.value?.managed ? routes : routes.filter((item) => item !== 'tokens' && item !== 'audit' && item !== 'settings'));
const route = computed<Route>(() => allowedRoutes.value.find((item) => item === hash.value) ?? 'overview');
let sessionCheck: Promise<void> | undefined;
let sessionGeneration = 0;
let timer: number | undefined;
let overviewGeneration = 0;

const api = createApi(() => session.value?.csrf, expireSession);
provide(apiKey, api);

function applySession(next: Session) {
  session.value = next;
  sessionWarning.value = '';
  if (!next.authenticated) {
    sessionGeneration++;
    overviewGeneration++;
    overview.value = undefined;
    overviewError.value = '';
  }
}

function expireSession() {
  if (!session.value?.authenticated) return;
  applySession({ authenticated: false, managed: false });
  error.value = '登录会话已过期，请重新登录。';
}

async function loadOverview() {
  const generation = ++overviewGeneration;
  overviewError.value = '';
  try {
    const data = await api.get<Overview>('/overview');
    if (generation === overviewGeneration) overview.value = data;
  } catch (cause) {
    if (generation === overviewGeneration) overviewError.value = errorText(cause);
  }
}

function checkSession() {
  if (sessionCheck) return sessionCheck;
  const generation = sessionGeneration;
  sessionCheck = (async () => {
    try {
      const next = await api.get<Session>('/session');
      if (generation !== sessionGeneration) return;
      if (session.value?.authenticated && !next.authenticated) {
        expireSession();
      } else {
        const needsOverview = next.authenticated && (!session.value?.authenticated || !overview.value);
        applySession(next);
        if (needsOverview) void loadOverview();
      }
    } catch (cause) {
      if (generation !== sessionGeneration) return;
      if (session.value?.authenticated) sessionWarning.value = errorText(cause);
      else error.value = errorText(cause);
    } finally {
      sessionCheck = undefined;
    }
  })();
  return sessionCheck;
}

async function login(token: string) {
  busy.value = true;
  error.value = '';
  loginInput.value = '';
  try {
    await sessionCheck;
    await api.post('/login', { token });
    overview.value = undefined;
    await checkSession();
    if (!session.value?.authenticated && !error.value) error.value = '服务未建立登录会话。请检查浏览器的 Cookie 设置。';
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

async function logout() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await sessionCheck;
    if (!session.value?.authenticated) return;
    await api.post('/logout');
    applySession({ authenticated: false, managed: false });
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

function keepAlive() {
  if (document.visibilityState === 'visible' && session.value?.authenticated && !busy.value) void checkSession();
}

function readHash() {
  const ticket = takeFragmentTicket();
  hash.value = location.hash.slice(1);
  if (ticket && !busy.value) void login(ticket);
}

onMounted(async () => {
  window.addEventListener('hashchange', readHash);
  document.addEventListener('visibilitychange', keepAlive);
  timer = window.setInterval(keepAlive, 25_000);
  if (initialTicket) {
    const token = initialTicket;
    initialTicket = null;
    await login(token);
  } else {
    await checkSession();
    busy.value = false;
  }
});

onUnmounted(() => {
  window.removeEventListener('hashchange', readHash);
  document.removeEventListener('visibilitychange', keepAlive);
  window.clearInterval(timer);
});
</script>

<template>
  <div v-if="!session?.authenticated" class="entry-shell">
    <header class="entry-head"><span class="wordmark">ActionDock</span><ThemeButton /></header>
    <main class="entry-card">
      <div>
        <h1>登录控制台</h1>
        <p class="muted mt-2">使用控制台登录令牌或命令行生成的一次性票据。</p>
      </div>
      <form class="grid gap-4" @submit.prevent="login(loginInput.trim())">
        <label class="field">
          登录令牌或票据
          <Input v-model="loginInput" type="password" autocomplete="off" spellcheck="false" required :disabled="busy" />
        </label>
        <Button type="submit" :disabled="busy || !loginInput.trim()" class="justify-self-start">{{ busy ? '正在确认会话…' : '登录' }}</Button>
      </form>
      <p v-if="error" class="notice error" role="alert">{{ error }}</p>
    </main>
  </div>

  <div v-else class="min-h-screen lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
    <aside class="flex flex-col border-b border-border bg-panel p-4 lg:sticky lg:top-0 lg:h-screen lg:border-r lg:border-b-0 lg:px-5 lg:py-6">
      <div class="mb-4 px-2 lg:mb-8">
        <p class="wordmark">ActionDock</p>
        <p class="muted mt-0.5 text-xs">服务控制台</p>
      </div>
      <nav aria-label="控制台导航" class="flex flex-wrap gap-1 lg:grid">
        <a v-for="item in allowedRoutes" :key="item" :href="`#${item}`" :aria-current="route === item ? 'page' : undefined"
          class="rounded-md px-3 py-2.5 font-medium text-muted-foreground hover:bg-accent aria-[current=page]:bg-accent aria-[current=page]:text-[var(--active)]">
          {{ pages[item] }}
        </a>
      </nav>
      <p v-if="overview" class="muted mt-auto hidden px-2 pt-6 text-xs lg:block">ActionDock {{ overview.version }}</p>
    </aside>

    <div class="min-w-0">
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-panel px-5 py-3 lg:px-8">
        <div class="flex flex-wrap items-center gap-3">
          <span class="font-semibold">{{ overview?.name || 'ActionDock 服务' }}</span>
          <span class="badge" :class="session.managed ? 'good' : 'neutral'">{{ session.managed ? '可管理' : '只读模式' }}</span>
        </div>
        <div class="flex gap-2">
          <ThemeButton />
          <Button variant="ghost" size="sm" :disabled="busy" @click="logout">退出登录</Button>
        </div>
      </header>
      <main class="mx-auto grid max-w-[100rem] gap-6 px-5 py-7 lg:px-8 lg:py-8" :aria-label="pages[route]">
        <p v-if="error || sessionWarning" class="notice warning" role="alert">{{ error || sessionWarning }}</p>
        <OverviewPage v-if="route === 'overview'" :overview="overview" :overview-error="overviewError" @refresh-overview="loadOverview" />
        <ViewsPage v-else-if="route === 'views'" :managed="session.managed" />
        <TokensPage v-else-if="route === 'tokens'" :overview="overview" />
        <SettingsPage v-else-if="route === 'settings'" @changed="loadOverview" />
        <HistoryPage v-else :key="route" :route="route" :managed="session.managed" :local="session.local" />
      </main>
    </div>
  </div>
</template>
