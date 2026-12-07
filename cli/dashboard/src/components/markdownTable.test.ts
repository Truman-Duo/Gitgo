import {expect, test} from "bun:test";
import {marked} from "marked";
import {tableCell, wrapTableCell} from "./markdownTable.js";

test("style boundaries do not split a grapheme; explicit breaks preserve empty lines", () => {
  const cell = tableCell({tokens: [
    {type: "strong", tokens: [{type: "text", text: "e"}]},
    {type: "text", text: "́👩‍💻"}, {type: "br"}, {type: "br"}, {type: "codespan", text: "$10"},
  ]});
  const lines = wrapTableCell(cell, 2);
  expect(lines.map(line => line.spans.map(span => span.text).join(""))).toEqual(["é", "👩‍💻", "", "$1", "0"]);
  expect(lines[0]!.spans[0]!.style.bold).toBe(true);
  expect(lines[3]!.spans[0]!.style.code).toBe(true);
});

test("GFM escaped pipes, codespans and raw HTML keep inline semantics", () => {
  const token: any = marked.lexer("| K | V |\n|---|---|\n| A | `a\\|b` <br> \\*literal\\* |")[0];
  const cell = tableCell(token.rows[0][1]);
  expect(cell.text).toBe("a|b <br> *literal*");
  expect(wrapTableCell(cell, 2).map(line => line.spans.map(span => span.text).join("")).join("")).toBe(cell.text);
});

test("literal tabs occupy the same four cells during layout and output", () => {
  const cell = tableCell({tokens: [{type: "codespan", text: "a\tb"}]});
  expect(cell.text).toBe("a    b");
  expect(wrapTableCell(cell, 4).map(line => line.width)).toEqual([4, 2]);
});
