# Gaiaball BLE wire protocol v1 (ImuPacket v2)

All multi-byte integers are **little-endian**; structs are `__attribute__((packed))`.
Protocol version: `1` (first byte of every packet), except the ImuPacket, which is `2`. Source of truth:
`Gaiaball/src/logic/Packets.h`; golden vectors are fixed by `test/test_protocol`.

## BLE UUIDs

Service `19b10000-e8f2-537e-4f6c-d104768a1214`.

| UUID | Dir | Purpose |
|---|---|---|
| `19b10001-e8f2-537e-4f6c-d104768a1214` | notify + read | IMU packets |
| `19b10002-e8f2-537e-4f6c-d104768a1214` | write + write-without-response | commands |
| `19b10003-e8f2-537e-4f6c-d104768a1214` | notify + read | CO2 packets |
| `19b10004-e8f2-537e-4f6c-d104768a1214` | read + write | config TLV |
| `19b10005-e8f2-537e-4f6c-d104768a1214` | notify + read | diagnostics (0x03, 1 Hz), live-sensor (0x04, 5 Hz), raw-audio (0x05, ~21 Hz, **only while TLV 0x1F is on**) and raw-magnetometer (0x06, ~3 Hz while calibrating) packets |
| `19b10006-e8f2-537e-4f6c-d104768a1214` | notify + read | globe-navigation packets (0x07, see [NavPacket](#navpacket-23-bytes-type-0x07-own-characteristic)) |

Every ball exposes all six characteristics. A read on the navigation characteristic
(`…0006`) returns the last value the firmware set (an all-zero packet right after boot).

**The firmware never acknowledges what it receives.** A command write (`…0002`) or a
config write (`…0004`) produces no response payload, and a config write that is
rejected (locked connection, invalid TLV) is dropped silently: the ATT write itself still
succeeds. A client therefore reads `…0004` back to see what took effect, and sends
command `0x11` to persist it.
### Connection parameters

On every connect the firmware requests **7.5–15 ms** interval, 0 latency, 4 s
supervision timeout (`NimBLEServer::updateConnParams`). The central may refuse or pick
any value inside the range, so the granted interval is reported in
`DiagPacket.connItvlMsX10` rather than assumed. It is the ceiling on every notify rate:

```
max notifications/s = (packets per connection event) / (connection interval)
```

With the ~3 packets per event an ESP32 typically fills, a 15 ms interval caps the link
at ~200 notifications/s and a 30 ms one at ~100/s — regardless of how fast the firmware
produces data.

## Scales

- Quaternion: `int16 = round(float * 16384)` (Q14), saturating; `value / 16384` on decode.
- Accel (ImuPacket, v2): `int16` in milli-g (1 g = 1000 mg), `lroundf(counts * 1000 / 8192)` from the raw counts of the selected IMU (MPU-9250 or ICM-20948, ±4 g, 8192 LSB/g on both). The sensor range is no longer fixed by the protocol: ±4 g reads ±4000.
- Gyro: never on the wire. Its full scale is configurable (TLV 0x06) precisely because
  no decoder depends on it.
- Magnetometer (MagChunk only): `int16` in 0.1 µT, saturating.
- Gyro bias (DiagPacket): `int16` in 0.01 °/s.
- Microphone levels (ImuPacket, v2): `u8` in half-dB steps,
  `value = clamp(lround((dbX100 + 12000) / 50), 0, 255)` and `dBFS = value / 2 − 120`;
  0 is the floor (−120 dBFS) and 255 is +7.5 dBFS. RMS uses the AES17 reference (0 dBFS = RMS of a full-scale sine, i.e.
  `2^23 / sqrt(2)` counts); peak uses the amplitude reference (0 dBFS = a full-scale
  sample, `2^23` counts). The same sine therefore reads 3.01 dB lower on the peak scale.
- Connection interval (DiagPacket): `u16` in 0.1 ms, 0 = unknown.
- Non-finite quaternion input is encoded as identity (`W=16384`) with `quatValid` cleared.

## Packet type ids

`0x01` ImuSample, `0x02` Co2Sample, `0x03` Diagnostics, `0x04` Sensors, `0x05`
AudioChunk, `0x06` MagChunk, `0x07` Nav. The diag characteristic carries 0x03, 0x04,
0x05 and 0x06; receivers must dispatch on the type byte. The nav packet (0x07) has a
characteristic of its own.

## ImuPacket (27 bytes, version 2)

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 1 | u8 | version (2) |
| 1 | 1 | u8 | type (0x01) |
| 2 | 2 | u16 | seq |
| 4 | 4 | u32 | timestampUs |
| 8 | 2 | i16 | quatW |
| 10 | 2 | i16 | quatX |
| 12 | 2 | i16 | quatY |
| 14 | 2 | i16 | quatZ |
| 16 | 2 | i16 | accX (mg) |
| 18 | 2 | i16 | accY (mg) |
| 20 | 2 | i16 | accZ (mg) |
| 22 | 1 | u8 | flags |
| 23 | 1 | u8 | audioRmsHalfDb[0] (left) |
| 24 | 1 | u8 | audioRmsHalfDb[1] (right) |
| 25 | 1 | u8 | audioPeakHalfDb[0] (left) |
| 26 | 1 | u8 | audioPeakHalfDb[1] (right) |

Flags: bit0 `quatValid`, bit1 `nineAxis`, bit2 `moving`, bit3 `audioValid`, bit4
`breath` (breath recognized).

`breath` is 1 from the moment the breath detector fires until it re-arms (the level
falls `breathRearmDb` below the line, TLV 0x2E), and it is **latched until sent**: if the
state was 1 at any moment since the previous movement packet, the next one carries 1, so
a breath never falls between two packets. The audio task writes the state and the latch;
the App task reads and clears the latch at every notify slot: when it builds the packet,
or when nobody is subscribed, so a late subscriber never gets an old breath (atomics). With
`audioEnabled = 0` (TLV 0x10) the detector does not run and the bit stays 0.

The microphone envelope is measured in the firmware over the `audioWindowMs` window
(TLV 0x2F, default 50 ms) that ended
with this orientation sample, with the peak tracked at the full 16 kHz. While
`audioValid` is clear (no microphone / I²S failure) all four fields read 0, the
−120 dBFS floor. The packet grew from 23 to 31 bytes in firmware v8 and became version 2
(27 bytes) when the acceleration moved to mg and the levels to half-dB; see the
versioning note under DiagPacket. Needs MTU >= 30.

Why here and not in a packet of its own: above ~60 Hz the scarce resource on a BLE link
is the connection-event budget, not bytes. A 27-byte notification costs ~732 µs of air
time against ~700 µs for a 23-byte one, so carrying the envelope along is 5 % more air
time, while a separate notification at the same rate would be 100 % more. One packet per
tick also guarantees that the envelope and the orientation share a timestamp.

## Co2Packet (12 bytes)

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 1 | u8 | version (1) |
| 1 | 1 | u8 | type (0x02) |
| 2 | 2 | u16 | seq |
| 4 | 4 | u32 | timestampMs |
| 8 | 2 | u16 | ppm |
| 10 | 1 | u8 | flags |
| 11 | 1 | u8 | ageS |

Flags: bit0 `valid`, bit1 `stale`, bit2 `virtualActive`, bit3 `trigger`.

`trigger` is a level with hysteresis on the **reported** ppm (the virtual pulse counts):
it rises when `ppm > co2TriggerPpm` (TLV 0x29, default 1200) and falls when
`ppm <= co2TriggerPpm - co2TriggerHystPpm` (TLV 0x2A, default 50; a hysteresis not
smaller than the trigger level means "falls at 0"). A `stale` reading forces it off
unless the virtual pulse is active (the pulse then supplies the ppm). A flip changes the
flags, so the packet is sent immediately instead of waiting for the 1 Hz keepalive.

`ppm` is the virtual pulse peak while a pulse is active; otherwise it is the real
reading when `co2Enabled=1`, or the constant **600** when `co2Enabled=0` — the
legacy firmware's `CO2_NORMAL_VALUE`, kept so a disabled sensor still feeds the
site's Pd patch a plausible baseline. The fallback is never flagged `valid`.

## DiagPacket (34 bytes)

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 1 | u8 | version (1) |
| 1 | 1 | u8 | type (0x03) |
| 2 | 2 | u16 | seq |
| 4 | 4 | u32 | uptimeS |
| 8 | 2 | u16 | imuHzX10 |
| 10 | 2 | u16 | notifyHzX10 |
| 12 | 2 | u16 | fifoOverflows |
| 14 | 2 | u16 | i2sErrors |
| 16 | 2 | u16 | uartFrameErrors |
| 18 | 2 | u16 | freeHeapKb |
| 20 | 2 | u16 | minFreeHeapKb |
| 22 | 1 | u8 | flags |
| 23 | 1 | u8 | ahrsFlags |
| 24 | 1 | u8 | accelErrDeg (0–90, saturating) |
| 25 | 1 | u8 | magErrDeg (0–90, saturating) |
| 26 | 2 | i16 | gyroBiasX100[0] |
| 28 | 2 | i16 | gyroBiasX100[1] |
| 30 | 2 | i16 | gyroBiasX100[2] |
| 32 | 2 | u16 | connItvlMsX10 (granted connection interval, 0.1 ms; 0 = unknown) |

Flags: bit0 `imuOk`, bit1 `audioOk`, bit2 `co2Ok`.

`ahrsFlags` exposes the IMU pipeline's live state, so a bench run can tell a feature
that is working from one that never triggered: bit0 `startup` (gain still ramping),
bit1 `overrange` (gyro range exceeded, filter restarted), bit2 `accelIgnored`
(acceleration rejection acting now), bit3 `magIgnored` (magnetic rejection acting now),
bit4 `biasAtRest`, bit5 `biasAdapting`, bit6 `magCalibrated` (a hard/soft-iron record is
loaded), bit7 `magCapture` (raw magnetometer streaming).

The packet grew from 23 to 32 bytes in firmware v7 and to 34 in v8; the protocol version
byte stays `1` because the earlier bytes are unchanged and every field is append-only.
A change that alters the meaning or size of an existing field is not append-only and
bumps the version of that packet type: the ImuPacket is the first case (version `2`,
acceleration in mg and half-dB audio); every other packet is still version `1`. A
decoder that checks an exact length must be updated (the config-app and the Pd bridge
were). `connItvlMsX10` closes the loop on the connection-parameter request: without it
there is no way to tell a granted 7.5 ms interval from a refused one, and that single
number caps every notify rate above ~60 Hz.

## MagChunkPacket (106 bytes, type 0x06, ~3 Hz while calibrating, diag characteristic)

RAW (uncalibrated) magnetometer samples, streamed only between commands `0x15` and
`0x16`. The hard/soft-iron fit runs on a host: the ESP32 would need hundreds of
samples in RAM plus a least-squares solve, for no better result. The config-app no
longer offers this calibration (nor Quat9); the firmware still supports both via TLV.

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 1 | u8 | version (1) |
| 1 | 1 | u8 | type (0x06) |
| 2 | 2 | u16 | seq |
| 4 | 4 | u32 | timestampMs |
| 8 | 1 | u8 | count (0–16) |
| 9 | 1 | u8 | flags |
| 10 | 96 | i16[48] | samples: x,y,z interleaved, 0.1 µT per LSB |

Flags: bit0 `calibrated` (set only if the stream ever carries corrected values; the
calibration capture always clears it). Samples beyond `count` are zero. Values are
already remapped to the gyro/accel chip frame by the configurable magnetometer axis
remap (TLV 0x36; default 8 = `+Y +X -Z`, i.e. the AK8963's X and Y swapped and Z
inverted). The capture (`0x15`) only produces samples in **Quat9** mode
(`orientationMode` = 1): the magnetometer is not read in Quat6.

## NavPacket (23 bytes, type 0x07, own characteristic)

The globe pose, computed **on the ball** from the orientation (mirror or joystick) and
sent on characteristic `19b10006-…` so the site only has to draw it. Needs MTU >= 26
(23-byte payload + 3-byte ATT header).

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 1 | u8 | version (1) |
| 1 | 1 | u8 | type (0x07) |
| 2 | 2 | u16 | seq |
| 4 | 4 | u32 | timestampUs (of the IMU sample the pose was computed from) |
| 8 | 1 | u8 | mode (0 off, 1 mirror, 2 joystick) |
| 9 | 1 | u8 | flags |
| 10 | 4 | i32 | latE7 — screen-centre latitude, degrees × 1e7, −90..90 |
| 14 | 4 | i32 | lonE7 — screen-centre longitude, degrees × 1e7, (−180, 180] |
| 18 | 2 | i16 | bearingX100 — Mapbox bearing, degrees × 100, (−180, 180] |
| 20 | 2 | u16 | speedDegSX10 — reported globe speed, deg/s × 10 |
| 22 | 1 | u8 | anchorSeq — anchors (command `0x17`) applied since boot, wrapping 255 → 0 |

`anchorSeq` increments each time an anchor is applied, so a client that sent `0x17`
sees its anchor take effect when `anchorSeq` changes (two anchors sent before the first
applies count once: the later one wins). Keepalives carry it too. Decoders must accept
packets of at least 23 bytes and ignore bytes they do not know.

Flags: bit0 `valid` (the pose is live: the IMU orientation is valid), bit1 `settled`,
bit2 `moving`.

- **`settled` is the authority for "stopped".** It is the output of the motion state
  machine below (hysteresis plus hold time).
- `moving` is instantaneous and has no hold time: the **reported** speed is above the
  active stop threshold. It is not the complement of `settled`: in mirror mode the speed
  can sit between the stop and the start threshold while the machine is still settled
  (or still moving), so flags `0x07` (valid + settled + moving) is a legal value. In
  joystick mode the reported speed is 0 while settled, so `moving` is never set then.
- Reported speed: mirror = the measured angular speed of the globe (over the ~100 ms
  window below); joystick = the commanded speed S(θ), and **0 while settled** (the globe
  is not integrated then).
  `u16` saturates at 65535 (6553.5 deg/s).

### Frames and conventions

- Reference frame = the pose at power-on (or at the last zero, command `0x10` or `0x17`): **X = the
  horizontal direction the board's X axis (the nose of the plane in the config-app 3D
  view) pointed to at that moment**; Z = up; **Y = X rotated 90° to the left**
  (right-handed). The ball has no marked "front": the motion is relative to that pose, and
  the side that faced the audience at that moment decides how gestures look on screen
  (the globe is drawn as seen from +X).
- Globe frame E (unit sphere): x → (lat 0, lon 0), y → (lat 0, lon 90° E), z → north pole.
- **Identity orientation shows the reference point** (TLV 0x62, default Campinas/SP,
  lat −22.905556, lon −47.060833) **at the screen centre with north up** (bearing 0),
  unless an anchor (command `0x17`) is active: then it shows the anchor's point with the
  anchor's bearing (see [Anchor](#anchor-command-0x17)).
- Bearing: Mapbox convention, degrees clockwise from north of the direction that points
  UP on the screen, normalised to (−180, 180].
- The `lat ±85.05°` clamp of Mapbox's map centre is a **client** limitation: the packet
  carries the true pose up to ±90° and the client decides how to render near the poles.

### Laws

- **Mirror** (`navMode` 1): the globe orientation G is the ball's orientation q (already
  relative to the zero).
