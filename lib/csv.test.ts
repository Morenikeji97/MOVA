import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell, toCsv } from "./csv.ts";

test("csvCell quotes commas, quotes and line breaks", () => {
  assert.equal(csvCell("Ada"), "Ada");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell('Obi, "Ada"'), '"Obi, ""Ada"""');
  assert.equal(csvCell("a\nb"), '"a\nb"');
});

test("csvCell stops typed text running as a spreadsheet formula", () => {
  assert.equal(csvCell("=1+1"), "'=1+1");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvCell("+1+cmd"), "'+1+cmd");
  assert.equal(csvCell('=HYPERLINK("x","y")'), `"'=HYPERLINK(""x"",""y"")"`);
});

test("csvCell leaves phone numbers alone", () => {
  assert.equal(csvCell("+2348031234567"), "+2348031234567");
});

test("toCsv starts with the Excel byte-order mark and ends every row", () => {
  assert.equal(toCsv(["Name", "Email"], [["Adé", null]]), "\uFEFFName,Email\r\nAdé,\r\n");
});
