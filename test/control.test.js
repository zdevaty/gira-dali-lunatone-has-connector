import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createController } from '../lib/control.js';
import { createHaClient } from '../lib/ha-client.js';
import { createDecoder } from '../lib/decoder.js';

const hex = (str) => str.split(' ').map((b) => parseInt(b, 16));

// Event builders matching the decoder's inputEvent shape (address A0). `scheme` is
// part of that shape: only device/instance addressing carries an address at all.
const ev = (address, rest) => ({ kind: 'inputEvent', scheme: 'device_instance', address, target: `short${address}`, ...rest });
const btn = (event, address = 0) => ev(address, { instance: 0, instanceType: 'pushButton', event });
const gen = (event, address = 0) => ev(address, { instance: 1, instanceType: 'generic', event });
const abs = (value, address = 0) => ev(address, { instance: 3, instanceType: 'absoluteInput', value });

function makeHarness({ deviceMap, kelvin = 4000, brightness = 128, control: controlOverride, ...options } = {}) {
  const calls = [];
  const logs = [];
  const timers = new Set();
  let currentTime = 0;
  const entityById = new Map();
  let lastLevel = brightness ?? 0;

  // A fake gateway-control: records every write as { action, level, step, ... }.
  // `step` is the delta from the previously sent level, so tests written against
  // the old relative-step shape keep reading naturally.
  const control = controlOverride ?? {
    resolveTarget: (mapping) => {
      const m = /dali_(\d+)$/.exec(String(mapping?.entity ?? ''));
      const id = m ? Number(m[1]) : 0;
      entityById.set(id, mapping?.entity);
      return { type: 'device', id };
    },
    getState: async () => {
      // The controller re-seeds its brightness from getState at each gesture
      // start, so the mock's step baseline resets with it.
      lastLevel = brightness ?? 0;
      return brightness == null ? null : { on: brightness > 0, level: brightness, kelvin };
    },
    setLevel: async (target, level) => {
      const step = level - lastLevel;
      lastLevel = level;
      calls.push({ action: 'setLevel', level, step, entity: entityById.get(target.id) });
      return true;
    },
    switchOff: async (target) => { lastLevel = 0; calls.push({ action: 'switchOff', entity: entityById.get(target.id) }); return true; },
    switchOn: async (target) => { calls.push({ action: 'switchOn', entity: entityById.get(target.id) }); return true; },
    setKelvin: async (target, k, level) => { calls.push({ action: 'setKelvin', kelvin: k, level, entity: entityById.get(target.id) }); return true; },
  };

  const controller = createController({
    deviceMap: deviceMap ?? { 0: { entity: 'light.obyvak', min_kelvin: 2700, max_kelvin: 6500 } },
    control,
    log: (event) => logs.push(event),
    now: () => currentTime,
    setTimer: (fn, ms) => {
      const timer = { fn, at: currentTime + ms };
      timers.add(timer);
      return timer;
    },
    clearTimer: (timer) => timers.delete(timer),
    ...options,
  });

  // Flush pending microtasks so chained HA calls land before assertions.
  async function settle() {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  async function advance(ms) {
    currentTime += ms;
    for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
      if (timer.at <= currentTime) {
        timers.delete(timer);
        timer.fn();
      }
    }
    await settle();
  }

  async function feed(events, stepMs = 0) {
    for (const event of events) {
      controller.handleEvent(event);
      await settle();
      if (stepMs) await advance(stepMs);
    }
    await settle();
  }

  // A clock STEP, as distinct from time passing: the reading changes but no
  // interval has elapsed, so nothing becomes due. This is what NTP does to a
  // Raspberry Pi a few seconds after boot, in either direction.
  function jump(ms) {
    currentTime += ms;
  }

  return { controller, calls, logs, feed, advance, settle, jump, now: () => currentTime };
}

// A device map with the gear address spelled out. There is no default for it, so any
// test that exercises the bus cross-check has to say which gear the entity drives.
const mappedTo = (gear) => ({ 0: { entity: 'light.obyvak', min_kelvin: 2700, max_kelvin: 6500, gear } });

const brightnessCalls = (calls) => calls.filter((c) => c.action === 'setLevel');
const colourCalls = (calls) => calls.filter((c) => c.action === 'setKelvin');

test('fixture: press + turn right then left maps entirely to colour, never brightness', async () => {
  const h = makeHarness();
  // Real capture from addendum section 7, including long_stop arriving BEFORE
  // the last two position events of the same gesture.
  await h.feed([
    btn('pressed'),
    gen('start_right'),
    abs(82),
    abs(83),
    btn('long_start'),
    abs(108),
    btn('long_repeat'),
    abs(133),
    abs(158),
    gen('stop'),
    gen('start_left'),
    abs(133),
    abs(108),
    btn('long_stop'),
    abs(83),
    abs(82),
    gen('stop'),
  ]);

  assert.equal(brightnessCalls(h.calls).length, 0, 'a colour gesture must never touch brightness');
  assert.ok(colourCalls(h.calls).length > 0, 'colour calls should have been made');
  assert.equal(h.calls.filter((c) => (c.action === 'switchOn' || c.action === 'switchOff')).length, 0);
});

test('fixture: position events after long_stop still map to colour (750ms grace window)', async () => {
  const h = makeHarness();
  await h.feed([btn('pressed'), gen('start_right'), abs(82), abs(83), btn('long_stop')]);
  let colourBefore = colourCalls(h.calls).length;

  // Within the grace window: still colour. The delta is classified when the event
  // arrives, so it stays colour even though the throttled flush lands later.
  await h.advance(50);
  await h.feed([abs(108)]);
  await h.advance(200);
  assert.equal(brightnessCalls(h.calls).length, 0);
  assert.ok(colourCalls(h.calls).length > colourBefore, 'grace-window position event should produce a colour call');

  // The real capture had another tail report 457 ms after long_stop. It must stay
  // colour too, rather than becoming an unintended brightness write.
  colourBefore = colourCalls(h.calls).length;
  await h.advance(250);
  await h.feed([abs(133)]);
  await h.advance(200);
  assert.equal(brightnessCalls(h.calls).length, 0, 'mid-tail position event must not change brightness');
  assert.ok(colourCalls(h.calls).length > colourBefore, 'mid-tail position event should produce a colour call');

  // Past the grace window: back to brightness.
  await h.advance(100);
  await h.feed([abs(158)]);
  await h.advance(200);
  assert.equal(brightnessCalls(h.calls).length, 1, 'after grace expires, position maps to brightness again');
});

