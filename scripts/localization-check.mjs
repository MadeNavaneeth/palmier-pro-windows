#!/usr/bin/env node
// Localization coverage check (upstream scripts/localization/check.mjs).
//
// Extends the migrated-key catalog test with static source coverage:
// - every \`t('...')\` literal in renderer source is a registered MessageKey;
// - MESSAGE_KEYS is unique and matches MESSAGES.en exactly (values equal keys);
// - every non-English catalog entry is a registered key with the same
//   placeholder signature as its English source;
// - the Agent tool contract (src/main/ai/tools.ts) stays free of UI
//   localization (upstream's Agent boundary check).
//
// The catalogs are imported from the real module (Node strips its type-only
// syntax), so the check reads the same data the renderer ships instead of
// re-parsing the source text.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const messagesPath = path.join(root, 'src', 'shared', 'localization', 'messages.ts');
const { MESSAGE_KEYS, MESSAGES } = await import(pathToFileURL(messagesPath).href);
const errors = [];

function lineAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'delete', 'void', 'in', 'of', 'yield', 'await', 'new', 'else', 'do',
]);

// Blank out comments while leaving string, template and regex contents in
// place: a URL inside a JSX attribute must not swallow the rest of its line,
// and a comment marker quoted in a literal is not a comment. Replaced
// characters become spaces (newlines stay) so offsets and line numbers hold.
function stripComments(text) {
  const out = [];
  let i = 0;
  let lastChar = '';
  let lastWord = '';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out.push(text[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      if (i < text.length) {
        out.push(' ', ' ');
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      out.push(ch);
      i += 1;
      while (i < text.length) {
        const c = text[i];
        out.push(c);
        i += 1;
        if (c === '\\' && i < text.length) {
          out.push(text[i]);
          i += 1;
          continue;
        }
        if (c === ch) break;
      }
      lastChar = 'x';
      lastWord = '';
      continue;
    }
    if (ch === '/' && regexCanFollow(lastChar, lastWord)) {
      out.push(ch);
      i += 1;
      let inClass = false;
      while (i < text.length) {
        const c = text[i];
        out.push(c);
        i += 1;
        if (c === '\\' && i < text.length) {
          out.push(text[i]);
          i += 1;
          continue;
        }
        if (c === '\n') break;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      lastChar = 'x';
      lastWord = '';
      continue;
    }
    out.push(ch);
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord = /[A-Za-z0-9_$]/.test(lastChar) ? lastWord + ch : ch;
      lastChar = 'x';
    } else if (!/\s/.test(ch)) {
      lastChar = ch;
      lastWord = '';
    }
    i += 1;
  }
  return out.join('');
}

// A '/' starts a regex literal in expression position, not after an operand.
function regexCanFollow(lastChar, lastWord) {
  if (lastWord && REGEX_PRECEDING_KEYWORDS.has(lastWord)) return true;
  if (lastChar === '' || lastChar === 'x') return lastChar === '';
  return '([{,;:=!&|?+-*%^~<>'.includes(lastChar);
}

// Decode a quoted JavaScript string literal without re-escaping it.
function decodeStringLiteral(raw) {
  if (raw.length < 2) return null;
  const quote = raw[0];
  if ((quote !== '"' && quote !== "'") || raw[raw.length - 1] !== quote) return null;
  let out = '';
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === 'n') out += '\n';
    else if (next === 't') out += '\t';
    else if (next === 'r') out += '\r';
    else if (next === '\\' || next === '"' || next === "'") out += next;
    else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
      i += 4;
    } else {
      return null;
    }
    i += 1;
  }
  return out;
}

const registeredKeys = [...MESSAGE_KEYS];
const keySet = new Set(registeredKeys);
if (keySet.size !== registeredKeys.length) {
  errors.push('messages.ts: duplicate key in MESSAGE_KEYS');
}

const en = MESSAGES.en ?? {};
for (const key of registeredKeys) {
  if (en[key] !== key) errors.push(`messages.ts: MESSAGES.en[${JSON.stringify(key)}] must equal its key`);
}
for (const key of Object.keys(en)) {
  if (!keySet.has(key)) errors.push(`messages.ts: MESSAGES.en has unregistered key ${JSON.stringify(key)}`);
}

function placeholders(value) {
  return [...new Set([...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))].sort().join(',');
}
for (const [locale, catalog] of Object.entries(MESSAGES)) {
  if (locale === 'en' || !catalog) continue;
  for (const [key, value] of Object.entries(catalog)) {
    if (!keySet.has(key)) errors.push(`messages.ts: ${locale} has unregistered key ${JSON.stringify(key)}`);
    if (typeof value !== 'string' || !value.trim()) {
      errors.push(`messages.ts: ${locale} empty value for ${JSON.stringify(key)}`);
    } else if (placeholders(value) !== placeholders(en[key] ?? key)) {
      errors.push(`messages.ts: ${locale} placeholder mismatch for ${JSON.stringify(key)}`);
    }
  }
}

function filesUnder(dir, suffixes) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(child, suffixes) : suffixes.some((s) => entry.name.endsWith(s)) ? [child] : [];
  });
}

// Static \`t('...')\` coverage across renderer source.
const rendererRoot = path.join(root, 'src', 'renderer');
let literalCount = 0;
for (const file of filesUnder(rendererRoot, ['.ts', '.tsx'])) {
  if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
  const text = stripComments(fs.readFileSync(file, 'utf8'));
  const rel = path.relative(root, file);
  for (const match of text.matchAll(/\bt\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)) {
    const key = decodeStringLiteral(match[1]);
    if (key === null) continue;
    literalCount += 1;
    if (!keySet.has(key)) errors.push(`${rel}:${lineAt(text, match.index)}: unregistered t() key ${JSON.stringify(key)}`);
  }
}

// Agent tool contracts must not use UI localization.
const toolsPath = path.join(root, 'src', 'main', 'ai', 'tools.ts');
const toolsSource = stripComments(fs.readFileSync(toolsPath, 'utf8'));
if (/lib\/localization|shared\/localization|\bL10n\.|\buseTranslation\b/.test(toolsSource)) {
  errors.push('src/main/ai/tools.ts: Agent tool contract uses UI localization');
}

if (errors.length > 0) {
  for (const error of errors) console.error(`error: ${error}`);
  process.exit(1);
}
console.log(`Localization checks passed: ${registeredKeys.length} keys, ${Object.keys(MESSAGES).length} catalogs, ${literalCount} renderer t() literals.`);
