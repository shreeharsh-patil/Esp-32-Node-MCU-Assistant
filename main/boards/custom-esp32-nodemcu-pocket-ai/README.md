# ESP32 NodeMCU Shreeharsh Assistant

Unique identity: `custom-esp32-nodemcu-pocket-ai`. Target: classic `esp32`,
ESP32-WROOM-32, at least 4 MB flash, PSRAM disabled. This is an official XiaoZhi
source port; it retains the upstream application and Opus pipeline. The
conversation variant enables `CONFIG_POCKET_CUSTOM_BACKEND=y`: authenticated
discovery and WSS go to your Vercel backend. Gemini keys remain on Vercel.
See [backend deployment](../../../backend/README.md).

Build with ESP-IDF 6.1 (upstream minimum 6.0.1; 5.x unsupported):

```powershell
$env:IDF_TOOLS_PATH='D:\Espressif\tools'
$env:PYTHONUTF8='1'
. 'D:\Espressif\esp-idf-v6.1\export.ps1'
python scripts/build.py custom-esp32-nodemcu-pocket-ai --name custom-esp32-nodemcu-pocket-ai --language en-US --wake-word disabled --zip
```

For independent audio/display tests, select
`--name custom-esp32-nodemcu-pocket-ai-diagnostics`. That build initializes the
same hardware and upstream Opus pipeline, with Wi-Fi/cloud disabled.

| Peripheral | Connections |
|---|---|
| ST7789 | 3V3 VCC/BLK; SCK18, MOSI23, CS13, DC27, reset14 |
| INMP441 | 3V3; BCLK26, WS25, SD34, L/R to GND |
| MAX98357A | verified USB 5V/VIN; BCLK26, WS25, DIN22 |
| PTT | BOOT GPIO0; optional external GPIO32 by changing `POCKET_PTT_GPIO` |
| Speaker | 8 ohms / 0.5 W, between SPK+ and SPK- |

All peripherals share ground. Check VIN voltage and the amplifier breakout's
SD/MODE bias before applying power. See [electrical notes](../../../docs/pocket/WIRING.md).

The 240x280 glass now renders in **280x240 landscape**. Hardware axis exchange
moves the centered ST7789 RAM inset to X=20, Y=0. RGB order, inversion and
SPI mode 0 are retained. SPI now runs at 10 MHz, with a 120 ms reset recovery
wait and a full controller-RAM black clear before display-on. Set `POCKET_LANDSCAPE_FLIPPED` to `1` in
`config.h` for the opposite landscape direction. GPIO wiring is unchanged.
Panel orientation and borders still require observation on the physical display.
BLK has no software control because it is wired to 3V3.
See [display artifact diagnosis and test procedure](../../../docs/pocket/DISPLAY_ARTIFACTS.md).
Serial `displaytest` runs ten full-screen patterns for three seconds each, then
restores the previous face/clock. `display black` and `display white` hold a solid
screen; `home` or `clock` exits. The offline diagnostics variant runs this
sequence once after its boot animation. Normal firmware never runs it automatically.

I2S0 owns paired RX/TX channels at 16 kHz, Philips 32-bit stereo, 64 BCLK edges
per WS period. Both channels share identical clocks; GPIO34's left slot is
converted to mono PCM16. Playback duplicates the mono output into both slots.
The upstream resampler handles server Opus rates such as 24 kHz. Hardware clocks
remain running with zero-filled TX DMA while idle; conversation is half duplex.

Conversation firmware defaults to hands-free automatic listening after Wi-Fi
and the custom backend are ready. The board enters upstream AutoStop mode; Gemini
detects the end of a spoken question, and upstream resumes capture after the
reply playback drains. Idle channel closures reopen automatically, with failed
attempts backed off from 2 seconds to 60 seconds. Setup, playback,
offline periods and manual recordings do not trigger automatic opens. The lite
engine streams microphone audio through your backend to Gemini while Listening. This is server
speech detection, not an on-device wake word.

You can interrupt a reply by speaking over it. This board has no echo
cancellation, so the firmware learns how loud the speaker is at the microphone
during the first half second of each reply, then stops the reply only for a
voice clearly above that echo. The first fraction of a second of your sentence
is not sent. If replies cut themselves off, send serial `bargein off`;
`bargein on` turns it back on, and reboot defaults to on. If your voice does not
interrupt, lower the volume or move the microphone away from the speaker.
The serial log prints the learned `echo coupling` after each reply. Serial `handsfree off` (or `stop`) pauses
automatic listening; `handsfree on` resumes. Reboot defaults to on. Offline
diagnostic firmware keeps manual controls and never auto-connects.

### Modes