test('fixture: real 285ms and 457ms encoder tails never write brightness', async () => {
  const h = makeHarness({
    deviceMap: { 6: { entity: 'light.line_0_dali_02_2', min_kelvin: 2700, max_kelvin: 6500, gear: 'short2' } },
  });
  const at = async (ms, event) => {
    await h.advance(ms - h.now());
    await h.feed([event]);
  };
  const event = (rest) => ({ kind: 'inputEvent', scheme: 'device_instance', address: 6, target: 'short6', ...rest });
  const button = (name) => event({ instance: 0, instanceType: 'pushButton', event: name });
  const generic = (name) => event({ instance: 1, instanceType: 'generic', event: name });
  const position = (value) => event({ instance: 3, instanceType: 'absoluteInput', value });

  // Relative timestamps from the captured A6 gesture; long_stop is at 1034 ms.
  await at(0, button('pressed'));
  await at(499, button('long_start'));
  await at(658, button('long_repeat'));
  await at(696, generic('start_left'));
  await at(778, position(0));
  await at(817, button('long_repeat'));
  await at(957, position(0));
  await at(995, button('long_repeat'));
  await at(1034, button('long_stop'));
  await at(1138, position(0));
  await at(1319, position(0)); // long_stop + 285 ms
  await at(1491, position(0)); // long_stop + 457 ms
  await at(1572, generic('stop'));
  await h.advance(200);

  assert.equal(brightnessCalls(h.calls).length, 0, 'late encoder reports must not dim the light');
  assert.ok(colourCalls(h.calls).length > 0, 'the held gesture should still produce colour calls');
});

test('a new unpressed rotation inside colour grace immediately returns to brightness', async () => {
  const h = makeHarness();
  await h.feed([btn('pressed'), gen('start_right'), abs(82), abs(90), btn('long_stop')]);
  await h.advance(100);
  const colourBefore = colourCalls(h.calls).length;

  await h.feed([gen('start_left'), abs(120), abs(140), gen('stop')]);

  assert.equal(colourCalls(h.calls).length, colourBefore, 'a fresh rotation must not inherit colour grace');
  assert.ok(brightnessCalls(h.calls).length > 0, 'a fresh unpressed rotation should write brightness immediately');
});

test('fixture: gesture at the end stop still drives colour though every position reads 0', async () => {
  const h = makeHarness();
  await h.feed([
    btn('pressed'),
    gen('start_left'),
    abs(57),
    abs(0),
    btn('long_start'),
    btn('long_repeat'),
    abs(0), // knob still turning, counter saturated
    btn('long_stop'),
    abs(0),
    gen('stop'),
  ]);

  const colour = colourCalls(h.calls);
  assert.ok(colour.length > 0, 'saturated positions must still produce colour calls');
  assert.equal(brightnessCalls(h.calls).length, 0);
  // Turning left lowers kelvin and it must never fall below the configured floor.
  assert.ok(colour.every((c) => c.kelvin >= 2700 && c.kelvin <= 6500));
});

test('saturated events step in the current direction rather than stalling', async () => {
  const h = makeHarness({ saturatedStep: 4 });
  // Establish baseline, then feed repeated identical positions while turning right.
  await h.feed([gen('start_right'), abs(200), abs(200)]);
  await h.advance(300);
  await h.feed([abs(200)]);
  await h.advance(300);
  const steps = brightnessCalls(h.calls).map((c) => c.step);
  assert.ok(steps.length > 0);
  assert.ok(steps.every((s) => s > 0), `expected positive steps while turning right, got ${steps}`);
});

test('rotation without a press changes only brightness', async () => {
  const h = makeHarness();
  await h.feed([gen('start_right'), abs(105), abs(106), abs(131), gen('stop')]);

  assert.equal(colourCalls(h.calls).length, 0, 'no press means no colour change');
  const steps = brightnessCalls(h.calls);
  assert.ok(steps.length > 0);
  // 105 is the baseline. The encoder's +1 (slowest tier) maps to a step of 2 and its
  // +25 maps to 25, accumulating to 27 across coalesced calls.
  assert.equal(steps.reduce((sum, c) => sum + c.step, 0), 27);
});

// Rotation speed: the encoder resolves four tiers (1/25/55/80 counts per report) and
// loses all of it once the counter pins at an end stop.
test('the four encoder speed tiers map onto the configured curve', async () => {
  // A separate harness per tier: the position counter is free-running, so its baseline
  // deliberately carries across gestures and a shared one would add a step between them.
  const measured = [];
  for (const [from, to] of [[100, 101], [100, 125], [100, 155], [100, 180]]) {
    const h = makeHarness({ brightness: 3 });
    await h.feed([gen('start_right'), abs(from), abs(to), gen('stop')], 300);
    await h.advance(500);
    measured.push(brightnessCalls(h.calls).map((c) => c.step));
  }
  // 1 -> 2, 25 -> 25, 55 -> 55, 80 -> 80.
  assert.deepEqual(measured, [[2], [25], [55], [80]]);
});

test('the slowest tier is no longer a single step', async () => {
  const h = makeHarness({ brightness: 128 });
  await h.feed([gen('start_right'), abs(100), abs(101), gen('stop')], 300);
  await h.advance(500);
  // The encoder's smallest movement was reaching the light as a 1-level step, which is
  // imperceptible on a 255 scale.
  assert.equal(brightnessCalls(h.calls)[0].step, 2);
});

