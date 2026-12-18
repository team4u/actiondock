export function takeFragmentTicket(): string | null {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  if (!fragment.has('ticket')) return null;
  const ticket = fragment.get('ticket');
  history.replaceState(history.state, '', location.pathname + location.search);
  return ticket;
}
