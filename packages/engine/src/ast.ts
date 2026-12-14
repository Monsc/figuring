import ts from 'typescript';
import { computeRevision, sha256Hex } from './hash.js';

export type MarkerAttrName = 'data-figuring-id' | 'data-hc-id' | 'data-sgz-id';

export type RejectionReasonCode =
  | 'DYNAMIC_EXPRESSION'
  | 'NESTED_CHILDREN'
  | 'HTML_ENTITY'
  | 'WHITESPACE_OR_MULTILINE_JSX_TEXT'
  | 'NON_INTRINSIC_COMPONENT'
  | 'SELF_CLOSING'
  | 'SHARED_SCOPE_AMBIGUOUS'
  | 'MAPPED_LOOP_SCOPE'
  | 'EMPTY_CHILDREN'
  | 'UNSUPPORTED_STRUCTURE';

export type PatchErrorCode =
  | 'SYNTAX_ERROR'
  | 'DUPLICATE_ATTR'
  | 'DYNAMIC_ID'
  | 'DUPLICATE_ID'
  | 'REVISION_CONFLICT'
  | 'CONTENT_CONFLICT'
  | 'INVALID_INPUT'
  | 'ELEMENT_NOT_FOUND'
  | 'UNEDITABLE_NODE'
  | 'VERIFICATION_FAILED';

export class PatchEngineError extends Error {
  readonly code: PatchErrorCode;
  readonly reasonCode?: RejectionReasonCode;

  constructor(code: PatchErrorCode, message: string, reasonCode?: RejectionReasonCode) {
    super(message);
    this.name = 'PatchEngineError';
    this.code = code;
    this.reasonCode = reasonCode;
  }
}

export interface EditableNode {
  id: string;
  attrName: MarkerAttrName;
  tagName: string;
  text: string;
  start: number;
  end: number;
  contentHash: string;
  line: number;
  column: number;
  kind: 'jsx-text' | 'jsx-string-expression';
}

export interface RejectedNode {
  id: string;
  attrName: MarkerAttrName;
  tagName: string;
  reasonCode: RejectionReasonCode;
  reason: string;
  line: number;
  column: number;
}

export interface ScanOptions {
  fileName?: string;
  /**
   * Component function names known to be shared/reused across multiple sites or files.
   * Any marked element inside these components is refused with SHARED_SCOPE_AMBIGUOUS.
   */
  sharedComponentNames?: ReadonlySet<string>;
}

export interface ScanResult {
  revision: string;
  editable: Map<string, EditableNode>;
  rejected: Map<string, RejectedNode>;
  allIds: string[];
}

export interface PatchInput {
  id: string;
  text: string;
  expectedRevision: string;
  expectedOldText?: string;
}

export interface PatchResult {
  source: string;
  changed: boolean;
  previousRevision: string;
  nextRevision: string;
  id: string;
  oldText: string;
  newText: string;
}

export interface BatchEditItem {
  id: string;
  text: string;
  expectedOldText?: string;
}

export interface BatchPatchInput {
  edits: BatchEditItem[];
  expectedRevision: string;
}

export interface BatchPatchResult {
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

const MARKER_ATTRS = new Set<string>(['data-figuring-id', 'data-hc-id', 'data-sgz-id']);
const LOOP_METHODS = new Set<string>(['map', 'flatMap', 'forEach']);
const INTRINSIC_TAG_RE = /^[a-z][a-z0-9-]*$/;
const MAX_TEXT_LENGTH = 4000;

export function parseTsx(source: string, fileName = 'page.tsx'): ts.SourceFile {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const diagnostics = (sf as ts.SourceFile & { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    const first = diagnostics[0];
    const msg = ts.flattenDiagnosticMessageText(first.messageText, '\n');
    throw new PatchEngineError('SYNTAX_ERROR', `TSX syntax error in ${fileName}: ${msg}`);
  }
  return sf;
}

function getEnclosingFunctionName(node: ts.Node): string | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) &&
      cur.parent &&
      ts.isVariableDeclaration(cur.parent) &&
      ts.isIdentifier(cur.parent.name)
    ) {
      return cur.parent.name.text;
    }
    cur = cur.parent;
  }
  return null;
}

