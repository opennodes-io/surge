#!/usr/bin/env node
// `pnpm test`: the hermetic verification scripts — no network, no API keys, mock servers only.
// This is what CI runs. Each script prints its checks and exits non-zero on the first failure.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'servers/bookmarks-history-mcp');
// tsx and tsup are dev dependencies of the standalone server; resolve them from there.
const requireFromServer = createRequire(path.join(SERVER, 'package.json'));
const tsx = requireFromServer.resolve('tsx/cli');
const tsup = path.join(path.dirname(requireFromServer.resolve('tsup/package.json')), 'dist/cli-default.js');

const tests = [
  ['packages/core', 'test/verify-core.ts', 'storage, bookmarks MCP server, MCP-UI detection, provider-safe tool names'],
  ['packages/core', 'test/verify-agents.ts', 'per-site agents: declarative runtime, sanitizer, code sandbox'],
  ['packages/core', 'test/verify-onp-invocation.ts', 'OpenNodes: pins, 409 handling, receipts, spend policy, Auto'],
  ['packages/core', 'test/verify-onp-prompt-tools.ts', 'OpenNodes: nodes without native tools get them in the prompt; Auto prefers native'],
  ['packages/core', 'test/verify-keys-spend-private.ts', 'per-host keys, spend ledger, private mode'],
  ['packages/core', 'test/verify-live-ui.ts', 'Live UI: spec validation, tool result, form prompts'],
  ['packages/core', 'test/verify-approvals.ts', 'approvals: actions ask once per site per chat, scripts every time'],
  ['packages/core', 'test/verify-local-access.ts', 'private router token and origin checks; hub actions ask first and are logged'],
  ['packages/core', 'test/verify-page-tools.ts', 'embedded browser: markdown reader, snapshot refs, acting by ref, no argument runs as page code'],
  ['packages/core', 'test/verify-discovery.ts', 'MCP discovery: index tiers and safety, official registry fallback, scoped stdio env'],
  ['servers/bookmarks-history-mcp', 'test/smoke.ts', 'standalone bookmarks/history MCP server'],
  ['servers/bookmarks-history-mcp', 'test/http-access.ts', 'standalone server over HTTP: token, Host and web-page checks, body and session caps'],
];

// The server tests drive the built dist/stdio.js and dist/http.js, so build them first (tsup, well under a second).
const build = spawnSync(process.execPath, [tsup], { cwd: SERVER, stdio: ['ignore', 'ignore', 'inherit'] });
if (build.status !== 0) {
  console.error('building servers/bookmarks-history-mcp failed');
  process.exit(1);
}

let failed = 0;
for (const [dir, file, what] of tests) {
  console.log(`\n── ${path.posix.join(dir, file)} — ${what}`);
  const r = spawnSync(process.execPath, [tsx, file], { cwd: path.join(ROOT, dir), stdio: 'inherit' });
  if (r.status !== 0) failed++;
}
console.log(failed ? `\n${failed} of ${tests.length} test scripts failed` : `\nall ${tests.length} test scripts passed`);
process.exit(failed ? 1 : 0);
