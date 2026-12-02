// Runs browser suites, saves each full log to verify-output/logs/<suite>-<mode>.log and prints ONLY the FAIL and RESULT lines.
//   node scripts/verify-all.mjs                      every suite in every mode
//   node scripts/verify-all.mjs e2e optimize          only these suites (browser, e2e, optimize, real), every mode
//   node scripts/verify-all.mjs e2e --mode=preview    one mode
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
const args = process.argv.slice(2);
const modeArg = args.find((a) => a.startsWith('--mode='))?.slice(7);
const pick = args.filter((a) => !a.startsWith('--'));
const suites = { browser: 'verify-browser', e2e: 'verify-e2e', optimize: 'verify-optimize', real: 'verify-real-model' };
const modes = { browser: ['preview', 'preview nocsp', 'dev'], e2e: ['preview', 'preview nocsp', 'dev'], optimize: ['preview', 'preview nocsp', 'dev'], real: ['preview', 'dev'] };
process.env.GLB_REAL_MODEL ??= 'C:\\Users\\rendervis\\Downloads\\loria-gas-catalog-import (5)\\loria-gas-assets\\import\\models\\loria-gas.glb';
mkdirSync('verify-output/logs', { recursive: true });
const summary = [];
for (const key of pick.length ? pick : Object.keys(suites)) {
  for (const mode of modeArg ? [modeArg.replace('-', ' ')] : modes[key]) {
    const tag = `${suites[key]}-${mode.replace(' ', '-')}`;
    const log = createWriteStream(`verify-output/logs/${tag}.log`);
    const code = await new Promise((done) => {
      const p = spawn(process.execPath, [`scripts/${suites[key]}.mjs`, ...mode.split(' ')], { stdio: ['ignore', 'pipe', 'pipe'] });
      let rest = '';
      const line = (chunk) => { log.write(chunk); rest += chunk; const lines = rest.split('\n'); rest = lines.pop(); for (const l of lines) if (/^(FAIL|RESULT)/.test(l)) console.log(`[${tag}] ${l}`); };
      p.stdout.on('data', line); p.stderr.on('data', line);
      p.on('close', (c) => { if (/^(FAIL|RESULT)/.test(rest)) console.log(`[${tag}] ${rest}`); log.end(); done(c); });
    });
    summary.push(`${tag}: ${code === 0 ? 'PASS' : 'FAIL'}`);
  }
}
console.log('\n' + summary.join('\n'));