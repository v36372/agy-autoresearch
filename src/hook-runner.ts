import { readFileSync } from 'node:fs';
import { dispatchHookEvent } from './core/hook-handlers.ts';
import { parseJsonObject } from './core/json.ts';

function main(): void {
  let raw: string;
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const payload = parseJsonObject(raw);
  if (payload === null) {
    process.stdout.write('{}\n');
    return;
  }

  const output = dispatchHookEvent(payload);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

try {
  main();
} catch (error: unknown) {
  process.stderr.write(
    `[autoresearch-hook] Error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.stdout.write('{}\n');
}
