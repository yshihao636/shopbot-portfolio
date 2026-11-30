// Top-bar links. Production builds set the VITE_LINK_* variables; a link without an address is not shown.
const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {};

export const LINKS = [
  { label: '结论', href: env.VITE_LINK_CONCLUSION ?? '' },
  { label: '原型', href: env.VITE_LINK_PROTOTYPE ?? 'https://proto.velox26.eu.cc/' },
  { label: '仓库', href: env.VITE_LINK_REPO ?? '' },
].filter(link => /^https:\/\//.test(link.href));
