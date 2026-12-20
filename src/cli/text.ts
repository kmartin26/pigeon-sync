// Characters of a configuration that a terminal could take for commands, or
// that change the order in which it shows text: C0 and C1 controls, DEL, the
// bidirectional controls, and the line and paragraph separators.
const TERMINAL_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

// The same characters, except the C0 controls that JSON.stringify already
// escapes.
const JSON_UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

function hex(char: string): string {
  return ('000' + char.charCodeAt(0).toString(16)).slice(-4);
}

// Text for a terminal: each unsafe character is shown as `\u{xxxx}`.
export function printable(text: string): string {
  return text.replace(TERMINAL_UNSAFE, char => `\\u{${hex(char)}}`);
}

// A JSON document on one line. The unsafe characters are written as `\uxxxx`
// escapes, which give the same value when the document is parsed.
export function toJson(value: unknown): string {
  return JSON.stringify(value).replace(JSON_UNSAFE, char => `\\u${hex(char)}`);
}
