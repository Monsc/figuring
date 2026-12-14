import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { SourceFileInput } from './manifest.js';

export function collectTsxFiles(rootDir: string, currentDir = rootDir): SourceFileInput[] {
  const results: SourceFileInput[] = [];
  if (!fs.existsSync(currentDir)) return results;

  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.next' ||
      entry.name === 'dist' ||
      entry.name === '.git'
    ) {
      continue;
    }
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(rootDir, full));
    } else if (entry.isFile() && /\.(tsx|jsx)$/.test(entry.name)) {
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      results.push({ filePath: rel, source: fs.readFileSync(full, 'utf8') });
    }
  }
  return results.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

export function atomicWriteFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) {
      fs.unlinkSync(tmp);
    }
  }
}

/**
 * Resolves a manifest-relative path inside rootDir and rejects path traversal or symlink escapes.
 */
export function resolveSafeProjectPath(rootDir: string, relativeFilePath: string): string {
  if (path.isAbsolute(relativeFilePath) || relativeFilePath.includes('\0')) {
    throw new Error('Invalid relative source file path.');
  }
  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(realRoot, relativeFilePath);
  if (!candidate.startsWith(realRoot + path.sep)) {
    throw new Error('Path traversal outside project root is forbidden.');
  }
  const realCandidate = fs.realpathSync(candidate);
  if (!realCandidate.startsWith(realRoot + path.sep)) {
    throw new Error('Symlink escape outside project root is forbidden.');
  }
  return realCandidate;
}
