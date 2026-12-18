import { useEffect, useRef, useState } from 'react';
import { takeFragmentTicket } from '../ticket';
import { Button, Callout, Field, LoadingState, Textarea } from '../ui';
import { Entry, Facts } from '../ui/shared';

type Phase = 'loading' | 'ready' | 'saving' | 'cancelling' | 'saved' | 'cancelled' | 'failed' | 'unknown';
let initialTicket = takeFragmentTicket();
const canMask = CSS.supports('-webkit-text-security', 'disc') || CSS.supports('text-security', 'disc');

export function SecretApp() {
  const ticket = useRef(initialTicket);
  const locked = useRef(false);
  const [context, setContext] = useState<{ targetLabel: string; key: string }>();
  const [value, setValue] = useState('');
  const [masked, setMasked] = useState(true);
  const [phase, setPhase] = useState<Phase>(ticket.current ? 'loading' : 'failed');
  const [message, setMessage] = useState(ticket.current ? '' : '缺少临时凭据。请在终端重新启动浏览器录入。');

  function finish(next: Phase, detail: string) {
    setValue('');
    ticket.current = null;
    setPhase(next);
    setMessage(detail);
  }

  useEffect(() => {
    if (!ticket.current) return;
    initialTicket = null;
    const request = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/context', {
          mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: request.signal,
          headers: { Authorization: `Bearer ${ticket.current}` },
        });
        const data = await response.json();
        if (!response.ok || typeof data?.targetLabel !== 'string' || typeof data?.key !== 'string') throw new Error('Invalid context');
        setContext({ targetLabel: data.targetLabel, key: data.key });
        setPhase('ready');
      } catch {
        if (!request.signal.aborted) finish('failed', '无法读取配置项。请查看终端中的录入会话状态。');
      }
    })();
    return () => request.abort();
  }, []);

  async function send(action: 'submit' | 'cancel') {
    if (!ticket.current || phase !== 'ready' || locked.current) return;
    locked.current = true;
    setPhase(action === 'submit' ? 'saving' : 'cancelling');
    setMasked(true);
    setMessage('');
    try {
      const payload = action === 'submit' ? { ticket: ticket.current, value } : { ticket: ticket.current };
      const response = await fetch(`/${action}`, {
        method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok === true) {
        if (action === 'submit') finish('saved', '配置已更新。可以关闭此标签页。');
        else finish('cancelled', '录入已取消。可以关闭此标签页。');
      } else if (action === 'submit' && [400, 413].includes(response.status)) {
        setPhase('ready');
        setMessage(response.status === 413 ? '配置值体积超出上限（请求最大 64 KiB）。请缩减内容后重新提交。' : '配置值不符合要求。请修正后重新提交。');
      } else if (data?.error?.code === 'SERVICE_RESULT_UNKNOWN' || data?.code === 'SERVICE_RESULT_UNKNOWN' ||
        response.status === 409 || response.status >= 500 || response.ok) {
        finish('unknown', '无法确认此次操作的结果。请查看终端输出。');
      } else {
        finish('failed', action === 'submit' ? '保存配置失败。请查看终端输出。' : '取消录入失败。请查看终端输出。');
      }
    } catch {
      finish('unknown', '浏览器未收到操作结果。请查看终端输出，确认状态后再操作。');
    } finally { locked.current = false; }
  }

  return <Entry title="敏感配置录入">
    {context && <Facts rows={[[ '保存范围', context.targetLabel ], [ '配置项', <code>{context.key}</code> ]]} />}
    {phase === 'loading' && <LoadingState label="正在读取配置项…" />}
    {['ready', 'saving', 'cancelling'].includes(phase) && <form className="ad-stack" onSubmit={(event) => { event.preventDefault(); void send('submit'); }}>
      <fieldset className="ad-fieldset ad-stack" disabled={phase !== 'ready'}>
        <Field label="新的配置值" hint="敏感配置会加密保存。支持多行，换行按 LF 保存。" htmlFor="secret-value" required>
          <Textarea id="secret-value" value={value} onChange={(event) => setValue(event.target.value)} rows={6} mono
            className={masked ? (canMask ? 'ad-mask' : 'ad-mask-fallback') : undefined} autoComplete="off" autoCapitalize="off" spellCheck={false} />
        </Field>
        <div className="ad-row">
          <Button size="sm" variant="ghost" aria-controls="secret-value" onClick={() => setMasked(!masked)}>{masked ? '显示明文' : '遮罩内容'}</Button>
          <span className="ad-spacer" />
          <Button size="sm" pending={phase === 'cancelling'} onClick={() => void send('cancel')}>取消录入</Button>
          <Button size="sm" variant="primary" type="submit" pending={phase === 'saving'}>保存配置</Button>
        </div>
      </fieldset>
    </form>}
    {message && <Callout tone={phase === 'unknown' ? 'warn' : ['failed', 'ready'].includes(phase) ? 'err' : 'ok'}>{message}</Callout>}
  </Entry>;
}
