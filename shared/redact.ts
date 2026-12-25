// Error text from a host connection may repeat how it connected. It is redacted where it becomes
// text, before it reaches a tool answer, the panel or the log. Imported by both bundles.
// Tests: tests/redact.test.ts

const SECRET_NAME =
  "(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|cookie|offer)s?";

const RULES: [RegExp, string][] = [
  // user:password@ and token@ in a URL or connection string.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]*:[^\s'"?#]*@/gi, "$1"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]*@/gi, "$1"],
  // A whole query or fragment: Paseo puts passwords, keys and pairing offers there.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s'"?#]*[?#])[^\s'"]+/gi, "$1[redacted]"],
  [/\b(paseo\.bearer\.|bearer\s+)[^\s'",;]+/gi, "$1[redacted]"],
  // name=value and name: value, quoted or not.
  [
    new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*)(?:(?:basic|bearer|token)\\s+)?("[^"]*"|'[^']*'|[^\\s&;"']+)`, "gi"),
    "$1[redacted]",
  ],
  // A quoted value whose end was cut off, here or by a remote daemon. A quote before a space is
  // taken for part of the message, as in "Unexpected token: ' at position 4".
  [
    new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*)(?:(?:basic|bearer|token)\\s+)?(?:"(?=\\S)[^"]*|'(?=\\S)[^']*)$`, "gi"),
    "$1[redacted] ",
  ],
  // Tokens known by their shape, with no name beside them.
  [/\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{20,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted]"],
];

export const redact = (text: string) => RULES.reduce((out, [rule, to]) => out.replace(rule, to), text);

/** The rules take time that grows with the square of the length, and a remote daemon writes some errors. */
const MAX_ERROR = 4000;

/** The redacted text of anything thrown. A long one is cut before a word, so that no part of a secret is left bare. */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (text.length <= MAX_ERROR) return redact(text);
  return `${redact(text.slice(0, MAX_ERROR).replace(/\S+$/, ""))}[cut]`;
}
