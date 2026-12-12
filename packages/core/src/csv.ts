export type CsvDelimiter = "," | ";";

export class CsvParseError extends Error {
  constructor(message: string, public readonly record: number) {
    super(`CSV record ${record}: ${message}`);
    this.name = "CsvParseError";
  }
}

export function detectCsvDelimiter(input: string): CsvDelimiter {
  let quotes = false;
  let commas = 0;
  let semicolons = 0;
  let content = false;
  for (const character of input.replace(/^\uFEFF/, "")) {
    if (character === '"') quotes = !quotes;
    if (!quotes) {
      if ((character === "\n" || character === "\r") && content) break;
      if (character === ",") commas++;
      if (character === ";") semicolons++;
    }
    if (character.trim()) content = true;
  }
  return semicolons > commas ? ";" : ",";
}

export function parseCsv(input: string, delimiter = detectCsvDelimiter(input)): string[][] {
  const source = input.replace(/^\uFEFF/, "");
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let state: "unquoted" | "quoted" | "closed" = "unquoted";
  const pushField = () => {
    row.push(field);
    field = "";
    state = "unquoted";
  };
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (state === "quoted") {
      if (character === '"' && source[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') {
        state = "closed";
      } else {
        field += character;
      }
    } else if (character === delimiter) {
      pushField();
    } else if (character === "\r" || character === "\n") {
      pushField();
      records.push(row);
      row = [];
      if (character === "\r" && source[index + 1] === "\n") index++;
    } else if (state === "closed") {
      throw new CsvParseError("unexpected character after closing quote", records.length + 1);
    } else if (character === '"') {
      if (field) throw new CsvParseError("unexpected quote in unquoted field", records.length + 1);
      state = "quoted";
    } else {
      field += character;
    }
  }
  if (state === "quoted") throw new CsvParseError("unterminated quoted field", records.length + 1);
  if (field || row.length || state === "closed") {
    pushField();
    records.push(row);
  }
  return records;
}

export function escapeCsvField(value: string, delimiter: CsvDelimiter): string {
  return value.includes(delimiter) || /["\r\n]/.test(value)
    ? `"${value.replaceAll('"', '""')}"`
    : value;
}

export function serializeCsv(rows: Iterable<readonly string[]>, delimiter: CsvDelimiter = ","): string {
  return Array.from(rows, row => row.map(value => escapeCsvField(value, delimiter)).join(delimiter)).join("\n") + "\n";
}
