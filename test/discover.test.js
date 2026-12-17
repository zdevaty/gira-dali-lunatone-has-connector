import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGearDiscovery } from '../lib/discover.js';

// A fake installation: knob addresses whose lights answer on a given gear address,
// plus a bus that emits an arc level when the gateway applies a control write. No
// timers -- `sleep` just runs the queued bus traffic, so the tests are instant and
// deterministic.
function makeBench({ wiring, states = {}, noise = null } = {}) {
  const calls = [];
  const logs = [];
  let discovery;
  // wiring: knob address -> gear ('short7'); states: knob address -> { on, level }
  const lightState = { ...states };
  let pendingBus = [];

  const control = {
    resolveTarget: (mapping) => mapping.target ?? null,
    getState: async (target) => lightState[String(target.id)] ?? { on: false, level: null },
    setLevel: async (target, level) => {
      calls.push({ action: 'setLevel', id: target.id, level });
      const gear = wiring[String(target.id)];
      if (gear) pendingBus.push([gear, level]);
      if (noise) pendingBus.push(noise);
      return true;
    },
    switchOff: async (target) => { calls.push({ action: 'switchOff', id: target.id }); return true; },
    switchOn: async (target) => { calls.push({ action: 'switchOn', id: target.id }); return true; },
    setKelvin: async () => true,
  };

  discovery = createGearDiscovery({
    control,
    deviceMap: Object.fromEntries(Object.keys(wiring).map((addr) => [addr, { entity: `light.line_0_dali_${addr}`, target: { type: 'device', id: Number(addr) } }])),
    log: (e) => logs.push(e),
    settleMs: 0,
    gapMs: 0,
    sleep: async () => {
      // Standing in for real time passing: the bus delivers what the write provoked.
      const queued = pendingBus;
      pendingBus = [];
      for (const [gear, level] of queued) discovery.observeLevel(gear, level);
    },
  });

  return { discovery, calls, logs, lightState };
}

test('a probe identifies the gear that answered it', async () => {
  const b = makeBench({ wiring: { 0: 'short7' } });
  const { results } = await b.discovery.run();

  assert.equal(results.length, 1);
  assert.equal(results[0].result, 'ok');
  assert.equal(results[0].gear, 'short7', 'the gear that moved is the one that answered');
  // The daemon asked the gateway over REST; it sent no raw frames.
  assert.ok(b.calls.every((c) => c.action === 'setLevel' || c.action === 'switchOff' || c.action === 'switchOn'));
});

test('the mapping is offered in a form that can be pasted into devices.json', async () => {
  const b = makeBench({ wiring: { 0: 'short7', 1: 'short3' } });
  await b.discovery.run();

  const snippet = b.logs.find((l) => l.step === 'devices_json');
  assert.ok(snippet);
  assert.deepEqual(snippet.mapping, {
    0: { entity: 'light.line_0_dali_0', gear: 'short7' },
    1: { entity: 'light.line_0_dali_1', gear: 'short3' },
  });
});

test('a light that was off is switched back off', async () => {
  const b = makeBench({
    wiring: { 0: 'short7' },
    states: { 0: { on: false, level: null } },
  });
  await b.discovery.run();

  assert.equal(b.calls.at(-1).action, 'switchOff', 'a light found off must not be left on');
});

test('a light that was on is restored to its exact level', async () => {
  const b = makeBench({
    wiring: { 0: 'short7' },
    states: { 0: { on: true, level: 61 } },
  });
  await b.discovery.run();

  const restore = b.calls.at(-1);
  assert.equal(restore.action, 'setLevel');
  assert.equal(restore.level, 61);
});

test('the probe aims away from where the light already sits', async () => {
  // Probing at 128 a light already at 128 would produce no change and no frame.
  const b = makeBench({
    wiring: { 0: 'short7' },
    states: { 0: { on: true, level: 128 } },
  });
  const { results } = await b.discovery.run();

  assert.notEqual(results[0].asked, 128, 'a probe must actually change something');
  assert.equal(results[0].result, 'ok');
});

