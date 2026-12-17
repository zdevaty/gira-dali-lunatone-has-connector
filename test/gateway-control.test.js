import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayControl, resolveTarget, preflightGateway } from '../lib/gateway-control.js';
import { createGatewayHttp } from '../lib/gateway-http.js';

// resolveTarget: explicit target wins, else the Lunatone integration's entity
// name carries the DALI short address (gateway device id = address + 1), else
// nothing (and broadcast is never resolvable).
test('resolveTarget: explicit target, entity name, or nothing', () => {
  assert.deepEqual(resolveTarget({ entity: 'light.x', target: { type: 'device', id: 7 } }), { type: 'device', id: 7 });
  assert.deepEqual(resolveTarget({ entity: 'light.x', target: { type: 'group', id: 3 } }), { type: 'group', id: 3 });
  assert.deepEqual(resolveTarget({ entity: 'light.line_0_dali_12' }), { type: 'device', id: 13 }, 'the entity name carries the address; the gateway id is address+1');
  assert.deepEqual(resolveTarget({ entity: 'light.line_0_dali_63' }), { type: 'device', id: 64 });
  assert.deepEqual(resolveTarget({ entity: 'light.obyvak' }), null);
  assert.deepEqual(resolveTarget({ entity: 'light.line_0_dali_64' }), null, 'above the highest short address');
  assert.deepEqual(resolveTarget({ entity: 'light.line_0_dali_99' }), null);
  assert.deepEqual(resolveTarget({ target: { type: 'broadcast', id: 0 } }), null, 'a knob must never address the whole bus');
  assert.deepEqual(resolveTarget({ target: { type: 'device', id: 0 } }), null, 'gateway device ids start at 1 (GET /device/0 is a 404)');
  assert.deepEqual(resolveTarget({ target: { type: 'device', id: 65 } }), null);
  assert.deepEqual(resolveTarget({ target: { type: 'device', id: 64 } }), { type: 'device', id: 64 });
  assert.deepEqual(resolveTarget({}), null);
  assert.deepEqual(resolveTarget(null), null);
});

function fakeHttp({ devices = {}, fail = false } = {}) {
  const requests = [];
  const http = createGatewayHttp({
    host: 'gw',
    fetchImpl: async (url, opts) => {
      const path = url.replace('http://gw', '');
      requests.push({ method: opts?.method ?? 'GET', path, body: opts?.body ? JSON.parse(opts.body) : undefined });
      if (fail) throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } });
      if (path === '/info') return { ok: true, status: 200, json: async () => ({ name: 'DALI-2 IoT', version: 'v1.18.7/1.4.6' }) };
      const dm = /^\/device\/(\d+)$/.exec(path);
      if (dm && (!opts?.method || opts.method === 'GET')) {
        const d = devices[Number(dm[1])];
        return d
          ? { ok: true, status: 200, json: async () => d }
          : { ok: false, status: 404, json: async () => ({ detail: 'device not found' }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  return { http, requests };
}

test('control writes go to the right endpoint with a validated body', async () => {
  const { http, requests } = fakeHttp();
  const control = createGatewayControl({ http, log: () => {} });

  await control.setLevel({ type: 'device', id: 3 }, 153);
  await control.setLevel({ type: 'group', id: 2 }, 255);
  await control.switchOff({ type: 'device', id: 3 });
  await control.switchOn({ type: 'device', id: 3 });
  await control.setKelvin({ type: 'device', id: 3 }, 4000.4, 100);

  assert.deepEqual(requests.map((r) => [r.method, r.path, r.body]), [
    ['POST', '/device/3/control', { dimmable: 60 }],
    ['POST', '/group/2/control', { dimmable: 100 }],
    ['POST', '/device/3/control', { switchable: false }],
    ['POST', '/device/3/control', { gotoLastActive: true }],
    ['POST', '/device/3/control', { dimmableKelvin: { kelvin: 4000, dimmable: 39 } }],
  ]);
});

test('getState reads the gateway store and converts percent to 0-255', async () => {
  const { http } = fakeHttp({
    devices: { 3: { id: 3, features: { dimmable: { status: 50 }, switchable: { status: true }, dimmableKelvin: { status: { kelvin: 3000, dimmable: 50 } } } } },
  });
  const control = createGatewayControl({ http, log: () => {} });
  assert.deepEqual(await control.getState({ type: 'device', id: 3 }), { on: true, level: 128, kelvin: 3000 });
  assert.equal(await control.getState({ type: 'group', id: 1 }), null, 'a group has no single state');
  assert.equal(await control.getState({ type: 'device', id: 9 }), null, 'unknown device');
});

test('a failed write reports false and logs, never throws', async () => {
  const { http } = fakeHttp({ fail: true });
  const logs = [];
  const control = createGatewayControl({ http, log: (e) => logs.push(e) });
  assert.equal(await control.setLevel({ type: 'device', id: 3 }, 100), false);
  assert.ok(logs.some((e) => e.alert === 'gateway_control_failed'));
  assert.ok(logs.some((e) => e.kind === 'gateway_write' && e.action === 'light_level'));
});

test('preflightGateway checks the gateway and every mapped target', async () => {
  const { http } = fakeHttp({ devices: { 1: { id: 1, features: {} } } });
  const control = createGatewayControl({ http, log: () => {} });
  const logs = [];
  const ok = await preflightGateway({
    http,
    control,
    deviceMap: {
      0: { entity: 'light.line_0_dali_00' },
      5: { entity: 'light.obyvak' }, // names no target
      6: { entity: 'light.line_0_dali_09' }, // address 9 = device 10, no such device on the gateway
    },
    log: (e) => logs.push(e),
  });
  assert.equal(ok, false);
  const fails = logs.filter((l) => l.alert === 'gateway_preflight_failed').map((l) => l.step);
  assert.deepEqual(fails.sort(), ['target', 'target']);
  assert.ok(logs.some((l) => l.step === 'gateway' && l.status === 'ok'));
  assert.ok(logs.some((l) => l.step === 'target' && l.target === 'device1'));
});
