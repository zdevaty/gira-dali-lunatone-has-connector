# Gira 2026 00 commissioning field notes

Empirical notes from one installation on 2026-12-18: a Gira 2026 00 rotary
insert, Lunatone DALI-2 IoT firmware v1.18.7/1.4.6, this bridge at 0.8.1, and
Home Assistant 2026.12.2. They record behavior that was not previously captured
in this project's documentation. Some protocol facts are already in the vendor
manuals; their commissioning consequences, and especially the Gira no-answer
behavior below, are the new operational lessons.

These are observations from one device, not a universal configuration
prescription or a new IEC requirement. Do not copy the configuration to another
knob without reading its current state and approving that exact target.

## Identify a factory-broadcast knob by its LED, not by zero polls

A factory-broadcast Gira insert can move lights without emitting the
Device/Instance events that the Commission page expects. Two 60-second polls of
instance 3 at control addresses 0–7 returned zero at every address, including a
window in which the add-on captured the knob's broadcast rotation. Those zeros
did **not** identify or exonerate any address.

The Lunatone sensor-instance guide explains part of the trap: `QUERY INPUT VALUE`
(`0x8C`) latches the value and returns only its most significant byte;
`QUERY INPUT VALUE LATCH` (`0x8D`) reads subsequent lower bytes. A partial,
all-zero poll in broadcast mode is therefore inconclusive.

The reliable identification method in this installation was the Gira manual's
**Identify Device** function: the integrated LED lights for 10 seconds. One
timed sequence over addresses 0–7, followed by two focused repetitions at the
indicated address, identified the physical Obývák knob as Part-103 address 6.
Each window was logged before asking the person watching the knob. This used the
gateway API directly; no Windows PC or DALI Cockpit was needed. Identification
did not require a scan, reset, configuration write, or persistent save.

## Observed broadcast-to-input-device readback

The tested knob was converted alone, after a fresh precondition read and a saved
before-state. The persistent save and a complete readback completed. No scan,
reset, quiescent mode, broadcast configuration, automatic retry, or automatic
rollback was used.

| Query | Factory broadcast state | Verified input-device state |
| --- | --- | --- |
| Device status | `0x28` | `0x20`; application-active bit `0x08` is clear |
| Application Controller enabled query | `0xFF` | **No answer**, not `0x00` |
| Operating mode | `0x00` | `0x00`, unchanged |
| Instance types 0/1/2/3 | `1/0/0/2` | Unchanged |
| Instance enabled, all four | `0xFF` | Unchanged |
| Event scheme, all four | `0x00` | `0x02`, Device/Instance |
| Instance 0 filter bytes 0–7 / 8–15 / 16–23 | `F4` / no answer / no answer | `F7` / no answer / no answer |
| Instance 1 filter bytes | `FF / FF / FF` | `01 / 00 / 00` |
| Instance 2 filter bytes | `FF / FF / FF` | `01 / 00 / 00` |
| Instance 3 filter bytes | `01` / no answer / no answer | Unchanged |

All four instances remained enabled, including instance 2. No instance 2 events
were observed in these tests. This is the configuration that was verified here,
**not** a recommendation to enable multiple type-0 instances elsewhere; the Gira
manual warns that doing so can cause operating errors.

The exact one-off frame allowlist was deliberately kept outside this repository.
The application still has no raw-frame capability. These notes document observed
behavior; they are not a script or an invitation to broadcast configuration.

## No answer is not zero, and may not be a failed write

Two device-specific readback behaviors were new and important:

- On the tested Gira, **Application Controller enabled** answered `0xFF` while
  enabled but returned **no answer after it was disabled**. The earlier
  known-good capture in `logs/dali-2026-08-25.jsonl` shows the same no-answer
  behavior in its converted state. Device status provided independent evidence:
  the application-active bit `0x08` changed from set to clear.
- Instance 0's upper event-filter bytes returned **no answer both before and
  after** the write. Their low byte changed `F4` to `F7`, while instances 1 and
  2 returned all three intended bytes (`01/00/00`). The latter also verified the
  24-bit filter write path and byte order on this device.

