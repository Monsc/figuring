import { computeRevision, sha256Hex } from './hash.js';
import { createUnifiedDiff, type DiffLine, type UnifiedDiff } from './diff.js';

export { computeRevision, sha256Hex, createUnifiedDiff, type DiffLine, type UnifiedDiff };

export interface EdgeStructuredNode {
  id: string;
  exportName: string;
  path: string[];
  locale: string | null;
  text: string;
  start: number;
  end: number;
  contentHash: string;
}

export interface EdgeScanOptions {
  exportNames?: readonly string[];
  idPrefix?: string;
  stripExportName?: boolean;
}

export interface EdgeScanResult {
  revision: string;
  editable: Map<string, EdgeStructuredNode>;
}

export interface EdgeBatchEdit {
  id: string;
  text: string;
  expectedOldText?: string;
}

export interface EdgeBatchPatchResult {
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

export class EdgePatchError extends Error {
  readonly code:
    | 'SYNTAX_ERROR'
    | 'REVISION_CONFLICT'
    | 'CONTENT_CONFLICT'
    | 'INVALID_INPUT'
    | 'ELEMENT_NOT_FOUND'
    | 'VERIFICATION_FAILED';

  constructor(code: EdgePatchError['code'], message: string) {
    super(message);
    this.name = 'EdgePatchError';
    this.code = code;
  }
}

type TokenKind =
  | 'ident'
  | 'string'
  | 'number'
  | 'template_simple'
  | 'punct'
  | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  start: number;
  end: number;
}

const KNOWN_LOCALES = new Set(['en', 'zh', 'zh-CN', 'zh-TW', 'ja', 'ko', 'fr', 'de', 'es']);
const MAX_TEXT_LENGTH = 8000;

