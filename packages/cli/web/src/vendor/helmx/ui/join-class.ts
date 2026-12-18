/**
 * Join non-empty CSS class-name fragments into a single space-separated string.
 *
 * Trims each string fragment and drops falsy, empty, and whitespace-only values
 * so conditional class expressions never produce stray leading, trailing, or
 * repeated spaces.
 */
export function joinClass(...parts: ReadonlyArray<string | false | null | undefined>): string {
  const classes: string[] = []
  for (const part of parts) {
    if (typeof part !== 'string') continue
    const trimmed = part.trim()
    if (trimmed !== '') classes.push(trimmed)
  }
  return classes.join(' ')
}
