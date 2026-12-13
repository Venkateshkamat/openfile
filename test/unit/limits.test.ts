import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { DEFAULT_LIMITS, withLimits } from '../../src/core/limits';

describe('limits', () => {
  it('matches the spec numbers', () => {
    const l = DEFAULT_LIMITS;
    assert.equal(l.frame.handshakeBody, 96);
    assert.equal(l.frame.authBody, 2048);
    assert.equal(l.frame.controlBody, 4 * 1024 * 1024);
    assert.equal(l.frame.dataBody, 64 * 1024 + 17);
    assert.equal(l.offer.maxEntries, 10_000);
    assert.equal(l.offer.maxTotalBytes, 2_000_000_000);
    assert.equal(l.offer.maxTotalPathBytes, 1024 * 1024);
    assert.equal(l.offer.maxPathBytes, 1024);
    assert.equal(l.offer.maxSegments, 64);
    assert.equal(l.offer.maxSegmentBytes, 240);
    assert.equal(l.offer.windowsMaxPath, 250);
    assert.equal(l.handshake.firstFrameMs, 3000);
    assert.equal(l.handshake.totalMs, 10_000);
    assert.equal(l.handshake.preAuthSlotsGlobal, 32);
    assert.equal(l.handshake.preAuthSlotsPerIp, 4);
    assert.equal(l.handshake.ratePerIpPerWindow, 6);
    assert.equal(l.handshake.rateGlobalPerWindow, 20);
    assert.equal(l.liveness.keepaliveMs, 10_000);
    assert.equal(l.liveness.abortAfterSilenceMs, 30_000);
    assert.equal(l.session.requestExpiryMs, 300_000);
    assert.equal(l.session.replyWaitMs, 315_000);
    assert.equal(l.session.cooldownMs, 30_000);
    assert.equal(l.discovery.group, '239.255.70.70');
    assert.equal(l.discovery.port, 41917);
    assert.equal(l.discovery.maxDatagramBytes, 1200);
    assert.equal(l.discovery.maxPeers, 256);
    assert.equal(l.discovery.lruEntries, 512);
    assert.equal(l.ipc.maxHeaderBytes, 8 * 1024 * 1024);
    assert.equal(l.ipc.maxPayloadBytes, 1024 * 1024);
    assert.equal(l.text.nameMaxChars, 32);
  });

  it('defaults are frozen', () => {
    assert.ok(Object.isFrozen(DEFAULT_LIMITS));
    assert.ok(Object.isFrozen(DEFAULT_LIMITS.offer));
    assert.throws(() => {
      (DEFAULT_LIMITS.offer as { maxEntries: number }).maxEntries = 1;
    }, TypeError);
  });

  it('withLimits overrides nested values without touching the defaults or other keys', () => {
    const l = withLimits({ offer: { maxEntries: 3 }, discovery: { port: 0 } });
    assert.equal(l.offer.maxEntries, 3);
    assert.equal(l.offer.maxSegments, 64);
    assert.equal(l.discovery.port, 0);
    assert.equal(DEFAULT_LIMITS.offer.maxEntries, 10_000);
    assert.equal(DEFAULT_LIMITS.discovery.port, 41917);
    assert.ok(Object.isFrozen(l));
  });
});
