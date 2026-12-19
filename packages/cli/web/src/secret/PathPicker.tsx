import { useEffect, useId, useState } from 'react';
import { Button, ErrorText, Field, Input, LoadingState } from '../ui';
import { Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger } from '../vendor/helmx/ui/primitives/Dialog';

export type PathListing = {
  directory: string;
  parent: string | null;
  entries: { name: string; path: string; directory: boolean }[];
  truncated: boolean;
};
export type BrowsePaths = (mode: 'file' | 'directory', path: string, signal: AbortSignal) => Promise<PathListing>;

export function PathPicker({ mode, value, label, disabled, browse, onSelect }: {
  mode: 'file' | 'directory'; value: string; label: string; disabled: boolean; browse: BrowsePaths; onSelect: (path: string) => void;
}) {
  const [request, setRequest] = useState<{ path: string }>();
  const [listing, setListing] = useState<PathListing>();
  const [error, setError] = useState(false);
  const [path, setPath] = useState('');
  const id = useId();
  const select = (path: string) => { setRequest(undefined); onSelect(path); };

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    void browse(mode, request.path, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setListing(result);
      setPath(result.directory);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [request, browse, mode]);

  function go(path: string) {
    setError(false);
    setListing(undefined);
    setRequest({ path });
  }

  return <Dialog open={request !== undefined} onOpenChange={(open) => {
    if (open) { setPath(value); go(value); }
    else setRequest(undefined);
  }}>
    <DialogTrigger asChild><Button size="xs" variant="ghost" disabled={disabled} aria-label={`浏览 ${label}`}>浏览</Button></DialogTrigger>
    <DialogPortal><DialogOverlay className="helmx-modal-backdrop">
      <DialogContent className="helmx-modal ad-path-dialog" aria-describedby={undefined} onKeyDown={(event) => event.stopPropagation()}>
        <DialogTitle>选择{label}</DialogTitle>
        <div className="ad-tight">
          <Field htmlFor={id} label="CLI 所在机器的目录">
            <div className="ad-path-toolbar">
              <Input id={id} value={path} onChange={(event) => setPath(event.target.value)} onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); go(path); }
              }} />
              <Button size="sm" onClick={() => go(path)}>打开</Button>
            </div>
          </Field>
          {error && <ErrorText>无法读取该目录。请检查路径或返回起始目录。</ErrorText>}
          {error && <div><Button size="sm" onClick={() => go('')}>返回起始目录</Button></div>}
          {!error && !listing && <LoadingState label="正在读取目录…" />}
          {listing && <>
            <div className="ad-row">
              <Button size="sm" disabled={listing.parent === null} onClick={() => go(listing.parent ?? '')}>上级目录</Button>
              {mode === 'directory' && <Button size="sm" variant="primary" onClick={() => select(listing.directory)}>选择当前目录</Button>}
            </div>
            <div className="ad-path-list ad-tight">
              {listing.entries.map((entry) => <Button key={entry.path} size="sm" variant="ghost"
                onClick={() => entry.directory ? go(entry.path) : select(entry.path)}>{entry.directory ? `${entry.name}/` : entry.name}</Button>)}
              {listing.entries.length === 0 && <span className="ad-muted">目录为空</span>}
            </div>
            {listing.truncated && <p className="ad-muted">列表已截断。可以直接输入其他路径。</p>}
          </>}
          <div className="ad-row ad-end"><Button size="sm" onClick={() => setRequest(undefined)}>取消</Button></div>
        </div>
      </DialogContent>
    </DialogOverlay></DialogPortal>
  </Dialog>;
}
