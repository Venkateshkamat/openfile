import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { blockedReason, explorerTargets, needsKindChoice, peerPicks, REMOTE_REFUSAL, validateIpInput } from '../../../src/host/command-logic';
import { peer, snap } from './fixtures';

describe('p4 command logic', () => {
  it('a ready OpenFile blocks nothing', () => {
    assert.equal(blockedReason(snap()), undefined);
  });

  it('explains, and offers a fix, when unnamed', () => {
    const b = blockedReason(snap({ onboardingNeeded: true, online: false, offlineReason: 'unnamed' }))!;
    assert.match(b.message, /Set your name first/);
    assert.deepEqual(b.fix, { label: 'Set Name', action: 'set-name' });
  });

  it('explains, and offers a fix, when Discoverable is off', () => {
    const b = blockedReason(snap({ discoverable: false, online: false, offlineReason: 'discoverable-off' }))!;
    assert.match(b.message, /OpenFile is off\. Turn on Discoverable/);
    assert.deepEqual(b.fix, { label: 'Turn On', action: 'turn-on' });
  });

  it('explains, and offers a fix, when the identity key is pending or failed', () => {
    const p = blockedReason(snap({ online: false, key: { state: 'pending', reason: 'timeout' }, offlineReason: 'key-pending' }))!;
    assert.match(p.message, /identity key/);
    assert.equal(p.fix?.action, 'retry');
    const f = blockedReason(snap({ online: false, key: { state: 'failed', message: 'The key could not be read.' }, offlineReason: 'key-failed' }))!;
    assert.equal(f.message, 'The key could not be read.');
    assert.equal(f.fix?.action, 'retry');
  });

  it('starting, lost link, state errors, listen failures, discovery unavailable', () => {
    assert.match(blockedReason(snap({ phase: 'starting' }))!.message, /still starting/);
    assert.equal(blockedReason(snap({ phase: 'starting' }))!.fix, undefined);
    assert.equal(blockedReason(snap({ link: { role: 'client', hubId: 'x', status: 'lost', coordinationProblem: false } }))!.fix?.action, 'retry');
    assert.equal(blockedReason(snap({ online: false, offlineReason: 'state-error', problem: 'Could not read state.' }))!.message, 'Could not read state.');
    assert.equal(blockedReason(snap({ online: false, offlineReason: 'listen-failed', problem: 'No port.' }))!.fix?.action, 'retry');
    assert.equal(blockedReason(snap({ discovery: { ...snap().discovery, state: 'unavailable', message: 'Discovery unavailable on this computer (port 41917 in use)' } }))!.message, 'Discovery unavailable on this computer (port 41917 in use)');
  });

  it('people picks: live first by name, stale last and marked, badges in the detail', () => {
    const s = snap({
      peers: [
        peer('d0e2', 'Taylor', { stale: true }),
        peer('b2c4', 'Sam', { label: 'Sam #b2c4', badge: 'New device', host: 'Windows PC', editor: 'Cursor' }),
        peer('a1f3', 'Priya', { host: 'MacBook Air', editor: 'VS Code', addedByIp: true }),
      ],
    });
    const picks = peerPicks(s);
    assert.deepEqual(picks.map((p) => p.label), ['Priya', 'Sam #b2c4', 'Taylor']);
    assert.equal(picks[0]!.description, 'MacBook Air · VS Code');
    assert.equal(picks[0]!.detail, 'added by IP');
    assert.equal(picks[1]!.detail, 'New device');
    assert.equal(picks[2]!.detail, 'not seen recently');
    assert.equal(picks[2]!.stale, true);
    assert.equal(peerPicks(snap()).length, 0);
  });

  it('only macOS can pick files and folders in one dialog', () => {
    assert.equal(needsKindChoice('darwin'), false);
    assert.equal(needsKindChoice('win32'), true);
    assert.equal(needsKindChoice('linux'), true);
  });

  it('Connect-by-IP validation', () => {
    assert.equal(validateIpInput('192.168.1.20'), undefined);
    assert.equal(validateIpInput(' 10.0.0.5:41917 '), undefined);
    assert.match(validateIpInput('')!, /Enter/);
    assert.match(validateIpInput('banana')!, /IPv4/);
    assert.match(validateIpInput('999.1.1.1')!, /IPv4/);
    assert.match(validateIpInput('224.0.0.1')!, /IPv4/);
    assert.match(validateIpInput('192.168.1.1:99999')!, /port/);
    assert.match(validateIpInput('192.168.1.1:0')!, /port/);
    assert.match(validateIpInput('1'.repeat(70))!, /too long/);
  });

  it('Explorer targets: the selection when it contains the clicked item, else the clicked one; file: only', () => {
    const f = (p: string) => ({ scheme: 'file', fsPath: p });
    assert.deepEqual(explorerTargets(f('/a'), [f('/a'), f('/b')]), { ok: true, paths: ['/a', '/b'] });
    assert.deepEqual(explorerTargets(f('/c'), [f('/a'), f('/b')]), { ok: true, paths: ['/c'] });
    assert.deepEqual(explorerTargets(f('/a'), undefined), { ok: true, paths: ['/a'] });
    assert.deepEqual(explorerTargets(undefined, [f('/a'), f('/a')]), { ok: true, paths: ['/a'] }, 'deduped');
    assert.deepEqual(explorerTargets({ scheme: 'vscode-remote', fsPath: '/r' }, undefined), { ok: false, message: REMOTE_REFUSAL });
    assert.deepEqual(explorerTargets(f('/a'), [f('/a'), { scheme: 'untitled', fsPath: 'x' }]), { ok: false, message: REMOTE_REFUSAL });
    assert.equal(explorerTargets(undefined, undefined).ok, false);
    assert.equal(explorerTargets('x', 5).ok, false);
  });
});
