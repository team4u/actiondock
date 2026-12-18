import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { takeFragmentTicket } from '../ticket';
import { Badge, Button, Callout, Field, HelmxIcon, Input, LoadingState, type HelmxIconName } from '../ui';
import { Entry, ThemeButton } from '../ui/shared';
import { ApiContext, createApi, errorText, type Overview, type Session } from './api';
import { OverviewPage } from './OverviewPage';
import { useResource } from './use-resource';

const ViewsPage = lazy(() => import('./ViewsPage'));
const TokensPage = lazy(() => import('./TokensPage'));
const HistoryPage = lazy(() => import('./HistoryPage'));
const SettingsPage = lazy(() => import('./SettingsPage'));
let initialTicket = takeFragmentTicket();
const pages = [
  { route: 'overview', label: '服务概览', icon: 'gauge' },
  { route: 'views', label: '角色视图', icon: 'shield' },
  { route: 'tokens', label: '访问令牌', icon: 'key', managed: true },
  { route: 'runs', label: '运行记录', icon: 'history' },
  { route: 'audit', label: '操作审计', icon: 'list' , managed: true },
  { route: 'settings', label: '服务设置', icon: 'settings', managed: true },
] as const satisfies ReadonlyArray<{ route: string; label: string; icon: HelmxIconName; managed?: boolean }>;

export function ConsoleApp() {
  const [session, setSession] = useState<Session>();
  const sessionRef = useRef<Session | undefined>(undefined);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  const [hash, setHash] = useState(location.hash.slice(1));
  const sessionGeneration = useRef(0);
  const submission = useRef(false);
  const sessionCheck = useRef<Promise<Session | undefined> | undefined>(undefined);

  function applySession(next: Session | undefined) {
    if (!next?.authenticated) sessionGeneration.current++;
    sessionRef.current = next;
    setSession(next);
  }
  const [api] = useState(() => createApi(() => sessionRef.current?.csrf, () => {
    if (!sessionRef.current?.authenticated) return;
    applySession(undefined);
    setError('登录会话已过期，请重新登录。');
  }));

  function checkSession() {
    if (sessionCheck.current) return sessionCheck.current;
    const generation = sessionGeneration.current;
    const task = (async () => {
      try {
        const next = await api.get<Session>('/session');
        if (generation !== sessionGeneration.current) return undefined;
        if (sessionRef.current?.authenticated && !next.authenticated) setError('登录会话已过期，请重新登录。');
        applySession(next);
        return next;
      } finally { sessionCheck.current = undefined; }
    })();
    sessionCheck.current = task;
    return task;
  }

  async function login(token: string) {
    if (submission.current) return;
    submission.current = true;
    setBusy(true);
    setError('');
    setInput('');
    try {
      await sessionCheck.current?.catch(() => undefined);
      await api.post('/login', { token });
      if (!(await checkSession())?.authenticated) setError('服务未建立登录会话。请检查浏览器的 Cookie 设置。');
    } catch (cause) { setError(errorText(cause)); }
    finally { submission.current = false; setBusy(false); }
  }

  async function logout() {
    if (submission.current) return;
    submission.current = true;
    setBusy(true);
    setError('');
    try {
      await sessionCheck.current?.catch(() => undefined);
      if (sessionRef.current?.authenticated) await api.post('/logout');
      applySession(undefined);
    } catch (cause) { setError(errorText(cause)); }
    finally { submission.current = false; setBusy(false); }
  }

  useEffect(() => {
    function onHashChange() {
      const ticket = takeFragmentTicket();
      setHash(location.hash.slice(1));
      if (ticket) void login(ticket);
    }
    function checkVisibleSession() {
      if (!submission.current && sessionRef.current?.authenticated && document.visibilityState === 'visible') {
        void checkSession().catch((cause) => setError(errorText(cause)));
      }
    }
    window.addEventListener('hashchange', onHashChange);
    document.addEventListener('visibilitychange', checkVisibleSession);
    const interval = window.setInterval(checkVisibleSession, 25_000);
    if (initialTicket) {
      const ticket = initialTicket;
      initialTicket = null;
      void login(ticket);
    }
    else void checkSession().catch((cause) => setError(errorText(cause))).finally(() => setBusy(false));
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      document.removeEventListener('visibilitychange', checkVisibleSession);
      window.clearInterval(interval);
    };
  }, []);

  if (!session?.authenticated) return <Entry title="登录控制台">
    <form className="ad-stack" onSubmit={(event) => { event.preventDefault(); if (input.trim()) void login(input.trim()); }}>
      <Field label="控制台令牌或一次性票据" required><Input type="password" value={input}
        onChange={(event) => setInput(event.target.value)} autoComplete="off" spellCheck={false} disabled={busy} /></Field>
      <div className="ad-row ad-end"><Button variant="primary" type="submit" pending={busy} disabled={!input.trim()}>登录</Button></div>
    </form>
    {error && <Callout tone="err">{error}</Callout>}
  </Entry>;
  return <ApiContext.Provider value={api}>
    <ConsoleStage session={session} hash={hash} error={error} busy={busy} logout={logout} api={api} />
  </ApiContext.Provider>;
}

function ConsoleStage({ session, hash, error, busy, logout, api }: {
  session: Session; hash: string; error: string; busy: boolean; logout: () => void; api: ReturnType<typeof createApi>;
}) {
  const overview = useResource(useCallback(() => api.get<Overview>('/overview'), [api]));
  const available = pages.filter((page) => session.managed || !('managed' in page));
  const route = available.find((page) => page.route === hash)?.route ?? 'overview';
  const toolbarEnd = <div className="ad-row"><ThemeButton /><Button size="sm" variant="ghost" disabled={busy} onClick={logout}>退出登录</Button></div>;
  return <div className="ad-shell">
    <aside className="ad-nav">
      <div className="ad-brand">ActionDock</div>
      <nav aria-label="控制台导航">
        {available.map((page) => <a key={page.route} href={`#${page.route}`} aria-current={route === page.route ? 'page' : undefined}>
          <HelmxIcon name={page.icon} size={14} />{page.label}
        </a>)}
      </nav>
      {overview.data && <div className="ad-nav-footer ad-tight">
        <span className="ad-wrap">{overview.data.name ?? 'ActionDock 服务'}</span>
        <div className="ad-row"><Badge>{session.managed ? '受管' : '只读'}</Badge><span className="ad-muted ad-small mono">{overview.data.version}</span></div>
      </div>}
    </aside>
    <main className="ad-stage">
      {error && <Callout tone="warn">{error}</Callout>}
      <Suspense fallback={<LoadingState label="正在打开页面…" />}>
        {route === 'overview' && <OverviewPage overview={overview} topbarEnd={toolbarEnd} />}
        {route === 'views' && <ViewsPage managed={session.managed} topbarEnd={toolbarEnd} />}
        {route === 'tokens' && <TokensPage overview={overview.data} refreshOverview={overview.refresh} topbarEnd={toolbarEnd} />}
        {route === 'settings' && <SettingsPage changed={overview.refresh} topbarEnd={toolbarEnd} />}
        {(route === 'runs' || route === 'audit') && <HistoryPage key={route} route={route} session={session} topbarEnd={toolbarEnd} />}
      </Suspense>
    </main>
  </div>;
}
