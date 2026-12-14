import ts from 'typescript';
import { PatchEngineError, type BatchEditItem, type BatchPatchInput, type BatchPatchResult, type PatchInput, type PatchResult } from './ast.js';
import { computeRevision, sha256Hex } from './hash.js';

export type StructuredRejectionCode =
  | 'DYNAMIC_EXPRESSION'
  | 'COMPUTED_PROPERTY'
  | 'SPREAD_ELEMENT'
  | 'UNSUPPORTED_VALUE';

export interface StructuredEditableNode {
  id: string;
  exportName: string;
  path: string[];
  locale: string | null;
  text: string;
  start: number;
  end: number;
  contentHash: string;
  line: number;
  column: number;
  kind: 'ts-string-literal';
}

export interface StructuredRejectedNode {
  id: string;
  exportName: string;
  path: string[];
  reasonCode: StructuredRejectionCode;
  reason: string;
  line: number;
  column: number;
}

export interface StructuredScanOptions {
  fileName?: string;
  /** Restrict scanning to specific exported const names (e.g. ['SITE_COPY']). Omit to scan all exported const object literals. */
  exportNames?: readonly string[];
  /** Optional prefix prepended to IDs (default: none when single export with stripExportName=true, else `${exportName}.`). */
  idPrefix?: string;
  /** If true, omit exportName from generated IDs (useful when one canonical copy export owns the file). */
  stripExportName?: boolean;
}

export interface StructuredScanResult {
  revision: string;
  editable: Map<string, StructuredEditableNode>;
  rejected: Map<string, StructuredRejectedNode>;
  allIds: string[];
}

const KNOWN_LOCALES = new Set(['en', 'zh', 'zh-CN', 'zh-TW', 'ja', 'ko', 'fr', 'de', 'es']);
const MAX_TEXT_LENGTH = 8000;