Consequently, a readback automation must preserve and investigate `null` rather
than silently turning it into zero or immediately declaring failure. Do not
re-run a conversion merely because its postcheck expected `0x00` where this
device returns no answer. The original postcheck's three flagged values were
explained by these semantics; its before/after artifacts were preserved rather
than rewritten.

The upper instance 0 filter bytes remain unreadable, so long-press filtering was
**not** proven by this readback.

## Mapping lessons: explicit target, independent gear, stale stored state

Part-103 control-device addresses and Part-102 control-gear addresses are
independent. In the verified example, the knob was A6, its gateway **device id**
was 5, and its gear **address** was 2. Those three numbers must not be collapsed
into one assumed address.

The HA entity was `light.line_0_dali_02_2`. Its trailing `_2` suffix meant the
fallback entity-name parser could not resolve a gateway target. The live mapping
used an explicit target instead:

```json
{
  "6": {
    "entity": "light.line_0_dali_02_2",
    "target": { "type": "device", "id": 5 },
    "gear": "short2"
  }
}
```

Kelvin fields are omitted here for brevity; the validator supplies defaults.
The tested entity reported `rgbw`, not `color_temp`; defaults do not add colour
temperature support.

The mapping was saved through the Commission API and hot-reloaded without a
restart. Readback verified both `byTarget` and `byGear` references before any
gesture. This check matters more than a plausible-looking entity name.

The gateway's stored record for device 5 continued to report `available=false`
and `lampOn=true` while the physical light and HA verifiably turned off and on.
Stored availability and state were stale. For commissioning evidence, prefer the
addressed bus frame, physical observation, and HA after-state over that stored
flag alone.

## What was verified, and what was not

- **Short press:** A6 `pressed` / `released` / `short_press` produced `toggle`,
  then device 5 `light_off` or `light_on`, then the gear `short2` frame. HA
  followed. Toggle-on restored the exact previous brightness, 39.
- **Clockwise rotation:** instance 1 `start_right` / `stop` and instance 3
  absolute-position events produced 37 device 5 `light_level` writes; HA moved
  from 39 to 76.
- **Counterclockwise rotation:** instance 1 `start_left` / `stop` and decreasing
  absolute positions produced 16 device 5 `light_level` writes; HA moved from 76
  to 38.
- No unexpected bus target, alert, frame error, or dropped command was observed.
  The final light was deliberately left at 38 rather than restored to 39.

Not verified: long press, double press, colour gestures, instance 2 events,
other knobs, or persistence across a power cycle. A persistent save completed,
but no power-cycle test was performed.

## Why `light.dali_line_0` can lose its brightness attribute

During rotation, the separate official-integration entity `light.dali_line_0`
changed from brightness 39 to `null` while remaining on. No line-broadcast or
other unexpected bus frame accompanied that change.

The installed Home Assistant 2026.12.2 source explains the symptom:
`LunatoneLineBroadcastLight.brightness` returns a value only when all ON devices
have exactly one shared brightness value; otherwise it returns `None`. Once the
tested member moved to a different level, the line-group attribute became
`null`. This is group behavior, not evidence that the bridge wrote a second
light. See the
[2026.12.2 integration source](https://github.com/home-assistant/core/blob/2026.12.2/homeassistant/components/lunatone/light.py).

## References and safety boundary

- [Gira 2026 00 / 2027 00 manual](https://partner.gira.de/data3/20261190.pdf):
  broadcast factory default, input-device conversion, instances, and the
  10-second Identify Device LED.
- [Lunatone DALI-2 Sensor Instances](https://www.lunatone.com/wp-content/uploads/2022/11/Lunatone_DALI-2_Sensor_Instances_EN_M0026.pdf):
  input-value latching and most-/less-significant-byte reads.
- [Home Assistant Lunatone integration, version 2026.12.2](https://github.com/home-assistant/core/blob/2026.12.2/homeassistant/components/lunatone/light.py):
  member and line-broadcast light behavior.

Commission one knob at a time. Save the before-state, re-read preconditions,
use an explicit target, verify mapping before gestures, and never turn these
notes into an automatic broadcast or retry mechanism.
