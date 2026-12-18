import { useMemo, useState } from 'react';
import hljs from 'highlight.js/lib/core';
import json from 'highlight.js/lib/languages/json';
import { CopyButton, IconButton, PaneToolbar } from './index';

hljs.registerLanguage('json', json);
const previewLength = 60_000;
const previewLines = 18;

export function CodePreview({ code, language }: { code: string; language?: 'json' }) {
  const [expanded, setExpanded] = useState(false);
  const [wrap, setWrap] = useState(false);
  const truncated = code.length > previewLength;
  const text = truncated ? code.slice(0, previewLength) : code;
  const lines = text.split('\n');
  const canFold = lines.length > previewLines;
  const shown = !expanded && canFold ? lines.slice(0, previewLines).join('\n') : text;
  // Highlight.js escapes the source before emitting its own syntax spans.
  const highlighted = useMemo(() => language === 'json' ? hljs.highlight(shown, { language, ignoreIllegals: true }).value : undefined, [language, shown]);
  return <div className="ad-code" data-wrap={wrap || undefined}>
    <PaneToolbar density="compact" surface="transparent" meta={<span className="ad-muted mono">{language === 'json' ? 'JSON' : '文本'}</span>}
      actions={<div className="ad-row">
        {canFold && <IconButton size="xs" icon={expanded ? 'chevron-up' : 'chevron-down'} label={expanded ? '折叠预览' : '展开预览'}
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)} />}
        <IconButton size="xs" icon="wrap-text" label="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)} />
        <CopyButton text={code} ariaLabel={language === 'json' ? '复制 JSON' : '复制文本'} />
      </div>} />
    <pre tabIndex={0} aria-label={language === 'json' ? 'JSON 预览' : '文本预览'}>
      {highlighted === undefined ? <code>{shown}</code> : <code dangerouslySetInnerHTML={{ __html: highlighted }} />}
    </pre>
    {truncated && <div className="ad-code-note ad-muted ad-small">内容较长，预览只显示前 60,000 个字符。复制可获取完整内容。</div>}
  </div>;
}

export function JsonPreview({ value }: { value: unknown }) {
  const code = useMemo(() => JSON.stringify(value, null, 2), [value]);
  if (code === undefined) return <p className="ad-muted">无记录</p>;
  return <CodePreview code={code} language="json" />;
}