- **Joystick** (`navMode` 2): (u, θ) is the shortest axis-angle of q. The commanded speed
  is `S(θ) = joyMaxSpeedDegS · min(θ / joyFullAngleDeg, 1) ^ (joyCurveX10 / 10)` deg/s,
  and G′ = normalize(Δ ⊗ G) with Δ the rotation about u by `S · dt` (dt clamped to
  [0, 0.05] s). The tilt thus steers the globe; the globe does not follow the ball.
- **Motion state machine:** the initial state is settled. Speed ≥ start → moving. While
  moving, speed ≤ stop accumulates low time (reset whenever speed > stop); low time ≥
  `navStopMs` → settled. Mirror uses `navStartDegS` / `navStopDegS` on the measured globe
  speed; joystick uses `joyStartDegSX10` / `joyStopDegSX10` (÷10) on the **commanded**
  speed S(θ), not on G's own speed (G is frozen while settled, so its speed could never
  restart it).
- **Mirror speed window:** the measured speed is the angle between the current G and the
  newest G at least **100 ms** older, divided by the real time between the two samples
  (the firmware keeps a ring of past poses sized for 200 Hz; on the first samples after
  a reset it uses the oldest one it has). Sample to sample, an 8–12 Hz hand tremor reads
  above the stop threshold; over the window it averages out, so a hand-held ball can
  settle. The window also means the speed takes up to 100 ms to fall after the ball
  stops, before the `navStopMs` hold starts.
