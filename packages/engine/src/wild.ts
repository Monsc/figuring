/**
 * Zero-Refactor Wild Repo Scanner & Lossless Surgical Patcher for .tsx, .jsx, and .astro files.
 * Zero external dependencies — runs identically on Node.js, Cloudflare Workers Edge, and browsers.
 *
 * Guarantees:
 * - No `siteCopy.ts` or `<Editable />` wrapper required.
 * - Extracts unambiguous static HTML/JSX text nodes and safe static attributes (`href`, `alt`, `src`).
 * - Strictly skips/locks all dynamic expressions (`{expr}`, `${...}`, ternaries, `.map()` loops,
 *   nested mixed markup, raw HTML entities) so code is never guessed or corrupted.
 * - Patches exact byte spans only; preserves original quote delimiters, indentation, frontmatter,
 *   trailing newlines, and unrelated AST untouched.
 */

import { computeRevision, sha256Hex } from './hash.js';

export type WildSourceMode = 'wild-tsx' | 'wild-astro';
export type WildNodeKind = 'text' | 'attribute';
export type SafeAttrName = 'href' | 'alt' | 'src';

export type WildSkipReasonCode =
  | 'DYNAMIC_EXPRESSION'
  | 'TEMPLATE_EXPRESSION'
  | 'TERNARY_EXPRESSION'
  | 'DYNAMIC_ATTRIBUTE'
  | 'NESTED_CHILDREN'
  | 'MAPPED_LOOP_SCOPE'
  | 'HTML_ENTITY'
  | 'UNSAFE_URL_SCHEME';

export interface WildEditableNode {
  id: string;
  filePath: string;
  mode: WildSourceMode;
  kind: WildNodeKind;
  tagName: string;
  attributeName?: SafeAttrName;
  quoteChar?: '"' | "'";
  text: string;
  contentHash: string;
  start: number;
  end: number;
  line: number;
  column: number;
  locale: string | null;
}

export interface WildSkippedNode {
  id: string;
  filePath: string;
  tagName: string;
  attributeName?: SafeAttrName;
  reasonCode: WildSkipReasonCode;
  reason: string;
  line: number;
  column: number;
}

export interface WildScanResult {
  filePath: string;
  mode: WildSourceMode;
  revision: string;
  editable: Map<string, WildEditableNode>;
  skipped: WildSkippedNode[];
}

export interface WildBatchEdit {
  id: string;
  text: string;
  expectedOldText?: string;
}

export interface WildBatchPatchResult {
  source: string;
  changed: boolean;
  previousRevision: string;
  nextRevision: string;
  applied: Array<{
    id: string;
    oldText: string;
    newText: string;
    changed: boolean;
  }>;
}

export class WildPatchError extends Error {
  readonly code:
    | 'INVALID_INPUT'
    | 'ELEMENT_NOT_FOUND'
    | 'REVISION_CONFLICT'
    | 'CONTENT_CONFLICT'
    | 'UNSAFE_URL_SCHEME'
    | 'VERIFICATION_FAILED';

  constructor(
    code:
      | 'INVALID_INPUT'
      | 'ELEMENT_NOT_FOUND'
      | 'REVISION_CONFLICT'
      | 'CONTENT_CONFLICT'
      | 'UNSAFE_URL_SCHEME'
      | 'VERIFICATION_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'WildPatchError';
    this.code = code;
  }
}

const MAX_TEXT_LENGTH = 10_000;

const SAFE_TEXT_TAGS = new Set([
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
  'li',
  'label',
  'blockquote',
  'figcaption',
  'dt',
  'dd',
  'summary',
  'th',
  'td',
  'small',
  'strong',
  'em',
  'title',
  'div',
]);

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const SKIP_SUBTREE_TAGS = new Set(['script', 'style', 'pre', 'code', 'svg', 'noscript', 'textarea']);
const SAFE_ATTR_NAMES = new Set<SafeAttrName>(['href', 'alt', 'src']);
const ENTITY_REGEX = /&(?:[a-zA-Z][a-zA-Z0-9]+|#\d+|#x[0-9a-fA-F]+);/;
const LOOP_CALL_REGEX = /\.(?:map|flatMap|forEach)\s*\(/;

function normalizeFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, column: offset - lineStarts[lineIdx] + 1 };
}

