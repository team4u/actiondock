export const maskedTextareaClass = CSS.supports('-webkit-text-security', 'disc') || CSS.supports('text-security', 'disc')
  ? 'ad-mask' : 'ad-mask-fallback';
