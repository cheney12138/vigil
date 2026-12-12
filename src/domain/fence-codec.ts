import {
  ALL_HARNESS_PLAYBOOK_IDS,
  LEGACY_HARNESS_PACK_END,
  VIGIL_MANAGED_END,
} from './harness-playbooks.js';
import type { HarnessPlaybookId } from './types.js';

// ============================================================================
// Pure Fence & Legacy SmartFlow Section Codec (Zero Node I/O)
// ============================================================================

export interface ManagedFenceSpan {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly endMarkerLength: number;
  readonly isLegacy: boolean;
  readonly version?: string;
  readonly mode?: 'import' | 'inline';
  readonly playbooksAttr?: string;
}

const NEW_FENCE_START_RE = /<!--\s*vigil-managed:start(?:\s+([^>]*?))?\s*-->/u;
const NEW_FENCE_END_RE = /<!--\s*vigil-managed:end\s*-->/u;
const LEGACY_FENCE_START_RE = /<!--\s*vigil-harness-pack:start(?:\s+([^>]*?))?\s*-->/u;
const LEGACY_FENCE_END_RE = /<!--\s*vigil-harness-pack:end\s*-->/u;

function parseFenceAttrs(rawAttrs: string | undefined): {
  readonly version?: string;
  readonly mode?: 'import' | 'inline';
  readonly playbooksAttr?: string;
} {
  if (rawAttrs === undefined || rawAttrs.trim().length === 0) {
    return {};
  }
  const versionMatch = /\bv=([^\s>]+)/u.exec(rawAttrs);
  const modeMatch = /\bmode=(import|inline)\b/u.exec(rawAttrs);
  const playbooksMatch = /\bplaybooks=([a-z0-9,+-]+)/u.exec(rawAttrs);
  return {
    ...(versionMatch?.[1] !== undefined ? { version: versionMatch[1] } : {}),
    ...(modeMatch?.[1] !== undefined
      ? { mode: modeMatch[1] as 'import' | 'inline' }
      : {}),
    ...(playbooksMatch?.[1] !== undefined ? { playbooksAttr: playbooksMatch[1] } : {}),
  };
}

export function findManagedFenceSpan(content: string): ManagedFenceSpan | undefined {
  const newStart = NEW_FENCE_START_RE.exec(content);
  if (newStart !== null) {
    const startIdx = newStart.index;
    const afterStartOffset = startIdx + newStart[0].length;
    const endMatch = NEW_FENCE_END_RE.exec(content.slice(afterStartOffset));
    if (endMatch !== null) {
      const attrs = parseFenceAttrs(newStart[1]);
      return {
        startIdx,
        endIdx: afterStartOffset + endMatch.index,
        endMarkerLength: endMatch[0].length || VIGIL_MANAGED_END.length,
        isLegacy: false,
        ...attrs,
      };
    }
  }

  const legacyStart = LEGACY_FENCE_START_RE.exec(content);
  if (legacyStart !== null) {
    const startIdx = legacyStart.index;
    const afterStartOffset = startIdx + legacyStart[0].length;
    const endMatch = LEGACY_FENCE_END_RE.exec(content.slice(afterStartOffset));
    if (endMatch !== null) {
      const attrs = parseFenceAttrs(legacyStart[1]);
      return {
        startIdx,
        endIdx: afterStartOffset + endMatch.index,
        endMarkerLength: endMatch[0].length || LEGACY_HARNESS_PACK_END.length,
        isLegacy: true,
        ...(attrs.playbooksAttr !== undefined ? { playbooksAttr: attrs.playbooksAttr } : {}),
      };
    }
  }

  return undefined;
}

