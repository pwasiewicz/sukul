import { describe, expect, it } from "vitest";
import { escapeCsvCell, jsonKeys, toCsv, toCsvRows, toJson, toJsonRows, toMarkdown, toTsv } from "./resultFormat";

const columns = [
  { name: "id", data_type: "int" },
  { name: "text", data_type: "text" },
];

describe("TSV", () => {
  it("quotes cells with tabs, newlines and quotes; NULL is empty", () => {
    const rows = [
      [1, "a\tb"],
      [2, 'say "hi"'],
      [null, "x\ny"],
    ];
    expect(toTsv({ columns, rows }, false)).toBe('1\t"a\tb"\n2\t"say ""hi"""\n\t"x\ny"');
    expect(toTsv({ columns, rows: [[1, "a"]] }, true)).toBe("id\ttext\n1\ta");
  });

  it("serializes objects as JSON", () => {
    expect(toTsv({ columns, rows: [[1, { a: 1 }]] }, false)).toBe('1\t"{""a"":1}"');
  });
});

describe("CSV", () => {
  it("escapes commas, quotes and line breaks", () => {
    expect(escapeCsvCell("plain")).toBe("plain");
    expect(escapeCsvCell("a,b")).toBe('"a,b"');
    expect(escapeCsvCell('a"b')).toBe('"a""b"');
    expect(escapeCsvCell("a\r\nb")).toBe('"a\r\nb"');
    expect(escapeCsvCell(null)).toBe("");
    expect(escapeCsvCell(false)).toBe("false");
  });

  it("uses CRLF and a header row", () => {
    expect(toCsv({ columns, rows: [[1, "a,b"], [2, null]] })).toBe('id,text\r\n1,"a,b"\r\n2,\r\n');
  });

  it("exports a row range", () => {
    const rows = [[1], [2], [3]];
    expect(toCsvRows(rows, 1, 10)).toBe("2\r\n3\r\n");
  });
});

describe("JSON", () => {
  it("makes duplicate column names unique", () => {
    const dup = [{ name: "id", data_type: "int" }, { name: "id", data_type: "int" }, { name: "id", data_type: "int" }];
    expect(jsonKeys(dup)).toEqual(["id", "id_2", "id_3"]);
    expect(JSON.parse(toJson({ columns: dup, rows: [[1, 2, undefined]] }))).toEqual([{ id: 1, id_2: 2, id_3: null }]);
  });

  it("chunked rows produce the same document as toJson", () => {
    const rows = [[1, "a"], [2, { nested: [1, 2] }], [3, null]];
    const keys = jsonKeys(columns);
    const chunked = "[\n" + [toJsonRows(rows, keys, 0, 2), toJsonRows(rows, keys, 2, 99)].join(",\n") + "\n]";
    expect(chunked).toBe(toJson({ columns, rows }));
  });
});

describe("Markdown", () => {
  it("escapes pipes, converts line breaks and shows NULL", () => {
    expect(toMarkdown({ columns, rows: [[1, "a|b"], [null, "x\r\ny"]] })).toBe(
      "| id | text |\n| --- | --- |\n| 1 | a\\|b |\n| NULL | x<br>y |"
    );
  });
});
