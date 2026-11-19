// Developer helper: apply exact text replacements from a JSON file. Fails (exit 1) if any "from" text is not found.
//   node scripts/apply-edits.mjs <edits.json>      edits.json: [{ "file": "...", "from": "...", "to": "..." }]
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
// edits file: .json, or .mjs whose default export is the array (handy for multi-line text)
const arg = process.argv[2];
const edits = arg.endsWith('.mjs') ? (await import(pathToFileURL(resolve(arg)).href)).default : JSON.parse(readFileSync(arg, 'utf8'));
let failed = 0;
for (const e of edits) {
  const text = readFileSync(e.file, 'utf8');
  if (!text.includes(e.from)) { console.error(`NOT FOUND in ${e.file}: ${e.from.slice(0, 90)}`); failed++; continue; }
  writeFileSync(e.file, text.replace(e.from, () => e.to));
  console.log(`ok ${e.file}`);
}
process.exit(failed ? 1 : 0);