export function parsePlaybooksFromFenceContent(
  content: string,
): readonly HarnessPlaybookId[] {
  const span = findManagedFenceSpan(content);
  if (span === undefined) {
    return [];
  }
  if (span.playbooksAttr === undefined) {
    return [...ALL_HARNESS_PLAYBOOK_IDS];
  }
  if (span.playbooksAttr === 'none' || span.playbooksAttr.trim().length === 0) {
    return [];
  }
  const rawSet = new Set(
    span.playbooksAttr
      .split(/[,+]/u)
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
  return ALL_HARNESS_PLAYBOOK_IDS.filter((id) => rawSet.has(id));
}

export function upsertManagedFence(
  existing: string | undefined,
  block: string,
): string {
  if (existing === undefined) {
    return `${block}\n`;
  }
  const span = findManagedFenceSpan(existing);
  if (span !== undefined) {
    return `${existing.slice(0, span.startIdx)}${block}${existing.slice(span.endIdx + span.endMarkerLength)}`;
  }
  if (existing.trim().length === 0) {
    return `${block}\n`;
  }
  if (existing.endsWith('\n\n') || existing.endsWith('\r\n\r\n')) {
    return `${existing}${block}\n`;
  }
  if (existing.endsWith('\n') || existing.endsWith('\r\n')) {
    return `${existing}\n${block}\n`;
  }
  return `${existing}\n\n${block}\n`;
}

export function removeManagedFence(existing: string): string | undefined {
  const span = findManagedFenceSpan(existing);
  if (span === undefined) {
    return undefined;
  }

  const beforeClean = existing.slice(0, span.startIdx).replace(/(?:\r?\n)+$/u, '');
  const afterClean = existing
    .slice(span.endIdx + span.endMarkerLength)
    .replace(/^(?:\r?\n)+/u, '');

  if (beforeClean.length === 0 && afterClean.length === 0) {
    return '';
  }
  if (beforeClean.length === 0) {
    return afterClean;
  }
  if (afterClean.length === 0) {
    return `${beforeClean}\n`;
  }
  return `${beforeClean}\n\n${afterClean}`;
}

const YAML_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u;

export function isManagedFencePinnedToTop(content: string): boolean {
  const span = findManagedFenceSpan(content);
  if (span === undefined) {
    return false;
  }
  const prefix = content.slice(0, span.startIdx);
  const stripped = prefix.replace(YAML_FRONTMATTER_RE, '');
  return stripped.trim().length === 0;
}

export function promoteManagedFenceToTop(existing: string): string {
  const span = findManagedFenceSpan(existing);
  if (span === undefined || isManagedFencePinnedToTop(existing)) {
    return existing;
  }

  const block = existing.slice(span.startIdx, span.endIdx + span.endMarkerLength);
  const remainder = removeManagedFence(existing);
  if (remainder === undefined) {
    return existing;
  }
  if (remainder.trim().length === 0) {
    return `${block}\n`;
  }

  const fmMatch = YAML_FRONTMATTER_RE.exec(remainder);
  if (fmMatch !== null) {
    const frontmatter = fmMatch[0].replace(/(?:\r?\n)+$/u, '');
    const body = remainder.slice(fmMatch[0].length).replace(/^(?:\r?\n)+/u, '');
    if (body.trim().length === 0) {
      return `${frontmatter}\n${block}\n`;
    }
    const normalizedBody = body.endsWith('\n') ? body : `${body}\n`;
    return `${frontmatter}\n${block}\n\n${normalizedBody}`;
  }

  const body = remainder.replace(/^(?:\r?\n)+/u, '');
  const normalizedBody = body.endsWith('\n') ? body : `${body}\n`;
  return `${block}\n\n${normalizedBody}`;
}

// ============================================================================
// Legacy `## SmartFlow 沉淀规范` Extraction & Safe Removal
// ============================================================================

export interface LegacySmartFlowEntry {
  readonly id: string;
  readonly rawBlock: string;
  readonly title?: string;
  readonly body: string;
}

const STANDALONE_ASSET_MARKER_RE = /^<!--\s*smartflow-asset:\s*([^\s>]+)\s*-->$/u;
const INLINE_ASSET_MARKER_RE = /\s*<!--\s*smartflow-asset:\s*([^\s>]+)\s*-->\s*$/u;
const ANY_VIGIL_OR_ASSET_COMMENT_RE = /^<!--\s*(?:smartflow-asset:|vigil-managed:|vigil-harness-pack:)/u;
const H1_OR_H2_HEADING_RE = /^#{1,2}\s+/u;
const TOP_LEVEL_LIST_RE = /^(?:[-*+]|\d+\.)\s+/u;
const SMARTFLOW_HEADING_RE = /^##\s+SmartFlow\s+沉淀规范[ \t]*$/u;

function parseTitleAndBody(rawText: string): { readonly title?: string; readonly body: string } {
  const trimmed = rawText.trim();
  const titleMatch = /^(?:[-*+]\s+)?\*\*([^*]+)\*\*[：:]\s*([\s\S]*)$/u.exec(trimmed);
  if (titleMatch !== null) {
    return {
      title: titleMatch[1]!.trim(),
      body: titleMatch[2]!.trim(),
    };
  }
  return {
    body: trimmed.replace(/^[-*+]\s+/u, '').trim(),
  };
}

interface LineSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number; // excludes line ending
  readonly endWithEol: number; // includes line ending
}

