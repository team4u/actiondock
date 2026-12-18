export function redactManagedCredentials(value: string): string {
  return value.replace(/ad_[0-9a-f-]{36}_[A-Za-z0-9_-]{43}/g, "[REDACTED]");
}
