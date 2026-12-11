/**
 * Content Script 域名规则匹配与可编辑区域检测工具
 */

/**
 * 标准化域名（去协议、路径、端口与首尾空白，转小写）
 */
export function normalizeDomain(input: string): string {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://')) {
      return new URL(trimmed).hostname.toLowerCase();
    }
    return trimmed.replace(/^\/+|\/+$/g, '').split('/')[0]?.split(':')[0] ?? '';
  } catch {
    return trimmed;
  }
}

/**
 * 判断 hostname 是否匹配规则列表（支持精确匹配与子域名后缀匹配）
 */
export function isDomainInList(hostname: string, rules: string[]): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || rules.length === 0) return false;

  for (const rawRule of rules) {
    const rule = normalizeDomain(rawRule);
    if (!rule) continue;
    if (host === rule || host.endsWith(`.${rule}`)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断事件目标或当前焦点是否位于可编辑控件内
 * （屏蔽 input、textarea、contenteditable 内部划词，避免编辑态误触）
 */
export function isEditableElement(node: Node | null): boolean {
  if (!node) return false;
  const el =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  if (!el) return false;

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return true;
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return true;
  }

  const closestEditable = el.closest(
    'input, textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
  );
  return closestEditable !== null;
}
