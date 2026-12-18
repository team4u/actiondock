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

export function localDateTime(value?: string | null) {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function tokenState(token: { enabled: boolean; expiresAt: string | null }, view?: { enabled?: boolean }) {
  if (!token.enabled) return 'disabled';
  if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) return 'expired';
  if (!view || view.enabled === false) return 'inactive-role';
  return 'enabled';
}

export const tokenStates = {
  enabled: '已启用', disabled: '已停用', expired: '已过期', 'inactive-role': '角色不可用',
};