function decodeEscape(src: string, idx: number): { ch: string; next: number } {
  const esc = src[idx];
  switch (esc) {
    case 'n':
      return { ch: '\n', next: idx + 1 };
    case 'r':
      return { ch: '\r', next: idx + 1 };
    case 't':
      return { ch: '\t', next: idx + 1 };
    case 'b':
      return { ch: '\b', next: idx + 1 };
    case 'f':
      return { ch: '\f', next: idx + 1 };
    case 'v':
      return { ch: '\v', next: idx + 1 };
    case '0':
      return { ch: '\0', next: idx + 1 };
    case '\\':
      return { ch: '\\', next: idx + 1 };
    case "'":
      return { ch: "'", next: idx + 1 };
    case '"':
      return { ch: '"', next: idx + 1 };
    case '`':
      return { ch: '`', next: idx + 1 };
    case 'x': {
      const hex = src.slice(idx + 1, idx + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { ch: String.fromCharCode(parseInt(hex, 16)), next: idx + 3 };
      }
      return { ch: 'x', next: idx + 1 };
    }
    case 'u': {
      if (src[idx + 1] === '{') {
        const close = src.indexOf('}', idx + 2);
        if (close !== -1) {
          const hex = src.slice(idx + 2, close);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            return { ch: String.fromCodePoint(parseInt(hex, 16)), next: close + 1 };
          }
        }
      } else {
        const hex = src.slice(idx + 1, idx + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { ch: String.fromCharCode(parseInt(hex, 16)), next: idx + 5 };
        }
      }
      return { ch: 'u', next: idx + 1 };
    }
    case '\n':
      return { ch: '', next: idx + 1 };
    case '\r':
      return { ch: '', next: src[idx + 1] === '\n' ? idx + 2 : idx + 1 };
    default:
      return { ch: esc ?? '', next: idx + 1 };
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\ufeff') {
      i++;
      continue;
    }
    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      let val = '';
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          const dec = decodeEscape(source, i + 1);
          val += dec.ch;
          i = dec.next;
          continue;
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        val += c;
        i++;
      }
      if (!closed) {
        throw new EdgePatchError('SYNTAX_ERROR', `Unterminated string literal at offset ${start}.`);
      }
      tokens.push({ kind: 'string', value: val, start, end: i });
      continue;
    }
    // Backtick template literal (mark dynamic if `${` appears)
    if (ch === '`') {
      const start = i;
      i++;
      let val = '';
      let hasInterpolation = false;
      let closed = false;
      let braceDepth = 0;
      while (i < len) {
        const c = source[i];
        if (braceDepth === 0 && c === '\\') {
          const dec = decodeEscape(source, i + 1);
          val += dec.ch;
          i = dec.next;
          continue;
        }
        if (braceDepth === 0 && c === '$' && source[i + 1] === '{') {
          hasInterpolation = true;
          braceDepth = 1;
          i += 2;
          continue;
        }
        if (braceDepth > 0) {
          if (c === '{') braceDepth++;
          else if (c === '}') braceDepth--;
          i++;
          continue;
        }
        if (c === '`') {
          i++;
          closed = true;
          break;
        }
        val += c;
        i++;
      }
      if (!closed) {
        throw new EdgePatchError('SYNTAX_ERROR', `Unterminated template literal at offset ${start}.`);
      }
      tokens.push({
        kind: hasInterpolation ? 'punct' : 'template_simple',
        value: hasInterpolation ? '__DYNAMIC_TEMPLATE__' : val,
        start,
        end: i,
      });
      continue;
    }
    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ kind: 'ident', value: source.slice(start, i), start, end: i });
      continue;
    }
    // Number
    if (/[0-9]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[0-9._xXa-fA-FeE]/.test(source[i])) i++;
      tokens.push({ kind: 'number', value: source.slice(start, i), start, end: i });
      continue;
    }
    // Punctuation (handle multi-char `...` and `=>`)
    if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
      tokens.push({ kind: 'punct', value: '...', start: i, end: i + 3 });
      i += 3;
      continue;
    }
    if (ch === '=' && source[i + 1] === '>') {
      tokens.push({ kind: 'punct', value: '=>', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
    i++;
  }

  tokens.push({ kind: 'eof', value: '', start: len, end: len });
  return tokens;
}

/**
 * Zero-dependency deterministic TypeScript structured-copy scanner for Cloudflare Workers (< 1ms CPU).
 * Mirrors `scanStructuredCopy` for exported `const X = { ... }` static string literals and fail-closes on dynamic expressions.
 */
export function scanStructuredCopyEdge(
  source: string,
  options: EdgeScanOptions = {},
): EdgeScanResult {
  const tokens = tokenize(source);
  const allowedExports = options.exportNames ? new Set(options.exportNames) : null;
  const editable = new Map<string, EdgeStructuredNode>();
  let pos = 0;

  const peek = (offset = 0): Token => tokens[Math.min(pos + offset, tokens.length - 1)];
  const next = (): Token => tokens[Math.min(pos++, tokens.length - 1)];

  function makeId(exportName: string, pathSegments: string[]): string {
    const base = options.stripExportName ? pathSegments.join('.') : [exportName, ...pathSegments].join('.');
    return options.idPrefix ? `${options.idPrefix}${base}` : base;
  }

  function skipBalanced(open: string, close: string): void {
    if (peek().value !== open) return;
    next();
    let depth = 1;
    while (depth > 0 && peek().kind !== 'eof') {
      const tok = next();
      if (tok.value === open) depth++;
      else if (tok.value === close) depth--;
    }
  }

  function skipTypeAnnotation(): void {
    // Skips `: TypeExpr` until top-level `=`
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (peek().kind !== 'eof') {
      const tok = peek();
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0 && tok.value === '=') {
        return;
      }
      if (tok.value === '<') angle++;
      else if (tok.value === '>' && angle > 0) angle--;
      else if (tok.value === '(') paren++;
      else if (tok.value === ')' && paren > 0) paren--;
      else if (tok.value === '{') brace++;
      else if (tok.value === '}' && brace > 0) brace--;
      else if (tok.value === '[') bracket++;
      else if (tok.value === ']' && bracket > 0) bracket--;
      next();
    }
  }

  function skipUnknownExpressionUntil(stopValues: ReadonlySet<string>): void {
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (peek().kind !== 'eof') {
      const tok = peek();
      if (paren === 0 && brace === 0 && bracket === 0 && stopValues.has(tok.value)) {
        return;
      }
      if (tok.value === '(') paren++;
      else if (tok.value === ')' && paren > 0) paren--;
      else if (tok.value === '{') brace++;
      else if (tok.value === '}' && brace > 0) brace--;
      else if (tok.value === '[') bracket++;
      else if (tok.value === ']' && bracket > 0) bracket--;
      next();
    }
  }

  function skipPostExpressionAssertions(stopValues: ReadonlySet<string>): void {
    while (peek().kind === 'ident' && (peek().value === 'as' || peek().value === 'satisfies')) {
      next();
      skipUnknownExpressionUntil(stopValues);
    }
  }

  function parseValue(
    exportName: string,
    pathSegments: string[],
    stopValues: ReadonlySet<string>,
  ): void {
    let wrappedParens = 0;
    while (peek().value === '(') {
      next();
      wrappedParens++;
    }

    const tok = peek();
    if (tok.kind === 'string' || tok.kind === 'template_simple') {
      next();
      for (let w = 0; w < wrappedParens; w++) {
        if (peek().value === ')') next();
      }
      skipPostExpressionAssertions(stopValues);
      // Only accept if nothing follows before comma/closing delimiter (rejects `'a' + b`)
      if (stopValues.has(peek().value)) {
        const id = makeId(exportName, pathSegments);
        const locale = pathSegments.length > 0 && KNOWN_LOCALES.has(pathSegments[0]) ? pathSegments[0] : null;
        editable.set(id, {
          id,
          exportName,
          path: [...pathSegments],
          locale,
          text: tok.value,
          start: tok.start,
          end: tok.end,
          contentHash: sha256Hex(tok.value),
        });
      } else {
        skipUnknownExpressionUntil(stopValues);
      }
      return;
    }

    if (tok.value === '{') {
      parseObject(exportName, pathSegments);
      for (let w = 0; w < wrappedParens; w++) {
        if (peek().value === ')') next();
      }
      skipPostExpressionAssertions(stopValues);
      return;
    }

    if (tok.value === '[') {
      parseArray(exportName, pathSegments);
      for (let w = 0; w < wrappedParens; w++) {
        if (peek().value === ')') next();
      }
      skipPostExpressionAssertions(stopValues);
      return;
    }

    // Dynamic or primitive value: skip cleanly
    skipUnknownExpressionUntil(stopValues);
  }

  const OBJ_STOPS = new Set([',', '}']);
  const ARR_STOPS = new Set([',', ']']);

  function parseObject(exportName: string, pathSegments: string[]): void {
    if (peek().value !== '{') return;
    next(); // consume '{'
    while (peek().kind !== 'eof' && peek().value !== '}') {
      if (peek().value === ',') {
        next();
        continue;
      }
      if (peek().value === '...') {
        skipUnknownExpressionUntil(OBJ_STOPS);
        if (peek().value === ',') next();
        continue;
      }
      if (peek().value === '[') {
        skipBalanced('[', ']');
        if (peek().value === ':') next();
        skipUnknownExpressionUntil(OBJ_STOPS);
        if (peek().value === ',') next();
        continue;
      }

      const keyTok = peek();
      if (
        (keyTok.kind === 'ident' || keyTok.kind === 'string' || keyTok.kind === 'number') &&
        peek(1).value === ':'
      ) {
        next(); // key
        next(); // ':'
        parseValue(exportName, [...pathSegments, keyTok.value], OBJ_STOPS);
        if (peek().value === ',') next();
        continue;
      }

      // Shorthand or method property -> skip
      skipUnknownExpressionUntil(OBJ_STOPS);
      if (peek().value === ',') next();
    }
    if (peek().value === '}') next();
  }

  function parseArray(exportName: string, pathSegments: string[]): void {
    if (peek().value !== '[') return;
    next(); // consume '['
    let idx = 0;
    while (peek().kind !== 'eof' && peek().value !== ']') {
      if (peek().value === ',') {
        next();
        idx++;
        continue;
      }
      if (peek().value === '...') {
        skipUnknownExpressionUntil(ARR_STOPS);
        if (peek().value === ',') next();
        idx++;
        continue;
      }
      parseValue(exportName, [...pathSegments, String(idx)], ARR_STOPS);
      if (peek().value === ',') next();
      idx++;
    }
    if (peek().value === ']') next();
  }

  // Top-level scan for `export const <NAME> (: Type)? = { ... }`
  let braceDepth = 0;
  while (peek().kind !== 'eof') {
    const tok = peek();
    if (tok.value === '{') {
      braceDepth++;
      next();
      continue;
    }
    if (tok.value === '}') {
      if (braceDepth > 0) braceDepth--;
      next();
      continue;
    }
    if (
      braceDepth === 0 &&
      tok.kind === 'ident' &&
      tok.value === 'export' &&
      peek(1).kind === 'ident' &&
      peek(1).value === 'const' &&
      peek(2).kind === 'ident'
    ) {
      next(); // export
      next(); // const
      const nameTok = next();
      const exportName = nameTok.value;
      if (peek().value === ':') {
        next();
        skipTypeAnnotation();
      }
      if (peek().value === '=') {
        next();
        if (!allowedExports || allowedExports.has(exportName)) {
          while (peek().value === '(') next();
          if (peek().value === '{') {
            parseObject(exportName, []);
          }
        }
      }
      continue;
    }
    next();
  }

  return {
    revision: computeRevision(source),
    editable,
  };
}

