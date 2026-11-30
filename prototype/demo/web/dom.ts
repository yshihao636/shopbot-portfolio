export function escape(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}
export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error('Missing UI element: ' + id);
  return node as T;
}
export function scrollFollow(node: HTMLElement, change: () => void): void {
  const atEnd = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
  change();
  if (atEnd) node.scrollTop = node.scrollHeight;
}
