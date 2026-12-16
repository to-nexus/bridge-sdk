// cast/lib.sh takes the ONE chain DEX only from the selected env file: a shell that sourced the testnet env earlier must not leak it into a mainnet run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const castDir = fileURLToPath(new URL('../../../cast/', import.meta.url)); // a real file-system path (no URL-encoding), passed to bash as $1
const have = (bin: string) => spawnSync('bash', ['-c', `command -v ${bin}`]).status === 0;

/** run `script` in bash with a stub `cast` first on PATH (lib.sh only checks that it exists); the cast dir is the positional argument $1, never interpolated */
function run(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cast-stub-'));
  try {
    writeFileSync(join(dir, 'cast'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'cast'), 0o755);
    const r = spawnSync('bash', ['-c', script, '_', castDir], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('cast/lib.sh: sourcing the testnet env, then loading lib.sh for mainnet, selects V3 on the mainnet chain (no leaked ONE_DEX / CL variables)', (t) => {
  if (!have('bash') || !have('python3')) return t.skip('bash or python3 not available');
  const out = run('source "$1env.testnet.sh"; NETWORK=mainnet QUOTE_ONLY=1 source "$1lib.sh"; echo "$DEX $ONE_CHAIN_ID ${ONE_CL_SWAP_ROUTER:-unset}"');
  assert.equal(out, 'v3 612055 unset');
});

test('cast/lib.sh: a fresh shell on testnet selects Slipstream CL', (t) => {
  if (!have('bash') || !have('python3')) return t.skip('bash or python3 not available');
  assert.equal(run('NETWORK=testnet QUOTE_ONLY=1 source "$1lib.sh"; echo "$DEX $ONE_CHAIN_ID"'), 'cl 612044');
});
