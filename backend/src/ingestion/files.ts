import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceDocument } from '../connectors/types.js';

/**
 * Turns a file (PDF, Word, PowerPoint, Excel, plain text, CSV) into text for indexing.
 *
 * Office files are read by the Python parser in its own process with a hard time limit, so a
 * malformed or malicious file can only crash or hang that process, which is then killed
 * (design §8.4). Downloaded files only exist in a temporary folder while they're being read;
 * Findr keeps the extracted text, not the file.
 */

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const PARSE_TIMEOUT_MS = 120_000;

export type FileDocument = SourceDocument & {
  content: Extract<SourceDocument['content'], { kind: 'file' }>;
};

export type ExtractResult =
  | { ok: true; text: string; format: 'plain' | 'markdown'; needsOcr?: boolean }
  | { ok: false; reason: string };

export type FileExtractor = (doc: FileDocument, signal?: AbortSignal) => Promise<ExtractResult>;

export interface ParserResult {
  ok: boolean;
  markdown?: string;
  error?: string;
  needsOcr?: boolean;
}

export type ParseFile = (path: string, signal?: AbortSignal) => Promise<ParserResult>;

const TEXT_TYPES = new Set(['text/plain', 'text/markdown', 'text/csv']);

/** The parser's Python: PARSER_PYTHON, else parser/.venv, else `python`. */
export function resolvePython(configured?: string): string {
  if (configured) return configured;
  const root = fileURLToPath(new URL('../../../parser/', import.meta.url));
  for (const candidate of ['.venv/Scripts/python.exe', '.venv/bin/python']) {
    if (existsSync(join(root, candidate))) return join(root, candidate);
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/** Runs `python -m findr_parser <file>` with a time limit and returns its JSON output. */
export function createPythonParser(opts: { python?: string; timeoutMs?: number } = {}): ParseFile {
  const python = resolvePython(opts.python);
  const cwd = fileURLToPath(new URL('../../../parser/', import.meta.url));
  return (path, signal) =>
    new Promise<ParserResult>((resolve) => {
      const child = spawn(python, ['-m', 'findr_parser', path], { cwd, windowsHide: true });
      let out = '';
      const done = (r: ParserResult) => {
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done({ ok: false, error: 'the file took too long to read' });
      }, opts.timeoutMs ?? PARSE_TIMEOUT_MS);
      signal?.addEventListener('abort', () => child.kill('SIGKILL'));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => (out += d));
      child.on('error', () => done({ ok: false, error: 'the file parser is not installed' }));
      child.on('close', () => {
        try {
          done(JSON.parse(out) as ParserResult);
        } catch {
          done({ ok: false, error: 'the file parser crashed' });
        }
      });
    });
}

export function createFileExtractor(parse: ParseFile): FileExtractor {
  return async (doc, signal) => {
    const { content } = doc;
    if (content.sizeBytes > MAX_FILE_BYTES) return { ok: false, reason: 'larger than 50 MB' };

    let bytes: Buffer;
    try {
      bytes = await content.download();
    } catch (err) {
      return { ok: false, reason: `download failed: ${(err as Error).message}` };
    }
    if (bytes.length > MAX_FILE_BYTES) return { ok: false, reason: 'larger than 50 MB' };

    if (TEXT_TYPES.has(content.mimeType)) {
      return {
        ok: true,
        text: bytes.toString('utf8'),
        format: content.mimeType === 'text/markdown' ? 'markdown' : 'plain',
      };
    }

    const dir = await mkdtemp(join(tmpdir(), 'findr-'));
    try {
      const path = join(dir, 'input');
      await writeFile(path, bytes);
      const result = await parse(path, signal);
      if (!result.ok || result.markdown === undefined) {
        return { ok: false, reason: result.error ?? 'could not read the file' };
      }
      return {
        ok: true,
        text: result.markdown,
        format: 'markdown',
        needsOcr: Boolean(result.needsOcr),
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
