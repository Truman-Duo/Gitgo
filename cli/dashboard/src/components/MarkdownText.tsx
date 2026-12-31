import React, {useContext, useMemo, useRef} from "react";
import {Box, RawAnsi, Text as InkText, stringWidth, type TextProps} from "@anthropic/ink";
import {markdown, layoutMath} from "./markdownMath.js";
import {CodeBlock, FormulaBlock} from "./MarkdownBlocks.js";
import {useMarkdownReader} from "./MarkdownReader.js";
import {paragraphLayout} from "./markdownParagraph.js";
import tableChalk from "chalk";
import {colors} from "../theme/index.js";
import {SelectionText} from "./Selection.js";
import {VirtualContent} from "./VirtualContent.js";
import {tableCell, wrapTableCell, printable, type TableCell} from "./markdownTable.js";

type Props = {content: string; width: number; dimColor?: boolean; growing?: boolean};

// React context crosses both Box and nested Text boundaries. The themed Ink
// wrapper resolves each span separately, so relying on a parent's terminal
// color can lose the message tone at an inline span or a table cell.
const MarkdownForeground = React.createContext<NonNullable<TextProps["color"]>>(colors.chat.assistantFg);
function Text({color, dimColor, ...props}: TextProps) {
  const foreground = useContext(MarkdownForeground);
  return <InkText {...props} color={dimColor ? colors.chat.reasoningFg : (color ?? foreground)} />;
}

const cache = new Map<string, {tokens: any[]; estimatedBytes: number}>();
const maximumCacheBytes = 8 * 1024 * 1024;
let cacheBytes = 0;
function restoreNestedCRLF(parent: any) {
  if (parent.type !== "blockquote" && parent.type !== "list" && parent.type !== "list_item") return;
  for (const token of parent.items ?? parent.tokens ?? []) {
    if (token.type === "code" || token.type === "blockMath") token.sourceRaw = token.raw.replace(/\n/g, "\r\n");
    else restoreNestedCRLF(token);
  }
}
function parse(content: string): any[] {
  const tokens = markdown.lexer(content) as any[];
  // Marked normalizes line endings. Walk raw token spans in source order
  // so adjacent identical fences still copy their own exact line endings.
  if (content.includes("\r")) {
    let offset = 0;
    for (const token of tokens) {
      let end = offset;
      for (let n = 0; n < token.raw.length && end < content.length; n++) {
        if (content[end] === "\r" && content[end + 1] === "\n") end++;
        end++;
      }
      token.sourceRaw = content.slice(offset, end);
      // Inside quotes and lists Marked has already removed container
      // prefixes. Preserve that logical body with the source's CRLFs.
      if (token.sourceRaw.includes("\r\n") && !/(^|[^\r])\n/.test(token.sourceRaw)) {
        restoreNestedCRLF(token);
      }
      offset = end;
    }
  }
  return tokens;
}

function lex(content: string): any[] {
  const hit = cache.get(content);
  if (hit) {
    cache.delete(content);
    cache.set(content, hit);
    return hit.tokens;
  }
  const tokens = parse(content);
  // Account for retained source/raw/text/inline data, not just the entry count.
  // This conservative content estimate is not a bound on the engine's heap.
  const estimatedBytes = Math.max(content.length * 2, Buffer.byteLength(content)) * 6 + tokens.length * 192;
  if (estimatedBytes <= maximumCacheBytes) {
    cache.set(content, {tokens, estimatedBytes});
    cacheBytes += estimatedBytes;
    while (cache.size > 300 || cacheBytes > maximumCacheBytes) {
      const key = cache.keys().next().value!;
      cacheBytes -= cache.get(key)!.estimatedBytes;
      cache.delete(key);
    }
  }
  return tokens;
}