function isUnsafeUrl(value: string): boolean {
  const normalized = value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:text/html')
  );
}

/**
 * Skips Astro frontmatter (`--- ... ---`) at the very start of `.astro` files.
 */
function findAstroTemplateStart(source: string): number {
  let pos = 0;
  while (pos < source.length && (source[pos] === ' ' || source[pos] === '\t' || source[pos] === '\r' || source[pos] === '\n')) {
    pos++;
  }
  if (!source.startsWith('---', pos)) return 0;
  const afterOpen = pos + 3;
  if (afterOpen < source.length && source[afterOpen] !== '\n' && source[afterOpen] !== '\r' && source[afterOpen] !== ' ') {
    return 0;
  }
  let idx = source.indexOf('\n', afterOpen);
  if (idx === -1) return source.length;
  idx++;
  while (idx < source.length) {
    const lineEnd = source.indexOf('\n', idx);
    const sliceEnd = lineEnd === -1 ? source.length : lineEnd;
    const trimmed = source.slice(idx, sliceEnd).trim();
    if (trimmed === '---') {
      return lineEnd === -1 ? source.length : lineEnd + 1;
    }
    if (lineEnd === -1) break;
    idx = lineEnd + 1;
  }
  return 0;
}

/**
 * Skips a quoted string literal starting at `pos` (opening quote at `source[pos]`).
 * Returns index immediately AFTER the closing quote.
 */
function skipQuotedString(source: string, pos: number): number {
  const quote = source[pos];
  let i = pos + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return source.length;
}

/**
 * Skips a balanced `{ ... }` expression starting at `pos` (`source[pos] === '{'`).
 * Handles strings, template literals, line/block comments, and nested braces.
 */
function skipBalancedBraces(source: string, pos: number): number {
  let depth = 0;
  let i = pos;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(source, i);
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          i = skipBalancedBraces(source, i + 1);
          continue;
        }
        if (source[i] === '`') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === '{') {
      depth++;
      i++;
      continue;
    }
    if (ch === '}') {
      depth--;
      i++;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return source.length;
}

interface ParsedAttr {
  name: string;
  kind: 'static-string' | 'dynamic' | 'boolean';
  value?: string;
  quoteChar?: '"' | "'";
  valueStart?: number;
  valueEnd?: number;
  start: number;
}

interface ParsedOpenTag {
  tagName: string;
  isIntrinsic: boolean;
  selfClosing: boolean;
  attrs: ParsedAttr[];
  openStart: number;
  openEnd: number;
}

/**
 * Attempts to parse an opening HTML/JSX tag at `pos` (`source[pos] === '<'`).
 * Returns null if `<` is a TypeScript generic, comparison operator, closing tag, or comment.
 */