test('an unrelated light moving at the same moment is not mistaken for the answer', async () => {
  // Adaptive Lighting nudging another room mid-probe, at a level nothing like the one asked for.
  const b = makeBench({ wiring: { 0: 'short7' }, noise: ['short2', 12] });
  const { results } = await b.discovery.run();

  assert.equal(results[0].result, 'ok');
  assert.equal(results[0].gear, 'short7', 'only the gear that landed near the asked level counts');
});

test('two gears answering the same probe is reported as ambiguous, never guessed', async () => {
  const b = makeBench({ wiring: { 0: 'short7' }, noise: ['short2', 128] });
  const { results } = await b.discovery.run();

  assert.equal(results[0].result, 'ambiguous');
  assert.deepEqual(results[0].candidates.sort(), ['short2', 'short7']);
  assert.equal(results[0].gear, undefined, 'no mapping is invented from an ambiguous probe');
});

test('a light nothing answers for is reported, not silently skipped', async () => {
  const b = makeBench({ wiring: { 0: null } });
  const { results } = await b.discovery.run();

  assert.equal(results[0].result, 'no_response');
});

test('broadcast and group frames identify nothing', async () => {
  const b = makeBench({ wiring: { 0: 'broadcast' } });
  const { results } = await b.discovery.run();

  assert.equal(results[0].result, 'no_response', 'a frame naming no single gear cannot answer a probe');
});

test('someone using a knob aborts discovery and the run says so', async () => {
  const b = makeBench({ wiring: { 0: 'short7', 1: 'short3' } });
  const original = b.discovery.observeLevel;
  // A person turns a knob while the first probe is in flight.
  b.discovery.observeLevel = (target, level) => {
    b.discovery.abort('a controller was used during discovery');
    return original(target, level);
  };
  const { aborted, results } = await b.discovery.run();

  assert.ok(aborted, 'the run must stop rather than map against someone else"s traffic');
  assert.ok(results.length < 2, 'and must not carry on to the next room');
  assert.ok(b.logs.some((l) => l.alert === 'gear_discovery_aborted'));
});

test('an unreachable light does not stop the rest of the run', async () => {
  const b = makeBench({ wiring: { 0: 'short7', 1: 'short3' } });
  b.discovery = createGearDiscovery({
    control: {
      resolveTarget: (m) => m.target ?? null,
      getState: async () => null,
      setLevel: async () => true,
      switchOff: async () => true,
      switchOn: async () => true,
      setKelvin: async () => true,
    },
    deviceMap: { 0: { entity: 'light.line_0_dali_0', target: { type: 'device', id: 0 } }, 1: { entity: 'light.line_0_dali_1', target: { type: 'device', id: 1 } } },
    log: () => {}, settleMs: 0, gapMs: 0, sleep: async () => {},
  });
  const { results } = await b.discovery.run();

  assert.equal(results.length, 2, 'every device is still visited');
  assert.ok(results.every((r) => r.result === 'unreachable'));
});

test('a mapping with no resolvable target is reported, not probed blindly', async () => {
  const b = makeBench({ wiring: { 0: 'short7' } });
  b.discovery = createGearDiscovery({
    control: {
      resolveTarget: () => null,
      getState: async () => ({ on: true, level: 100 }),
      setLevel: async () => true,
      switchOff: async () => true,
      switchOn: async () => true,
      setKelvin: async () => true,
    },
    deviceMap: { 0: { entity: 'light.obyvak' } },
    log: (e) => b.logs.push(e), settleMs: 0, gapMs: 0, sleep: async () => {},
  });
  const { results } = await b.discovery.run();

  assert.equal(results[0].result, 'unresolvable_target');
  assert.equal(b.calls.length, 0, 'nothing was written for a mapping that names no target');
});
