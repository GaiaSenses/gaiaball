// Tiny DOM helpers shared by the firmware UI (status block, update dialog).

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

export function button(label: string, onClick: () => void, cls?: string): HTMLButtonElement {
  const b = el('button', { type: 'button' }, label);
  if (cls) b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}