- **Mirror drift (settled → moving):** while settled, a drift of **≥ 3°** from the pose
  captured when the machine settled (or from the first sample after a reset) also leaves
  settled, whatever the speed, so a slow, deliberate rotation below `navStartDegS` still
  reaches the clients. The pose is recaptured on every settle. The 3° is a fixed
  firmware constant, provisional and tuned on the bench. Joystick mode has no drift rule.

### Rate, keepalive and resets

- A packet is produced every N IMU samples, **N = max(1, round(imuNotifyHz / navNotifyHz))**
  (integer count, so the spacing is regular and the nav rate never exceeds the IMU rate).
  The count runs whether or not anyone is subscribed; packets are only sent to
  subscribers. With the defaults (50 Hz and 50 Hz) N = 1; at imuNotifyHz 100 or 200 and
  navNotifyHz 50, N = 2 or 4. The timestamp is that of the sample behind the pose.
- **Keepalive:** a packet with `valid = 0` and every pose field 0 (`mode` = the current
  mode) is sent at **1 Hz** when `navMode = 0`, or when no IMU sample arrived for
  more than 500 ms (no IMU configured, sensor stalled). It also covers "no sample since
  boot".
- **Live parameters:** the joystick law (0x63–0x65) and the settle thresholds and hold
  time (0x66–0x6A) apply live and do **not** move the globe (a sensitivity slider must
  not snap it back).
- **Reset to the reference point** (G = identity, state settled, first sample after it
  has dt = 0): only on a `navMode` change, a `navRef` change, or a change of the IMU's
  reference — zero (`0x10`), anchor (`0x17`), mounting calibration (`0x14`), or switching
  Quat6 ↔ Quat9 (`orientationMode`). **The zero is not persisted, by design**: the ball is powered on
  resting on a flat surface and that boot pose is the reference (in Quat6 the heading is
  the heading at boot). Zeroing only re-references without a reboot.

### Anchor (command `0x17`)

A client anchors the navigation to its own map view, so connecting does not make the
globe jump to the configured reference point. Argument after the opcode, little-endian:

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 4 | i32 | latE6 — degrees × 1e6, −90 000 000..90 000 000 |
| 4 | 4 | i32 | lonE6 — degrees × 1e6, −180 000 000..180 000 000 |
| 8 | 2 | i16 | bearingX100 — Mapbox bearing, degrees × 100, −18 000..18 000 (optional) |

- 10 argument bytes, or 8 (no bearing: bearing 0). Any other length or a value out of
  range is rejected (warning in the serial log, no effect).
- **No PIN**: it is accepted on a locked connection (every other command in the table
  below, except the unlock `0x20` itself, still needs the unlock). It is volatile:
  **RAM only**, not a config register, never persisted by `0x11` or `0x14`, gone after a
  reboot.
- Effect: it zeroes the orientation at that instant (same as `0x10`) and the reference
  becomes (lat, lon, bearing). The anchor applies together with that zero: IMU samples
  already queued from before the zero keep the old reference, and the **first NavPacket
  after the zero takes effect shows the anchor** at the screen centre with the anchor's
  bearing, in mirror and joystick mode (up to float rounding, ~1e-5° away from the
  poles), with `anchorSeq` incremented. That packet is sent at once, whatever the phase
  of the `navNotifyHz` divisor. With navigation off (`navMode` 0) the zero still happens
  at once, but the anchor (and the `anchorSeq` change) only applies when navigation runs
  again; in mirror mode that first packet then also reflects any motion since the zero.
- Lifetime: a later zero (`0x10`) keeps the anchor (the globe returns to it); a
  `navMode` change keeps it; a write that **changes** `navRef` (TLV 0x62) drops it
  (active or still pending) — the explicit reference wins; rewriting the same `navRef`
  does not. A reboot drops it. With navigation off (`navMode` 0) or no IMU samples, the
  anchor waits and applies once navigation runs again (the zero itself is not delayed).

Golden vectors (full command writes, opcode first):

