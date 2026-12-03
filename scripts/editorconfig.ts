#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { TextDecoder } from 'node:util';

const fix = process.argv.includes('--fix');
const files = execFileSync('git', ['ls-files', '-z'], {
  encoding: 'utf8',
}).split('\0').filter(Boolean);

const decoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
});

let errors = 0;
let fixed = 0;

for (const file of files) {
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile()) continue;

  const bytes = await readFile(file);

  // Skip binary files.
  if (bytes.some(byte =>
    byte === 0 || (byte < 0x20 && ![0x09, 0x0a, 0x0d].includes(byte))
  )) continue;

  let original;
  try {
    original = decoder.decode(bytes);
  } catch {
    console.error(`${file}: invalid UTF-8`);
    errors++;
    continue;
  }

  const lf = original.replace(/\r\n?/g, '\n');
  const trimmed = lf.replace(/[ \t]+(?=\n|$)/g, '');
  const normalized =
    trimmed.length > 0 && !trimmed.endsWith('\n')
      ? `${trimmed}\n`
      : trimmed;

  if (normalized === original) continue;

  const issues = [
    original !== lf && 'line endings',
    lf !== trimmed && 'trailing whitespace',
    trimmed.length > 0 && !trimmed.endsWith('\n') && 'missing final newline',
  ].filter(Boolean);

  if (fix) {
    await writeFile(file, normalized);
    fixed++;
  } else {
    console.error(`${file}: ${issues.join(', ')}`);
    errors++;
  }
}

if (fix) {
  console.log(`Fixed ${fixed} file(s)`);
} else if (errors) {
  console.error(`${errors} file(s) need cleanup`);
  process.exitCode = 1;
}
