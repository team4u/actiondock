const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });

export function formatDate(value?: string | null) {
  if (!value) return '无';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateFormat.format(date);
}

export function matches(query: string, ...parts: (string | undefined)[]) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const text = parts.join(' ').toLowerCase();
  return terms.every((term) => text.includes(term));
}

export async function copyText(text: string) {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Try the browser's selection-based copy mechanism.
    }
  }
  const active = document.activeElement;
  const field = document.createElement('textarea');
  field.className = 'sr-only';
  field.value = text;
  const container = document.querySelector('dialog[open]') ?? document.body;
  container.append(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  } finally {
    field.remove();
    if (active instanceof HTMLElement) active.focus();
  }
}
