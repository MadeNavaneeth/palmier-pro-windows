#!/usr/bin/env node
// Localization coverage check (upstream scripts/localization/check.mjs).
//
// Extends the migrated-key catalog test with static source coverage:
// - every `t('...')` literal in renderer source is a registered MessageKey;
// - MESSAGE_KEYS is unique and matches MESSAGES.en exactly (values equal keys);
// - every non-English catalog entry is a registered key with the same
//   placeholder signature as its English source;
// - the Agent tool contract (src/main/ai/tools.ts) stays free of UI
//   localization (upstream's Agent boundary check).

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const messagesPath = path.join(root, 'src', 'shared', 'localization', 'messages.ts');
const source = fs.readFileSync(messagesPath, 'utf8');
const errors = [];

function lineAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

// Strip comments so a commented-out t('...') cannot become a false finding.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');
}

function parseStringLiteral(raw) {
  try {
    if (raw.startsWith("'")) {
      const inner = raw.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"');
      return JSON.parse('"' + inner + '"');
    }
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const keysStart = source.indexOf('export const MESSAGE_KEYS = [');
const keysEnd = source.indexOf('] as const;', keysStart);
if (keysStart < 0 || keysEnd < 0) {
  console.error('messages.ts: MESSAGE_KEYS block not found');
  process.exit(1);
}
const registeredKeys = [...source.slice(keysStart, keysEnd).matchAll(/^  "((?:[^"\\]|\\.)*)",$/gm)]
  .map((m) => parseStringLiteral('"' + m[1] + '"'));
const keySet = new Set(registeredKeys);
if (keySet.size !== registeredKeys.length) {
  errors.push('messages.ts: duplicate key in MESSAGE_KEYS');
}


// Parse MESSAGES: one locale block per supported locale.
const messagesStart = source.indexOf('export const MESSAGES:');
if (messagesStart < 0) {
  console.error('messages.ts: MESSAGES block not found');
  process.exit(1);
}
const catalogs = new Map();
let currentLocale = null;
for (let i = messagesStart; i < source.length; i += 1) {
  if (currentLocale === null) {
    const header = /^  "([A-Za-z-]+)": \{$/gm;
    header.lastIndex = i;
    const match = header.exec(source);
    if (match && match.index === i) { currentLocale = match[1]; catalogs.set(currentLocale, new Map()); i += match[0].length - 1; }
    continue;
  }
  if (source.startsWith('  },', i)) { currentLocale = null; i += 3; continue; }
  const entry = /^    ("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*"),$/gm;
  entry.lastIndex = i;
  const match = entry.exec(source);
  if (match && match.index === i) {
    catalogs.get(currentLocale).set(parseStringLiteral(match[1]), parseStringLiteral(match[2]));
    i += match[0].length - 1;
  }
}

if (!catalogs.has('en')) errors.push('messages.ts: missing en catalog');
const en = catalogs.get('en') ?? new Map();
for (const key of registeredKeys) {
  if (en.get(key) !== key) errors.push(`messages.ts: MESSAGES.en[${JSON.stringify(key)}] must equal its key`);
}
for (const key of en.keys()) {
  if (!keySet.has(key)) errors.push(`messages.ts: MESSAGES.en has unregistered key ${JSON.stringify(key)}`);
}

function placeholders(value) {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',');
}
for (const [locale, catalog] of catalogs) {
  if (locale === 'en') continue;
  for (const [key, value] of catalog) {
    if (!keySet.has(key)) errors.push(`messages.ts: ${locale} has unregistered key ${JSON.stringify(key)}`);
    if (!value || !value.trim()) errors.push(`messages.ts: ${locale} empty value for ${JSON.stringify(key)}`);
    else if (placeholders(value) !== placeholders(en.get(key) ?? key)) {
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

// Static `t('...')` coverage across renderer source.
const rendererRoot = path.join(root, 'src', 'renderer');
let literalCount = 0;
for (const file of filesUnder(rendererRoot, ['.ts', '.tsx'])) {
  if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
  const text = stripComments(fs.readFileSync(file, 'utf8'));
  const rel = path.relative(root, file);
  for (const match of text.matchAll(/\bt\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)) {
    const key = parseStringLiteral(match[1]);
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
console.log(`Localization checks passed: ${registeredKeys.length} keys, ${catalogs.size} catalogs, ${literalCount} renderer t() literals.`);