function isInsideLoopCallback(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const parent = cur.parent;
      if (parent && ts.isCallExpression(parent)) {
        const expr = parent.expression;
        if (ts.isPropertyAccessExpression(expr)) {
          if (LOOP_METHODS.has(expr.name.text)) {
            return true;
          }
          if (
            ts.isIdentifier(expr.expression) &&
            expr.expression.text === 'Array' &&
            expr.name.text === 'from'
          ) {
            return true;
          }
        }
      }
    }
    if (
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isWhileStatement(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function findMultiUsedLocalComponents(sf: ts.SourceFile): Set<string> {
  const localComponents = new Set<string>();
  const usageCounts = new Map<string, number>();

  function collectDefs(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && /^[A-Z]/.test(node.name.text)) {
      localComponents.add(node.name.text);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /^[A-Z]/.test(node.name.text) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      localComponents.add(node.name.text);
    }
    ts.forEachChild(node, collectDefs);
  }

  function countJsxUses(node: ts.Node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (localComponents.has(tag)) {
        usageCounts.set(tag, (usageCounts.get(tag) ?? 0) + 1);
      }
    }
    ts.forEachChild(node, countJsxUses);
  }

  collectDefs(sf);
  countJsxUses(sf);

  const multiUsed = new Set<string>();
  for (const [name, count] of usageCounts.entries()) {
    if (count > 1) {
      multiUsed.add(name);
    }
  }
  return multiUsed;
}