```
17 C8 A5 98 FE A4 6E 38 FD D2 04    São Paulo: lat −23.550520, lon −46.633308, bearing 12.34
17 18 7E E9 02 48 E4 23 00 D8 DC    Paris: lat 48.856600, lon 2.352200, bearing −90.00
```

### NavPacket golden vectors

Hex, byte order as transmitted:

A — seq 258, timestampUs 12345678, mode 1, flags 0x03 (valid + settled),
latE7 −229055560, lonE7 −470608330, bearingX100 4500, speedDegSX10 123, anchorSeq 7

```
01 07 02 01 4E 61 BC 00 01 03 B8 E3 58 F2 36 16 F3 E3 94 11 7B 00 07
```

B — format extremes, not a reachable state (every field at a limit of its type or range):
seq 65535, timestampUs 4294967295, mode 2, flags 0x06 (settled + moving),
latE7 900000000, lonE7 −1800000000, bearingX100 −18000, speedDegSX10 65535, anchorSeq 255

```
01 07 FF FF FF FF FF FF 02 06 00 E9 A4 35 00 2E B6 94 B0 B9 FF FF FF
```

## SensorsPacket (26 bytes, type 0x04, 5 Hz, diag characteristic)

Live audio/potentiometer levels for the config-app's real-time charts.

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 1 | u8 | version (1) |
| 1 | 1 | u8 | type (0x04) |
| 2 | 2 | u16 | seq |
| 4 | 4 | u32 | timestampMs |
| 8 | 4 | u32 | audioRmsL |
| 12 | 4 | u32 | audioRmsR |
| 16 | 4 | u32 | audioThreshold |
| 20 | 2 | u16 | potRaw |
| 22 | 1 | u8 | flags |
| 23 | 1 | u8 | coherenceX100 (v10) |
| 24 | 1 | u8 | breathGate (v10) |
| 25 | 1 | u8 | motionDps (v10) |

Flags: bit0 `audioOk`, bit1 `audioEnabled`, bit2 `potControlsThreshold`, bit3
`audioFiltered` (the RMS values were computed AFTER the HP/LP band-pass), bit4
`metricPeak` (the breath detector measures the peak; 0 = RMS, TLV 0x2C), bit5 `adaptive`
(the breath detector is adaptive; 0 = absolute, TLV 0x2D).

breathGate (v10): the breath detector's discriminators as of its last update — bit0 `over`
(the level is over the fire line), bit1 `coherent` (over, but held back because the
coherence is at or above TLV 0x3A), bit2 `moving` (the IMU says the ball is moving, TLVs
0x3E/0x3F/0x42/0x43; it blocks the breath while TLV 0x3D = 1), bit3 `waiting` (it qualifies
and waits for the minimum duration TLV 0x3C or the debounce). All 0 while the detector is
off. coherenceX100 is the left/right coherence of the level window × 100 (0..100): max over
the searched lags of |Σ L·R| / √(ΣL² · ΣR²), on the band-passed signals. motionDps is the
ball's NET angular speed, deg/s, rounded and saturating at 255: the bias-corrected
angular-velocity vector averaged with time constant TLV 0x43 (hand tremor, 8–12 Hz,
cancels out), the value compared with TLV 0x3E. The packet grew from 23 to 26 bytes in v10
(append-only, version still 1).

Units:
- `audioRmsL/R` are RMS values in 24-bit sample counts. The
  INMP441 data arrives on a 32-bit I2S frame and is shifted (`sample >> 8`), so the
  full-scale amplitude is 2^23 = 8388608. dBFS (AES17, 0 dBFS = full-scale sine):
  `dBFS = 20*log10(rms*sqrt(2)/2^23)`. The project uses dBFS only. **This scale assumes the
  32-bit I2S configuration with `>>8`; a 16-bit I2S configuration would change it.**
- `audioThreshold` is the breath detector's **effective trigger level**, in 24-bit
  counts of the **active metric** (bit 4). Absolute detector: the line itself.
  Adaptive detector (bit 5): the slow baseline plus the threshold, so it follows the
  room noise. To draw it in dBFS use the formula of the metric bit 4 names: RMS
  `dBFS = 20*log10(v*sqrt(2)/2^23)`, peak `dBFS = 20*log10(v/2^23)`. The threshold itself
  is configured in dBFS (potentiometer, or TLV 0x2B when 0x14 = 0); the firmware converts
  it to counts of the active metric.
- `potRaw` is the EMA-filtered 12-bit ADC reading (0..4095) of the threshold
  potentiometer; percent of travel = potRaw / 4095 × 100.
- IMU acceleration (ImuPacket) is in mg (MPU-9250 or ICM-20948, per TLV 0x34; the device
  runs at ±4 g, 8192 LSB/g, and converts): g = mg / 1000. With `accelLpAlphaX1000` > 0 the
  published values are EMA-filtered on-device (same scale).
- The IMU stream carries TREATED data only (mounting + zero + configured filters
  applied); raw-and-treated side by side is intentionally NOT exported, to keep the
  high-rate flow simple. Filters can be toggled live from the config-app.
- The quaternion source is Madgwick fusion on the ESP32 over the selected IMU (MPU-9250
  of the GY-91, or ICM-20948; Quat6 = gyro+accel; Quat9 adds the AK8963 / AK09916
  magnetometer). The wire format is
  identical to the previous DMP-based firmware.
- DiagPacket's `fifoOverflows` slot now carries the IMU I2C read-error count
  (same offset and type; there is no FIFO anymore).

## AudioChunkPacket (208 bytes, type 0x05, ~21 Hz, diag characteristic, opt-in)

