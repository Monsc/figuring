import ts from 'typescript';
import { parseTsx, scanSource } from './ast.js';
import { sha256Hex } from './hash.js';

export interface InstrumentOptions {
  prefix?: string;
  filePath?: string;
}

export interface InstrumentResult {
  source: string;
  addedIds: string[];
  skippedCount: number;
}

const INTRINSIC_TEXT_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'span',
  'a',
  'button',
  'label',
  'li',
  'dt',
  'dd',
  'figcaption',
  'blockquote',
  'strong',
  'em',
  'small',
]);

const LOOP_METHODS = new Set(['map', 'flatMap', 'forEach']);

function insideLoop(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const parent = cur.parent;
      if (parent && ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
        if (LOOP_METHODS.has(parent.expression.name.text)) return true;
      }
    }
    if (ts.isForStatement(cur) || ts.isForOfStatement(cur) || ts.isForInStatement(cur)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function slugPrefix(filePath: string): string {
  const cleaned = filePath
    .replace(/^src\/app\//, '')
    .replace(/\.(tsx|jsx)$/, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned || 'page';
}

/**
 * One-time deterministic AST instrumentation tool:
 * inserts stable `data-hc-id="..."` attributes onto eligible static intrinsic text elements.
 * Never touches dynamic expressions, nested markup, HTML entities, or loop items.
 */
export function instrumentSource(
  source: string,
  options: InstrumentOptions = {},
): InstrumentResult {
  const filePath = options.filePath ?? 'page.tsx';
  const prefix = options.prefix ?? slugPrefix(filePath);
  const sf = parseTsx(source, filePath);
  const existing = scanSource(source, { fileName: filePath });
  const usedIds = new Set<string>(existing.allIds);

  const insertions: Array<{ pos: number; id: string }> = [];
  let skippedCount = 0;
  let seq = 1;

  function nextStableId(tagName: string, text: string): string {
    const hash4 = sha256Hex(`${prefix}:${tagName}:${seq}:${text}`).slice(0, 6);
    let candidate = `${prefix}-${tagName}-${hash4}`;
    while (usedIds.has(candidate)) {
      seq++;
      candidate = `${prefix}-${tagName}-${sha256Hex(`${prefix}:${tagName}:${seq}:${text}`).slice(0, 6)}`;
    }
    usedIds.add(candidate);
    seq++;
    return candidate;
  }

  function walk(node: ts.Node) {
    if (ts.isJsxElement(node)) {
      const open = node.openingElement;
      const tagName = open.tagName.getText(sf);
      const hasMarker = open.attributes.properties.some(
        (prop) =>
          ts.isJsxAttribute(prop) &&
          (prop.name.getText(sf) === 'data-hc-id' || prop.name.getText(sf) === 'data-sgz-id'),
      );

      if (!hasMarker && INTRINSIC_TEXT_TAGS.has(tagName)) {
        if (insideLoop(node) || node.children.length !== 1) {
          skippedCount++;
        } else {
          const child = node.children[0];
          let staticText: string | null = null;
          if (ts.isJsxText(child)) {
            const raw = source.slice(child.pos, child.end);
            if (!raw.includes('&') && !/[\r\n]/.test(raw) && raw === raw.trim() && raw.length > 0) {
              staticText = raw;
            }
          } else if (
            ts.isJsxExpression(child) &&
            child.expression &&
            ts.isStringLiteral(child.expression)
          ) {
            staticText = child.expression.text;
          }

          if (staticText !== null) {
            const id = nextStableId(tagName, staticText);
            // Insert right after the tag name before existing attributes or closing '>'
            insertions.push({ pos: open.tagName.end, id });
          } else {
            skippedCount++;
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  }

  walk(sf);

  if (insertions.length === 0) {
    return { source, addedIds: [], skippedCount };
  }

  let updated = source;
  for (const ins of [...insertions].sort((a, b) => b.pos - a.pos)) {
    updated = updated.slice(0, ins.pos) + ` data-hc-id="${ins.id}"` + updated.slice(ins.pos);
  }

  // Verify the instrumented source parses cleanly and exposes every added ID
  const verified = scanSource(updated, { fileName: filePath });
  for (const ins of insertions) {
    if (!verified.editable.has(ins.id)) {
      throw new Error(`Instrumentation verification failed for generated ID "${ins.id}".`);
    }
  }

  return {
    source: updated,
    addedIds: insertions.map((i) => i.id),
    skippedCount,
  };
}
