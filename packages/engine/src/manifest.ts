import ts from 'typescript';
import { PatchEngineError, parseTsx, scanSource, type RejectionReasonCode } from './ast.js';

export interface SourceFileInput {
  filePath: string;
  source: string;
}

export interface ManifestEntry {
  elementId: string;
  filePath: string;
  tagName: string;
  locator: {
    line: number;
    column: number;
    start: number;
    end: number;
    kind: 'jsx-text' | 'jsx-string-expression';
  };
  contentHash: string;
  fileRevision: string;
  scope: 'single-instance';
  editable: true;
}

export interface ManifestRejectedEntry {
  elementId: string;
  filePath: string;
  tagName: string;
  reasonCode: RejectionReasonCode;
  reason: string;
  line: number;
  column: number;
  editable: false;
}

export interface ProjectManifest {
  version: 1;
  projectId: string;
  buildId: string;
  sourceRevision: string;
  generatedAt: string;
  entries: Record<string, ManifestEntry>;
  rejected: Record<string, ManifestRejectedEntry>;
}

function collectExportedComponents(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    const isExported =
      ts.canHaveModifiers(stmt) &&
      (ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name && /^[A-Z]/.test(stmt.name.text)) {
      names.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          /^[A-Z]/.test(decl.name.text) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          names.add(decl.name.text);
        }
      }
    }
  }
  return names;
}

function countJsxTagUsesAcrossProject(files: SourceFileInput[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    const sf = parseTsx(file.source, file.filePath);
    function walk(node: ts.Node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        if (/^[A-Z]/.test(tag)) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(sf);
  }
  return counts;
}

/**
 * Builds a trusted server-side manifest mapping stable element IDs to source files and spans.
 * Automatically refuses elements inside components instantiated more than once across the project
 * and rejects duplicate IDs across files.
 */
export function buildManifest(
  files: SourceFileInput[],
  meta: { projectId: string; buildId: string; sourceRevision: string; generatedAt?: string },
): ProjectManifest {
  const tagUses = countJsxTagUsesAcrossProject(files);
  const sharedAcrossProject = new Set<string>();
  for (const file of files) {
    const sf = parseTsx(file.source, file.filePath);
    for (const exported of collectExportedComponents(sf)) {
      if ((tagUses.get(exported) ?? 0) > 1) {
        sharedAcrossProject.add(exported);
      }
    }
  }

  const entries: Record<string, ManifestEntry> = {};
  const rejected: Record<string, ManifestRejectedEntry> = {};
  const globalSeen = new Map<string, string>();

  for (const file of files) {
    const result = scanSource(file.source, {
      fileName: file.filePath,
      sharedComponentNames: sharedAcrossProject,
    });

    for (const id of result.allIds) {
      const existingFile = globalSeen.get(id);
      if (existingFile) {
        throw new PatchEngineError(
          'DUPLICATE_ID',
          `Duplicate Figuring element ID "${id}" across "${existingFile}" and "${file.filePath}".`,
        );
      }
      globalSeen.set(id, file.filePath);
    }

    for (const [id, node] of result.editable.entries()) {
      entries[id] = {
        elementId: id,
        filePath: file.filePath,
        tagName: node.tagName,
        locator: {
          line: node.line,
          column: node.column,
          start: node.start,
          end: node.end,
          kind: node.kind,
        },
        contentHash: node.contentHash,
        fileRevision: result.revision,
        scope: 'single-instance',
        editable: true,
      };
    }

    for (const [id, node] of result.rejected.entries()) {
      rejected[id] = {
        elementId: id,
        filePath: file.filePath,
        tagName: node.tagName,
        reasonCode: node.reasonCode,
        reason: node.reason,
        line: node.line,
        column: node.column,
        editable: false,
      };
    }
  }

  return {
    version: 1,
    projectId: meta.projectId,
    buildId: meta.buildId,
    sourceRevision: meta.sourceRevision,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    entries,
    rejected,
  };
}
