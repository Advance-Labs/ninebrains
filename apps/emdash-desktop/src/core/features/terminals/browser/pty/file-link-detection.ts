import type { ILink } from '@xterm/xterm';

// A path character, or a shell-escaped one (`\ `, `\(`) as pasted and dropped paths have.
const PATH_CHAR = '(?:[\\w\\-.@]|\\\\[^\\w\\\\/"])';
const FILE_EXTENSION = '\\.[a-zA-Z][a-zA-Z0-9]{0,9}\\b';
// Lookbehind on `:` keeps URLs (`https://...`) with WebLinksAddon. A path never starts with an
// escape, so `\(src/a.ts\)` still links `src/a.ts`.
const FILE_PATH_PATTERN = `(?<![\\w\\-./@:])(?!\\\\)(~/|/|\\.{1,2}/)?(?:${PATH_CHAR}+/)+${PATH_CHAR}+${FILE_EXTENSION}`;
const PATH_CONTINUATION_START = new RegExp(`^${PATH_CHAR}+(?:/|${FILE_EXTENSION})`);
// A line broken at an escaped space ends in the backslash; the space itself may be trimmed.
const ESCAPED_LINE_END = /[^\s\\]\\\s*$/;
const URL_PROTOCOL_PATTERN = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const MAX_WRAPPED_LINE_LENGTH = 4096;

export type BufferLineLike = {
  isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
};

export type BufferLike = {
  getLine(index: number): BufferLineLike | undefined;
};

export type FileLinkMatch = {
  range: ILink['range'];
  text: string;
  isExternal: boolean;
};

type LogicalLine = {
  startBufferIndex: number;
  lineTexts: string[];
  lineStartColumns: number[];
  text: string;
};

export function findFileLinks(buffer: BufferLike, bufferLineNumber: number): FileLinkMatch[] {
  const logicalLine = getWrappedLogicalLine(buffer, bufferLineNumber - 1);
  if (!logicalLine || !logicalLine.text || logicalLine.text.indexOf('/') === -1) {
    return [];
  }

  const links: FileLinkMatch[] = [];
  // Fresh regex per call — module-level /g state isn't safe across reentrancy.
  const regex = new RegExp(FILE_PATH_PATTERN, 'g');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(logicalLine.text)) !== null) {
    const matched = match[0];
    const startOffset = match.index;
    if (isEmbeddedInUrl(logicalLine.text, startOffset)) continue;
    const endOffset = startOffset + matched.length;
    const range = mapOffsetRangeToBufferRange(logicalLine, startOffset, endOffset);
    if (!range) continue;

    const visibleRanges = mapOffsetRangeToVisibleBufferRanges(logicalLine, startOffset, endOffset);
    const linkRanges = shouldUseVisibleRanges(visibleRanges) ? visibleRanges : [range];
    for (const linkRange of linkRanges) {
      if (!rangeContainsBufferLine(linkRange, bufferLineNumber)) continue;
      links.push({
        range: linkRange,
        text: matched.replace(/\\(.)/g, '$1'),
        isExternal: matched.startsWith('~/') || matched.startsWith('/'),
      });
    }
  }
  return links;
}

function isEmbeddedInUrl(text: string, startCol: number): boolean {
  const prefix = text.slice(0, startCol);
  const tokenStart = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('\t'), -1) + 1;
  return URL_PROTOCOL_PATTERN.test(prefix.slice(tokenStart));
}

function getWrappedLogicalLine(buffer: BufferLike, bufferIndex: number): LogicalLine | null {
  const line = buffer.getLine(bufferIndex);
  if (!line) return null;

  let startBufferIndex = bufferIndex;
  while (startBufferIndex > 0 && buffer.getLine(startBufferIndex)?.isWrapped) {
    startBufferIndex -= 1;
  }

  const lineTexts: string[] = [];
  const lineStartColumns: number[] = [];
  let currentIndex = startBufferIndex;
  let totalLength = 0;
  while (true) {
    const currentLine = buffer.getLine(currentIndex);
    if (!currentLine) break;

    const text = currentLine.translateToString(true);
    lineTexts.push(text);
    lineStartColumns.push(0);
    totalLength += text.length;
    if (totalLength > MAX_WRAPPED_LINE_LENGTH) return null;

    const nextLine = buffer.getLine(currentIndex + 1);
    if (!nextLine?.isWrapped) break;
    currentIndex += 1;
  }

  return expandHardLineBreakPathContinuations(buffer, {
    startBufferIndex,
    lineTexts,
    lineStartColumns,
    text: lineTexts.join(''),
  });
}

/**
 * Joins lines a TUI broke itself (so `isWrapped` is unset). A plain break is ambiguous, so at most
 * one is joined each way; a break at an escaped space can only be mid-path and always joins.
 */
