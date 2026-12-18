import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffDeviceLists } from '../lib/gateway-device-diff.js';

const snapshot = (devices, ok = true, error = null) => ({ ok, devices, error });
const device = (id, extra = {}) => {
  const base = {
    id, name: `Device ${id}`, line: 0, address: id - 1, type: 'dimmable', available: true,
    groups: [], daliTypes: [6],
    status: { lampOn: false, controlGearFailure: false, lampFailure: false, isUnaddressed: false, powerCycleSeen: false },
  };
  return { ...base, ...extra, status: { ...base.status, ...extra.status } };
};

test('a scan report separates added, removed and changed records and ignores scan noise', () => {
  const before = snapshot([
    device(1, { name: 'Old name', groups: [1, 0] }),
    device(2, { name: 'Removed' }),
    device(3, { name: 'Same', groups: [1, 0] }),
  ]);
  const after = snapshot([
    device(1, { name: 'New name', groups: [2, 0], available: false, status: { controlGearFailure: true, lampOn: true } }),
    device(3, { name: 'Same', groups: [0, 1], status: { lampOn: true } }),
    device(4, { name: 'Added' }),
  ]);

  const r = diffDeviceLists(before, after);
  assert.equal(r.complete, true);
  assert.deepEqual(r.added.map((d) => d.id), [4]);
  assert.deepEqual(r.removed.map((d) => d.id), [2]);
  assert.deepEqual(r.changed.map((d) => d.id), [1]);
  assert.deepEqual(r.changed[0].changes, [
    { field: 'name', before: 'Old name', after: 'New name' },
    { field: 'available', before: true, after: false },
    { field: 'groups', before: [0, 1], after: [0, 2] },
    { field: 'status.controlGearFailure', before: false, after: true },
  ]);
  assert.equal(r.unchanged, 1, 'group order and lamp on/off are not commissioning changes');
});

test('an unreadable side is unknown, never an empty diff or a mass deletion', () => {
  for (const [before, after, side] of [
    [snapshot([], false, 'timeout'), snapshot([device(1)]), 'before scan'],
    [snapshot([device(1)]), snapshot([], false, 'timeout'), 'after scan'],
    [null, snapshot([]), 'before scan'],
  ]) {
    const r = diffDeviceLists(before, after);
    assert.equal(r.complete, false);
    assert.match(r.error, new RegExp(side));
    assert.equal(r.added, null);
    assert.equal(r.removed, null);
    assert.equal(r.changed, null);
    assert.equal(r.unchanged, null);
  }
});

test('malformed or duplicate device records make the report unknown', () => {
  for (const [before, after, message] of [
    [snapshot([{ name: 'missing id' }]), snapshot([]), /before scan: invalid or duplicate device id/],
    [snapshot([device(1), device(1)]), snapshot([]), /before scan: invalid or duplicate device id/],
    [snapshot([]), snapshot([device(1), device(1)]), /after scan: invalid or duplicate device id/],
  ]) {
    const r = diffDeviceLists(before, after);
    assert.equal(r.complete, false);
    assert.match(r.error, message);
    assert.equal(r.removed, null);
  }
});

test('a changed record keeps its previous address for old gear-mapping warnings', () => {
  const r = diffDeviceLists(snapshot([device(1, { address: 0 })]), snapshot([device(1, { address: 7 })]));
  assert.equal(r.changed[0].previous.address, 0);
  assert.equal(r.changed[0].address, 7);
  assert.ok(r.changed[0].changes.some((c) => c.field === 'address' && c.before === 0 && c.after === 7));
});

test('a different gateway id is an addition and removal, not an in-place edit', () => {
  const r = diffDeviceLists(snapshot([device(1)]), snapshot([device(2, { address: 0 })]));
  assert.deepEqual(r.added.map((d) => d.id), [2]);
  assert.deepEqual(r.removed.map((d) => d.id), [1]);
  assert.deepEqual(r.changed, []);
});
