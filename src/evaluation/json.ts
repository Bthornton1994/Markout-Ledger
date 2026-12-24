/**
 * JSON.parse, but a field given twice in one object is an error. JSON.parse keeps the last one without a word, so the
 * file would say two things and only one of them would be checked.
 */
export function parseJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const open: Array<Set<string>> = [];
  // The text is valid JSON here, so this meets its strings and braces in order; a string before a colon is a field name.
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') open.push(new Set());
    else if (token === '}') open.pop();
    else if (colon !== undefined) {
      const name = quoted!.includes('\\') ? (JSON.parse(quoted!) as string) : quoted!.slice(1, -1);
      const names = open.at(-1)!;
      if (names.has(name)) throw new Error(`the field ${name} is given more than once`);
      names.add(name);
    }
  }
  return value;
}
