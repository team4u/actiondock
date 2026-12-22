import { useRef, useState } from 'react';
import { Button, Callout, Card, Field, List, ListRow, ModalDialog, Textarea } from '../ui';
import { FormActions } from '../ui/shared';
import { useApi, type ViewDraft } from './api';
import { useMutation } from './use-resource';

interface ImportResult { views: ViewDraft[]; requiresTokenReissue: true; skippedDefault: boolean }

export function ViewImport({ close, changed }: { close: () => void; changed: (message: string) => void }) {
  const api = useApi();
  const [input, setInput] = useState('');
  const [stage, setStage] = useState<{ views: object; result: ImportResult }>();
  const mutation = useMutation();
  const form = useRef<HTMLFormElement>(null);
  function preview() {
    setStage(undefined);
    let views: unknown;
    try { views = JSON.parse(input); }
    catch { mutation.setError('请输入有效的 JSON。'); return; }
    if (!views || typeof views !== 'object') { mutation.setError('请输入视图字典、视图数组或包含 server.views 的对象。'); return; }
    const policies = views;
    void mutation.execute(async () => {
      const result = await api.post<ImportResult>('/views/import', { views: policies, preview: true });
      setStage({ views: policies, result });
    });
  }
  function apply() {
    if (!stage?.result.views.length) return;
    void mutation.execute(async () => {
      const result = await api.post<ImportResult>('/views/import', { views: stage.views, preview: false });
      changed(`已导入 ${result.views.length} 个角色视图。请为导入的视图重新签发令牌。`);
    });
  }
  return <ModalDialog open fullscreenOnMobile title="导入角色视图" initialFocus="first-field" closeDisabled={mutation.busy} onClose={close}
    onSubmit={() => { if (stage) apply(); else form.current?.requestSubmit(); }}
    footer={<FormActions busy={mutation.busy} cancel={close}
      submitLabel={stage ? '确认导入' : '预览导入'} submit={stage ? apply : () => form.current?.requestSubmit()} />}>
    <form className="ad-stack" ref={form} onSubmit={(event) => { event.preventDefault(); preview(); }}>
      <Field label="声明式视图 JSON" required hint="支持视图字典、视图数组或包含 server.views 的对象。">
        <Textarea value={input} onChange={(event) => { setInput(event.target.value); setStage(undefined); }} rows={10} mono autoComplete="off" spellCheck={false} disabled={mutation.busy} />
      </Field>
      <Callout>导入后请重新签发令牌。默认视图会被跳过。</Callout>
      {mutation.error && <Callout tone="err">{mutation.error}</Callout>}
      {stage && <Card variant="subtle"><div className="ad-tight">
        <h2 className="ad-section-title">导入预览 · {stage.result.views.length} 个视图</h2>
        {stage.result.skippedDefault && <span className="ad-muted">已跳过默认视图</span>}
        <List label="待导入视图" density="compact">{stage.result.views.map((view) => <ListRow key={view.name} interactive={false}
          title={view.name} description={<span className="ad-wrap">{[...view.packageAllowlist, ...view.actionAllowlist].join('、') || '未授权动作'}</span>}
          meta={[view.enableMcp && 'MCP', view.enableManagement && '配置与状态管理'].filter(Boolean).join('、')} />)}</List>
        <div><Button size="sm" onClick={preview} disabled={mutation.busy}>重新预览</Button></div>
      </div></Card>}
    </form>
  </ModalDialog>;
}