function tryParseOpenTag(source: string, pos: number): ParsedOpenTag | null {
  if (source[pos] !== '<') return null;
  const next = source[pos + 1];
  if (!next || !/[a-zA-Z]/.test(next)) return null;

  let i = pos + 1;
  while (i < source.length && /[a-zA-Z0-9._:-]/.test(source[i])) {
    i++;
  }
  const tagName = source.slice(pos + 1, i);
  if (!tagName) return null;

  // Reject TypeScript generic type arguments like `Array<string>` or `useState<number>(0)`:
  // immediately after tagName must be whitespace, `/`, or `>`.
  const afterName = source[i];
  if (afterName !== undefined && !/[\s/>]/.test(afterName)) {
    return null;
  }

  // Reject TypeScript generics attached directly to an identifier (e.g. `Array<string>`, `Map<string, number>`)
  if (pos > 0 && /[a-zA-Z0-9_$]/.test(source[pos - 1])) {
    return null;
  }

  const attrs: ParsedAttr[] = [];

  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i++;
    if (i >= source.length) return null;

    if (source[i] === '/' && source[i + 1] === '>') {
      return {
        tagName,
        isIntrinsic: /^[a-z][a-z0-9-]*$/.test(tagName),
        selfClosing: true,
        attrs,
        openStart: pos,
        openEnd: i + 2,
      };
    }

    if (source[i] === '>') {
      return {
        tagName,
        isIntrinsic: /^[a-z][a-z0-9-]*$/.test(tagName),
        selfClosing: VOID_TAGS.has(tagName.toLowerCase()),
        attrs,
        openStart: pos,
        openEnd: i + 1,
      };
    }

    // JSX spread attribute `{...props}`
    if (source[i] === '{') {
      i = skipBalancedBraces(source, i);
      continue;
    }

    // Attribute name
    if (!/[a-zA-Z_:@]/.test(source[i])) {
      // Not a valid tag (likely TS generic or comparison expression)
      return null;
    }

    const attrStart = i;
    while (i < source.length && /[a-zA-Z0-9_.:@-]/.test(source[i])) i++;
    const attrName = source.slice(attrStart, i);

    while (i < source.length && /\s/.test(source[i])) i++;
    if (source[i] !== '=') {
      attrs.push({ name: attrName, kind: 'boolean', start: attrStart });
      continue;
    }
    i++; // consume '='
    while (i < source.length && /\s/.test(source[i])) i++;

    const valCh = source[i];
    if (valCh === '"' || valCh === "'") {
      const valueStart = i + 1;
      const afterQuote = skipQuotedString(source, i);
      if (afterQuote <= valueStart) return null;
      const valueEnd = afterQuote - 1;
      attrs.push({
        name: attrName,
        kind: 'static-string',
        quoteChar: valCh,
        value: source.slice(valueStart, valueEnd),
        valueStart,
        valueEnd,
        start: attrStart,
      });
      i = afterQuote;
    } else if (valCh === '{') {
      const afterBrace = skipBalancedBraces(source, i);
      attrs.push({
        name: attrName,
        kind: 'dynamic',
        value: source.slice(i, afterBrace),
        start: attrStart,
      });
      i = afterBrace;
    } else {
      return null;
    }
  }

  return null;
}

/**
 * Classifies why an expression inside `{...}` is skipped.
 */
function classifyExpressionReason(exprInner: string): { code: WildSkipReasonCode; reason: string } {
  const trimmed = exprInner.trim();
  if (LOOP_CALL_REGEX.test(trimmed)) {
    return {
      code: 'MAPPED_LOOP_SCOPE',
      reason: 'Dynamic array iteration (.map/.flatMap/.forEach) is locked to prevent multi-instance corruption.',
    };
  }
  if (trimmed.includes('`') && trimmed.includes('${')) {
    return {
      code: 'TEMPLATE_EXPRESSION',
      reason: 'Template literal interpolation (${...}) is locked and never guessed.',
    };
  }
  if (trimmed.includes('?') && trimmed.includes(':')) {
    return {
      code: 'TERNARY_EXPRESSION',
      reason: 'Conditional ternary expression is locked and read-only.',
    };
  }
  return {
    code: 'DYNAMIC_EXPRESSION',
    reason: 'Dynamic expression is automatically skipped to preserve application logic.',
  };
}

/**
 * Finds the matching closing tag `</tagName>` for an opening tag whose body begins at `bodyStart`.
 * Returns `{ closeStart, closeEnd, hasChildTags, expressions }`.
 */
interface ElementBodyScan {
  closeStart: number;
  closeEnd: number;
  hasChildTags: boolean;
  expressions: Array<{ start: number; end: number; raw: string }>;
}