test('speed survives the end stop: a pinned counter keeps the last measured tier', async () => {
  // Starting low so the 255 ceiling never clamps a step and hides the tier.
  const h = makeHarness({ brightness: 3 });
  // Turn fast up to the top of the counter, then keep turning while it reports 255.
  await h.feed([gen('start_right'), abs(95), abs(175), abs(255), abs(255)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  // The +80 tier must carry through the pinned report rather than collapsing to the
  // slowest step the moment the counter runs out of room.
  assert.deepEqual(steps, [80, 80, 80], 'position in the counter must not change the feel');
});

test('a report clipped by the end stop is not read as slowing down', async () => {
  const h = makeHarness({ brightness: 3 });
  // 225 -> 250 is a clean +25. 250 -> 255 is the same speed with only 5 counts of room
  // left, which would classify as the slowest tier if its magnitude were taken literally.
  await h.feed([gen('start_right'), abs(200), abs(225), abs(250), abs(255), abs(255)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  assert.deepEqual(steps, [25, 25, 25, 25], 'the clipped report keeps its real tier');
});

test('direction while pinned comes from the last real movement', async () => {
  const h = makeHarness({ brightness: 128 });
  // start_right, then actually turn left into the bottom stop. The synthesised steps
  // must follow the movement, not the stale start flag.
  await h.feed([gen('start_right'), abs(100), abs(20), abs(0), abs(0)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  assert.ok(steps.every((s) => s < 0), `expected downward steps, got ${steps}`);
});

test('with no movement measured yet, a pinned counter starts at the slow step', async () => {
  const h = makeHarness({ brightness: 128, rampEveryReports: 99 });
  // Gesture begins with the counter already pinned: nothing has been measured, so
  // there is no tier to carry and the start flag is all we have.
  await h.feed([gen('start_right'), abs(255), abs(255)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  assert.ok(steps.length > 0);
  assert.ok(steps.every((s) => s === 2), `expected the slow step, got ${steps}`);
});

test('a gesture that begins pinned ramps up instead of crawling', async () => {
  // The dominant real case: the counter is already at its limit from an earlier
  // gesture, so this one never measures a speed at all. Measured on the bus, 149 of
  // 212 pinned reports look like this.
  const h = makeHarness({ brightness: 3, rampEveryReports: 2 });
  await h.feed([gen('start_right'), abs(255)], 300); // baseline, no step
  // Six reports: 2+2+25+25+55+55 = 164, which stays clear of the 255 ceiling so the
  // ramp is visible rather than clipped by it.
  for (let i = 0; i < 6; i++) await h.feed([abs(255)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  // Starts fine-grained, climbs a tier every 2 reports, and never leaves the curve.
  assert.deepEqual(steps, [2, 2, 25, 25, 55, 55]);
});

test('the ramp is capped by the top of the curve', async () => {
  const h = makeHarness({ brightness: 3, rampEveryReports: 1 });
  await h.feed([gen('start_right'), abs(255)], 300);
  for (let i = 0; i < 20; i++) await h.feed([abs(255)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  // Steps beyond the first few are trimmed by the 255 ceiling, so the invariant that
  // matters is that the ramp never asks for more than the curve's top tier.
  assert.ok(steps.every((v) => v <= 80), `ramp exceeded the curve: ${steps}`);
  assert.ok(steps.includes(80), 'the ramp does reach the top tier');
});

test('the ramp starts from the speed the gesture actually measured', async () => {
  const h = makeHarness({ brightness: 3, rampEveryReports: 99 });
  // A fast turn into the stop, then pinned reports. With the ramp effectively
  // disabled, the pinned reports must hold the measured tier, not restart at slow.
  await h.feed([gen('start_right'), abs(95), abs(175), abs(255), abs(255)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  assert.deepEqual(steps, [80, 80, 80], 'a measured tier carries through the end stop');
});

test('speed memory does not leak from one gesture into the next', async () => {
  const h = makeHarness({ brightness: 3, rampEveryReports: 99 });
  // A fast gesture ending at the stop, then a new one that begins already pinned. The
  // new gesture has measured nothing, so it must not inherit the previous gesture's 80.
  await h.feed([gen('start_right'), abs(95), abs(175), abs(255), gen('stop')], 300);
  h.calls.length = 0;
  await h.feed([gen('start_right'), abs(255), abs(255)], 300);
  await h.advance(500);

  const steps = brightnessCalls(h.calls).map((c) => c.step);
  assert.ok(steps.every((s) => s === 2), `expected the fallback step, got ${steps}`);
});

// "Do not send level 0 when modifying brightness" — dimming must stop at the
// bottom of the range rather than switching the light off.
test('dimming down never drives brightness to 0', async () => {
  const h = makeHarness({ brightness: 18 });
  // A -25 step from 18 would land on 0 and switch the light off.
  await h.feed([gen('start_left'), abs(32), abs(7), gen('stop')]);

  // At the floor it switches to an ABSOLUTE value, which cannot drift onto 0 the
  // way a computed relative step can (HA quantises 0-255 onto DALI's 254 levels).
  const absolute = h.calls.filter((c) => c.action === 'setLevel');
  assert.equal(absolute.length, 1, 'the floor is sent as an absolute value');
  // 3, not 1: HA brightness 1 maps to DALI arc level 0 and switches the light off.
  assert.equal(absolute[0].level, 3);
  assert.ok(
    !h.calls.some((c) => c.level === 0 || c.step <= -18),
    `nothing may drive 18 to 0, got ${JSON.stringify(h.calls)}`,
  );
});

test('once at the floor, further dimming sends nothing at all', async () => {
  const h = makeHarness({ brightness: 1 });
  await h.feed([gen('start_left'), abs(50), abs(25), gen('stop')]);
  assert.equal(h.calls.length, 0, 'already at the floor: no pointless HA call');
});

test('MIN_BRIGHTNESS is configurable', async () => {
  const h = makeHarness({ brightness: 40, minBrightness: 25 });
  await h.feed([gen('start_left'), abs(60), abs(35), gen('stop')]);
  const absolute = h.calls.filter((c) => c.action === 'setLevel');
  assert.equal(absolute.at(-1).level, 25, 'floors at the configured minimum');
});

test('a light that is off stays off when turned down, and comes on when turned up', async () => {
  const off = makeHarness({ brightness: 0 });
  await off.feed([gen('start_left'), abs(50), abs(25), gen('stop')]);
  assert.equal(off.calls.length, 0, 'turning down an off light must not switch it on at the floor');

  const on = makeHarness({ brightness: 0 });
  await on.feed([gen('start_right'), abs(25), abs(50), gen('stop')]);
  const steps = brightnessCalls(on.calls);
  assert.ok(steps.length > 0 && steps[0].step > 0, 'turning up switches it on');
});

test('brightening is not capped by the floor logic', async () => {
  const h = makeHarness({ brightness: 100 });
  await h.feed([gen('start_right'), abs(10), abs(35), gen('stop')]);
  assert.equal(brightnessCalls(h.calls).at(-1).step, 25, 'upward steps pass through untouched');
});

test('brightness is re-read at the start of each gesture, not cached across them', async () => {
  // The light may be changed elsewhere between gestures (HA app, the emergency
  // controller), so a stale cached value would compute the floor against fiction.
  let reads = 0;
  let current = 200;
  const calls = [];
  const controller = createController({
    deviceMap: { 0: { entity: 'light.obyvak', min_kelvin: 2700, max_kelvin: 6500 } },
    control: {
      resolveTarget: () => ({ type: 'device', id: 0 }),
      getState: async () => {
        reads++;
        return { on: current > 0, level: current, kelvin: 4000 };
      },
      setLevel: async (t, level) => { calls.push({ action: 'setLevel', level }); return true; },
      switchOff: async () => true,
      switchOn: async () => true,
      setKelvin: async () => true,
    },
    log: () => {},
  });
  const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  };
  const feed = async (events) => {
    for (const e of events) {
      controller.handleEvent(e);
      await settle();
    }
  };

  await feed([gen('start_right'), abs(10), abs(20), gen('stop')]);
  assert.equal(reads, 1);

  // Someone dims the light right down from the HA app.
  current = 5;
  await feed([gen('start_left'), abs(20), abs(10), gen('stop')]);
  assert.equal(reads, 2, 'the second gesture must consult the gateway again');
  // Floored against the *new* value: from 5 a -10 step would pass 0, so the
  // absolute floor is sent instead.
  assert.equal(calls.at(-1).level, 3);
});

test('when the level is unknown the gesture is not sent blind', async () => {
  // The gateway's ControlData has no relative step, so without a baseline an
  // absolute write would be a guess at the wrong level. Say so instead.
  const h = makeHarness({ brightness: null });
  await h.feed([gen('start_left'), abs(50), abs(25), gen('stop')]);
  assert.equal(h.calls.length, 0, 'no absolute write can be computed without a baseline');
  const note = h.logs.find((l) => l.action === 'brightness_suppressed' && l.reason === 'current level unknown');
  assert.ok(note, 'and the silence says why');
});

// Reproduces the 26 Aug 22:04 failure: the light was switched on from off with a
// relative step, after which HA reported 254 while the bus had been sitting at level 5
// for 23 seconds. Every step up was silently discarded as "already at maximum", and the
// first step down was applied to 254 and slammed the light to full.
test('the bus level wins when Home Assistant disagrees with it', async () => {
  const h = makeHarness({ brightness: 254, deviceMap: mappedTo('short0') });
  h.controller.observeLevel('short0', 5);

  await h.feed([gen('start_right'), abs(100), abs(101)], 300);
  await h.advance(500);

  // No relative step may be sent against a baseline the bus contradicts: exactly
  // one write, absolute, computed from the bus level.
  const absolute = h.calls.filter((c) => c.action === 'setLevel');
  assert.equal(absolute.length, 1);
  assert.equal(absolute[0].level, 7, 'the bus level plus the step, sent absolutely');

  const alert = h.logs.find((l) => l.alert === 'brightness_divergence');
  assert.ok(alert, 'the divergence is reported, not silently worked around');
  assert.equal(alert.stored_brightness, 254);
  assert.equal(alert.bus_level, 5);
});

test('turning up at the top sends the ceiling instead of going silent', async () => {
  const h = makeHarness({ brightness: 250, deviceMap: mappedTo('short0') });
  h.controller.observeLevel('short0', 250);
  await h.feed([gen('start_right'), abs(100), abs(125)], 300);
  await h.advance(500);

  // 250 + 25 overshoots 255, which used to send nothing at all.
  const absolute = h.calls.filter((c) => c.action === 'setLevel');
  assert.equal(absolute.length, 1, 'the ceiling is sent as an absolute value');
  assert.equal(absolute[0].level, 255);
});

test('a step that genuinely changes nothing says so in the log', async () => {
  const h = makeHarness({ brightness: 255, deviceMap: mappedTo('short0') });
  h.controller.observeLevel('short0', 255);
  await h.feed([gen('start_right'), abs(100), abs(125)], 300);
  await h.advance(500);

  assert.equal(h.calls.length, 0, 'nothing to send at the maximum');
  const note = h.logs.find((l) => l.action === 'brightness_suppressed');
  assert.ok(note, 'but a debugging tool must never go quiet without saying why');
  assert.equal(note.reason, 'already at maximum');
});

test('agreement between HA and the bus leaves relative steps alone', async () => {
  const h = makeHarness({ brightness: 128, deviceMap: mappedTo('short0') });
  h.controller.observeLevel('short0', 126); // normal quantisation drift, not divergence
  await h.feed([gen('start_right'), abs(100), abs(125)], 300);
  await h.advance(500);

  assert.deepEqual(brightnessCalls(h.calls).map((c) => c.step), [25]);
  assert.equal(h.logs.filter((l) => l.alert === 'brightness_divergence').length, 0);
});

test('levels for an unrelated gear address are ignored', async () => {
  const h = makeHarness({ brightness: 254, deviceMap: mappedTo('short0') });
  h.controller.observeLevel('short7', 5); // a different light on the bus
  await h.feed([gen('start_right'), abs(100), abs(101)], 300);
  await h.advance(500);

  assert.equal(h.logs.filter((l) => l.alert === 'brightness_divergence').length, 0,
    'another light\'s level must not be read as this one diverging');
});

// The gear mapping has no default: control gear and control devices are commissioned
// independently, by random search, so any guess is a coincidence at best.
test('with no gear configured the bus cross-check is skipped, not guessed', async () => {
  // Same divergence as the 22:04 failure, but nothing says which gear this entity drives.
  const h = makeHarness({ brightness: 254 }); // default map has no `gear`
  h.controller.observeLevel('short0', 5);

  await h.feed([gen('start_right'), abs(100), abs(101)], 300);
  await h.advance(500);

  assert.equal(h.logs.filter((l) => l.alert === 'brightness_divergence').length, 0,
    'an unmapped level must not be attributed to this light');
  // It falls back to ordinary behaviour rather than writing a brightness derived from
  // a level that might belong to another room.
  const absolute = h.calls.filter((c) => c.action === 'setLevel');
  assert.ok(absolute.every((c) => c.level !== 7), 'no write derived from an unowned level');
});

test('the gear mapping is measured from the daemon\'s own calls', async () => {
  const h = makeHarness({ brightness: 128, minCorrelations: 3 });
  // Each toggle is a write this daemon made; a level frame arriving just after it is
  // evidence of which gear that entity drives. Nothing is sent to the bus to find out.
  for (let i = 0; i < 3; i++) {
    await h.feed([btn('pressed'), btn('short_press')]);
    await h.settle();
    h.controller.observeLevel('short7', 100 + i);
    await h.advance(50);
  }

  const learned = h.logs.find((l) => l.alert === 'gear_mapping_learned');
  assert.ok(learned, 'the mapping is reported once measured');
  assert.equal(learned.gear, 'short7');
  assert.equal(learned.observations, 3);
});

test('a measured mapping that contradicts devices.json is reported, not silently used', async () => {
  const h = makeHarness({ brightness: 128, minCorrelations: 2, deviceMap: mappedTo('short0') });
  for (let i = 0; i < 2; i++) {
    await h.feed([btn('pressed'), btn('short_press')]);
    await h.settle();
    h.controller.observeLevel('short7', 100 + i);
    await h.advance(50);
  }

  const mismatch = h.logs.find((l) => l.alert === 'gear_mapping_mismatch');
  assert.ok(mismatch, 'the disagreement must surface');
  assert.equal(mismatch.configured, 'short0');
  assert.equal(mismatch.measured, 'short7');
});

test('one coincidence is not a mapping', async () => {
  const h = makeHarness({ brightness: 128, minCorrelations: 3 });
  await h.feed([btn('pressed'), btn('short_press')]);
  await h.settle();
  h.controller.observeLevel('short7', 100);
  await h.advance(50);

  assert.equal(h.logs.filter((l) => l.alert === 'gear_mapping_learned').length, 0,
    'Adaptive Lighting and the emergency controller move levels too');
});

test('a level arriving long after our call is not attributed to it', async () => {
  const h = makeHarness({ brightness: 128, minCorrelations: 1, correlationWindowMs: 500 });
  await h.feed([btn('pressed'), btn('short_press')]);
  await h.settle();
  await h.advance(2000); // well past the window
  h.controller.observeLevel('short7', 100);

  assert.equal(h.logs.filter((l) => l.alert === 'gear_mapping_learned').length, 0);
});

test('broadcast and group levels are evidence of nothing', async () => {
  const h = makeHarness({ brightness: 128, minCorrelations: 1 });
  await h.feed([btn('pressed'), btn('short_press')]);
  await h.settle();
  // The emergency controller in the distribution board drives the bus by broadcast.
  h.controller.observeLevel('broadcast', 100);
  h.controller.observeLevel('group0', 100);

  assert.equal(h.logs.filter((l) => l.alert === 'gear_mapping_learned').length, 0,
    'a frame naming no single gear cannot identify one');
});

test('short press without rotation toggles the light', async () => {
  const h = makeHarness();
  await h.feed([btn('pressed'), btn('short_press')]);
  assert.deepEqual(
    h.calls.map((c) => c.action),
    ['switchOff'],
  );
});

test('short press after rotation does not toggle', async () => {
  const h = makeHarness();
  await h.feed([btn('pressed'), gen('start_right'), abs(82), abs(90), btn('short_press')]);
  assert.equal(h.calls.filter((c) => (c.action === 'switchOn' || c.action === 'switchOff')).length, 0, 'colour gesture must not end in a toggle');
  assert.ok(colourCalls(h.calls).length > 0);
});

test('coalescing: 10 events in one second produce at most 6 HTTP calls', async () => {
  const h = makeHarness({ flushMs: 200 });
  h.controller.handleEvent(gen('start_right'));
  h.controller.handleEvent(abs(100)); // baseline
  await h.settle();

  for (let i = 1; i <= 10; i++) {
    await h.advance(100);
    h.controller.handleEvent(abs(100 + i));
    await h.settle();
  }

  assert.ok(h.calls.length <= 6, `expected <= 6 calls from coalescing, got ${h.calls.length}`);
  assert.ok(h.calls.length > 0);
});

test('colour is sent absolutely, clamped to the configured kelvin range', async () => {
  const h = makeHarness({ kelvin: 6400 });
  await h.feed([btn('pressed'), gen('start_right'), abs(0), abs(255), btn('long_stop')]);
  const colour = colourCalls(h.calls);
  assert.ok(colour.length > 0);
  // A full-scale positive sweep from 6400 K must clamp at the 6500 K ceiling.
  assert.equal(colour.at(-1).kelvin, 6500);
});

test('colour gesture falls back to mid-range when the gateway cannot report the current value', async () => {
  const h = makeHarness();
  h.controller.handleEvent(btn('pressed'));
  await h.settle();
  // Simulate a failed GET by starting from a controller whose getState returns null.
  const failing = makeHarness({ kelvin: null });
  await failing.feed([btn('pressed'), gen('start_right'), abs(10), abs(20), btn('long_stop')]);
  const colour = colourCalls(failing.calls);
  assert.ok(colour.length > 0, 'gesture must still work when the current value is unknown');
  // Midpoint of 2700..6500 is 4600; a small +10 step lands just above it.
  assert.ok(colour[0].kelvin > 4600 && colour[0].kelvin < 4800);
});

test('16-bit frames from the emergency broadcast controller are never mapped', async () => {
  const h = makeHarness();
  h.controller.handleEvent({ kind: 'level', target: 'broadcast', level: 127, bits: 16, bytes: 'FE 7F' });
  h.controller.handleEvent({ kind: 'colour', target: 'broadcast', mired: 118, kelvin: 8475, bits: 16, bytes: 'FF E7' });
  await h.settle();
  assert.equal(h.calls.length, 0, 'FE xx frames must not trigger HA calls');
});

test('events from a non-default addressing scheme never drive a light', async () => {
  const h = makeHarness();
  const decoder = createDecoder();

  // The controller reconfigured to *instance* addressing: same gestures, different
  // frame shape, and no device address anywhere in them. Feeding a full press-and-turn
  // must produce nothing -- inventing an address here would move a light with no
  // explanation in the log.
  for (const frame of ['82 80 01', '80 84 00', '84 8C 20', '80 84 02', '82 80 02']) {
    const event = decoder.decodeFrame(24, hex(frame), 1000);
    assert.equal(event.kind, 'inputEvent', `${frame} should still decode`);
    assert.equal(event.scheme, 'instance');
    h.controller.handleEvent(event);
  }
  await h.advance(500);
  assert.equal(h.calls.length, 0, 'no HA call may result from an addressless scheme');

  // And it is not silently swallowed either: the same knob under the current scheme
  // still works, so the guard is on the scheme and not on the events themselves.
  await h.feed([btn('pressed'), abs(10), abs(40)], 60);
  await h.advance(500);
  assert.ok(h.calls.length > 0, 'device/instance addressing still controls the light');
});

test('commands and responses never touch the control state machine', async () => {
  const decoder = createDecoder();
  const h = makeHarness();

  // Establish a real gesture baseline first, so we can prove the command frames
  // in the middle change nothing.
  await h.feed([btn('pressed'), gen('start_right'), abs(100)]);
  const before = h.calls.length;

  // `01 01 8C` is a query on instance 1 — the rotation instance. Feeding it (and
  // its 8-bit answer) through must not look like knob movement.
  for (const [bits, frame] of [[24, '01 01 8C'], [8, '00'], [24, '01 03 8C'], [8, '7F']]) {
    const event = decoder.decodeFrame(bits, frame.split(' ').map((b) => parseInt(b, 16)), 1000);
    assert.ok(['command', 'response', 'orphan_response'].includes(event.kind));
    h.controller.handleEvent(event);
    await h.settle();
  }

  assert.equal(h.calls.length, before, 'no HA call may result from commands or responses');

  // The gesture still behaves as if the commands were never there: this position
  // continues the colour gesture from 100, it does not restart from a new baseline.
  await h.feed([abs(125), btn('long_stop')]);
  assert.equal(brightnessCalls(h.calls).length, 0, 'still a colour gesture, untouched by the commands');
});

test('unmapped address is logged once and never crashes or calls HA', async () => {
  const h = makeHarness({ deviceMap: { 0: { entity: 'light.obyvak', min_kelvin: 2700, max_kelvin: 6500 } } });
  await h.feed([btn('pressed', 7), gen('start_right', 7), abs(50, 7), abs(80, 7)]);

  assert.equal(h.calls.length, 0);
  const unmapped = h.logs.filter((e) => e.alert === 'unmapped_device');
  assert.equal(unmapped.length, 1, 'should log once per address, not once per event');
  assert.equal(unmapped[0].target, 'short7');
});

test('button stuck raises an alert but calls nothing', async () => {
  const h = makeHarness();
  await h.feed([btn('stuck')]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.logs.filter((e) => e.alert === 'button_stuck').length, 1);
});

test('released ends the hold like long_stop does', async () => {
  const h = makeHarness();
  await h.feed([btn('pressed'), gen('start_right'), abs(82), abs(90), btn('released')]);
  await h.advance(800);
  await h.feed([abs(120)]);
  assert.equal(brightnessCalls(h.calls).length, 1, 'after released + grace, movement is brightness again');
});

test('decoder output feeds the controller directly (integration across the seam)', async () => {
  const decoder = createDecoder();
  const h = makeHarness();
  const frames = ['00 80 01', '00 84 00', '00 8C 5F', '00 8C 78', '00 80 0C'];
  for (const frame of frames) {
    const event = decoder.decodeFrame(24, frame.split(' ').map((b) => parseInt(b, 16)));
    h.controller.handleEvent(event);
    await h.settle();
  }
  assert.ok(colourCalls(h.calls).length > 0, 'real decoded frames should drive a colour gesture');
  assert.equal(brightnessCalls(h.calls).length, 0);
});

test('HA outage: one alert at the start, one on recovery, no crash', async () => {
  const logs = [];
  let mode = 'fail';
  const fetchImpl = async () => {
    if (mode === 'fail') throw new Error('connect ECONNREFUSED');
    return { ok: true, json: async () => ({ attributes: { color_temp_kelvin: 4000 } }) };
  };
  const ha = createHaClient({ url: 'http://ha.local', token: 't', log: (e) => logs.push(e), fetchImpl });

  await ha.callService('light', 'turn_on', { entity_id: 'light.x', brightness_step: 5 });
  await ha.callService('light', 'turn_on', { entity_id: 'light.x', brightness_step: 5 });
  await ha.callService('light', 'turn_on', { entity_id: 'light.x', brightness_step: 5 });
  assert.equal(logs.filter((e) => e.alert === 'ha_unreachable').length, 1, 'one alert per outage, not per event');

  mode = 'ok';
  await ha.callService('light', 'turn_on', { entity_id: 'light.x', brightness_step: 5 });
  assert.equal(logs.filter((e) => e.alert === 'ha_restored').length, 1);

  mode = 'fail';
  await ha.callService('light', 'turn_on', { entity_id: 'light.x', brightness_step: 5 });
  assert.equal(logs.filter((e) => e.alert === 'ha_unreachable').length, 2, 'a new outage alerts again');
});

test('gateway errors never propagate out of the controller', async () => {
  const h = makeHarness();
  const failing = createController({
    deviceMap: { 0: { entity: 'light.obyvak', min_kelvin: 2700, max_kelvin: 6500 } },
    control: {
      resolveTarget: () => ({ type: 'device', id: 0 }),
      getState: async () => { throw new Error('down'); },
      setLevel: async () => { throw new Error('down'); },
      switchOff: async () => { throw new Error('down'); },
      switchOn: async () => { throw new Error('down'); },
      setKelvin: async () => { throw new Error('down'); },
    },
    log: () => {},
  });
  failing.handleEvent(btn('pressed'));
  failing.handleEvent(gen('start_right'));
  failing.handleEvent(abs(10));
  failing.handleEvent(abs(40));
  failing.handleEvent(btn('long_stop'));
  await failing.settled();
  await h.settle();
  assert.ok(true, 'no unhandled rejection escaped');
});


// --- Clock steps -----------------------------------------------------------
// The Pi has no RTC. Every one of these fails if interval logic trusts a clock
// that can move backwards, and each failure looks like broken hardware rather
// than a bug: a knob that does nothing, or one that changes colour when you
// asked for brightness.

test('a backward clock step does not strand the flush timer', async () => {
  const h = makeHarness();
  await h.feed([gen('start_right'), abs(100), abs(125)]);
  assert.equal(brightnessCalls(h.calls).length, 1, 'first step should be sent immediately');

  h.jump(-3_600_000); // NTP sets the clock back an hour

  await h.feed([abs(150)]);
  assert.equal(
    brightnessCalls(h.calls).length,
    2,
    'the step after the jump must be sent now, not scheduled an hour into the future',
  );
});

test('a backward clock step does not hold the colour grace window open', async () => {
  const h = makeHarness();
  await h.feed([btn('pressed'), gen('start_right'), abs(100), abs(125)]);
  assert.equal(colourCalls(h.calls).length, 1, 'held rotation is a colour gesture');
  await h.feed([btn('long_stop')]);

  h.jump(-3_600_000);

  const before = colourCalls(h.calls).length;
  await h.feed([gen('start_right'), abs(100), abs(125)]);
  assert.equal(colourCalls(h.calls).length, before, 'the grace window must have closed');
  assert.equal(brightnessCalls(h.calls).length, 1, 'the gesture after the step is brightness');
});

test('a backward clock step attributes no gear correlation', async () => {
  const learned = (logs) => logs.filter((e) => e.alert === 'gear_mapping_learned');

  const ok = makeHarness({ minCorrelations: 1 });
  await ok.feed([gen('start_right'), abs(100), abs(125)]);
  ok.controller.observeLevel('short7', 120);
  await ok.settle();
  assert.equal(learned(ok.logs).length, 1, 'a level right after our own call is evidence');

  const stepped = makeHarness({ minCorrelations: 1 });
  await stepped.feed([gen('start_right'), abs(100), abs(125)]);
  stepped.jump(-3_600_000);
  stepped.controller.observeLevel('short7', 120);
  await stepped.settle();
  assert.equal(
    learned(stepped.logs).length,
    0,
    'a negative window age proves nothing and must not be treated as a hit',
  );
});

// --- A stalled gateway ------------------------------------------------------
// A brightness change applied five minutes late is worse than none at all.
// Until the queue below was bounded, that was an aspiration: every write chained
// onto the last, so a knob turned during a 30 s gateway stall queued minutes of
// writes that landed long after the hand had gone.

function stallableControl() {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return {
    calls,
    release: () => release(),
    control: {
      resolveTarget: () => ({ type: 'device', id: 0 }),
      getState: async () => ({ on: true, level: 128, kelvin: 4000 }),
      setLevel: async (t, level) => { calls.push({ level }); await gate; return true; },
      switchOff: async () => { await gate; return true; },
      switchOn: async () => { await gate; return true; },
      setKelvin: async () => { await gate; return true; },
    },
  };
}

test('a stalled gateway sheds commands rather than queueing them', async () => {
  const stall = stallableControl();
  const h = makeHarness({ control: stall.control, flushMs: 0, maxQueue: 2 });

  // Six turns of the knob while the gateway is not answering.
  await h.feed([gen('start_right'), abs(0), abs(25), abs(50), abs(75), abs(100), abs(125)]);

  const dropped = h.logs.filter((e) => e.alert === 'command_dropped');
  assert.ok(dropped.length >= 1, 'the shedding is reported, not silent');
  assert.equal(dropped[0].reason, 'queue_full');
  assert.equal(dropped.length, 1, 'reported once per run of dropping, not once per call');

  stall.release();
  await h.settle();

  // One in flight plus at most maxQueue behind it. Without the bound this was
  // one call per flush, all of them still to come.
  assert.ok(stall.calls.length <= 3, `sent ${stall.calls.length} calls, expected at most 3`);
});

test('a command that waited too long is discarded, not applied late', async () => {
  const stall = stallableControl();
  const h = makeHarness({ control: stall.control, flushMs: 0, staleMs: 1500 });

  await h.feed([gen('start_right'), abs(0), abs(25)]);
  assert.equal(stall.calls.length, 1, 'the first call is in flight');

  await h.feed([abs(50)]); // queued behind the stalled one
  h.advance(5000); // ... and the gateway stays down for five seconds
  stall.release();
  await h.settle();

  assert.equal(stall.calls.length, 1, 'the queued step was five seconds stale and was dropped');
  const dropped = h.logs.filter((e) => e.alert === 'command_dropped');
  assert.equal(dropped.at(-1).reason, 'stale');
});

test('settled() still waits for everything in the queue', async () => {
  const h = makeHarness({ flushMs: 0 });
  await h.feed([gen('start_right'), abs(0), abs(25), abs(50)]);
  await h.controller.settled();
  assert.ok(brightnessCalls(h.calls).length >= 2, 'nothing was left in flight');
});

// --- Hot-reloading the device map -------------------------------------------

test('a saved device map takes effect without a restart', async () => {
  const h = makeHarness({ deviceMap: {} });
  await h.feed([gen('start_right'), abs(0), abs(25)]);
  assert.equal(h.calls.length, 0, 'nothing mapped, so nothing sent');
  assert.equal(h.logs.filter((e) => e.alert === 'unmapped_device').length, 1);

  h.controller.setDeviceMap({ 0: { entity: 'light.obyvak', min_kelvin: 2700, max_kelvin: 6500, gear: 'short7' } });

  await h.feed([gen('start_right'), abs(50), abs(75)]);
  assert.ok(brightnessCalls(h.calls).length >= 1, 'the same knob now drives its light');
  assert.equal(h.calls.at(-1).entity, 'light.obyvak');
});

test('hot reload re-indexes gear, so bus levels reach the right device', async () => {
  const h = makeHarness({ deviceMap: mappedTo('short7'), levelDivergence: 20, brightness: 128 });
  h.controller.setDeviceMap({ 0: { entity: 'light.obyvak', min_kelvin: 2700, max_kelvin: 6500, gear: 'short9' } });

  // A level on the OLD gear must no longer be attributed to this device.
  h.controller.observeLevel('short7', 5);
  await h.feed([gen('start_right'), abs(0), abs(25)]);
  await h.settle();
  assert.equal(h.logs.filter((e) => e.alert === 'brightness_divergence').length, 0);

  // A level on the new one must be. Advance past the flush window first: the
  // throttle is measured from the previous gesture's flush, not from zero.
  h.advance(500);
  h.controller.observeLevel('short9', 5);
  await h.feed([gen('start_left'), abs(50), abs(25)]);
  await h.settle();
  assert.equal(h.logs.filter((e) => e.alert === 'brightness_divergence').length, 1);
});

test('an unmapped knob is reported again after the map changes', async () => {
  const h = makeHarness({ deviceMap: {} });
  await h.feed([btn('short_press')]);
  h.controller.setDeviceMap({ 6: { entity: 'light.x', min_kelvin: 2700, max_kelvin: 6500 } });
  await h.feed([btn('short_press')]);
  assert.equal(
    h.logs.filter((e) => e.alert === 'unmapped_device').length, 2,
    'the map changed, so the old "already told you" no longer applies',
  );
});

test('remapping an address discards what was measured about the old light', async () => {
  // The failure this encodes, seen on the first real remap: A0 was mapped to one
  // light, the gear mapping was learned, then A0 was remapped to a different
  // light. The old gear was left sitting at level 40, and because the
  // measurement survived the remap every later gesture computed 40 + delta and
  // slammed the NEW light to level 64. The knob looked broken.
  const h = makeHarness({
    deviceMap: { 0: { entity: 'light.first', min_kelvin: 2700, max_kelvin: 6500, gear: 'short0' } },
    brightness: 200,
  });

  h.controller.observeLevel('short0', 40);
  h.controller.setDeviceMap({ 0: { entity: 'light.second', min_kelvin: 2700, max_kelvin: 6500 } });

  await h.feed([gen('start_right'), abs(0), abs(25)]);
  await h.settle();

  assert.equal(
    h.logs.filter((e) => e.alert === 'brightness_divergence').length, 0,
    'the old light’s level says nothing about the new one',
  );
  const call = h.calls.at(-1);
  assert.equal(call.entity, 'light.second');
  assert.equal(call.step, 25, 'a normal relative step, not an absolute write from a stale level');
});

test('an unchanged entry keeps what was measured about it', async () => {
  // Commissioning means saving repeatedly. Throwing away every measurement on
  // each save would make the daemon relearn the whole flat each time.
  const h = makeHarness({
    deviceMap: {
      0: { entity: 'light.first', min_kelvin: 2700, max_kelvin: 6500, gear: 'short0' },
      6: { entity: 'light.other', min_kelvin: 2700, max_kelvin: 6500, gear: 'short6' },
    },
    brightness: 200,
  });

  h.controller.observeLevel('short6', 40);
  // Only address 0 is touched by this save.
  h.controller.setDeviceMap({
    0: { entity: 'light.changed', min_kelvin: 2700, max_kelvin: 6500 },
    6: { entity: 'light.other', min_kelvin: 2700, max_kelvin: 6500, gear: 'short6' },
  });

  await h.feed([gen('start_right', 6), abs(0, 6), abs(25, 6)]);
  await h.settle();
  assert.equal(
    h.logs.filter((e) => e.alert === 'brightness_divergence').length, 1,
    'the untouched room still believes the bus over Home Assistant',
  );
});

// --- When Home Assistant cannot keep up ------------------------------------

test('the bus is believed when the gateway cannot say what the brightness is', async () => {
  // The failure this encodes, from the real installation: a knob held against
  // its end stop rammed the gateway with five writes a second until it timed out.
  // A timed out getState returns null, which took the ceiling check out of
  // play -- so every further step was still sent, and the timeouts kept the
  // brightness unknown, so it never stopped. The bus said level 254 throughout.
  const h = makeHarness({ deviceMap: mappedTo('short0') });
  h.controller.observeLevel('short0', 254);

  const control = {
    resolveTarget: () => ({ type: 'device', id: 0 }),
    getState: async () => null, // gateway timed out
    setLevel: async () => true,
    switchOff: async () => true,
    switchOn: async () => true,
    setKelvin: async () => true,
  };
  const h2 = makeHarness({ control, deviceMap: mappedTo('short0'), flushMs: 0 });
  h2.controller.observeLevel('short0', 254);

  await h2.feed([gen('start_right'), abs(0), abs(80), abs(160)]);
  await h2.settle();

  assert.equal(
    h2.logs.filter((e) => e.action === 'brightness_suppressed' && e.reason === 'already at maximum').length > 0,
    true,
    'the ceiling still holds when only the bus can say where the light is',
  );
});

test('repeated gateway failures slow the write rate down', async () => {
  let ok = false;
  const calls = [];
  const control = {
    resolveTarget: () => ({ type: 'device', id: 0 }),
    getState: async () => ({ on: true, level: 128, kelvin: 4000 }),
    setLevel: async (t, level) => { calls.push({ level }); return ok; },
    switchOff: async () => ok,
    switchOn: async () => ok,
    setKelvin: async () => ok,
  };
  const h = makeHarness({ control, deviceMap: mappedTo('short0'), flushMs: 200, maxBackoffMs: 2000 });

  // Every write fails. Each flush should be further from the last than the one
  // before it, rather than hammering a gateway that is timing out.
  // Advance past the growing interval each time, or the deferred flushes never
  // fire and the throttle is never exercised.
  for (let i = 0; i < 6; i++) {
    await h.feed([gen('start_right'), abs(i * 30), abs(i * 30 + 25)]);
    await h.advance(2500);
  }
  const during = calls.length;

  const slow = h.logs.filter((e) => e.alert === 'gateway_slow');
  assert.equal(slow.length, 1, 'said so once, not once per failure');
  assert.ok(slow[0].backoff_ms >= 400, `backed off to ${slow[0].backoff_ms} ms`);

  // Recovery: once the gateway answers again the rate returns.
  ok = true;
  const before = calls.length;
  for (let i = 0; i < 6; i++) {
    await h.feed([gen('start_right'), abs(200 + i * 5), abs(205 + i * 5)]);
    await h.advance(2500);
  }
  assert.ok(calls.length - before > 0, 'and it starts working again');
  assert.ok(during > 0, 'it never stopped trying entirely');
});

test('a healthy gateway is never throttled', async () => {
  const h = makeHarness({ deviceMap: mappedTo('short0'), flushMs: 200 });
  for (let i = 0; i < 5; i++) {
    await h.feed([gen('start_right'), abs(i * 30), abs(i * 30 + 25)]);
    await h.advance(250);
  }
  assert.equal(h.logs.filter((e) => e.alert === 'gateway_slow').length, 0);
  assert.ok(brightnessCalls(h.calls).length >= 4, 'full rate throughout');
});

test('colour held against the end of its range stops sending', async () => {
  // From the real installation: the button held and the knob turned into the
  // bottom stop, colour already at 2700 K. Every flush re-sent an identical
  // 2700 K -- a full DT8 sequence on the bus and a Home Assistant call, ten
  // times a second, until the queue dropped commands. Brightness has had this
  // guard at both ends from the start; colour never did.
  const h = makeHarness({ kelvin: 2750, flushMs: 0 });
  await h.feed([btn('pressed'), gen('start_left')]);

  // Drive it down into the warm end and keep pushing.
  for (let i = 0; i < 12; i++) {
    await h.feed([abs(200 - i * 20)]);
    await h.advance(10);
  }
  await h.settle();

  const colours = colourCalls(h.calls);
  assert.ok(colours.length >= 1, 'it still reaches the end of the range');
  assert.equal(colours.at(-1).kelvin, 2700, 'and lands exactly on it');
  assert.ok(colours.length <= 4, `then stops: sent ${colours.length} calls for 12 reports`);

  const quiet = h.logs.filter((e) => e.action === 'colour_suppressed');
  assert.equal(quiet.length, 1, 'said why once, not once per flush');
  assert.match(quiet[0].reason, /warm end/);
});

test('the cool end is guarded too, and turning back works immediately', async () => {
  const h = makeHarness({ kelvin: 6450, flushMs: 0 });
  await h.feed([btn('pressed'), gen('start_right')]);
  for (let i = 0; i < 8; i++) {
    await h.feed([abs(i * 20)]);
    await h.advance(10);
  }
  await h.settle();
  assert.equal(colourCalls(h.calls).at(-1).kelvin, 6500);
  assert.equal(h.logs.filter((e) => e.action === 'colour_suppressed').length, 1);

  // Turning the other way must produce a call on the very next report.
  const before = colourCalls(h.calls).length;
  await h.feed([gen('start_left'), abs(100), abs(75)]);
  await h.settle();
  assert.ok(colourCalls(h.calls).length > before, 'the stop is not sticky');
});

test('a suppressed run is reported again after a real command', async () => {
  const h = makeHarness({ brightness: 3, flushMs: 0 });
  await h.feed([gen('start_left'), abs(200), abs(180), abs(160)]);
  await h.settle();
  const first = h.logs.filter((e) => e.action === 'brightness_suppressed').length;
  assert.equal(first, 1, 'held on the floor, said once');

  await h.feed([gen('start_right'), abs(100), abs(200)]);
  await h.advance(10);
  await h.feed([gen('start_left'), abs(100), abs(0), abs(0)]);
  await h.settle();
  assert.ok(
    h.logs.filter((e) => e.action === 'brightness_suppressed').length > first,
    'a real command in between resets it, so the next stop is reported afresh',
  );
});

test('tuning applies live: the next report uses the new curve, without a restart', async () => {
  const h = makeHarness({ brightness: 3 });
  await h.feed([gen('start_right'), abs(100), abs(125), gen('stop')], 300);
  await h.advance(500);
  h.controller.setTuning({ speedCurve: [1, 10, 20, 30], brightnessGain: 2 });
  await h.feed([gen('start_right'), abs(150), gen('stop')], 300);
  await h.advance(500);
  assert.deepEqual(brightnessCalls(h.calls).map((c) => c.step), [25, 20]);
  assert.deepEqual(h.controller.getTuning().speedCurve, [1, 10, 20, 30]);
});

test('tuning refuses a key nothing reads, and hands out copies', () => {
  const h = makeHarness();
  assert.throws(() => h.controller.setTuning({ speedcurve: [1, 2, 3, 4] }), /unknown tuning key/);
  const t = h.controller.getTuning();
  t.speedCurve[0] = 999;
  assert.equal(h.controller.getTuning().speedCurve[0], 2);
});
