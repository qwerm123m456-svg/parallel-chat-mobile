// Run the existing regression suite in isolated Node processes. No live API requests.
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = new URL('../', import.meta.url);
const testsDir = new URL('./', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const required = new Map([
  ['task-status-audit-081.mjs',48],
  ['task-lifecycle-082.mjs',32],
  ['transport-save-audit-083.mjs',32],
  ['host-readback-084.mjs',15],
  ['readback-state-085.mjs',14],
  ['protocol-evidence-086.mjs',57],
  ['stopped-replay-review-087.mjs',34],
  ['timestamp-readback-088.mjs',21],
  ['readback-integration-088.mjs',9],
  ['stream-owner-089.mjs',58],
  ['host-reader-810.mjs',24],
  ['interrupted-stream-811.mjs',30],
  ['late-replay-812.mjs',53],
  ['chat-lore-813.mjs',50],
  ['lore-manager-814.mjs',47],
  ['reloaded-readback-814.mjs',67],
  ['stream-verdict-815.mjs',303],
]);
const version = JSON.parse(read('manifest.json')).version;
for (const path of ['index.js','runtime-low-memory.js','chat-lore.js','card-folding.js']) {
  const actual = read(path).match(/const VERSION = '([^']+)'/)?.[1];
  if (['index.js','runtime-low-memory.js'].includes(path) && actual !== version) throw new Error('Version mismatch: '+path);
  // Parse actual ESM syntax without executing browser-specific code.
  const syntax = spawnSync(process.execPath, ['--input-type=module','--check'], {
    input:read(path), encoding:'utf8', timeout:15000, maxBuffer:1024*1024,
  });
  if (syntax.error || syntax.status !== 0) throw new Error('Syntax check failed: '+path+' '+(syntax.stderr||syntax.error?.message||''));
}
const files = readdirSync(testsDir).filter(name => /-\d{3}\.mjs$/.test(name)).sort();
for (const name of required.keys()) if (!files.includes(name)) throw new Error('Missing required suite: '+name);
let total = 0, failures = 0;
for (const name of files) {
  const child = spawnSync(process.execPath,[fileURLToPath(new URL(name,testsDir))],{encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
  const output = child.stdout || '';
  const markers = [...output.matchAll(/^PASS (\d+) checks\s*$/gm)];
  const count = markers.length === 1 ? Number(markers[0][1]) : 0;
  const ok = !child.error && child.status === 0 && Number.isSafeInteger(count) && count >= (required.get(name)||1);
  if (ok) { total += count; console.log('PASS '+name+': '+count); }
  else { failures++; console.error('FAIL '+name+' (exit '+child.status+')\n'+(child.error?.message||'')+'\n'+output+'\n'+(child.stderr||'')); }
}
console.log('Version '+version+' | '+(files.length-failures)+'/'+files.length+' suites | '+total+' checks passed');
console.log('Scope: source functions and simulated host only; no Android IPC or live-model verification.');
if (failures) process.exitCode = 1;