function findMatchingCloseTag(source: string, tagName: string, bodyStart: number): ElementBodyScan | null {
  let depth = 1;
  let i = bodyStart;
  let hasChildTags = false;
  const expressions: Array<{ start: number; end: number; raw: string }> = [];

  while (i < source.length) {
    // HTML comment `<!-- ... -->`
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }

    // JSX/Astro expression `{...}`
    if (source[i] === '{') {
      const end = skipBalancedBraces(source, i);
      if (depth === 1) {
        expressions.push({ start: i, end, raw: source.slice(i + 1, end - 1) });
      }
      i = end;
      continue;
    }

    // Closing tag `</...>`
    if (source[i] === '<' && source[i + 1] === '/') {
      let j = i + 2;
      while (j < source.length && /[a-zA-Z0-9._:-]/.test(source[j])) j++;
      const closeName = source.slice(i + 2, j);
      while (j < source.length && /\s/.test(source[j])) j++;
      if (source[j] === '>') {
        if (closeName === tagName) {
          depth--;
          if (depth === 0) {
            return { closeStart: i, closeEnd: j + 1, hasChildTags, expressions };
          }
        }
        i = j + 1;
        continue;
      }
    }

    // Nested opening tag
    if (source[i] === '<' && /[a-zA-Z]/.test(source[i + 1] ?? '')) {
      const nested = tryParseOpenTag(source, i);
      if (nested) {
        if (depth === 1) {
          hasChildTags = true;
        }
        if (!nested.selfClosing && nested.tagName === tagName) {
          depth++;
        }
        i = nested.openEnd;
        continue;
      }
    }

    i++;
  }

  return null;
}

/**
 * Checks whether a single JSX string expression like `{"Hello"}` or `{'Hello'}` is a pure static string literal.
 */
function parsePureStaticJsxStringExpr(inner: string): {
  value: string;
  quoteChar: '"' | "'";
  innerStartOffset: number;
  innerEndOffset: number;
} | null {
  const lead = inner.match(/^\s*/)?.[0].length ?? 0;
  const trail = inner.match(/\s*$/)?.[0].length ?? 0;
  const trimmed = inner.slice(lead, inner.length - trail);
  if (trimmed.length < 2) return null;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first !== '"' && first !== "'") || first !== last) return null;
  if (skipQuotedString(trimmed, 0) !== trimmed.length) return null;

  try {
    // Decode escapes cleanly
    const jsonLike =
      first === '"'
        ? trimmed
        : `"${trimmed
            .slice(1, -1)
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')}"`;
    const decoded = JSON.parse(jsonLike) as string;
    return {
      value: decoded,
      quoteChar: first,
      innerStartOffset: lead,
      innerEndOffset: inner.length - trail,
    };
  } catch {
    return null;
  }
}

/**
 * Computes ranges inside `.tsx`/`.jsx` or `.astro` that belong to `.map(...)` / `.flatMap(...)` / `.forEach(...)`
 * callbacks so any elements inside repeated loops are deterministically skipped.
 */
function findLoopCallbackRanges(source: string, startOffset: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const regex = /\.(?:map|flatMap|forEach)\s*\(/g;
  regex.lastIndex = startOffset;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(source)) !== null) {
    const openParen = match.index + match[0].length - 1;
    let depth = 0;
    let i = openParen;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "'" || ch === '"') {
        i = skipQuotedString(source, i);
        continue;
      }
      if (ch === '`') {
        i++;
        while (i < source.length) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === '$' && source[i + 1] === '{') {
            i = skipBalancedBraces(source, i + 1);
            continue;
          }
          if (source[i] === '`') {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '/' && source[i + 1] === '/') {
        const nl = source.indexOf('\n', i + 2);
        i = nl === -1 ? source.length : nl + 1;
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? source.length : end + 2;
        continue;
      }
      if (ch === '(') {
        depth++;
        i++;
        continue;
      }
      if (ch === ')') {
        depth--;
        i++;
        if (depth === 0) {
          ranges.push([openParen, i]);
          break;
        }
        continue;
      }
      i++;
    }
  }

  return ranges;
}

function isOffsetInsideRanges(offset: number, ranges: Array<[number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (offset >= start && offset < end) return true;
  }
  return false;
}

function detectMode(filePath: string, explicitMode?: WildSourceMode): WildSourceMode {
  if (explicitMode) return explicitMode;
  return filePath.toLowerCase().endsWith('.astro') ? 'wild-astro' : 'wild-tsx';
}