function parseTsFile(source: string, fileName: string): ts.SourceFile {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = (sf as ts.SourceFile & { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    const msg = ts.flattenDiagnosticMessageText(diagnostics[0].messageText, '\n');
    throw new PatchEngineError('SYNTAX_ERROR', `TypeScript syntax error in ${fileName}: ${msg}`);
  }
  return sf;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isAsExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

function getStaticPropertyKey(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function encodeTsString(text: string): string {
  return JSON.stringify(text)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function validateStructuredText(id: unknown, text: unknown): asserts text is string {
  if (typeof id !== 'string' || id.trim() === '' || id.length > 260) {
    throw new PatchEngineError('INVALID_INPUT', 'Structured copy ID must be a valid non-empty string.');
  }
  if (typeof text !== 'string') {
    throw new PatchEngineError('INVALID_INPUT', 'Replacement text must be a string.');
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new PatchEngineError('INVALID_INPUT', `Text exceeds maximum length of ${MAX_TEXT_LENGTH} characters.`);
  }
  if (text.includes('\u0000')) {
    throw new PatchEngineError('INVALID_INPUT', 'Text cannot contain null bytes.');
  }
}

/**
 * Deterministic TypeScript AST scanner for structured copy modules (e.g. `export const SITE_COPY = { en: { ... }, zh: { ... } }`).
 * Extracts exact string literal spans while fail-closing on dynamic expressions, spreads, and computed keys.
 */
export function scanStructuredCopy(
  source: string,
  options: StructuredScanOptions = {},
): StructuredScanResult {
  const fileName = options.fileName ?? 'siteCopy.ts';
  const sf = parseTsFile(source, fileName);
  const allowedExports = options.exportNames ? new Set(options.exportNames) : null;

  const editable = new Map<string, StructuredEditableNode>();
  const rejected = new Map<string, StructuredRejectedNode>();
  const seen = new Set<string>();
  const allIds: string[] = [];

  function lineCol(pos: number): { line: number; column: number } {
    const lc = sf.getLineAndCharacterOfPosition(pos);
    return { line: lc.line + 1, column: lc.character + 1 };
  }

  function makeId(exportName: string, pathSegments: string[]): string {
    const base = options.stripExportName ? pathSegments.join('.') : [exportName, ...pathSegments].join('.');
    return options.idPrefix ? `${options.idPrefix}${base}` : base;
  }

  function detectLocale(pathSegments: string[]): string | null {
    if (pathSegments.length > 0 && KNOWN_LOCALES.has(pathSegments[0])) {
      return pathSegments[0];
    }
    return null;
  }

  function registerId(id: string): void {
    if (seen.has(id)) {
      throw new PatchEngineError('DUPLICATE_ID', `Duplicate structured copy ID "${id}" in ${fileName}.`);
    }
    seen.add(id);
    allIds.push(id);
  }

  function visitValue(exportName: string, expr: ts.Expression, pathSegments: string[]): void {
    const unwrapped = unwrapExpression(expr);

    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
      const id = makeId(exportName, pathSegments);
      registerId(id);
      const start = unwrapped.getStart(sf);
      const { line, column } = lineCol(start);
      editable.set(id, {
        id,
        exportName,
        path: [...pathSegments],
        locale: detectLocale(pathSegments),
        text: unwrapped.text,
        start,
        end: unwrapped.end,
        contentHash: sha256Hex(unwrapped.text),
        line,
        column,
        kind: 'ts-string-literal',
      });
      return;
    }

    if (ts.isObjectLiteralExpression(unwrapped)) {
      for (let i = 0; i < unwrapped.properties.length; i++) {
        const prop = unwrapped.properties[i];
        if (ts.isPropertyAssignment(prop)) {
          const key = getStaticPropertyKey(prop.name);
          if (key === null) {
            const id = makeId(exportName, [...pathSegments, `__computed_${i}`]);
            registerId(id);
            const { line, column } = lineCol(prop.getStart(sf));
            rejected.set(id, {
              id,
              exportName,
              path: [...pathSegments, `__computed_${i}`],
              reasonCode: 'COMPUTED_PROPERTY',
              reason: 'Computed property keys cannot be mapped deterministically.',
              line,
              column,
            });
            continue;
          }
          visitValue(exportName, prop.initializer, [...pathSegments, key]);
        } else if (ts.isSpreadAssignment(prop)) {
          const id = makeId(exportName, [...pathSegments, `__spread_${i}`]);
          registerId(id);
          const { line, column } = lineCol(prop.getStart(sf));
          rejected.set(id, {
            id,
            exportName,
            path: [...pathSegments, `__spread_${i}`],
            reasonCode: 'SPREAD_ELEMENT',
            reason: 'Spread assignments have ambiguous origin and cannot be edited safely.',
            line,
            column,
          });
        } else {
          const id = makeId(exportName, [...pathSegments, `__prop_${i}`]);
          registerId(id);
          const { line, column } = lineCol(prop.getStart(sf));
          rejected.set(id, {
            id,
            exportName,
            path: [...pathSegments, `__prop_${i}`],
            reasonCode: 'DYNAMIC_EXPRESSION',
            reason: 'Shorthand or method property cannot be statically rewritten as copy.',
            line,
            column,
          });
        }
      }
      return;
    }

    if (ts.isArrayLiteralExpression(unwrapped)) {
      for (let idx = 0; idx < unwrapped.elements.length; idx++) {
        const el = unwrapped.elements[idx];
        if (ts.isSpreadElement(el)) {
          const id = makeId(exportName, [...pathSegments, String(idx)]);
          registerId(id);
          const { line, column } = lineCol(el.getStart(sf));
          rejected.set(id, {
            id,
            exportName,
            path: [...pathSegments, String(idx)],
            reasonCode: 'SPREAD_ELEMENT',
            reason: 'Spread elements in copy arrays cannot be deterministically targeted.',
            line,
            column,
          });
          continue;
        }
        visitValue(exportName, el, [...pathSegments, String(idx)]);
      }
      return;
    }

    // Non-string static primitives (booleans/numbers/null) are ignored unless dynamic
    if (
      ts.isNumericLiteral(unwrapped) ||
      unwrapped.kind === ts.SyntaxKind.TrueKeyword ||
      unwrapped.kind === ts.SyntaxKind.FalseKeyword ||
      unwrapped.kind === ts.SyntaxKind.NullKeyword
    ) {
      return;
    }

    const id = makeId(exportName, pathSegments);
    registerId(id);
    const { line, column } = lineCol(unwrapped.getStart(sf));
    rejected.set(id, {
      id,
      exportName,
      path: [...pathSegments],
      reasonCode: 'DYNAMIC_EXPRESSION',
      reason: 'Dynamic TypeScript expression (template interpolation, function call, or variable) cannot be statically rewritten.',
      line,
      column,
    });
  }

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported =
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;

    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const exportName = decl.name.text;
      if (allowedExports && !allowedExports.has(exportName)) continue;

      const unwrapped = unwrapExpression(decl.initializer);
      if (ts.isObjectLiteralExpression(unwrapped)) {
        visitValue(exportName, unwrapped, []);
      }
    }
  }

  return {
    revision: computeRevision(source),
    editable,
    rejected,
    allIds,
  };
}

export function patchStructuredCopy(
  source: string,
  input: PatchInput,
  options: StructuredScanOptions = {},
): PatchResult {
  const res = patchStructuredCopyBatch(
    source,
    {
      expectedRevision: input.expectedRevision,
      edits: [{ id: input.id, text: input.text, expectedOldText: input.expectedOldText }],
    },
    options,
  );
  const first = res.applied[0];
  return {
    source: res.source,
    changed: res.changed,
    previousRevision: res.previousRevision,
    nextRevision: res.nextRevision,
    id: first.id,
    oldText: first.oldText,
    newText: first.newText,
  };
}

export function patchStructuredCopyBatch(
  source: string,
  input: BatchPatchInput,
  options: StructuredScanOptions = {},
): BatchPatchResult {
  const previousRevision = computeRevision(source);
  if (input.expectedRevision !== previousRevision) {
    throw new PatchEngineError(
      'REVISION_CONFLICT',
      'Structured copy file revision changed since draft was prepared.',
    );
  }

  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new PatchEngineError('INVALID_INPUT', 'Batch edit list must be non-empty.');
  }

  const seenIds = new Set<string>();
  for (const item of input.edits) {
    validateStructuredText(item.id, item.text);
    if (seenIds.has(item.id)) {
      throw new PatchEngineError('INVALID_INPUT', `Duplicate element ID "${item.id}" in batch.`);
    }
    seenIds.add(item.id);
  }

  const initialScan = scanStructuredCopy(source, options);
  const planned: Array<{ node: StructuredEditableNode; newText: string; changed: boolean }> = [];

  for (const item of input.edits as BatchEditItem[]) {
    const rejected = initialScan.rejected.get(item.id);
    if (rejected) {
      throw new PatchEngineError(
        'UNEDITABLE_NODE',
        `Structured copy node "${item.id}" cannot be edited: ${rejected.reason}`,
      );
    }
    const node = initialScan.editable.get(item.id);
    if (!node) {
      throw new PatchEngineError(
        'ELEMENT_NOT_FOUND',
        `Structured copy node "${item.id}" was not found in source.`,
      );
    }
    if (item.expectedOldText !== undefined && node.text !== item.expectedOldText) {
      throw new PatchEngineError(
        'CONTENT_CONFLICT',
        `Structured copy node "${item.id}" text changed concurrently in source.`,
      );
    }
    planned.push({ node, newText: item.text, changed: node.text !== item.text });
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

  const rescan = scanStructuredCopy(updated, options);
  if (rescan.editable.size !== initialScan.editable.size) {
    throw new PatchEngineError(
      'VERIFICATION_FAILED',
      'Post-patch AST verification detected unexpected change in structured copy node count.',
    );
  }

  const expectedById = new Map(planned.map((p) => [p.node.id, p.newText]));
  for (const [id, orig] of initialScan.editable.entries()) {
    const expected = expectedById.has(id) ? expectedById.get(id)! : orig.text;
    const after = rescan.editable.get(id);
    if (!after || after.text !== expected) {
      throw new PatchEngineError(
        'VERIFICATION_FAILED',
        `Post-patch AST verification failed for structured copy node "${id}".`,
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
