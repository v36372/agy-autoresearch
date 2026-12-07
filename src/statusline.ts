import { readFileSync } from 'node:fs';
import { parseJsonObject } from './core/json.ts';
import { formatStatusLine } from './core/statusline-format.ts';

function main(): void {
  let raw: string;
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return;
  }

  const payload = parseJsonObject(raw);
  if (payload === null) {
    return;
  }

  const rendered = formatStatusLine(payload);
  if (rendered.length > 0) {
    process.stdout.write(`${rendered}\n`);
  }
}

try {
  main();
} catch {
  // Never emit noise into the user's terminal status bar
}
