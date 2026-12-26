/**
 * Escapes a string as a TOML basic string, replacing lone surrogates with U+FFFD
 * and escaping raw DEL (0x7f) which JSON.stringify leaves unescaped.
 */
export function tomlString(s: string): string {
  return JSON.stringify(s.toWellFormed()).replace(/\x7f/g, '\\u007f');
}