Say for example "work mode on", "study mode on", "music mode on" or "good night".
The face puts on a costume: `work` (tied ribbon, laptop), `study` (glasses, book),
`music` (headphones), `sleep`, `workout`, `cooking`, `party`, `chill`, `coffee`,
`gaming`. "Mode off" returns to `normal`. Headphones also appear while a tune plays.

Work mode is silent: the backend discards every reply until it hears "work mode
off" or "work mode disable" (also in Hindi, Hinglish and Marathi). To hear that
phrase it must keep listening, so room audio still goes to Gemini and uses quota.
Stop the conversation with BOOT if you do not want that. A mode survives a
reconnect but not a restart.

Serial `mode NAME` tests a costume without voice. Costumes are drawn from shapes
in `costume.h`; preview them on a PC with `scripts/pocket_ui_sim`
(`pocket_costume_sim`) and `scripts/pocket_costume_preview.py`.

Optional PTT uses a 35 ms debounce, a 2.5-second startup delay, and requires a released
button before arming. GPIO0 is never driven. Release BOOT before power-on/reset
and while flashing. Maximum button/serial listening duration is 30 seconds.

Normal output defaults to 80% of a quadratic software volume control, with saved
volume preferences retained. An absolute 80% full-scale peak cap applies, including MCP requests
for 100%. This is a digital limit, not a measured speaker wattage guarantee.
Spoken audio has a twofold software boost with a soft peak limiter under that
same cap. The owner has set the saved volume to 100 after finding 80 too quiet.
There is no automatic test tone at boot.

Audio repair diagnostics: `tone` uses a 300 ms, 440 Hz waveform at a fixed,
temporary low gain, then restores the saved volume. `tone long` plays for five
seconds with approximately 16 times the PCM amplitude, still through the same
absolute output cap. Both tests restore volume without writing settings.
The capture utility accepts `--command tone-long` for the extended test.
The owner-requested `tone loud` uses an 80% digital gain/cap for five seconds,
approximately ten times the sample amplitude of `tone long`. The waveform peaks
around 59% of PCM full scale; the 80% cap is not a measured loudness percentage.
After clear tone playback, the owner also approved this higher gain for normal
voice playback. The short and long quiet test commands keep their 8% cap.
Test tones do not persist volume changes or run automatically at boot.
Use `--command tone-loud` with the capture utility.
`mic` measures five seconds
of capture; the serial utility can export PCM to WAV using a temporary
921600-baud handshake and 512 B scratch buffer. The normal console returns to
115200 baud. `testaudio` retains the upstream Opus replay test. See
[audio repair and acceptance](../../../docs/pocket/AUDIO_REPAIR.md).

The single factory application occupies `0x10000..0x400000`. OTA firmware writes
are disabled in both discovery and manual update paths. Custom discovery returns
audio configuration and server time; there is no official activation or fallback
to stale vendor MQTT settings. There is no stock-board OTA identity or assets
partition. USB flashing is required for updates.

The upstream SPI/LVGL display driver supplies a single 280x20 RGB565 strip
(11,200 bytes). The companion uses a fixed set of rounded LVGL objects, a pure
black background with peach features, natural blinks/glances and bounded 512-byte captions.
The separate `face_animation.h` engine uses monotonic time, smooth attack/release
audio envelopes and no heap allocation. Listening eyes use actual mic RMS;
speaking mouths use PCM accepted by I2S with a 100 ms stale-sample timeout.
This is amplitude animation with bounded DMA latency, not phoneme lip sync or
proof of acoustic playback. See [UI design and validation](../../../docs/pocket/COMPANION_UI.md).
For Wi-Fi use the conversation build. The `Shreeharsh Assistant` setup hotspot is WPA2
protected with password `Shreeharsh1757`; its key and `http://192.168.4.1`
instructions alternate on the screen.
The form also requires your production HTTPS origin and URL-safe 32-128 character
device token. Settings are saved after DHCP and NVS readback. Missing backend
settings open setup on migration while retaining saved Wi-Fi. Provider keys
are never sent to the ESP32. `setup` reopens
provisioning; `wifi-reset CONFIRM` clears Wi-Fi only. See
[fixes and phone steps](../../../docs/pocket/DISPLAY_WIFI_FIX.md).
Speech models, heavy
emoji/GIF assets, dynamic glyph push, AEC, camera, Bluetooth, touch, and battery
features are disabled. Non-Latin glyphs outside the compiled basic font may be
unavailable. Voice/model/instructions are your Vercel environment settings.

See [getting started](../../../POCKET_README.md),
[hardware tests](../../../docs/pocket/HARDWARE_TESTS.md), and
[source analysis](../../../docs/pocket/SOURCE_ANALYSIS.md).
Compilation is not hardware or real-provider acceptance testing.