function encodeTsString(text: string): string {
  return JSON.stringify(text)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function patchStructuredCopyBatchEdge(
  source: string,
  input: {
    edits: EdgeBatchEdit[];
    expectedRevision?: string;
  },
  options: EdgeScanOptions = {},
): EdgeBatchPatchResult {
  const previousRevision = computeRevision(source);
  if (input.expectedRevision !== undefined && input.expectedRevision !== previousRevision) {
    throw new EdgePatchError(
      'REVISION_CONFLICT',
      'Source file revision changed concurrently.',
    );
  }
  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new EdgePatchError('INVALID_INPUT', 'Edits array must be non-empty.');
  }

  const seenIds = new Set<string>();
  for (const edit of input.edits) {
    if (typeof edit.id !== 'string' || edit.id.trim() === '' || typeof edit.text !== 'string') {
      throw new EdgePatchError('INVALID_INPUT', 'Each edit must have valid string id and text.');
    }
    if (edit.text.length > MAX_TEXT_LENGTH || edit.text.includes('\u0000')) {
      throw new EdgePatchError('INVALID_INPUT', 'Replacement text failed length/safety check.');
    }
    if (seenIds.has(edit.id)) {
      throw new EdgePatchError('INVALID_INPUT', `Duplicate edit id "${edit.id}".`);
    }
    seenIds.add(edit.id);
  }

  const initialScan = scanStructuredCopyEdge(source, options);
  const planned: Array<{ node: EdgeStructuredNode; newText: string; changed: boolean }> = [];

  for (const edit of input.edits) {
    const node = initialScan.editable.get(edit.id);
    if (!node) {
      throw new EdgePatchError(
        'ELEMENT_NOT_FOUND',
        `Element "${edit.id}" was not found or is not statically editable.`,
      );
    }
    if (edit.expectedOldText !== undefined && node.text !== edit.expectedOldText) {
      throw new EdgePatchError(
        'CONTENT_CONFLICT',
        `Element "${edit.id}" changed concurrently in source.`,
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
    updated = updated.slice(0, item.node.start) + encodeTsString(item.newText) + updated.slice(item.node.end);
  }

  const rescan = scanStructuredCopyEdge(updated, options);
  if (rescan.editable.size !== initialScan.editable.size) {
    throw new EdgePatchError(
      'VERIFICATION_FAILED',
      'Post-patch verification detected unexpected change in editable node count.',
    );
  }

  const expectedById = new Map(planned.map((p) => [p.node.id, p.newText]));
  for (const [id, orig] of initialScan.editable.entries()) {
    const expected = expectedById.has(id) ? expectedById.get(id)! : orig.text;
    const after = rescan.editable.get(id);
    if (!after || after.text !== expected) {
      throw new EdgePatchError(
        'VERIFICATION_FAILED',
        `Post-patch verification failed for "${id}".`,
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

export {
  scanWildSource,
  patchWildSourceBatch,
  WildPatchError,
  type WildSourceMode,
  type WildNodeKind,
  type SafeAttrName,
  type WildSkipReasonCode,
  type WildEditableNode,
  type WildSkippedNode,
  type WildScanResult,
  type WildBatchEdit,
  type WildBatchPatchResult,
} from './wild.js';

export {
  LICENSE_KEY_PREFIX,
  ATTRIBUTION_BADGE_TEXT,
  ATTRIBUTION_BADGE_HREF,
  DEFAULT_FIGURING_LICENSE_PUBLIC_KEY_SPKI,
  verifyLicenseKeyOffline,
  evaluateLicenseEntitlement,
  isElementPermittedByScopeLocks,
  type LicenseTier,
  type EntitlementTier,
  type LicensePayload,
  type FiguringBrandingConfig,
  type FiguringEditorConfig,
  type LicenseReasonCode,
  type LicenseVerificationResult,
  type LicenseEntitlement,
} from './license.js';

