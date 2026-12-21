export function parseOrigins(text: string): string[] | null {
  if (!text.trim()) return [];
  if (text.trim() === '*') return ['*'];

  const origins = new Set<string>();
  for (const item of text.split(/[,，]/)) {
    const value = item.trim();
    // Reject paths and credentials before URL normalization can discard them.
    if (!/^https?:\/\/[^\s/?#@*\\]+\/?$/i.test(value)) return null;
    try {
      const { origin } = new URL(value);
      if (origin.includes('*')) return null;
      origins.add(origin);
    } catch {
      return null;
    }
  }
  return [...origins];
}
