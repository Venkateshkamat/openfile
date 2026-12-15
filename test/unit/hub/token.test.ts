import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';
import { loadOrCreateToken, TOKEN_BYTES, TOKEN_FILE, TokenError } from '../../../src/hub/token';
import { IS_WIN, makeSandbox, sleepMs } from './util';

describe('ipc.token (spec 3.3)', () => {
  it('creates a 32-byte token, mkdir -p first, mode 0600, and returns the same one next time', async () => {
    const sb = makeSandbox();
    try {
      const dir = path.join(sb.storage, 'deep', 'er');
      const t1 = await loadOrCreateToken(dir);
      assert.equal(t1.length, TOKEN_BYTES);
      const file = path.join(dir, TOKEN_FILE);
      assert.deepEqual(fs.readFileSync(file), t1);
      if (!IS_WIN) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const t2 = await loadOrCreateToken(dir);
      assert.deepEqual(t2, t1);
    } finally {
      sb.cleanup();
    }
  });

  it('tokens are random: two directories get different tokens', async () => {
    const sb = makeSandbox();
    try {
      const a = await loadOrCreateToken(path.join(sb.root, 'a'));
      const b = await loadOrCreateToken(path.join(sb.root, 'b'));
      assert.notDeepEqual(a, b);
    } finally {
      sb.cleanup();
    }
  });

  it('many concurrent creators end with exactly one token', async () => {
    for (let round = 0; round < 5; round++) {
      const sb = makeSandbox();
      try {
        const results = await Promise.all(Array.from({ length: 12 }, () => loadOrCreateToken(sb.storage)));
        const onDisk = fs.readFileSync(path.join(sb.storage, TOKEN_FILE));
        assert.equal(onDisk.length, TOKEN_BYTES);
        for (const r of results) assert.deepEqual(r, onDisk);
      } finally {
        sb.cleanup();
      }
    }
  });

  it('a creator that has opened but not yet written is waited for, not misread', async () => {
    const sb = makeSandbox();
    try {
      const file = path.join(sb.storage, TOKEN_FILE);
      fs.writeFileSync(file, '', { mode: 0o600 }); // the other process just did open('wx')
      const real = Buffer.alloc(TOKEN_BYTES, 7);
      setTimeout(() => fs.writeFileSync(file, real), 40);
      const t = await loadOrCreateToken(sb.storage, { partialDelayMs: 10, partialRetries: 100 });
      assert.deepEqual(t, real);
    } finally {
      sb.cleanup();
    }
  });

  it('a fresh short file that never completes is reported, not overwritten', async () => {
    const sb = makeSandbox();
    try {
      const file = path.join(sb.storage, TOKEN_FILE);
      fs.writeFileSync(file, Buffer.alloc(5, 1), { mode: 0o600 });
      await assert.rejects(
        loadOrCreateToken(sb.storage, { partialRetries: 2, partialDelayMs: 1, staleMs: 60_000 }),
        (e: unknown) => e instanceof TokenError && e.code === 'invalid',
      );
      assert.equal(fs.readFileSync(file).length, 5);
    } finally {
      sb.cleanup();
    }
  });

  it('an old short file (crash artifact) is replaced', async () => {
    const sb = makeSandbox();
    try {
      const file = path.join(sb.storage, TOKEN_FILE);
      fs.writeFileSync(file, Buffer.alloc(5, 1), { mode: 0o600 });
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(file, old, old);
      const t = await loadOrCreateToken(sb.storage, { partialRetries: 1, partialDelayMs: 1, staleMs: 10_000 });
      assert.equal(t.length, TOKEN_BYTES);
      assert.deepEqual(fs.readFileSync(file), t);
    } finally {
      sb.cleanup();
    }
  });

  it('a token file that is too long is rejected, never truncated', async () => {
    const sb = makeSandbox();
    try {
      const file = path.join(sb.storage, TOKEN_FILE);
      fs.writeFileSync(file, Buffer.alloc(TOKEN_BYTES + 1, 1), { mode: 0o600 });
      await assert.rejects(loadOrCreateToken(sb.storage), (e: unknown) => e instanceof TokenError && e.code === 'invalid');
      assert.equal(fs.readFileSync(file).length, TOKEN_BYTES + 1);
    } finally {
      sb.cleanup();
    }
  });

  it('a symlinked token file is rejected', async function () {
    if (IS_WIN) return this.skip();
    const sb = makeSandbox();
    try {
      const real = path.join(sb.root, 'real.token');
      fs.writeFileSync(real, Buffer.alloc(TOKEN_BYTES, 3), { mode: 0o600 });
      fs.symlinkSync(real, path.join(sb.storage, TOKEN_FILE));
      await assert.rejects(loadOrCreateToken(sb.storage), (e: unknown) => e instanceof TokenError && e.code === 'invalid');
    } finally {
      sb.cleanup();
    }
  });

  it('a token readable by group/others is rejected (it may already be known)', async function () {
    if (IS_WIN) return this.skip();
    const sb = makeSandbox();
    try {
      const file = path.join(sb.storage, TOKEN_FILE);
      fs.writeFileSync(file, Buffer.alloc(TOKEN_BYTES, 3));
      fs.chmodSync(file, 0o644);
      await assert.rejects(loadOrCreateToken(sb.storage), (e: unknown) => e instanceof TokenError && e.code === 'insecure');
    } finally {
      sb.cleanup();
    }
  });

  it('a token owned by another user is rejected (injected uid)', async function () {
    if (IS_WIN) return this.skip();
    const sb = makeSandbox();
    try {
      await loadOrCreateToken(sb.storage);
      await assert.rejects(
        loadOrCreateToken(sb.storage, { getuid: () => process.getuid!() + 1 }),
        (e: unknown) => e instanceof TokenError && e.code === 'insecure',
      );
    } finally {
      sb.cleanup();
    }
  });

  it('survives a token file removed between create and read (recreates)', async () => {
    const sb = makeSandbox();
    try {
      const t = await loadOrCreateToken(sb.storage);
      fs.unlinkSync(path.join(sb.storage, TOKEN_FILE));
      const t2 = await loadOrCreateToken(sb.storage);
      assert.equal(t2.length, TOKEN_BYTES);
      assert.notDeepEqual(t2, t);
      await sleepMs(1);
    } finally {
      sb.cleanup();
    }
  });
});
