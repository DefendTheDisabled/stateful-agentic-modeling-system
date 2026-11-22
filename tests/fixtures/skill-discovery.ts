import matter from 'gray-matter';

/** The CP-060 discovery oracle. Native registration parses canonical YAML directly;
 * it does not perform the legacy sanitizer retry or assert the name/description types. */
function sanitizeCp060OpenCodeMarkdown(content: string): string {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/u);
  if (!match) return content;
  const frontmatter = match[1]!;
  const result = frontmatter.split(/\r?\n/u).flatMap(line => {
    if (line.trim().startsWith('#') || line.trim() === '' || /^\s+/u.test(line)) return [line];
    const entry = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/u);
    if (!entry) return [line];
    const value = entry[2]!.trim();
    if (value === '' || value === '>' || value === '|' || value.startsWith('"') || value.startsWith("'")) return [line];
    if (!value.includes(':')) return [line];
    return [`${entry[1]}: |-`, `  ${value}`];
  });
  return content.replace(frontmatter, () => result.join('\n'));
}

export function parseCp060SkillForOpenCodeDiscovery(content: string, path: string) {
  let parsed: ReturnType<typeof matter>;
  try {
    parsed = matter(content);
  } catch {
    try {
      parsed = matter(sanitizeCp060OpenCodeMarkdown(content));
    } catch {
      throw new Error(`${path}: skill frontmatter is not valid YAML`);
    }
  }
  const data: unknown = parsed.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error(`${path}: skill frontmatter is not an object`);
  }
  const record = data as Record<string, unknown>;
  if (typeof record.name !== 'string' || (record.description !== undefined && typeof record.description !== 'string')) {
    throw new Error(`${path}: skill frontmatter does not match OpenCode name/description schema`);
  }
  const body = parsed.content.replaceAll('\r\n', '\n');
  const headings = [...body.matchAll(/^#{1,6}\s+(.+?)\s*$/gmu)].map(match => match[1]!);
  return { name: record.name, description: record.description as string | undefined, body, headings };
}
