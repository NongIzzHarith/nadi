# Nadi

**A wearable Physical AI first-aid coach that feels what your hands are doing.**  
Built at Physical AI Hackathon Malaysia 2026 (Agora × Espressif) on **ESP-Mosaico (ESP32-S31)**.

Everyone is told to pump CPR to *"Stayin' Alive"* — nobody remembers the tempo when someone actually collapses. On a hiking trail or rural road in Malaysia, help can be 15–45+ minutes away. Nadi clips to a backpack strap and moves to the rescuer's hand when it matters:

1. **Automatic fall detection & scene capture.** The 100 Hz BMI270 IMU detects free-fall (`<0.4 g`) → impact (`>2.5 g`) → 3 s of stillness. Nadi strobes the 6-LED Interaction Module as an SOS beacon, captures and uploads a JPEG scene photo from the Camera Module, and auto-starts an Agora voice session so the AI speaks first.
2. **Real-time CPR coaching (offline safety loop + cloud voice).** Strapped to the back of the rescuer's hand, Nadi counts compressions, measures live BPM (target: **100–120/min**), and detects pauses (`>2 s`). The MCU gives zero-latency feedback via screen (`LAJU SIKIT` / `BAGUS` / `PERLAHAN SIKIT` / `JANGAN BERHENTI!`), LEDs (teal / amber / red strobe), and vibration motor—even without internet. When the rescuer talks to Nadi, the Agora Conversational AI agent calls `get_rescue_status` over MCP and coaches from the real sensor numbers.
3. **Ranger / paramedic handover view.** A live web dashboard (`/`) displays live compression rate, push count, CPR duration, the fall scene photo, and a timestamped handover timeline.

## Pitch Deck

- [Nadi Pitch Deck (PDF)](docs/Nadi-Pitch-Deck.pdf)

## Architecture

```text
ESP-Mosaico (ESP32-S31)
  BMI270 100 Hz IMU    ── nadi_motion.c      push counting, BPM rate, >2 s pause buzz, fall FSM
  Interaction module   ── nadi_led.c         6 WS2812 LEDs (teal/amber/red/SOS; GPIO mode, no touch FSM)
  Camera module        ── nadi_camera.c      UYVY -> JPEG scene capture on fall detection
  CO5300 QSPI display  ── ui.c + display.c   480x480 LVGL UI (double-buffered 4-line DMA chunks)
  Agora WebRTC (WHIP)  ── BotStation + AEC   48 kHz full-duplex Opus + ES8311 DAC-ref AEC
        │ live status every 1 s (HTTPS keep-alive) + fall photo JPEG
        ▼
Server: server/server.mjs (Node 18+, zero dependencies, exposed via Cloudflare tunnel)
  POST /status         device telemetry ingest -> timeline & CPR verdict
  POST /photo          scene JPEG ingest
  POST /nadi/mcp       Custom MCP tool `get_rescue_status` for Agora Bot Station
  GET  /               live Ranger / Paramedic handover dashboard
```

## Hardware Engineering Highlight (ESP32-S31 DMA Optimization)

Running 48 kHz Opus WebRTC + ES8311 AEC + CO5300 QSPI display + HTTPS telemetry + 100 Hz IMU + RMT LEDs concurrently initially starved internal DMA RAM (`10.9 KB` free, `118+` SPI `ESP_ERR_NO_MEM` errors, crash right after WebRTC connected).

**Root cause & fix** ([patches/esp-mosaico-bsp-dma-and-psram.patch](patches/esp-mosaico-bsp-dma-and-psram.patch)):
- The QSPI LCD panel IO defaulted to `trans_queue_depth = 10` × 8-line chunks (`7,680 B`) with `psram_dma_direct = false`, holding up to **76.8 KB** of simultaneous internal DMA bounce buffers—and trapping **69.5 KB** in SPI `ret_queue` on the first failed chunk.
- Changing to `BSP_LCD_DMA_CHUNK_LINES = 4` (`3,840 B`) and `io_config.trans_queue_depth = 2` caps peak SPI DMA usage at **7.7 KB** (~70 KB recovered).
- Switching `mosaico_interact` to `MOSAICO_INTERACT_BUTTON_MODE_GPIO` (removing unused capacitive touch FSM/ISRs) and moving non-NVS task stacks (`mosaico_module_mgr`, `stream_messages`, `nadi_*`) to PSRAM stabilized active-call headroom at **~85–88 KB DMA free (`36–45 KB` largest block) with `0` `NO_MEM` errors** even under concurrent WebRTC + HTTPS keep-alive.

| Metric (measured live on ESP32-S31) | Before | After |
|---|---|---|
| SPI LCD `NO_MEM` errors | 17–118+ → crash | **`0`** |
| Pre-network DMA free (largest) | 120 KB (86 KB) | **190 KB (155 KB)** |
| Active WebRTC + HTTPS DMA free (largest) | 10.9 KB (5.9 KB) → crash | **85–88 KB (37–45 KB)** |

## Run It

### 1. Server (Node 18+, zero dependencies)

```sh
cd server
openssl rand -hex 16 > .mcp_key
./run.sh          # starts server.mjs on :8787 and a Cloudflare quick tunnel
```

Add `<tunnel-url>/nadi/mcp` (or `/mcp`) as a Custom MCP in **Agora Bot Station** (URL parameter `key` = contents of `.mcp_key`) and attach it to your bot.

### 2. Firmware (macOS, ESP-IDF pinned via `bootstrap.py`)

```sh
cd firmware
python3 scripts/bootstrap.py --install-idf
git -C third_party/esp-mosaico-bsp apply ../../patches/esp-mosaico-bsp-dma-and-psram.patch
cp sdkconfig.local.example sdkconfig.local   # add CONFIG_MYBOT_APP_ID and CONFIG_MYBOT_APP_CERT
# Set your tunnel (or LAN) URL in main/nadi_report.c and main/nadi_camera.c
bash scripts/idf.sh --preview set-target esp32s31
bash scripts/idf.sh build
bash scripts/idf.sh -p /dev/cu.usbmodemXXXX flash   # download mode: hold Boot, press Power
```

Pair the device in Agora Bot Station using the code shown on its screen.

## Tuning & Known Limits

- Thresholds live at the top of [`firmware/main/nadi_motion.c`](firmware/main/nadi_motion.c): push peak `0.30 g` above baseline (`300 ms` refractory), pause alert `2 s`, fall free-fall `<0.4 g` (`≥100 ms`) → impact `>2.5 g` → `3 s` stillness (`≤0.12 g` dev). Target CPR rate: `100–120/min`.
- Compression **rate and pauses** are measured; compression **depth** is not yet measured.
- Agora MCP is pull-based (the voice agent speaks pace feedback when asked); zero-latency proactive coaching runs locally via LEDs, screen, and vibration.
- **Prototype only. Not a certified medical device.**

## Credits

Firmware builds on [mosaico-BotStation](https://github.com/qiuyanli1990/mosaico-BotStation) (Agora × Espressif hackathon starter); see `firmware/SOURCE.md` and `firmware/THIRD_PARTY.md`. Nadi additions live in `firmware/main/nadi_*`, `firmware/main/ui.c`, `firmware/main/stream_messages.c`, `firmware/main/media.h`, `server/`, `patches/`, and `docs/`.
