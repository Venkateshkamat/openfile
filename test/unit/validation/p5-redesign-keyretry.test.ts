// Redesign validation (p5): the key-retry race fix in Engine.focusFor. Root cause: the key store reads its record from the state
// file, so a retry before StateStore.load() finished threw "StateStore.load() must complete before use" (logged as "key retry
// failed"). The fix gates the retry on stateLoaded. These tests prove the key can never be left pending by the gate.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { STATE_FILE } from '../../../src/core/store';
import { cleanup } from '../p2c/helpers';
import { MemSecrets, makeRig, until, type Rig } from '../p2c/rig';

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.engine.stop().catch(() => undefined);
  await cleanup();
});
const bad = (r: Rig): string[] => r.logs.filter((l) => /key retry failed|must complete before use/.test(l));

describe('p5 redesign: the key retry gate', function () {
  this.timeout(30_000);

  it('focus and panel-open storms before the state loaded: nothing thrown or logged, and the key comes up', async () => {
    const r = await makeRig({ state: { name: 'Sam' }, start: false });
    rigs.push(r);
    const started = r.engine.start();
    for (let i = 0; i < 50; i++) {
      r.api.onFocus();
      r.api.setPanelVisible(true, true);
    }
    await started;
    await r.settle();
    assert.deepEqual(bad(r), []);
    assert.equal(r.api.getSnapshot().key.state, 'ready');
  });

  it('a key that times out (pending) after the state loaded is retried by the next focus, and comes up', async () => {
    const secrets = new MemSecrets();
    secrets.mode = 'hang';
    const r = await makeRig({ state: { name: 'Sam' }, start: false, secrets });
    rigs.push(r);
    const started = r.engine.start();
    r.api.onFocus(); // before the load
    let up = false;
    void started.then(() => (up = true));
    while (!up) {
      await new Promise((x) => setTimeout(x, 10));
      r.sched.advance(1000);
    }
    assert.equal(r.api.getSnapshot().key.state, 'pending', 'the key store hangs: pending, offline');
    assert.equal(r.api.getSnapshot().online, false);
    secrets.mode = 'ok';
    r.api.onFocus(); // after the load: this is the retry
    await until(() => r.api.getSnapshot().key.state === 'ready', 'key ready after the focus retry');
    await r.settle();
    assert.equal(r.api.getSnapshot().online, true);
    assert.deepEqual(bad(r), []);
  });

  it('a state file that fails to load: focus before/after does not throw; once the file is fixed a focus recovers state AND key', async () => {
    const r = await makeRig({ state: { name: 'Sam' }, start: false });
    rigs.push(r);
    const stateFile = path.join(r.dir, 'state', STATE_FILE);
    const good = fs.readFileSync(stateFile);
    fs.rmSync(stateFile);
    fs.mkdirSync(stateFile); // reading it fails (EISDIR)
    const started = r.engine.start();
    r.api.onFocus();
    await started;
    r.api.onFocus();
    await r.settle();
    assert.equal(r.api.getSnapshot().online, false);
    assert.ok(r.api.getSnapshot().problem, 'the problem is shown');
    assert.deepEqual(bad(r), []);
    fs.rmdirSync(stateFile);
    fs.writeFileSync(stateFile, good);
    r.api.onFocus();
    await until(() => r.api.getSnapshot().key.state === 'ready' && r.api.getSnapshot().online, 'recovered after the focus');
    assert.deepEqual(bad(r), []);
  });

  it('a focus that lands while the key is loading joins the load (no second concurrent attempt)', async () => {
    const secrets = new MemSecrets();
    let gets = 0;
    const orig = secrets.get.bind(secrets);
    secrets.get = async (k: string) => {
      gets++;
      await new Promise((x) => setTimeout(x, 50));
      return orig(k);
    };
    const r = await makeRig({ state: { name: 'Sam' }, start: false, secrets });
    rigs.push(r);
    const started = r.engine.start();
    for (let i = 0; i < 20; i++) {
      r.api.onFocus();
      await new Promise((x) => setTimeout(x, 5));
    }
    await started;
    assert.ok(gets <= 2, `the secret store was read ${gets} times`);
    assert.equal(r.api.getSnapshot().key.state, 'ready');
  });
});
