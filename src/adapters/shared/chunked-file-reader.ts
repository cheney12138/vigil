// ============================================================================
// 流式分块 JSONL 读取器（共享基础设施）
//
// 要点：
// 1. 以固定分块（默认 256 KB）流式读取大文件，避免 whole-file `readFile` + `split('\n')`
//    引发的瞬时内存峰值（Buffer + UTF-8 String + string[] 三倍拷贝）；
// 2. 使用 `StringDecoder('utf8')` 与 `0x0a` 原始字节追踪，确保跨分块边界的
//    多字节 UTF-8 字符绝不截断损坏，且 `nextOffset` 与末尾半行游标语义完全一致；
// 3. 提供 `extractMatchingLinesChunked` 用于按需提取目标行并提前终止读取。
// ============================================================================

import { open, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_CHUNK_BYTES = 256 * 1024;
const NEWLINE_BYTE = 0x0a;

export interface ChunkedFileReadOptions {
  readonly chunkBytes?: number;
  readonly startOffset?: number;
}

export interface ChunkedFileReadResult {
  readonly bytesRead: number;
  readonly nextOffset: number;
  readonly remainder: string;
  readonly remainderBytes: Buffer;
}

function resolveChunkBytes(chunkBytes?: number): number {
  if (chunkBytes !== undefined && Number.isFinite(chunkBytes) && chunkBytes > 0) {
    return Math.max(1, Math.floor(chunkBytes));
  }
  return DEFAULT_CHUNK_BYTES;
}

function resolveStartOffset(startOffset?: number): number {
  if (startOffset !== undefined && Number.isFinite(startOffset) && startOffset >= 0) {
    return Math.floor(startOffset);
  }
  return 0;
}

/**
 * 按固定字节分块流式读取文件，逐条为每个以 `\n` 结尾的完整行触发 `onLine`。
 * 返回累计读取字节数、下一个完整行起点偏移 `nextOffset`、以及末尾未换行片段。
 */
export async function readFileLinesChunked(
  filePath: string,
  onLine: (line: string) => void,
  options?: ChunkedFileReadOptions,
): Promise<ChunkedFileReadResult> {
  const chunkBytes = resolveChunkBytes(options?.chunkBytes);
  const startOffset = resolveStartOffset(options?.startOffset);

  const handle = await open(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    const decoder = new StringDecoder('utf8');
    let totalBytesRead = 0;
    let carry = '';
    let tailChunks: Buffer[] = [];

    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunkBytes, startOffset + totalBytesRead);
      if (bytesRead <= 0) {
        break;
      }
      totalBytesRead += bytesRead;
      const slice = chunk.subarray(0, bytesRead);

      const lastNewline = slice.lastIndexOf(NEWLINE_BYTE);
      if (lastNewline >= 0) {
        tailChunks =
          lastNewline + 1 < slice.length ? [Buffer.from(slice.subarray(lastNewline + 1))] : [];
      } else {
        tailChunks.push(Buffer.from(slice));
      }

      const decoded = carry + decoder.write(slice);
      let lineStart = 0;
      let nlIndex = decoded.indexOf('\n');
      while (nlIndex !== -1) {
        onLine(decoded.slice(lineStart, nlIndex));
        lineStart = nlIndex + 1;
        nlIndex = decoded.indexOf('\n', lineStart);
      }
      carry = lineStart === 0 ? decoded : decoded.slice(lineStart);
    }

    const remainderBytes =
      tailChunks.length === 0
        ? Buffer.alloc(0)
        : tailChunks.length === 1
          ? tailChunks[0]!
          : Buffer.concat(tailChunks);
    const nextOffset = startOffset + totalBytesRead - remainderBytes.length;

    return {
      bytesRead: totalBytesRead,
      nextOffset,
      remainder: carry,
      remainderBytes,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * 流式扫描大文件并仅提取满足 `neededPred(line, lineNumber)` 的行；
 * 当命中数达到 `maxMatches` 时立即停止读取并关闭文件句柄。
 */
export async function extractMatchingLinesChunked(
  filePath: string,
  neededPred: (line: string, lineNumber: number) => number | undefined,
  maxMatches: number,
  maxBytes?: number,
  options?: { readonly chunkBytes?: number },
): Promise<Map<number, string>> {
  const matches = new Map<number, string>();
  if (maxMatches <= 0) {
    return matches;
  }

  let info;
  try {
    info = await stat(filePath);
  } catch {
    return matches;
  }
  if (!info.isFile() || info.size <= 0) {
    return matches;
  }
  if (maxBytes !== undefined && info.size > maxBytes) {
    return matches;
  }

  const chunkBytes = resolveChunkBytes(options?.chunkBytes);
  const handle = await open(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    const decoder = new StringDecoder('utf8');
    let position = 0;
    let carry = '';
    let lineNumber = 0;

    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunkBytes, position);
      if (bytesRead <= 0) {
        break;
      }
      position += bytesRead;
      const decoded = carry + decoder.write(chunk.subarray(0, bytesRead));
      let lineStart = 0;
      let nlIndex = decoded.indexOf('\n');
      while (nlIndex !== -1) {
        lineNumber += 1;
        const line = decoded.slice(lineStart, nlIndex);
        const key = neededPred(line, lineNumber);
        if (key !== undefined) {
          matches.set(key, line.trim());
          if (matches.size >= maxMatches) {
            return matches;
          }
        }
        lineStart = nlIndex + 1;
        nlIndex = decoded.indexOf('\n', lineStart);
      }
      carry = lineStart === 0 ? decoded : decoded.slice(lineStart);
    }

    const trailing = carry + decoder.end();
    if (trailing.length > 0) {
      lineNumber += 1;
      const key = neededPred(trailing, lineNumber);
      if (key !== undefined) {
        matches.set(key, trailing.trim());
      }
    }

    return matches;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