function splitLineSpans(content: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let cursor = 0;
  while (cursor <= content.length) {
    if (cursor === content.length) {
      break;
    }
    const nlIdx = content.indexOf('\n', cursor);
    if (nlIdx === -1) {
      const text = content.slice(cursor).replace(/\r$/u, '');
      spans.push({
        text,
        start: cursor,
        end: content.length,
        endWithEol: content.length,
      });
      break;
    }
    const lineRaw = content.slice(cursor, nlIdx);
    const text = lineRaw.endsWith('\r') ? lineRaw.slice(0, -1) : lineRaw;
    spans.push({
      text,
      start: cursor,
      end: nlIdx - (lineRaw.endsWith('\r') ? 1 : 0),
      endWithEol: nlIdx + 1,
    });
    cursor = nlIdx + 1;
  }
  return spans;
}

interface InternalSmartFlowSpan extends LegacySmartFlowEntry {
  readonly startOffset: number;
  readonly endOffset: number;
}

function scanLegacySmartFlowSpans(content: string): InternalSmartFlowSpan[] {
  const lines = splitLineSpans(content);
  const results: InternalSmartFlowSpan[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.text.trim();

    // Format 1: standalone marker line `<!-- smartflow-asset: <id> -->`
    const standaloneMatch = STANDALONE_ASSET_MARKER_RE.exec(trimmed);
    if (standaloneMatch !== null) {
      const id = standaloneMatch[1]!;
      let j = i + 1;
      // Skip immediate blank lines between marker and its markdown block
      while (j < lines.length && lines[j]!.text.trim().length === 0) {
        const nextLine = lines[j]!.text.trim();
        if (nextLine.length > 0) break;
        j += 1;
      }

      // If EOF or next non-blank line is already another marker or H1/H2 heading, body is empty
      if (
        j >= lines.length ||
        ANY_VIGIL_OR_ASSET_COMMENT_RE.test(lines[j]!.text.trim()) ||
        H1_OR_H2_HEADING_RE.test(lines[j]!.text.trim())
      ) {
        results.push({
          id,
          rawBlock: content.slice(line.start, line.end),
          body: '',
          startOffset: line.start,
          endOffset: line.end,
        });
        i = i + 1;
        continue;
      }

      const firstContentIdx = j;
      const startsAsListItem = TOP_LEVEL_LIST_RE.test(lines[firstContentIdx]!.text);
      let inCodeFence = lines[firstContentIdx]!.text.trim().startsWith('```');
      let lastContentIdx = firstContentIdx;
      j = firstContentIdx + 1;

      while (j < lines.length) {
        const curText = lines[j]!.text;
        const curTrimmed = curText.trim();

        if (inCodeFence) {
          lastContentIdx = j;
          if (curTrimmed.startsWith('```')) {
            inCodeFence = false;
          }
          j += 1;
          continue;
        }

        if (curTrimmed.startsWith('```')) {
          inCodeFence = true;
          lastContentIdx = j;
          j += 1;
          continue;
        }

        if (ANY_VIGIL_OR_ASSET_COMMENT_RE.test(curTrimmed) || H1_OR_H2_HEADING_RE.test(curTrimmed)) {
          break;
        }

        if (curTrimmed.length === 0) {
          // Look ahead past consecutive blank lines
          let k = j + 1;
          while (k < lines.length && lines[k]!.text.trim().length === 0) {
            k += 1;
          }
          if (k >= lines.length) {
            break;
          }
          const nextTrimmed = lines[k]!.text.trim();
          if (
            ANY_VIGIL_OR_ASSET_COMMENT_RE.test(nextTrimmed) ||
            H1_OR_H2_HEADING_RE.test(nextTrimmed)
          ) {
            break;
          }
          // If the entry started as a bullet list item, do NOT swallow an unindented sibling
          // paragraph or another top-level bullet after a blank line (it may be user-written).
          if (startsAsListItem && !/^[ \t]+/u.test(lines[k]!.text)) {
            break;
          }
          j = k;
          continue;
        }

        // Non-blank continuation line without blank line gap:
        // If entry started as a list item and we hit another top-level list item on column 0,
        // stop so we never swallow an adjacent user-written list item.
        if (startsAsListItem && TOP_LEVEL_LIST_RE.test(curText)) {
          break;
        }

        lastContentIdx = j;
        j += 1;
      }

      const startOffset = line.start;
      const endOffset = lines[lastContentIdx]!.end;
      const rawBlock = content.slice(startOffset, endOffset);
      const bodyRaw = content.slice(lines[firstContentIdx]!.start, endOffset);
      const parsed = parseTitleAndBody(bodyRaw);
      results.push({
        id,
        rawBlock,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        body: parsed.body,
        startOffset,
        endOffset,
      });
      i = lastContentIdx + 1;
      continue;
    }

    // Format 2: trailing inline marker `- **标题**：内容 <!-- smartflow-asset: <id> -->`
    const inlineMatch = INLINE_ASSET_MARKER_RE.exec(line.text);
    if (inlineMatch !== null) {
      const id = inlineMatch[1]!;
      const bodyText = line.text.slice(0, inlineMatch.index);
      const parsed = parseTitleAndBody(bodyText);
      results.push({
        id,
        rawBlock: content.slice(line.start, line.end),
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        body: parsed.body,
        startOffset: line.start,
        endOffset: line.end,
      });
      i += 1;
      continue;
    }

    i += 1;
  }

  return results;
}

