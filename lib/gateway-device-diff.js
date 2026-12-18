// Compare the gateway's device list around a scan. This is deliberately about
// commissioning data, not the moment: arc levels, lamp on/off and time
// signatures change during a scan and would drown the useful answer in noise.

const FIELDS = ['name', 'line', 'address', 'type', 'available', 'groups', 'daliTypes'];
const STATUS_FIELDS = ['controlGearFailure', 'lampFailure', 'isUnaddressed', 'powerCycleSeen'];

const sorted = (value) => (Array.isArray(value) ? [...value].sort((a, b) => Number(a) - Number(b)) : value);

function fieldValue(device, field) {
  if (field.startsWith('status.')) return device?.status?.[field.slice('status.'.length)] ?? null;
  const value = device?.[field] ?? null;
  return field === 'groups' || field === 'daliTypes' ? sorted(value) : value;
}

const byId = (devices) => new Map(devices.map((d) => [String(d.id), d]));

const byAddress = (a, b) => (a.line ?? 0) - (b.line ?? 0)
  || (a.address ?? 999) - (b.address ?? 999)
  || String(a.id).localeCompare(String(b.id), undefined, { numeric: true });

const unknown = (error) => ({
  complete: false, error, added: null, removed: null, changed: null, unchanged: null,
});

function snapshotProblem(snapshot, side) {
  if (!Array.isArray(snapshot.devices)) return `${side}: invalid device list`;
  const ids = new Set();
  for (const d of snapshot.devices) {
    const validId = d && ((typeof d.id === 'number' && Number.isFinite(d.id))
      || (typeof d.id === 'string' && d.id.length > 0));
    if (!validId || ids.has(String(d.id))) return `${side}: invalid or duplicate device id`;
    ids.add(String(d.id));
  }
  return null;
}

// Both inputs are snapshots: { ok, devices, error }. An unreadable or malformed
// side makes the whole comparison unknown; an empty answer must never look like
// a delete. `previous` on a changed record lets the UI include old-address maps.
export function diffDeviceLists(before, after) {
  if (!before?.ok || !after?.ok) {
    return unknown(!before?.ok ? `before scan: ${before?.error ?? 'device list unavailable'}`
      : `after scan: ${after?.error ?? 'device list unavailable'}`);
  }
  const problem = snapshotProblem(before, 'before scan') ?? snapshotProblem(after, 'after scan');
  if (problem) return unknown(problem);

  const a = byId(before.devices);
  const b = byId(after.devices);
  const added = [];
  const removed = [];
  const changed = [];
  let unchanged = 0;

  for (const [id, device] of b) {
    if (!a.has(id)) { added.push(device); continue; }
    const previous = a.get(id);
    const fields = [...FIELDS, ...STATUS_FIELDS.map((f) => `status.${f}`)];
    const changes = fields.flatMap((field) => {
      const from = fieldValue(previous, field);
      const to = fieldValue(device, field);
      return JSON.stringify(from) === JSON.stringify(to) ? [] : [{ field, before: from, after: to }];
    });
    if (changes.length) changed.push({ ...device, previous, changes });
    else unchanged += 1;
  }
  for (const [id, device] of a) if (!b.has(id)) removed.push(device);

  added.sort(byAddress);
  removed.sort(byAddress);
  changed.sort(byAddress);
  return { complete: true, error: null, added, removed, changed, unchanged };
}