// This deliberately small plain-text subset has no Markdown constructs,
// escaping, autolinks, entities, or indented code. Everything else uses marked.
function largePlainText(content: string) {
  return (
    content.length > 4096 &&
    !/[\\$\x60*_{}\[\]()<>#+.!|~=:&@-]/.test(content) &&
    !/(?:^|\n)(?: {4}|\t)/.test(content) &&
    !/(?:^|\n)[ \t]*\r?\n| {2}\r?\n/.test(content)
  );
}

function PlainLines({content, width, dimColor}: Props) {
  const lines = useMemo(() => content.split("\n"), [content]);
  const keys = useMemo(() => lines.map((_, index) => String(index)), [lines]);
  return (
    <VirtualContent
      itemKeys={keys}
      minimumItems={60}
      layoutKey={width}
      estimateRows={(_key, index) => Math.max(1, Math.ceil(lines[index]!.length / Math.max(1, width)))}
    >
      {index => (
        <Box minHeight={1} flexShrink={0}>
          <Text dimColor={dimColor} wrap="wrap">
            {lines[index]}
          </Text>
        </Box>
      )}
    </VirtualContent>
  );
}

function plain(token: any): string {
  if (!token) return "";
  if (typeof token === "string") return token;
  if (Array.isArray(token)) return token.map(plain).join("");
  if (Array.isArray(token.tokens)) return token.tokens.map(plain).join("");
  return String(token.text ?? token.raw ?? "");
}

type Hit = {row: number; col: number; end: number; index: number};
function formulaActions(reader: ReturnType<typeof useMarkdownReader>, hits: Hit[]) {
  const onActionAt = (col: number, row: number) =>
    hits.find(h => h.row === row && col >= h.col && col < h.end)?.index;
  return {onActionAt, onClick: (e: import("../../vendor/ink/src/core/events/click-event.js").ClickEvent) => {
    const index = onActionAt(e.localCol, e.localRow);
    if (index === undefined) return;
    e.stopImmediatePropagation();
    reader.formulaClick(index, e.clickCount);
  }};
}
function collectFormulas(tokens: any[], result: any[] = []) {
  for (const token of tokens) {
    if (!token) continue;
    if (token.type === "inlineMath") result.push(token);
    else if (token.tokens) collectFormulas(token.tokens, result);
  }
  return result;
}
function formulaView(tokens: any[], reader: ReturnType<typeof useMarkdownReader>) {
  const positions = new Map(tokens.map((token, id) => [token, id]));
  return (token: any) => {
    const id = positions.get(token)!;
    const source = reader.expanded(id);
    const text = source ? token.raw : (layoutMath(token.text, false)?.lines[0] ?? token.raw);
    return {text, id};
  };
}

type ProseProps = {token: any; width: number; growing: boolean; heading?: boolean};
function MathParagraph(props: ProseProps & {formulas: any[]}) {
  const reader = useMarkdownReader(props.formulas.map(t => t.raw));
  return <Paragraph {...props} reader={reader} />;
}

function Paragraph({
  token,
  width,
  growing,
  heading,
  formulas = [],
  reader,
}: ProseProps & {
  formulas?: any[];
  reader?: ReturnType<typeof useMarkdownReader>;
}) {
  const spans = tableCell(token, reader ? formulaView(formulas, reader) : undefined);
  const lines = paragraphLayout(token, spans, width, growing);
  const hits: Hit[] = [];
  const children = lines.map(({spans}, row) => {
    let col = 0;
    return (
      <React.Fragment key={row}>
        {row ? "\n" : ""}
        {spans.map(({text, style}, index) => {
          const formula = style.formula;
          if (reader) {
            const end = col + stringWidth(text);
            if (formula !== undefined) hits.push({row, col, end, index: formula});
            col = end;
          }
          if (!Object.keys(style).length) return text;
          const tone = style.code || formula !== undefined ? colors.chat.emphasis : undefined;
          const emphasis = {
            italic: style.italic,
            strikethrough: style.strikethrough,
            color: tone,
            underline: style.underline,
          };
          if (formula !== undefined && reader?.selected === formula) {
            return (
              <SelectionText key={index} variant="block" selected underline>
                {text}
              </SelectionText>
            );
          }
          const span = {...emphasis, underline: style.underline || formula !== undefined};
          return heading || style.bold ? (
            <Text key={index} bold {...span}>
              {text}
            </Text>
          ) : (
            <Text key={index} {...span}>
              {text}
            </Text>
          );
        })}
      </React.Fragment>
    );
  });
  const content = heading ? (
    <Text bold wrap="wrap">
      {children}
    </Text>
  ) : (
    <Text wrap="wrap">{children}</Text>
  );
  if (!reader) return content;
  return (
    <Box
      ref={reader.header}
      flexDirection="column"
      flexShrink={0}
      width={width}
      {...formulaActions(reader, hits)}
      clickMode="text"
    >
      {reader.keys(hits)}
      {content}
    </Box>
  );
}

function Table({token, width}: {token: any; width: number}) {
  const columns = Math.max(1, token.header?.length || 0);
  // A two-column grid needs two complete wide glyphs and three rules.
  // With fewer cells keep each record together, one header and value at
  // a time, without truncating either field or its interactive formulas.
  if (width < 7) {
    const rows = token.rows?.length ? token.rows : [null];
    return (
      <Box flexDirection="column" width={width}>
        {rows.map((row: any[] | null, i: number) => (
          <Box key={i} flexDirection="column" flexShrink={0}>
            {i > 0 ? <Text dimColor>{"─".repeat(width)}</Text> : null}
            {token.header.map((key: any, j: number) => (
              <Blocks
                key={j}
                width={width}
                tokens={[{...key, type: "heading"}, ...(row ? [{...row[j], type: "text"}] : [])]}
              />
            ))}
          </Box>
        ))}
      </Box>
    );
  }
  const capacity = Math.floor((width - 1) / 3);
  const groups: number[][] = [];
  if (columns <= capacity) groups.push(Array.from({length: columns}, (_, index) => index));
  else {
    groups.push(Array.from({length: capacity}, (_, index) => index));
    for (let start = capacity; start < columns; start += capacity - 1) {
      // Keep the row key beside each remaining group of columns. Never turn
      // tabular data into unrelated label/value paragraphs or drop columns.
      groups.push([
        0,
        ...Array.from({length: Math.min(capacity - 1, columns - start)}, (_, index) => start + index),
      ]);
    }
  }
  return (
    <Box flexDirection="column">
      {groups.map((group, index) => (
        <Box key={index} marginTop={index ? 1 : 0}>
          <TableGrid
            width={width}
            token={{
              header: token.header?.length ? group.map(column => token.header[column]) : [],
              rows: (token.rows || []).map((row: any[]) => group.map(column => row[column])),
              align: group.map(column => token.align?.[column]),
            }}
          />
        </Box>
      ))}
    </Box>
  );
}

type GridProps = {token: any; width: number};
function TableGrid(props: GridProps) {
  const formulas = collectFormulas(props.token.header);
  for (const row of props.token.rows) collectFormulas(row, formulas);
  return formulas.length ? <MathGrid {...props} formulas={formulas} /> : <Grid {...props} />;
}
function MathGrid(props: GridProps & {formulas: any[]}) {
  const reader = useMarkdownReader(props.formulas.map(t => t.raw));
  return <Grid {...props} reader={reader} />;
}
function Grid({
  token,
  width,
  reader,
  formulas = [],
}: GridProps & {reader?: ReturnType<typeof useMarkdownReader>; formulas?: any[]}) {
  const formula = reader ? formulaView(formulas, reader) : undefined;
  const hits: Hit[] = [];
  const foreground = useContext(MarkdownForeground);
  const body = tableChalk.hex(foreground);
  const muted = tableChalk.hex(colors.chat.reasoningFg);
  const header = token.header || [];
  const rows = token.rows || [];
  const columns = Math.max(1, header.length);
  const matrix: TableCell[][] = [header, ...rows].map((row: any[]) =>
    Array.from({length: columns}, (_, column) => tableCell(row[column], formula)),
  );
  const minimum = 2; // one complete CJK/emoji grapheme must fit
  const padding = width >= columns * 5 + 1 ? 1 : 0;
  const frameWidth = columns * (1 + padding * 2) + 1;
  const available = Math.max(columns * minimum, Math.floor(width) - frameWidth);
  const weights = Array.from({length: columns}, (_, column) =>
    matrix.reduce((max, row) => Math.max(max, stringWidth(row[column]!.text)), 1),
  );
  const widths = weights.map(weight => Math.max(minimum, Math.min(40, weight)));
  while (widths.reduce((sum, value) => sum + value, 0) > available) {
    const widest = widths.reduce((best, value, index) => (value > widths[best]! ? index : best), 0);
    if (widths[widest]! <= minimum) break;
    widths[widest]!--;
  }
  // Terminal tables should use the available reading width, not collapse to
  // the shortest cell contents. Distribute spare cells by the columns'
  // natural demand so a label column stays compact while prose columns grow.
  let spare = Math.max(0, available - widths.reduce((sum, value) => sum + value, 0));
  const totalWeight = weights.reduce((sum, value) => sum + value, 0);
  if (spare > 0) {
    const grants = weights.map(weight => Math.floor((spare * weight) / totalWeight));
    grants.forEach((grant, index) => {
      widths[index]! += grant;
    });
    spare -= grants.reduce((sum, value) => sum + value, 0);
    for (let index = columns - 1; spare > 0; index = (index - 1 + columns) % columns) {
      widths[index]! += 1;
      spare -= 1;
    }
  }
  const lines = (cells: TableCell[], heading = false) => {
    const wrapped = Array.from({length: columns}, (_, column) => wrapTableCell(cells[column]!, widths[column]!));
    const height = Math.max(1, ...wrapped.map(cell => cell.length));
    const base = heading ? body.bold : body;
    return Array.from({length: height}, (_, lineIndex) => {
      let col = 1;
      return (
        base("│") +
        wrapped
          .map((cell, column) => {
            const value = cell[lineIndex];
            const spare = Math.max(0, widths[column]! - (value?.width || 0));
            const align = token.align?.[column];
            const left = align === "right" ? spare : align === "center" ? Math.floor(spare / 2) : 0;
            let cursor = col + padding + left;
            col += widths[column]! + 2 * padding + 1;
            const content = (value?.spans || [])
              .map(({text, style}) => {
                if (reader) {
                  const end = cursor + stringWidth(text);
                  if (style.formula !== undefined)
                    hits.push({row: rendered.length + lineIndex, col: cursor, end, index: style.formula});
                  cursor = end;
                }
                let paint =
                  style.code || style.formula !== undefined ? tableChalk.hex(colors.chat.emphasis) : body;
                if (heading || style.bold) paint = paint.bold;
                if (style.italic) paint = paint.italic;
                if (style.strikethrough) paint = paint.strikethrough;
                if (style.underline || style.formula !== undefined) paint = paint.underline;
                if (style.formula !== undefined && style.formula === reader?.selected) paint = paint.inverse;
                return paint(text);
              })
              .join("");
            return base(" ".repeat(padding + left)) + content + base(" ".repeat(padding + spare - left) + "│");
          })
          .join("")
      );
    });
  };
  const rule = (left: string, middle: string, right: string) =>
    muted(left + widths.map(value => "─".repeat(value + padding * 2)).join(middle) + right);
  const rendered = [rule("┌", "┬", "┐")];
  if (header.length) {
    for (const line of lines(matrix[0]!, true)) rendered.push(line);
    rendered.push(rule("├", "┼", "┤"));
  }
  matrix.slice(1).forEach((row, index) => {
    if (index) rendered.push(rule("├", "┼", "┤"));
    for (const line of lines(row)) rendered.push(line);
  });
  rendered.push(rule("└", "┴", "┘"));
  // Reuse Ink's existing leaf for terminal-ready rows. The cell layout already
  // fixes every row's width; rebuilding a React/Yoga tree per span repeats it.
  const grid = <RawAnsi lines={rendered} width={widths.reduce((sum, value) => sum + value, frameWidth)} />;
  if (!reader) return grid;
  return (
    <Box
      ref={reader.header}
      flexDirection="column"
      clickMode="text"
      {...formulaActions(reader, hits)}
    >
      {reader.keys(hits)}
      {grid}
    </Box>
  );
}

function Blocks({
  tokens,
  width,
  dimColor,
  growing = false,
  stableCount = 0,
}: {
  tokens: any[];
  width: number;
  dimColor?: boolean;
  growing?: boolean;
  stableCount?: number;
}) {
  return (
    <>
      {tokens.map((token, index) => {
        if (token.type === "space") {
          return index > 0 && index < tokens.length - 1 ? (
            <Box key={"gap-" + index} height={1} flexShrink={0} />
          ) : null;
        }
        return (
          <Block
            key={token.type + "-" + index}
            token={token}
            width={width}
            dimColor={dimColor}
            headingGap={index > 0 && tokens[index - 1].type !== "space"}
            growing={growing && index >= stableCount}
          />
        );
      })}
    </>
  );
}

const Block = React.memo(function Block({
  token,
  headingGap,
  width,
  dimColor,
  growing,
}: {
  token: any;
  headingGap: boolean;
  width: number;
  dimColor?: boolean;
  growing: boolean;
}) {
  const key = token.type;
  if (key === "def") return null;
  if (token.type === "heading" || token.type === "paragraph" || token.type === "text") {
    const inline = token.tokens || [];
    if (
      inline.every((part: any) => part.type === "text" && !part.tokens) &&
      String(token.text || "").length > 4096
    ) {
      return <PlainLines key={key} content={printable(token.text)} width={width} dimColor={dimColor} />;
    }
    const formulas = collectFormulas(inline);
    const props = {token, width, growing, heading: token.type === "heading"};
    const content = formulas.length ? <MathParagraph {...props} formulas={formulas} /> : <Paragraph {...props} />;
    return (
      <Box key={key} flexDirection="column" flexShrink={0} marginTop={props.heading && headingGap ? 1 : 0}>
        {content}
      </Box>
    );
  }
  if (token.type === "code") return <CodeBlock key={key} token={token} width={width} muted={!!dimColor} />;
  if (token.type === "blockMath") return <FormulaBlock key={key} token={token} width={width} muted={!!dimColor} />;
  if (token.type === "blockquote")
    return (
      <Box
        key={key}
        flexDirection="column"
        paddingLeft={1}
        borderStyle="single"
        borderLeft
        borderRight={false}
        borderTop={false}
        borderBottom={false}
        borderColor={colors.named.gray}
      >
        <MarkdownForeground.Provider value={colors.chat.reasoningFg}>
          <Blocks tokens={token.tokens || []} width={Math.max(2, width - 2)} growing={growing} dimColor />
        </MarkdownForeground.Provider>
      </Box>
    );
  if (token.type === "list")
    return (
      <Box key={key} flexDirection="column">
        {(token.items || []).map((item: any, itemIndex: number) => {
          const bullet = token.ordered
            ? String(Number(token.start || 1) + itemIndex) + ". "
            : item.task
              ? ""
              : "• ";
          const marker = bullet + (item.task ? (item.checked ? "[x] " : "[ ] ") : "");
          let body = item.tokens || [];
          if (item.task && body[0]?.type === "checkbox") body = body.slice(1);
          else if (item.task && body[0]?.tokens?.[0]?.type === "checkbox") {
            body = [{...body[0], tokens: body[0].tokens.slice(1)}, ...body.slice(1)];
          }
          return (
            <Box key={itemIndex} flexDirection="row">
              <Text dimColor>{marker}</Text>
              <Box flexDirection="column" flexGrow={1} minWidth={0}>
                <Blocks
                  tokens={body}
                  width={Math.max(2, width - stringWidth(marker))}
                  growing={growing}
                  dimColor={dimColor}
                />
              </Box>
            </Box>
          );
        })}
      </Box>
    );
  if (token.type === "table") return <Table key={key} token={token} width={width} />;
  if (token.type === "hr")
    return (
      <Text key={key} dimColor>
        {"─".repeat(Math.max(1, width))}
      </Text>
    );
  return (
    <Text key={key} wrap="wrap" dimColor={dimColor}>
      {printable(plain(token))}
    </Text>
  );
});

// Stable streaming prefixes keep their layout until content, width or tone changes.
// Context updates (including the existing viewport) still reach descendants.
export const MarkdownText = React.memo(function MarkdownText({content, width, dimColor, growing = false}: Props) {
  const tokens = useMemo(
    () => (largePlainText(content) ? null : growing ? parse(content) : lex(content)),
    [content, growing],
  );
  return (
    <MarkdownForeground.Provider value={dimColor ? colors.chat.reasoningFg : colors.chat.assistantFg}>
      <Box flexDirection="column" width={Math.max(2, width)}>
        {tokens ? (
          <Blocks tokens={tokens} growing={growing} width={Math.max(2, width)} dimColor={dimColor} />
        ) : (
          <PlainLines
            content={printable(content.replace(/\r\n?/g, "\n").replace(/\n$/, ""))}
            width={width}
            dimColor={dimColor}
          />
        )}
      </Box>
    </MarkdownForeground.Provider>
  );
});

/** The last top-level token is provisional. Reuse already closed tokens by
 * identity instead of re-lexing a succession of ever larger stable prefixes. */
export function StreamingMarkdownText({content, width, dimColor}: Props) {
  const stable = useRef<{source: string; tokens: any[]}>({source: "", tokens: []});
  const blocks = useMemo(() => {
    if (largePlainText(content)) return null;
    // Definitions can resolve a link in an already emitted paragraph.
    // In that case Marked must see the whole document in one pass.
    const references = /(?:^|\n) {0,3}\[[^\]\n]+\]:/.test(content);
    const previous =
      !references && content.startsWith(stable.current.source) ? stable.current : {source: "", tokens: []};
    const tail = parse(content.slice(previous.source.length));
    let last = tail.length - 1;
    while (last >= 0 && tail[last]!.type === "space") last--;
    if (last > 0) {
      const moved = tail.slice(0, last);
      const advance = moved.reduce((n, t) => n + (t.sourceRaw ?? t.raw).length, 0);
      stable.current = {
        source: content.slice(0, previous.source.length + advance),
        tokens: [...previous.tokens, ...moved],
      };
    } else stable.current = previous;
    // A growing code block can become stable while the user is reading it.
    // Use one keyed sibling list so promotion does not remount its viewport.
    return {
      tokens: [...stable.current.tokens, ...tail.slice(Math.max(0, last))],
      stableCount: stable.current.tokens.length,
    };
  }, [content]);
  if (!blocks) return <MarkdownText content={content} width={width} dimColor={dimColor} />;
  return (
    <MarkdownForeground.Provider value={dimColor ? colors.chat.reasoningFg : colors.chat.assistantFg}>
      <Box flexDirection="column" width={Math.max(2, width)}>
        <Blocks
          tokens={blocks.tokens}
          width={Math.max(2, width)}
          dimColor={dimColor}
          growing
          stableCount={blocks.stableCount}
        />
      </Box>
    </MarkdownForeground.Provider>
  );
}