export function scanSource(source: string, options: ScanOptions = {}): ScanResult {
  const fileName = options.fileName ?? 'page.tsx';
  const sf = parseTsx(source, fileName);
  const editable = new Map<string, EditableNode>();
  const rejected = new Map<string, RejectedNode>();
  const seen = new Set<string>();
  const allIds: string[] = [];

  const multiUsedLocal = findMultiUsedLocalComponents(sf);
  const sharedNames = new Set<string>(multiUsedLocal);
  if (options.sharedComponentNames) {
    for (const name of options.sharedComponentNames) {
      sharedNames.add(name);
    }
  }

  function getLineCol(pos: number): { line: number; column: number } {
    const lc = sf.getLineAndCharacterOfPosition(pos);
    return { line: lc.line + 1, column: lc.character + 1 };
  }

  function recordRejected(
    id: string,
    attrName: MarkerAttrName,
    tagName: string,
    pos: number,
    reasonCode: RejectionReasonCode,
    reason: string,
  ) {
    const { line, column } = getLineCol(pos);
    rejected.set(id, { id, attrName, tagName, reasonCode, reason, line, column });
  }

  function walk(node: ts.Node) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const open = ts.isJsxElement(node) ? node.openingElement : node;
      const attrs = open.attributes.properties.filter(
        (prop): prop is ts.JsxAttribute =>
          ts.isJsxAttribute(prop) && MARKER_ATTRS.has(prop.name.getText(sf)),
      );

      if (attrs.length > 1) {
        throw new PatchEngineError(
          'DUPLICATE_ATTR',
          `Element <${open.tagName.getText(sf)}> has multiple Figuring ID attributes`,
        );
      }

      const attr = attrs[0];
      if (attr) {
        if (!attr.initializer || !ts.isStringLiteral(attr.initializer) || attr.initializer.text.trim() === '') {
          throw new PatchEngineError(
            'DYNAMIC_ID',
            `Figuring ID attribute ${attr.name.getText(sf)} must be a non-empty static string literal`,
          );
        }

        const attrName = attr.name.getText(sf) as MarkerAttrName;
        const id = attr.initializer.text;
        if (seen.has(id)) {
          throw new PatchEngineError('DUPLICATE_ID', `Duplicate Figuring element ID: "${id}"`);
        }
        seen.add(id);
        allIds.push(id);

        const tagName = open.tagName.getText(sf);
        const startPos = open.getStart(sf);

        if (isInsideLoopCallback(node)) {
          recordRejected(
            id,
            attrName,
            tagName,
            startPos,
            'MAPPED_LOOP_SCOPE',
            'Element is rendered inside a loop/map callback; editing a single item safely is ambiguous.',
          );
        } else {
          const enclosingFn = getEnclosingFunctionName(node);
          if (enclosingFn && sharedNames.has(enclosingFn)) {
            recordRejected(
              id,
              attrName,
              tagName,
              startPos,
              'SHARED_SCOPE_AMBIGUOUS',
              `Element lives inside shared component <${enclosingFn} /> rendered in multiple places; editing would alter all instances.`,
            );
          } else if (ts.isJsxSelfClosingElement(node)) {
            recordRejected(
              id,
              attrName,
              tagName,
              startPos,
              'SELF_CLOSING',
              'Self-closing JSX elements have no editable text children.',
            );
          } else if (!INTRINSIC_TAG_RE.test(tagName)) {
            recordRejected(
              id,
              attrName,
              tagName,
              startPos,
              'NON_INTRINSIC_COMPONENT',
              `Custom component <${tagName}> is not an intrinsic HTML element; refusing to guess children semantics.`,
            );
          } else if (node.children.length === 0) {
            recordRejected(
              id,
              attrName,
              tagName,
              startPos,
              'EMPTY_CHILDREN',
              'Element has no text node child; use a static string literal expression {""} for empty editable copy.',
            );
          } else if (node.children.length > 1) {
            recordRejected(
              id,
              attrName,
              tagName,
              startPos,
              'NESTED_CHILDREN',
              'Element contains nested markup or mixed children; inline-only static text is supported in this version.',
            );
          } else {
            const child = node.children[0];
            if (ts.isJsxText(child)) {
              const raw = source.slice(child.pos, child.end);
              if (raw.includes('&')) {
                recordRejected(
                  id,
                  attrName,
                  tagName,
                  startPos,
                  'HTML_ENTITY',
                  'JSX text contains an HTML entity (&...;); refusing to avoid altering entity semantics.',
                );
              } else if (/[\r\n]/.test(raw) || raw !== raw.trim() || raw.length === 0) {
                recordRejected(
                  id,
                  attrName,
                  tagName,
                  startPos,
                  'WHITESPACE_OR_MULTILINE_JSX_TEXT',
                  'Raw JSX text has surrounding whitespace or line breaks whose JSX normalization is ambiguous.',
                );
              } else {
                const { line, column } = getLineCol(child.pos);
                editable.set(id, {
                  id,
                  attrName,
                  tagName,
                  text: raw,
                  start: child.pos,
                  end: child.end,
                  contentHash: sha256Hex(raw),
                  line,
                  column,
                  kind: 'jsx-text',
                });
              }
            } else if (ts.isJsxExpression(child)) {
              if (child.expression && ts.isStringLiteral(child.expression)) {
                const text = child.expression.text;
                const exprStart = child.getStart(sf);
                const { line, column } = getLineCol(exprStart);
                editable.set(id, {
                  id,
                  attrName,
                  tagName,
                  text,
                  start: exprStart,
                  end: child.end,
                  contentHash: sha256Hex(text),
                  line,
                  column,
                  kind: 'jsx-string-expression',
                });
              } else {
                recordRejected(
                  id,
                  attrName,
                  tagName,
                  startPos,
                  'DYNAMIC_EXPRESSION',
                  'Dynamic JSX expressions are computed at runtime and cannot be statically rewritten.',
                );
              }
            } else {
              recordRejected(
                id,
                attrName,
                tagName,
                startPos,
                'NESTED_CHILDREN',
                'Nested JSX elements are not supported for direct text replacement.',
              );
            }
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  }

  walk(sf);

  return {
    revision: computeRevision(source),
    editable,
    rejected,
    allIds,
  };
}

function encodeJsxStringExpression(text: string): string {
  const json = JSON.stringify(text)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `{${json}}`;
}

function validatePatchInput(id: unknown, text: unknown): asserts text is string {
  if (typeof id !== 'string' || id.trim() === '' || id.length > 200) {
    throw new PatchEngineError('INVALID_INPUT', 'Element ID must be a valid non-empty string.');
  }
  if (typeof text !== 'string') {
    throw new PatchEngineError('INVALID_INPUT', 'Replacement text must be a string.');
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new PatchEngineError(
      'INVALID_INPUT',
      `Text exceeds maximum length of ${MAX_TEXT_LENGTH} characters.`,
    );
  }
  if (text.includes('\u0000')) {
    throw new PatchEngineError('INVALID_INPUT', 'Text cannot contain null bytes.');
  }
}

export function patchSource(
  source: string,
  input: PatchInput,
  options: ScanOptions = {},
): PatchResult {
  const previousRevision = computeRevision(source);
  if (input.expectedRevision !== previousRevision) {
    throw new PatchEngineError(
      'REVISION_CONFLICT',
      'Source revision has changed since this element was loaded. Refresh before saving.',
    );
  }

  validatePatchInput(input.id, input.text);

  const initialScan = scanSource(source, options);
  const rejectedNode = initialScan.rejected.get(input.id);
  if (rejectedNode) {
    throw new PatchEngineError(
      'UNEDITABLE_NODE',
      `Element "${input.id}" cannot be safely edited: ${rejectedNode.reason}`,
      rejectedNode.reasonCode,
    );
  }

  const target = initialScan.editable.get(input.id);
  if (!target) {
    throw new PatchEngineError('ELEMENT_NOT_FOUND', `Element "${input.id}" was not found in source.`);
  }

  if (input.expectedOldText !== undefined && target.text !== input.expectedOldText) {
    throw new PatchEngineError(
      'CONTENT_CONFLICT',
      `Element "${input.id}" text changed concurrently in source.`,
    );
  }

  if (target.text === input.text) {
    return {
      source,
      changed: false,
      previousRevision,
      nextRevision: previousRevision,
      id: input.id,
      oldText: target.text,
      newText: input.text,
    };
  }

  const encoded = encodeJsxStringExpression(input.text);
  const updated = source.slice(0, target.start) + encoded + source.slice(target.end);

  const rescan = scanSource(updated, options);
  const verified = rescan.editable.get(input.id);
  if (!verified || verified.text !== input.text) {
    throw new PatchEngineError(
      'VERIFICATION_FAILED',
      `Post-patch AST verification failed for element "${input.id}".`,
    );
  }

  if (rescan.editable.size !== initialScan.editable.size) {
    throw new PatchEngineError(
      'VERIFICATION_FAILED',
      'Post-patch AST verification detected unexpected change in editable node count.',
    );
  }

  for (const [otherId, origNode] of initialScan.editable.entries()) {
    if (otherId === input.id) continue;
    const afterNode = rescan.editable.get(otherId);
    if (!afterNode || afterNode.text !== origNode.text) {
      throw new PatchEngineError(
        'VERIFICATION_FAILED',
        `Post-patch AST verification detected unintended mutation on sibling "${otherId}".`,
      );
    }
  }

  return {
    source: updated,
    changed: true,
    previousRevision,
    nextRevision: rescan.revision,
    id: input.id,
    oldText: target.text,
    newText: input.text,
  };
}

export function patchSourceBatch(
  source: string,
  input: BatchPatchInput,
  options: ScanOptions = {},
): BatchPatchResult {
  const previousRevision = computeRevision(source);
  if (input.expectedRevision !== previousRevision) {
    throw new PatchEngineError(
      'REVISION_CONFLICT',
      'Source revision has changed since this draft batch was prepared.',
    );
  }

  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new PatchEngineError('INVALID_INPUT', 'Batch edit list must be a non-empty array.');
  }

  const seenIds = new Set<string>();
  for (const item of input.edits) {
    validatePatchInput(item.id, item.text);
    if (seenIds.has(item.id)) {
      throw new PatchEngineError(
        'INVALID_INPUT',
        `Duplicate element ID "${item.id}" in single batch patch.`,
      );
    }
    seenIds.add(item.id);
  }

  const initialScan = scanSource(source, options);
  const planned: Array<{
    node: EditableNode;
    newText: string;
    changed: boolean;
  }> = [];

  for (const item of input.edits) {
    const rejectedNode = initialScan.rejected.get(item.id);
    if (rejectedNode) {
      throw new PatchEngineError(
        'UNEDITABLE_NODE',
        `Element "${item.id}" cannot be safely edited: ${rejectedNode.reason}`,
        rejectedNode.reasonCode,
      );
    }
    const target = initialScan.editable.get(item.id);
    if (!target) {
      throw new PatchEngineError('ELEMENT_NOT_FOUND', `Element "${item.id}" was not found in source.`);
    }
    if (item.expectedOldText !== undefined && target.text !== item.expectedOldText) {
      throw new PatchEngineError(
        'CONTENT_CONFLICT',
        `Element "${item.id}" text changed concurrently in source.`,
      );
    }
    planned.push({
      node: target,
      newText: item.text,
      changed: target.text !== item.text,
    });
  }

  const mutating = planned
    .filter((p) => p.changed)
    .sort((a, b) => b.node.start - a.node.start);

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
    const encoded = encodeJsxStringExpression(item.newText);
    updated = updated.slice(0, item.node.start) + encoded + updated.slice(item.node.end);
  }

  const rescan = scanSource(updated, options);
  const expectedById = new Map(planned.map((p) => [p.node.id, p.newText]));

  if (rescan.editable.size !== initialScan.editable.size) {
    throw new PatchEngineError(
      'VERIFICATION_FAILED',
      'Post-batch AST verification detected unexpected change in editable node count.',
    );
  }

  for (const [id, origNode] of initialScan.editable.entries()) {
    const expected = expectedById.has(id) ? expectedById.get(id)! : origNode.text;
    const after = rescan.editable.get(id);
    if (!after || after.text !== expected) {
      throw new PatchEngineError(
        'VERIFICATION_FAILED',
        `Post-batch AST verification failed for element "${id}".`,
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