/**
 * Scans a raw `.tsx`, `.jsx`, or `.astro` file without requiring `siteCopy.ts` or `<Editable />`.
 */
export function scanWildSource(
  source: string,
  options: { filePath: string; mode?: WildSourceMode; locale?: string | null },
): WildScanResult {
  const filePath = normalizeFilePath(options.filePath);
  const mode = detectMode(filePath, options.mode);
  const locale = options.locale ?? null;
  const lineStarts = buildLineStarts(source);
  const scanStart = mode === 'wild-astro' ? findAstroTemplateStart(source) : 0;
  const loopRanges = findLoopCallbackRanges(source, scanStart);

  const editable = new Map<string, WildEditableNode>();
  const skipped: WildSkippedNode[] = [];
  const tagOrdinals = new Map<string, number>();

  let i = scanStart;
  while (i < source.length) {
    // Skip comments
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }

    // In TSX/JSX outside JSX tags, skip JS strings & comments so `<p>` inside string literals or comments isn't scanned
    if (mode === 'wild-tsx') {
      if (source[i] === '/' && source[i + 1] === '/') {
        const nl = source.indexOf('\n', i + 2);
        i = nl === -1 ? source.length : nl + 1;
        continue;
      }
      if (source[i] === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? source.length : end + 2;
        continue;
      }
    }

    if (source[i] !== '<') {
      i++;
      continue;
    }

    // Closing tag — advance past it
    if (source[i + 1] === '/') {
      const gt = source.indexOf('>', i + 2);
      i = gt === -1 ? source.length : gt + 1;
      continue;
    }

    const openTag = tryParseOpenTag(source, i);
    if (!openTag) {
      i++;
      continue;
    }

    const lowerTag = openTag.tagName.toLowerCase();

    // Skip raw subtrees (`<script>`, `<style>`, `<pre>`, `<code>`, `<svg>`)
    if (openTag.isIntrinsic && SKIP_SUBTREE_TAGS.has(lowerTag)) {
      if (openTag.selfClosing) {
        i = openTag.openEnd;
      } else {
        const closeTagToken = `</${openTag.tagName}`;
        const closeIdx = source.toLowerCase().indexOf(closeTagToken.toLowerCase(), openTag.openEnd);
        if (closeIdx !== -1) {
          const gt = source.indexOf('>', closeIdx + closeTagToken.length);
          i = gt === -1 ? source.length : gt + 1;
        } else {
          i = openTag.openEnd;
        }
      }
      continue;
    }

    if (!openTag.isIntrinsic) {
      i = openTag.openEnd;
      continue;
    }

    const ordinal = (tagOrdinals.get(lowerTag) ?? 0) + 1;
    tagOrdinals.set(lowerTag, ordinal);

    // Check explicit marker ID if author happened to include one
    const explicitMarker = openTag.attrs.find(
      (a) =>
        (a.name === 'data-figuring-id' || a.name === 'data-hc-id' || a.name === 'data-sgz-id') &&
        a.kind === 'static-string' &&
        a.value &&
        a.value.trim().length > 0,
    );
    const baseElementId = explicitMarker?.value?.trim() || `${filePath}::${lowerTag}#${ordinal}`;
    const insideLoop = isOffsetInsideRanges(openTag.openStart, loopRanges);
    const tagLoc = offsetToLineCol(lineStarts, openTag.openStart);

    // 1. Inspect safe attributes (`href`, `alt`, `src`)
    for (const attr of openTag.attrs) {
      if (!SAFE_ATTR_NAMES.has(attr.name as SafeAttrName)) continue;
      const attrName = attr.name as SafeAttrName;
      const attrId = `${baseElementId}@${attrName}`;
      const attrLoc = offsetToLineCol(lineStarts, attr.start);

      if (insideLoop) {
        skipped.push({
          id: attrId,
          filePath,
          tagName: lowerTag,
          attributeName: attrName,
          reasonCode: 'MAPPED_LOOP_SCOPE',
          reason: `Attribute "${attrName}" inside loop iteration is locked.`,
          line: attrLoc.line,
          column: attrLoc.column,
        });
        continue;
      }

      if (attr.kind === 'dynamic') {
        skipped.push({
          id: attrId,
          filePath,
          tagName: lowerTag,
          attributeName: attrName,
          reasonCode: 'DYNAMIC_ATTRIBUTE',
          reason: `Dynamic attribute ${attrName}=${attr.value ?? '{...}'} is skipped and read-only.`,
          line: attrLoc.line,
          column: attrLoc.column,
        });
        continue;
      }

      if (attr.kind === 'static-string' && attr.valueStart !== undefined && attr.valueEnd !== undefined) {
        const val = attr.value ?? '';
        if ((attrName === 'href' || attrName === 'src') && isUnsafeUrl(val)) {
          skipped.push({
            id: attrId,
            filePath,
            tagName: lowerTag,
            attributeName: attrName,
            reasonCode: 'UNSAFE_URL_SCHEME',
            reason: `Unsafe URL scheme in "${attrName}" attribute is locked.`,
            line: attrLoc.line,
            column: attrLoc.column,
          });
          continue;
        }
        editable.set(attrId, {
          id: attrId,
          filePath,
          mode,
          kind: 'attribute',
          tagName: lowerTag,
          attributeName: attrName,
          quoteChar: attr.quoteChar,
          text: val,
          contentHash: sha256Hex(val),
          start: attr.valueStart,
          end: attr.valueEnd,
          line: attrLoc.line,
          column: attrLoc.column,
          locale,
        });
      }
    }

    // 2. Inspect static inner text children for non-self-closing safe text tags
    if (!openTag.selfClosing && SAFE_TEXT_TAGS.has(lowerTag)) {
      const bodyScan = findMatchingCloseTag(source, openTag.tagName, openTag.openEnd);
      if (bodyScan) {
        const rawBody = source.slice(openTag.openEnd, bodyScan.closeStart);
        const trimmedBody = rawBody.trim();

        if (insideLoop) {
          if (trimmedBody.length > 0 && !bodyScan.hasChildTags) {
            skipped.push({
              id: baseElementId,
              filePath,
              tagName: lowerTag,
              reasonCode: 'MAPPED_LOOP_SCOPE',
              reason: `Element <${lowerTag}> inside array .map() loop is locked.`,
              line: tagLoc.line,
              column: tagLoc.column,
            });
          }
          i = openTag.openEnd;
          continue;
        }

        if (bodyScan.hasChildTags) {
          // Only record skipped if there is actual interleaved prose beside child elements
          const strippedChildrenText = rawBody.replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').trim();
          if (lowerTag !== 'div' && strippedChildrenText.length > 0 && !trimmedBody.startsWith('<')) {
            skipped.push({
              id: baseElementId,
              filePath,
              tagName: lowerTag,
              reasonCode: 'NESTED_CHILDREN',
              reason: `Element <${lowerTag}> contains mixed inline markup and text; leaf tags are scanned independently.`,
              line: tagLoc.line,
              column: tagLoc.column,
            });
          }
          // Descend into body so unambiguous child leaf tags are still scanned!
          i = openTag.openEnd;
          continue;
        }

        // No child tags inside this element!
        if (bodyScan.expressions.length > 0) {
          // Special case: single pure static string expression `{"..."}` with no surrounding text
          const onlyExpr =
            bodyScan.expressions.length === 1 &&
            source.slice(openTag.openEnd, bodyScan.expressions[0].start).trim() === '' &&
            source.slice(bodyScan.expressions[0].end, bodyScan.closeStart).trim() === '';
          const pureStr = onlyExpr ? parsePureStaticJsxStringExpr(bodyScan.expressions[0].raw) : null;

          if (onlyExpr && pureStr) {
            const expr = bodyScan.expressions[0];
            const loc = offsetToLineCol(lineStarts, expr.start);
            editable.set(baseElementId, {
              id: baseElementId,
              filePath,
              mode,
              kind: 'text',
              tagName: lowerTag,
              quoteChar: pureStr.quoteChar,
              text: pureStr.value,
              contentHash: sha256Hex(pureStr.value),
              start: expr.start,
              end: expr.end,
              line: loc.line,
              column: loc.column,
              locale,
            });
          } else {
            const firstExpr = bodyScan.expressions[0];
            const classified = classifyExpressionReason(firstExpr.raw);
            skipped.push({
              id: baseElementId,
              filePath,
              tagName: lowerTag,
              reasonCode: classified.code,
              reason: classified.reason,
              line: tagLoc.line,
              column: tagLoc.column,
            });
          }
          i = bodyScan.closeEnd;
          continue;
        }

        // Pure text body with zero child tags and zero `{...}` expressions
        if (trimmedBody.length > 0) {
          if (ENTITY_REGEX.test(trimmedBody)) {
            skipped.push({
              id: baseElementId,
              filePath,
              tagName: lowerTag,
              reasonCode: 'HTML_ENTITY',
              reason: `Element <${lowerTag}> contains a raw HTML entity and is locked to avoid semantic alteration.`,
              line: tagLoc.line,
              column: tagLoc.column,
            });
          } else {
            const leadWs = rawBody.length - rawBody.trimStart().length;
            const trailWs = rawBody.length - rawBody.trimEnd().length;
            const textStart = openTag.openEnd + leadWs;
            const textEnd = bodyScan.closeStart - trailWs;
            const exactText = source.slice(textStart, textEnd);
            const loc = offsetToLineCol(lineStarts, textStart);

            editable.set(baseElementId, {
              id: baseElementId,
              filePath,
              mode,
              kind: 'text',
              tagName: lowerTag,
              text: exactText,
              contentHash: sha256Hex(exactText),
              start: textStart,
              end: textEnd,
              line: loc.line,
              column: loc.column,
              locale,
            });
          }
        }

        i = bodyScan.closeEnd;
        continue;
      }
    }

    i = openTag.openEnd;
  }

  return {
    filePath,
    mode,
    revision: computeRevision(source),
    editable,
    skipped,
  };
}