export function extractLegacySmartFlowEntries(
  content: string,
): readonly LegacySmartFlowEntry[] {
  return scanLegacySmartFlowSpans(content).map(({ id, rawBlock, title, body }) => ({
    id,
    rawBlock,
    ...(title !== undefined ? { title } : {}),
    body,
  }));
}

function cleanupRemovedSmartFlowHeading(content: string): {
  readonly content: string;
  readonly removedSectionHeading: boolean;
} {
  const lines = splitLineSpans(content);
  const headingIdx = lines.findIndex((l) => SMARTFLOW_HEADING_RE.test(l.text));
  if (headingIdx === -1) {
    return { content, removedSectionHeading: false };
  }

  let sectionEndIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    if (H1_OR_H2_HEADING_RE.test(lines[i]!.text.trim())) {
      sectionEndIdx = i;
      break;
    }
  }

  const hasSubstantiveBody = lines
    .slice(headingIdx + 1, sectionEndIdx)
    .some((l) => l.text.trim().length > 0);
  if (hasSubstantiveBody) {
    return { content, removedSectionHeading: false };
  }

  const removeStart = lines[headingIdx]!.start;
  const removeEnd =
    sectionEndIdx < lines.length ? lines[sectionEndIdx]!.start : content.length;
  const next = `${content.slice(0, removeStart)}${content.slice(removeEnd)}`;
  return { content: next, removedSectionHeading: true };
}

function normalizeWhitespaceAfterRemoval(content: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let normalized = content.replace(/(?:\r?\n){3,}/gu, `${eol}${eol}`);
  normalized = normalized.replace(/^(?:\r?\n)+/u, '');
  if (normalized.trim().length === 0) {
    return '';
  }
  return `${normalized.replace(/(?:\r?\n)+$/u, '')}${eol}`;
}

export function removeLegacySmartFlowEntries(
  content: string,
  idsToRemove?: ReadonlySet<string>,
): {
  readonly content: string;
  readonly removedIds: readonly string[];
  readonly removedSectionHeading: boolean;
} {
  const spans = scanLegacySmartFlowSpans(content);
  const toRemove = spans.filter((span) =>
    idsToRemove === undefined ? true : idsToRemove.has(span.id),
  );
  if (toRemove.length === 0) {
    return {
      content,
      removedIds: [],
      removedSectionHeading: false,
    };
  }

  // Splice from back to front so offsets stay valid
  let nextContent = content;
  for (let i = toRemove.length - 1; i >= 0; i -= 1) {
    const span = toRemove[i]!;
    let endCut = span.endOffset;
    if (nextContent.slice(endCut, endCut + 2) === '\r\n') {
      endCut += 2;
    } else if (nextContent[endCut] === '\n') {
      endCut += 1;
    }
    nextContent = `${nextContent.slice(0, span.startOffset)}${nextContent.slice(endCut)}`;
  }

  const { content: afterHeadingCleanup, removedSectionHeading } =
    cleanupRemovedSmartFlowHeading(nextContent);

  return {
    content: normalizeWhitespaceAfterRemoval(afterHeadingCleanup),
    removedIds: toRemove.map((s) => s.id),
    removedSectionHeading,
  };
}
