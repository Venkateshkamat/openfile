import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { GRADIENTS, ME_GRADIENT, hashString, initials, peerGradient } from '../../../src/host/avatar';
import { formatBytes, formatBytesOf, formatEta, formatRelative, itemsLabel, percent, safeCode } from '../../../src/host/format';

describe('p4 formatting: sizes are SI (KB = 1000 B, like Finder)', () => {
  it('formats bytes, KB, MB, GB', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(999), '999 B');
    assert.equal(formatBytes(1000), '1 KB');
    assert.equal(formatBytes(12_345), '12 KB');
    assert.equal(formatBytes(210_000), '210 KB');
    assert.equal(formatBytes(1_000_000), '1.0 MB');
    assert.equal(formatBytes(312_600_000), '312.6 MB');
    assert.equal(formatBytes(86_000_000), '86.0 MB');
    assert.equal(formatBytes(2_000_000_000), '2.00 GB');
    assert.equal(formatBytes(1_500_000_000), '1.50 GB');
  });

  it('never prints a number like "1000 KB" or "1000.0 MB": it rolls over to the next unit', () => {
    assert.equal(formatBytes(999_999), '1.0 MB');
    assert.equal(formatBytes(999_949_999), '999.9 MB');
    assert.equal(formatBytes(999_950_000), '1.00 GB');
    assert.equal(formatBytes(999_999_999), '1.00 GB');
  });

  it('is total: junk in, a size out', () => {
    for (const n of [-1, Number.NaN, Infinity, -Infinity]) assert.equal(formatBytes(n), '0 B');
    fc.assert(fc.property(fc.double({ noNaN: true }), (n) => /^\d+(\.\d+)? (B|KB|MB|GB|TB)$/.test(formatBytes(n))));
  });

  it('does not use binary units anywhere', () => {
    for (const n of [1023, 1024, 1_048_576, 1_073_741_824]) assert.ok(!/i/.test(formatBytes(n)), formatBytes(n));
    assert.equal(formatBytes(1024), '1 KB');
  });

  it('formatBytesOf shows both numbers in the unit of the total', () => {
    assert.equal(formatBytesOf(56_000_000, 90_200_000), '56.0 of 90.2 MB');
    assert.equal(formatBytesOf(500, 90_200_000), '0.0 of 90.2 MB');
    assert.equal(formatBytesOf(1_200_000_000, 2_000_000_000), '1.20 of 2.00 GB');
    assert.equal(formatBytesOf(5, 900), '5 of 900 B');
    assert.equal(formatBytesOf(5000, 4000), '4 of 4 KB', 'bytes never exceed the total');
  });

  it('percent is an integer in 0..100', () => {
    assert.equal(percent(0, 0), 0);
    assert.equal(percent(5, 10), 50);
    assert.equal(percent(99.9, 100), 99);
    assert.equal(percent(200, 100), 100);
    assert.equal(percent(-5, 100), 0);
    fc.assert(fc.property(fc.double({ noNaN: true }), fc.double({ noNaN: true }), (a, b) => { const p = percent(a, b); return Number.isInteger(p) && p >= 0 && p <= 100; }));
  });

  it('ETA needs a second of data, then counts down in s / min / h', () => {
    assert.equal(formatEta(0, 100, 0, 5000), '');
    assert.equal(formatEta(10, 100, 0, 500), '');
    assert.equal(formatEta(100, 100, 0, 5000), '');
    assert.equal(formatEta(50, 100, 0, 5000), '5 s left');
    assert.equal(formatEta(10, 100, 0, 10_000), '90 s left'.replace('90 s', '2 min'));
    assert.equal(formatEta(1, 3601, 0, 1000), '1 h left');
    assert.equal(formatEta(1, 4801, 0, 1000), '1 h 20 min left');
  });

  it('relative time', () => {
    const now = new Date(2026, 11, 13, 15, 0, 0).getTime();
    assert.equal(formatRelative(now - 10_000, now), 'Just now');
    assert.equal(formatRelative(now - 2 * 60_000, now), '2 min ago');
    assert.equal(formatRelative(now - 3 * 3_600_000, now), '3 h ago');
    assert.equal(formatRelative(new Date(2026, 11, 12, 9, 0).getTime(), now), 'Yesterday');
    assert.equal(formatRelative(new Date(2026, 11, 3, 9, 0).getTime(), now), 'Dec 3');
    assert.equal(formatRelative(now + 60_000, now), 'Just now', 'clock skew never shows the future');
  });

  it('labels and codes', () => {
    assert.equal(itemsLabel(1), '1 item');
    assert.equal(itemsLabel(0), '0 items');
    assert.equal(itemsLabel(12), '12 items');
    assert.equal(safeCode('482 913'), '482 913');
    assert.equal(safeCode('<b>'), '');
    assert.equal(safeCode(undefined), '');
  });
});

describe('p4 avatars: initials and colours', () => {
  it('initials', () => {
    assert.equal(initials('Sam'), 'S');
    assert.equal(initials('sam lee'), 'SL');
    assert.equal(initials('  Priya   Rao Kumar '), 'PR');
    assert.equal(initials(''), '?');
    assert.equal(initials('   '), '?');
    assert.equal(initials('élan'), 'É');
    assert.equal(initials('😀 smile'), '😀S');
    assert.equal(initials('日本 語'), '日語');
  });

  it('initials are at most two letters and never throw', () => {
    fc.assert(fc.property(fc.string(), (s) => Array.from(initials(s)).length <= 2 && initials(s).length > 0));
  });

  it('gradients are stable, in range, and peers never take the "me" gradient', () => {
    assert.equal(hashString('abc'), hashString('abc'));
    assert.notEqual(hashString('abc'), hashString('abd'));
    assert.equal(ME_GRADIENT, GRADIENTS - 1);
    fc.assert(fc.property(fc.string(), (s) => { const g = peerGradient(s); return Number.isInteger(g) && g >= 0 && g < ME_GRADIENT; }));
    const seen = new Set(Array.from({ length: 200 }, (_, i) => peerGradient(`device-${i}`)));
    assert.equal(seen.size, GRADIENTS - 1, 'every peer gradient is used');
  });
});