function expandHardLineBreakPathContinuations(
  buffer: BufferLike,
  logicalLine: LogicalLine
): LogicalLine {
  let startBufferIndex = logicalLine.startBufferIndex;
  const lineTexts = [...logicalLine.lineTexts];
  const lineStartColumns = [...logicalLine.lineStartColumns];

  for (let joinedPlainBreak = false; ; ) {
    const firstLine = lineTexts[0];
    const previousBufferLine = buffer.getLine(startBufferIndex - 1);
    if (firstLine === undefined || !previousBufferLine || previousBufferLine.isWrapped) break;
    const previousLine = restoreEscapedLineEnd(previousBufferLine.translateToString(true));
    const isEscapedBreak = ESCAPED_LINE_END.test(previousLine);
    if (!isEscapedBreak && joinedPlainBreak) break;
    if (!continuesPath(previousLine, firstLine)) break;

    joinedPlainBreak ||= !isEscapedBreak;
    startBufferIndex -= 1;
    lineStartColumns[0] = countLeadingWhitespace(firstLine);
    lineTexts[0] = trimPathContinuationStart(firstLine);
    lineTexts.unshift(previousLine);
    lineStartColumns.unshift(0);
    if (exceedsMaxLength(lineTexts)) return logicalLine;
  }

  for (let joinedPlainBreak = false; ; ) {
    const lastIndex = lineTexts.length - 1;
    const nextLine = buffer.getLine(startBufferIndex + lineTexts.length)?.translateToString(true);
    if (nextLine === undefined) break;
    const lastLine = restoreEscapedLineEnd(lineTexts[lastIndex] ?? '');
    const isEscapedBreak = ESCAPED_LINE_END.test(lastLine);
    if (!isEscapedBreak && joinedPlainBreak) break;
    if (!continuesPath([...lineTexts.slice(0, -1), lastLine].join(''), nextLine)) break;

    joinedPlainBreak ||= !isEscapedBreak;
    lineTexts[lastIndex] = lastLine;
    lineTexts.push(trimPathContinuationStart(nextLine));
    lineStartColumns.push(countLeadingWhitespace(nextLine));
    if (exceedsMaxLength(lineTexts)) return logicalLine;
  }

  return { startBufferIndex, lineTexts, lineStartColumns, text: lineTexts.join('') };
}

function exceedsMaxLength(lineTexts: string[]): boolean {
  return lineTexts.join('').length > MAX_WRAPPED_LINE_LENGTH;
}

function restoreEscapedLineEnd(text: string): string {
  return ESCAPED_LINE_END.test(text) ? `${text.trimEnd()} ` : text;
}

function continuesPath(text: string, nextLine: string): boolean {
  const next = trimPathContinuationStart(nextLine);
  if (ESCAPED_LINE_END.test(text)) {
    return PATH_CONTINUATION_START.test(next) || ESCAPED_LINE_END.test(next);
  }
  const fragment = trailingToken(text);
  return (
    fragment.includes('/') &&
    !isEmbeddedInUrl(text, text.length - fragment.length) &&
    PATH_CONTINUATION_START.test(next)
  );
}

function trimPathContinuationStart(text: string): string {
  return text.slice(countLeadingWhitespace(text));
}

function countLeadingWhitespace(text: string): number {
  return text.length - text.trimStart().length;
}

function trailingToken(text: string): string {
  const match = /(?:\\.|[^\s\\([{"'`<])+$/.exec(text);
  return match?.[0] ?? '';
}

function mapOffsetRangeToBufferRange(
  logicalLine: LogicalLine,
  startOffset: number,
  endOffset: number
): ILink['range'] | null {
  const start = mapOffsetToBufferPosition(logicalLine, startOffset);
  const end = mapOffsetToBufferPosition(logicalLine, endOffset - 1);
  if (!start || !end) return null;
  return { start, end };
}

function mapOffsetRangeToVisibleBufferRanges(
  logicalLine: LogicalLine,
  startOffset: number,
  endOffset: number
): ILink['range'][] {
  const ranges: ILink['range'][] = [];
  let lineStartOffset = 0;
  for (let lineIndex = 0; lineIndex < logicalLine.lineTexts.length; lineIndex += 1) {
    const lineLength = logicalLine.lineTexts[lineIndex]?.length ?? 0;
    const lineEndOffset = lineStartOffset + lineLength;
    const segmentStartOffset = Math.max(startOffset, lineStartOffset);
    const segmentEndOffset = Math.min(endOffset, lineEndOffset);
    if (segmentStartOffset < segmentEndOffset) {
      const xOffset = logicalLine.lineStartColumns[lineIndex] ?? 0;
      const y = logicalLine.startBufferIndex + lineIndex + 1;
      ranges.push({
        start: {
          x: xOffset + segmentStartOffset - lineStartOffset + 1,
          y,
        },
        end: {
          x: xOffset + segmentEndOffset - lineStartOffset,
          y,
        },
      });
    }
    lineStartOffset = lineEndOffset;
  }
  return ranges;
}

function shouldUseVisibleRanges(ranges: ILink['range'][]): boolean {
  return ranges.some((range, index) => index > 0 && range.start.x > 1);
}

function rangeContainsBufferLine(range: ILink['range'], bufferLineNumber: number): boolean {
  return range.start.y <= bufferLineNumber && range.end.y >= bufferLineNumber;
}

function mapOffsetToBufferPosition(
  logicalLine: LogicalLine,
  offset: number
): ILink['range']['start'] | null {
  let remaining = offset;
  for (let lineIndex = 0; lineIndex < logicalLine.lineTexts.length; lineIndex += 1) {
    const lineLength = logicalLine.lineTexts[lineIndex]?.length ?? 0;
    if (remaining < lineLength) {
      return {
        x: (logicalLine.lineStartColumns[lineIndex] ?? 0) + remaining + 1,
        y: logicalLine.startBufferIndex + lineIndex + 1,
      };
    }
    remaining -= lineLength;
  }
  return null;
}
