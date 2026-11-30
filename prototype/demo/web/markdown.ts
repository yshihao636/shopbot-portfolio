import { escape } from './dom.ts';

/** Small escaped subset: paragraphs, bold, and flat lists. No HTML or links. */
export function renderMarkdown(value: unknown): string {
  const output: string[] = [];
  let block: 'p' | 'ul' | 'ol' | null = null;
  const close = () => { if (block) output.push(`</${block}>`); block = null; };
  for (const line of String(value ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!line.trim()) { close(); continue; }
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    const kind = bullet ? 'ul' : numbered ? 'ol' : 'p';
    const continuing = block === kind;
    if (!continuing) { close(); block = kind; output.push(`<${kind}>`); }
    const text = escape(bullet?.[1] ?? numbered?.[1] ?? line).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    output.push(kind === 'p' ? (continuing ? '<br>' : '') + text : `<li>${text}</li>`);
  }
  close();
  return output.join('');
}
