/**
 * Generic dot-path lookup over any structured copy tree (e.g. "en.home.steps.0.title").
 * Keeps the Figuring editor runtime completely decoupled from site-specific copy schemas.
 */
export function getCopyValueById(copyTree: unknown, id: string): string {
  if (!copyTree || typeof copyTree !== 'object') {
    return '';
  }
  const segments = id.split('.');
  let cur: unknown = copyTree;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return '';
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return '';
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return '';
    }
  }
  return typeof cur === 'string' ? cur : '';
}

export function inferLocaleFromId(id: string): string | null {
  const first = id.split('.')[0];
  if (first === 'en' || first === 'zh' || first === 'zh-CN' || first === 'ja' || first === 'ko') {
    return first;
  }
  return null;
}

export function inferPagePathFromId(id: string): string {
  if (id.startsWith('zh.home') || id.startsWith('zh.chrome')) return '/zh';
  if (id.includes('.privacy')) return '/privacy';
  if (id.includes('.terms')) return '/terms';
  return '/';
}