Decimated RAW audio for the config-app's spectrum analyzer — **the FFT runs in the
frontend**, the firmware only ships band-limited samples. Mono mix (L+R)/2 after the
2 Hz first-order DC blocker and BEFORE the band-pass (since v9; until v8 the DC was removed
by subtracting each 5 ms block's mean, which also cut ~-3 dB at 90 Hz and -21 dB at 10 Hz),
decimated 16 kHz -> 2 kHz by average-of-8 (crude anti-alias, adequate
for a tuning visualizer), int16 = top 16 bits of the 24-bit samples. 208 B × 20.8
packets/s ≈ 4.3 kB/s.
Requires MTU >= 211.

**Opt-in since firmware v8:** sent only while `audioRawStream` (TLV `0x1F`) is set AND
the diag characteristic has a subscriber. Off by default, because this one stream is
~4.3 kB/s and ~45 ms/s of air time — more than every other packet on the link put
together (see the byte budget in the firmware README). Nothing else depends on it: the
RMS and peak the application needs now arrive measured, on every ImuPacket. Turn it on
to tune the band-pass against the live spectrum, then turn it off.

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 1 | u8 | version (1) |
| 1 | 1 | u8 | type (0x05) |
| 2 | 2 | u16 | seq |
| 4 | 4 | u32 | timestampMs |
| 8 | 2 | u16 | sampleRateHz (2000) |
| 10 | 1 | u8 | count (96) |
| 11 | 1 | u8 | flags (bit0 = band-pass enabled; the samples are raw regardless) |
| 12 | 2 | u16 | hpHz (configured high-pass, echoed for the UI) |
| 14 | 2 | u16 | lpHz (configured low-pass, echoed for the UI) |
| 16 | 192 | i16[96] | samples (little-endian) |

## Command opcodes (characteristic `...0002`, write)

| Opcode | Meaning |
|---|---|
| `0x00` / `0x01` | reserved (legacy LED command, removed — no client ever sent it; ignored, never reuse) |
| `0x10` | zero orientation (also resets the navigation globe; **not** persisted across power cycles) |
| `0x11` | save config |
| `0x12` | factory reset |
| `0x13` | reboot |
| `0x14` | mounting calibration (also clears the zero and resets the navigation globe) |
| `0x15` | start raw magnetometer capture (streams 0x06 packets; auto-stops after 180 s; samples only in Quat9 mode) |
| `0x16` | stop raw magnetometer capture |
| `0x17` + 8 or 10 bytes | anchor the navigation to a map view: `i32 latE6`, `i32 lonE6`, optional `i16 bearingX100`. **No PIN**, RAM only; also zeroes the orientation. See [Anchor](#anchor-command-0x17) |
| `0x18` | end the virtual CO₂ pulse now. **No PIN**, no arguments, RAM only. The reported ppm goes back to the real reading (or the 600 ppm fallback) on the next CO₂ tick (≤ 50 ms; the flags change, so the packet leaves at once) and the trigger falls by its hysteresis. The next breath starts a full new pulse. No pulse active: nothing happens. The GaiaSenses site sends it when the person closes a composition, so the remaining `virtualHoldMs` cannot reopen it |
| `0x20` + ASCII PIN | unlock (PIN bytes follow the opcode) |

Every opcode from `0x10` to `0x16` needs the connection to be unlocked (`0x20`) when the
write arrives; `0x17` and `0x18` do not (neither touches the stored config, and the site
never unlocks). Unknown opcodes are ignored. Arguments longer than 10
bytes drop the write.

Unlock is per connection and rate-limited: after 5 consecutive failed attempts the
connection's unlock requests are refused (even with the correct PIN) until 30 s
after the last failure. A successful unlock or a disconnect clears the streak. A wrong
PIN also re-locks a connection that was already unlocked.
The `0x20` write itself has no reply. To confirm it, read the config characteristic:
the read-only `0x37` (unlockState) reports the **reading** connection's state — 0 locked
(no PIN yet, or a wrong one), 1 unlocked, 2 locked out (the 30 s window above).

Commands get no response either (see the note under the UUID table): an unlock is
confirmed by `0x37` in the next config read, a saved config by reading it back after a reboot, and an anchor by
the NavPacket's `anchorSeq` changing.

## Config TLV (characteristic `...0004`)

A sequence of records `id u8 | len u8 | value (len bytes, little-endian)`.

Reading the TLV requires no PIN **by design**: any connected central may inspect
thresholds, rates, pins and the BLE name (the PIN itself is write-only and never
serialized). Only TLV writes and the sensitive commands (`0x10`–`0x16`) are gated by the
unlock.

Persistence (command `0x11`) stores this same TLV serialization in NVS — not a struct
dump — and loads it leniently (unknown ids and invalid values are skipped; the
cross-field rules are re-established on defaults), so a config saved by one firmware
version survives schema changes. The NVS also keeps the schema version the config was
saved with (`ver`: 9 since the band-pass slopes, 10 since the breath discriminators, 11 since
IMU auto-detection); it is read back only to migrate values whose default changed (v9: a
stored band-pass Q of 500, the old default, becomes 71; v10 only added registers; v11: any
`imuChip` saved before it becomes 3, automatic). The PIN and the mounting quaternion have no readable
TLV register and are persisted under their own NVS keys.

| id | type | default | field |
|---|---|---|---|
| 0x01 | u8 | 0 | orientationMode (0=Quat6 relative, 1=Quat9) |
| 0x02 | u8 | 50 | imuNotifyHz (10–200). Also sets the selected IMU's sample-rate divisor (1 kHz base on the MPU-9250, 1125 Hz on the ICM-20948), applied live; the notify throttle paces the exact rate |
| 0x03 | u8 | 0 | slerpAmount 0–100 (0=off) |
| 0x04 | u16 | 0 | accelLpAlphaX1000 — EMA on published accel counts (0=off/raw) |
| 0x05 | u8 | 0 | imuDlpfMode — anti-alias filter of the selected IMU; the index means different cut-offs per chip. 0 = auto (widest DLPF below the output Nyquist: 50 Hz → 20 Hz on the MPU-9250, 11.6 Hz on the ICM-20948: the ICM cut-offs sit just above the 0.47×rate guard, so it lands one index narrower than the MPU at the same rate), 1..7 force the index. MPU-9250 DLPF_CFG: 1=184, 2=92, 3=41, 4=20, 5=10, 6=5, 7=3600 Hz. ICM-20948 GYRO_DLPFCFG (gyro values; the accel cut-offs differ slightly and use the same index): 1=151.8, 2=119.5, 3=51.2, 4=23.9, 5=11.6, 6=5.7, 7=361.4 Hz |
| 0x06 | u8 | 2 | gyroFsSel — gyro full scale: 0=±250, 1=±500, 2=±1000, 3=±2000 dps (131/65.5/32.8/16.4 LSB/dps) |
| 0x07 | u16 | 50 | fusionGainX100 — AHRS feedback gain ×100 (0–500); 0 = gyroscope only, which also disables the rejection features |
| 0x08 | u8 | 10 | accelRejectionDeg — inclination disagreement above which the accelerometer is ignored (0–90; 0=off) |
| 0x09 | u8 | 10 | magRejectionDeg — heading disagreement above which the magnetometer is ignored (0–90; 0=off) |
| 0x0A | u8 | 5 | rejectionTimeoutS — recovery trigger timeout (0–60; 0 disables BOTH rejections) |
| 0x0B | u16 | 200 | biasRestThDpsX100 — rest detected when the rate deviates from its own low-passed value by less than this (1–2000) |
| 0x0C | u16 | 1000 | biasMaxDpsX100 — plausibility bound and clip for the gyro offset (1–5000); 1000 (= 10 °/s) leaves headroom over the zero-rate offset both chips specify (MPU-9250 ±5 °/s) |
| 0x0D | u8 | 4 | biasTauS — bias estimate time constant at rest, seconds (1–60) |
| 0x0E | u8 | 0 | quatSmoothMode — 0=off, 1=fixed slerp (uses 0x03), 2=1-euro filter (uses 0x0F/0x1C) |
| 0x0F | u16 | 100 | oneEuroFcMinX100 — 1-euro cut-off at rest, Hz ×100 (1–5000) |
| 0x10 | u8 | 1 | audioEnabled |
| 0x11 | u16 | 250 | audioFastAlphaX1000 — fast envelope weight; **adaptive detector only** (0x2D = 1) |
| 0x12 | u16 | 995 | audioSlowAlphaX1000 — slow baseline weight; **adaptive detector only** (0x2D = 1) |
| 0x13 | u16 | 3000 | debounceMs — minimum time between two breath fires, ms (both detectors; the config-app shows it in seconds) |
| 0x14 | u8 | 1 | potControlsThreshold — breath threshold source: 1 = potentiometer (ADC 0…4095 → −60…0 dBFS, linear, 0.5 dB hysteresis), 0 = fixed value 0x2B |
| 0x16 | u8 | 1 | audioBpfEnabled — breath band-pass (HP then LP) before the RMS/peak detector |
| 0x17 | u16 | 10 | audioHpHz (1–7000) |
| 0x18 | u16 | 71 | audioHpQX100 (10–2000). **The gain exactly at the cutoff, ×100, at any slope:** 71 = 0.71 = −3 dB (flat Butterworth), 100 = 0 dB, 500 = +14 dB resonant peak. It scales the highest-Q section of the Butterworth cascade. No effect at 6 dB/oct. Default 500 until schema v9; a stored 500 from an older save is migrated to 71 on load |
| 0x19 | u16 | 200 | audioLpHz (1–7000; must stay > audioHpHz — validated on the final state) |
| 0x1A | u16 | 71 | audioLpQX100 (10–2000), same meaning as 0x18 |
| 0x38 | u8 | 12 | audioHpSlopeDbOct — high-pass slope in dB/octave: **only 6, 12, 18, 24, 36 or 48** (Butterworth of order slope/6; any other value fails the whole write). 12 = one biquad, the pre-v9 filter. Each extra 12 dB/oct is one more second-order section per microphone |
| 0x39 | u8 | 12 | audioLpSlopeDbOct — low-pass slope, same values as 0x38 |
| 0x3A | u8 | 60 | breathCoherenceMaxX100 — breath discriminator (v10): the detector fires only while the left/right **coherence** of the band-passed microphones is BELOW this value / 100 (0–100). Sound from a distance reaches both microphones as the same wave (coherence ~1); a breath is turbulence, different at each port (~0). 100 = off. The live coherence is on the SensorsPacket |
| 0x3B | u16 | 154 | micSpacingMmX10 — centre-to-centre distance between the two microphones, 0.1 mm (1–2000). It sets the lags the coherence searches: ceil(spacing / 343 m/s × 16 kHz), at most 10. 154 = 15.4 mm, M1–M2 on the board (1 lag) |
| 0x3C | u16 | 120 | breathMinDurationMs — the fire condition (over the line and not coherent) must hold without a break this long, ms (0–2000; 0 = off). Rejects knocks and syllables; delays every fire by this much |
| 0x3D | u8 | 1 | breathStillOnly — 1: a breath fires only while the ball is held **still** (artists blow only on a still ball; turning it is navigating, and turning hands are loud). Nothing fires while the IMU says "moving", and a moving stretch restarts the duration (0x3C). 0 = off (moving is still reported) |
| 0x3E | u16 | 20 | stillMaxDps — moving = the NET angular speed above this, deg/s (1–2000): the bias-corrected angular-velocity vector averaged over 0x43, so hand tremor does not count (held in the hand: ~5 deg/s net) ... |
| 0x3F | u16 | 300 | stillMaxAccelMg — ... or the raw accelerometer magnitude, sample by sample, more than this away from 1 g, mg (10–4000): knocks, shakes |
| 0x42 | u16 | 300 | stillHoldMs — it counts as moving this long after the last sample that met 0x3E or 0x3F, ms (0–5000): the ball must be still this long before a breath can fire |
| 0x43 | u16 | 100 | stillWindowMs — time constant of the first-order average of the angular-velocity vector, ms (10–1000). 100: a 10 Hz tremor comes out ~6x smaller, a 60 deg/s turn reads as moving after ~40 ms |
| 0x1B | u16 | 300 | potEmaAlphaX1000 — potentiometer EMA (300 = legacy 0.3) |
| 0x1C | u16 | 20 | oneEuroBetaX1000 — 1-euro cut-off slope, Hz per dps ×1000 (0–10000) |
| 0x1D | u8 | 0 | accelHampelKX10 — Hampel spike filter on the published accel, k ×10 (0=off, ≤100) |
| 0x1F | u8 | 0 | audioRawStream — raw 2 kHz audio stream on/off (0/1). **Off by default:** ~4.3 kB/s and ~45 ms/s of air time while on. Only the spectrum view needs it |
| 0x1E | i16[12] | identity | magCal — ONE 24-byte record: hard iron x/y/z in 0.1 µT, then the soft-iron matrix row-major in 1/4096. Default = `0,0,0` + `4096,0,0, 0,4096,0, 0,0,4096` |
| 0x20 | u8 | 1 | co2Enabled |
| 0x22 | u16 | 5000 | co2StaleTimeoutMs |
| 0x23 | u16 | 2100 | virtualPeakPpm |
| 0x25 | u16 | 10000 | virtualHoldMs — how long the virtual pulse lasts, ms (0 = no pulse). The pulse starts on the breath itself: there is no delay register any more (0x24 is retired) |
| 0x26 | u8 | 0 | co2RawLogMode |
| 0x28 | u16 | 1000 | co2EmaAlphaX1000 — EMA over accepted readings (1000 = off) |
| 0x29 | u16 | 1200 | co2TriggerPpm — level at which the Co2Packet `trigger` flag rises (400–10000) |
| 0x2A | u16 | 50 | co2TriggerHystPpm — the flag falls at or below `co2TriggerPpm − this` (0–2000) |
| 0x2B | u16 | 3550 | breathThresholdNegDbX100 — fixed breath threshold, stored unsigned as −dBFS × 100 (0–9000; 3550 = −35.5 dBFS), in the scale of the active metric (0x2C). Used when 0x14 = 0. Absolute detector: the line; adaptive: how far the sound must rise above the slow baseline |
| 0x2C | u8 | 0 | breathMetric — level the detector measures: 0 = RMS, 1 = peak (0–1) |
| 0x2D | u8 | 0 | breathDetector — 0 = absolute (every 5 ms block, fires when **either** microphone passes the line), 1 = adaptive (every 3rd block, fast envelope − slow baseline of the louder microphone) (0–1) |
| 0x2E | u8 | 6 | breathRearmDb — the detector re-arms once the level falls below `threshold × 10^(−this/20)`, whole dB (0–20) |
| 0x2F | u16 | 50 | audioWindowMs — RMS and peak window of the microphone levels, ms (5–200), rounded to whole 5 ms I2S blocks; applied live |
| 0x30 | u8 | 2 | soundLedPin (valid output GPIOs only; 6–11 (flash) and nonexistent pins rejected) |
| 0x31 | u8 | 4 | co2LedPin (same validation as 0x30) |
| 0x32 | u16 | 2000 | co2AlertPpm |
| 0x34 | u8 | 3 | imuChip — which IMU is fitted: 0 = off (the bus is never probed), 1 = ICM-20948, 2 = GY-91 (MPU-9250, or the MPU-6500 some GY-91 boards carry: no magnetometer, so Quat6 only), 3 = automatic (the factory default: at boot the MPU family is probed first, read-only `WHO_AM_I` at `0x75`, then the ICM-20948, `0xEA` at `0x00` in bank 0; the chip found is **saved as 1 or 2**, so a read after that boot returns the chip, and auto stays 3 only when nothing answered). A manual choice probes only that chip. Range 0–3. Persisted in NVS; **takes effect after a reboot** (the driver is chosen once, at boot). Any value saved before NVS schema 11 loads as 3, so every ball updated to this firmware re-detects once |
| 0x35 | u8 | — | imuDetected — **READ-ONLY.** Sent by the firmware at the start of every config read; **absent from NVS**. Bits 0–1 = the `imuChip` value in force *at boot* (3 = automatic); bit 2 (`0x04`) = the sensor was actually found and set up; bit 3 (`0x08`) = its magnetometer answered (clear in Quat9 means the fusion is running 6-axis); bits 4–5 = the chip actually driven (1 = ICM-20948, 2 = GY-91; 0 = none came up), which is how automatic reports what it found. On the boot where automatic found a chip, bits 0–1 read 3 while `0x34` already reads that chip: that is not a pending reboot (a client compares `0x34` with bits 4–5 in that case). A config write that contains `0x35` fails as a whole, so a client must never include it. Comparing bits 0–1 with `0x34` tells "switched, reboot pending" apart from "sensor missing" |
| 0x37 | u8 | — | unlockState — **READ-ONLY.** Sent by the firmware at the start of every config read, right after `0x35` and before the registers (so it is in the first chunk of a long read, which the firmware builds for the reading connection; the later blob reads come from a value shared by every central); **absent from NVS**. The PIN state of the connection that is reading: 0 = locked (no PIN yet, or a wrong one, which also re-locks), 1 = unlocked (`0x20` accepted), 2 = locked out (5 wrong PINs; refused until 30 s after the last one). A config write that contains `0x37` fails as a whole. Read it right after `0x20` to confirm the PIN. Clients must find records by id, never by position |
| 0x44 | char[5–31] | — | firmwareVersion — **READ-ONLY.** The firmware's semver version in ASCII (e.g. `1.0.3`; local builds `1.0.0-dev`), sent at the **end** of every config read, after the registers: unlike `0x35`/`0x37` it is the same for every connection, so it may sit in a later chunk of a long read. **Absent from NVS**. A config read without it comes from firmware older than this record. A config write that contains `0x38` fails as a whole. The Config-App compares it with the latest `firmware-v*` release (see [Version query](#version-query-usb-serial) for the same value over USB) |
| 0x36 | u8 | 8 | magAxisRemap — mapping of the magnetometer axes onto the accel/gyro frame, 0–23 (index into a fixed table; default 8 = `+Y +X -Z`, i.e. out.x=+in.y, out.y=+in.x, out.z=-in.z). Applied live. The firmware publishes calibration-capture samples already remapped, so **changing it invalidates an existing 0x1E calibration** (remap first, calibrate after). Order: permutation groups lexicographic (XYZ, XZY, YXZ, YZX, ZXY, ZYX), then the four sign patterns whose product equals the permutation's parity, from `+++` with `+` before `-`, leftmost axis slowest; authority `Gaiaball/src/logic/MagAxisRemap.cpp` |
| 0x40 | char[≤16] | "Globo_1" | bleName |
| 0x41 | char[4] | "1234" | pin (write-only: never serialized/readable) |
| 0x50 | u8 | 0 | serialLogEnabled — USB serial logging master switch (default OFF: log formatting steals CPU) |
| 0x60 | u8 | 1 | navMode — 0 = off, 1 = mirror, 2 = joystick (0–2). A change resets the globe |
| 0x61 | u8 | 50 | navNotifyHz — NavPacket rate (10–200); the effective rate is imuNotifyHz / N, see [NavPacket](#navpacket-23-bytes-type-0x07-own-characteristic) |
| 0x62 | 8 bytes | −22905556, −47060833 | navRef — reference point shown at identity: `i32 latE6` (−90000000..90000000) then `i32 lonE6` (−180000000..180000000), degrees × 1e6 (default Campinas/SP). A change resets the globe and drops an active `0x17` anchor |
| 0x63 | u16 | 90 | joyMaxSpeedDegS — joystick speed at full tilt, deg/s (1–720) |
| 0x64 | u8 | 60 | joyFullAngleDeg — tilt that commands full speed (5–90) |
| 0x65 | u8 | 30 | joyCurveX10 — response exponent × 10 (10–40; 30 = cubic) |
| 0x66 | u8 | 20 | navStartDegS — mirror: globe speed that starts motion, deg/s (1–200) |
| 0x67 | u8 | 5 | navStopDegS — mirror: speed at or below which settling counts, deg/s (1–100; must stay < 0x66) |
| 0x68 | u16 | 420 | navStopMs — time continuously below the stop speed to declare settled (50–5000) |
| 0x69 | u16 | 10 | joyStartDegSX10 — joystick: commanded speed that starts motion, deg/s × 10 (1–2000) |
| 0x6A | u16 | 5 | joyStopDegSX10 — joystick: commanded speed that settles, deg/s × 10 (1–2000; must stay < 0x69) |

The magnetometer calibration (0x1E) is the only multi-value register: writes must be
exactly 24 bytes, and a record whose soft-iron **diagonal** contains a zero is rejected
(it would silently zero the magnetometer and make Quat9 unusable).

A full config read is now ~295 bytes with a release version: the read-only `0x35` and
`0x37` (3 bytes each), 282 bytes of serialized registers with the factory name, then `0x44`
(2 + 5–31 bytes). That is 330 bytes at most, with a 16-character BLE name (291 bytes of
registers) and a 31-byte version, in a 384-byte buffer. A central that cannot do a long
attribute read will truncate it; Web Bluetooth and NimBLE handle this transparently.

The two LED pins (0x30, 0x31) are additionally validated **as a set**: a write
whose resulting configuration puts both LED functions on the same GPIO is rejected
atomically (one pin = one function). Reserved ids, never to be reused: 0x21 (was
co2ChecksumVariant) and 0x27 (was co2Protocol) — both removed when the SC8-CO2-5K
datasheet fixed the frame format; 0x33 (was statusLedPin; removed with the legacy
LED command); 0x15 (was thresholdFixed, a u32 in RMS counts over the adaptive baseline;
replaced by the dBFS threshold 0x2B — this is the TLV id, not the command opcode 0x15);
0x24 (was virtualDelayMs: the virtual CO2 pulse now starts on the breath itself, so the
Co2Packet with the peak leaves on the same App loop).
Like any unknown id, a write that contains one of them is rejected whole, and the lenient
NVS load skips it. `0x35`, `0x37` and `0x44` are read-only status records, not configuration:
they have no NVS key and no write path.

Two more cross-field rules apply to the **resulting** state of a write, exactly like
`audioLpHz > audioHpHz`: `navStopDegS` (0x67) < `navStartDegS` (0x66), and
`joyStopDegSX10` (0x6A) < `joyStartDegSX10` (0x69). A write that would leave either pair
inverted or equal is rejected whole, so changing one half of a pair alone must respect the
stored value of the other. `navRef` (0x62) must be exactly 8 bytes with both coordinates
inside their range. All navigation registers are persisted by `0x11` like the rest; a
config loaded from NVS that breaks a pair falls back to that pair's defaults.

## Version query (USB serial)

The firmware version can also be read over the USB cable, with no BLE connection. The
Config-App uses this before a firmware update (specs/002-firmware-ota-update).

- Port: the CP2102 USB-UART, **115200 8N1**. The same port carries the serial log.
- Request: the line `GB?VER` ended by `\n` or `\r\n`. Other lines are ignored silently;
  a line longer than 32 bytes is dropped whole.
- Reply: `\r\nGB VER <version> PROTO <n>\r\n`, for example
  `\r\nGB VER 1.0.3 PROTO 1\r\n`. `<version>` is the same string as TLV `0x44` and `<n>`
  is the packet protocol version (`kProtocolVersion`). The leading CRLF starts the reply
  on a fresh line even when a log line was being printed.
- Always on: it does not depend on `serialLogEnabled` (`0x50`) and needs no PIN.
- The same line is also printed once at boot, right after `Serial.begin`.
- The App task reads at most 64 bytes per loop pass, so a flood on the port cannot starve
  the sensors.

A client reads lines and matches `^GB VER (\S{5,31}) PROTO (\d+)$`, ignoring log lines.
Firmware older than this query never answers; after 4 s the Config-App reports the version
as unknown.

## CO2 sensor protocol (UART1, 9600 8N1, listen-only)

The board's sensor is an **SC8-CO2-5K** (Shenzhen Shenchen Technology, often listed
as "YYS SC8"; KiCAD value `Sensor_CO2_SC8`): an NDIR sensor, 400–5000 ppm, that
**actively outputs one frame per second** after power-on. Per its datasheet
(SC8-CO2-5K V1.4, section 8), sending the sensor ANY query stops the active output
until the next power cycle — so the firmware opens UART1 **without a TX pin** and
never transmits.

A copy of the datasheet is kept at
[`datasheets/SC8-CO2-5K-v1.4.pdf`](datasheets/SC8-CO2-5K-v1.4.pdf) (source: the
OpenEnergyMonitor community upload, mirrored here because the original link may rot).

Active frame (16 bytes):

- `BYTE0 BYTE1` = `0x42 0x4D` (header).
- CO2 ppm = `BYTE6`·256 + `BYTE7` (big-endian).
- `BYTE15` = low byte of (`BYTE0` + `BYTE1` + … + `BYTE14`) — checksum.
- Golden vector (datasheet example): `42 4D 0C 51 09 A2 07 2B 01 35 05 81 20 08 00 AD`
  → 0x072B = **1835 ppm**.

The parser is byte-at-a-time and resyncs on the `42 4D` header after any corruption
or byte loss (the legacy firmware's CO2 path died permanently after one lost byte,
because it read fixed 16-byte windows with no realignment). `co2RawLogMode`
hex-dumps every received byte for bench captures.

## Euler convention (decoder side only, never on the wire)

Matches the legacy firmware: `qw = w`, `qx = y`, `qy = x`, `qz = -z`, then the
standard aerospace roll/pitch/yaw formulas on (qw, qx, qy, qz).

## Golden vectors (hex, byte order as transmitted)

The two NavPacket vectors are listed in [NavPacket golden vectors](#navpacket-golden-vectors), and the two `0x17` command vectors in [Anchor](#anchor-command-0x17).

ImuPacket (version 2): seq=258, timestampUs=0x0A0B0C0D, q=(1,0,0,0), acc=(1000,-500,151) mg
(from counts 8192, -4096, 1234), flags=0b1011 (quatValid+nineAxis+audioValid),
rms=(0.00, −20.00) dBFS, peak=(0.00, −6.02) dBFS (half-dB bytes 240, 200, 240, 228)

```
02 01 02 01 0D 0C 0B 0A 00 40 00 00 00 00 00 00 E8 03 0C FE 97 00 0B F0 C8 F0 E4
```

ImuPacket (version 2) with the breath bit: the same packet with flags=0b11011
(quatValid+nineAxis+audioValid+breath)

```
02 01 02 01 0D 0C 0B 0A 00 40 00 00 00 00 00 00 E8 03 0C FE 97 00 1B F0 C8 F0 E4
```

Co2Packet: seq=258, timestampMs=0x0A0B0C0D, ppm=1000, flags=0b101 (valid+virtualActive), ageS=7

```
01 02 02 01 0D 0C 0B 0A E8 03 05 07
```

SensorsPacket: seq=7, timestampMs=123456, rmsL=12345, rmsR=23456, threshold=100000,
potRaw=2048, flags=0b111, coherenceX100=0, breathGate=0, motionDps=0 (26 bytes since v10;
an older firmware sends the first 23, which decoders must still accept)

```
01 04 07 00 40 E2 01 00 39 30 00 00 A0 5B 00 00 A0 86 01 00 00 08 07 00 00 00
```

SensorsPacket with the breath bits: the same fields with flags=0b110111
(audioOk+audioEnabled+potControlsThreshold+metricPeak+adaptive; threshold=100000 is then
peak counts)

```
01 04 07 00 40 E2 01 00 39 30 00 00 A0 5B 00 00 A0 86 01 00 00 08 37 00 00 00
```

SensorsPacket with the v10 tail: flags=0b110111, coherence 0.42 (coherenceX100=42),
breathGate=0b0101 (over the line + moving), motionDps=35 (35.4 deg/s, rounded)

```
01 04 07 00 40 E2 01 00 39 30 00 00 A0 5B 00 00 A0 86 01 00 00 08 37 2A 05 23
```

DiagPacket: seq=1, uptimeS=0x00010203, imuHzX10=500, notifyHzX10=500, fifoOverflows=1,
i2sErrors=2, uartFrameErrors=3, freeHeapKb=200, minFreeHeapKb=150, flags=0b111,
ahrsFlags=0x11 (startup+biasAtRest), accelErrDeg=3, magErrDeg=12,
gyroBiasX100=(150,-75,0), connItvlMsX10=150 (15.0 ms)

```
01 03 01 00 03 02 01 00 F4 01 F4 01 01 00 02 00 03 00 C8 00 96 00 07 11 03 0C 96 00 B5 FF 00 00 96 00
```

MagChunkPacket: seq=9, timestampMs=0x01020304, count=2, flags=0, samples=(10,-20,30) and
(10.1,-20.1,30.1) µT (the remaining 84 bytes are zero)

```
01 06 09 00 04 03 02 01 02 00 64 00 38 FF 2C 01 65 00 37 FF 2D 01 …00
```