function encodeAttributeValue(text: string, quoteChar: '"' | "'"): string {
  // Never allow unescaped matching quote or raw newlines inside static attribute literals
  const cleaned = text.replace(/\r?\n/g, ' ');
  if (quoteChar === '"') {
    return cleaned.replace(/"/g, '&quot;');
  }
  return cleaned.replace(/'/g, '&#39;');
}

function encodeWildTextReplacement(
  text: string,
  node: WildEditableNode,
  originalSlice: string,
): string {
  if (node.kind === 'attribute') {
    return encodeAttributeValue(text, node.quoteChar ?? '"');
  }

  const wasJsxStringExpr = originalSlice.startsWith('{') && originalSlice.endsWith('}');
  const needsJsxExprEncoding = /[<>{}]/.test(text) || /\r?\n/.test(text);

  if (node.mode === 'wild-tsx' && (wasJsxStringExpr || needsJsxExprEncoding)) {
    return `{${JSON.stringify(text)}}`;
  }

  if (node.mode === 'wild-astro' && /[<>{}]/.test(text)) {
    return `{${JSON.stringify(text)}}`;
  }

  return text;
}

/**
 * Atomically patches one or more wild `.tsx`, `.jsx`, or `.astro` nodes by exact byte spans.
 * Preserves surrounding source, quotes, indentation, frontmatter, and trailing newlines bit-for-bit.
 */
export function patchWildSourceBatch(
  source: string,
  input: {
    edits: WildBatchEdit[];
    expectedRevision?: string;
  },
  options: { filePath: string; mode?: WildSourceMode; locale?: string | null },
): WildBatchPatchResult {
  const previousRevision = computeRevision(source);
  if (input.expectedRevision && input.expectedRevision !== previousRevision) {
    throw new WildPatchError(
      'REVISION_CONFLICT',
      `Source "${options.filePath}" changed concurrently (expected ${input.expectedRevision.slice(0, 12)}, actual ${previousRevision.slice(0, 12)}).`,
    );
  }

  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new WildPatchError('INVALID_INPUT', 'At least one edit is required.');
  }

  const seenIds = new Set<string>();
  for (const edit of input.edits) {
    if (!edit || typeof edit.id !== 'string' || typeof edit.text !== 'string') {
      throw new WildPatchError('INVALID_INPUT', 'Each edit must include string id and text.');
    }
    if (edit.text.length > MAX_TEXT_LENGTH || edit.text.includes('\u0000')) {
      throw new WildPatchError('INVALID_INPUT', 'Replacement text failed length/safety checks.');
    }
    if (seenIds.has(edit.id)) {
      throw new WildPatchError('INVALID_INPUT', `Duplicate edit id "${edit.id}".`);
    }
    seenIds.add(edit.id);
  }

  const initialScan = scanWildSource(source, options);
  const planned: Array<{ node: WildEditableNode; newText: string; changed: boolean }> = [];

  for (const edit of input.edits) {
    const node = initialScan.editable.get(edit.id);
    if (!node) {
      throw new WildPatchError(
        'ELEMENT_NOT_FOUND',
        `Wild element "${edit.id}" was not found or is locked/dynamic in "${options.filePath}".`,
      );
    }
    if (edit.expectedOldText !== undefined && node.text !== edit.expectedOldText) {
      throw new WildPatchError(
        'CONTENT_CONFLICT',
        `Wild element "${edit.id}" changed concurrently in "${options.filePath}".`,
      );
    }
    if (
      node.kind === 'attribute' &&
      (node.attributeName === 'href' || node.attributeName === 'src') &&
      isUnsafeUrl(edit.text)
    ) {
      throw new WildPatchError(
        'UNSAFE_URL_SCHEME',
        `Refused unsafe URL scheme for "${edit.id}".`,
      );
    }
    if (node.kind === 'text' && edit.text.trim().length === 0) {
      throw new WildPatchError(
        'INVALID_INPUT',
        `Wild text node "${edit.id}" cannot be patched to empty whitespace.`,
      );
    }
    planned.push({ node, newText: edit.text, changed: node.text !== edit.text });
  }

  const mutating = planned.filter((p) => p.changed).sort((a, b) => b.node.start - a.node.start);
  if (mutating.length === 0) {
    return {
      source,
      changed: false,
      previousRevision,
      nextRevision: previousRevision,
      applied: planned.map((p) => ({
        id: p.node.id,
        oldText: p.node.text,
        newText: p.newText,
        changed: false,
      })),
    };
  }

  let updated = source;
  for (const item of mutating) {
    const originalSlice = updated.slice(item.node.start, item.node.end);
    const replacement = encodeWildTextReplacement(item.newText, item.node, originalSlice);
    updated = updated.slice(0, item.node.start) + replacement + updated.slice(item.node.end);
  }

  // Post-patch Null Test verification
  const rescan = scanWildSource(updated, options);
  if (rescan.editable.size !== initialScan.editable.size) {
    throw new WildPatchError(
      'VERIFICATION_FAILED',
      `Post-patch Null Test failed: editable node count changed from ${initialScan.editable.size} to ${rescan.editable.size}.`,
    );
  }

  const expectedById = new Map(planned.map((p) => [p.node.id, p.newText]));
  for (const [id, orig] of initialScan.editable.entries()) {
    const expectedText = expectedById.has(id)
      ? orig.kind === 'attribute'
        ? encodeAttributeValue(expectedById.get(id)!, orig.quoteChar ?? '"')
        : expectedById.get(id)!
      : orig.text;
    const after = rescan.editable.get(id);
    if (!after || after.text !== expectedText) {
      throw new WildPatchError(
        'VERIFICATION_FAILED',
        `Post-patch Null Test verification failed for "${id}".`,
      );
    }
  }

  return {
    source: updated,
    changed: true,
    previousRevision,
    nextRevision: rescan.revision,
    applied: planned.map((p) => ({
      id: p.node.id,
      oldText: p.node.text,
      newText: p.newText,
      changed: p.changed,
    })),
  };
}
