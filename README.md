# Nadi

A first-aid coach that sees what your hands are doing. Built at Physical AI Hackathon Malaysia 2026 (Agora x Espressif) on the ESP-Mosaico.

On a hiking trail, help can be hours away. Nadi clips to a backpack strap and moves to the rescuer's hand when it matters:

1. **Fall detected** (drop, impact, then stillness). The LEDs strobe so rescuers can find the person, the camera sends one scene photo, and the Nadi voice agent starts talking on its own.
2. **CPR coaching.** Strapped to the back of the rescuer's hand, the motion sensor counts every push, measures the rate and catches pauses. The device reacts instantly (screen, LEDs, vibration), and the Agora voice agent coaches from the real numbers ("Laju sikit", "Jangan berhenti").
3. **Ranger view.** A live dashboard shows rate, push count, CPR time, the scene photo and a handover timeline for the paramedics.

## How it works

```
ESP-Mosaico (ESP32-S31)
  BMI270 motion sensor ── nadi_motion.c  push counting, rate, pauses, fall pattern
  Interaction module   ── nadi_led.c     6 LEDs: push flash, red pause, SOS strobe
  Camera module        ── nadi_camera.c  one JPEG on a fall
  Agora voice (WHIP)   ── BotStation     mic + speaker <-> Agora Conversational AI
        │ status every 1 s (HTTP, same Wi-Fi)
        ▼
Laptop: server/server.mjs
  /status   device telemetry in
  /mcp      MCP tool get_rescue_status for the Agora agent (Bot Station Custom MCP)
  /         live ranger dashboard
```

The safety loop (counting, pause warning, fall detection) runs on the device and works without internet. Agora carries the conversation: the agent calls `get_rescue_status` over MCP so its coaching follows the rescuer's actual hands.

## Run it

**Server** (Node 18+, no dependencies):

```sh
cd server
openssl rand -hex 16 > .mcp_key
./run.sh          # starts server.mjs on :8787 and a Cloudflare quick tunnel
```

Add the tunnel URL + `/mcp` as a Custom MCP in Agora Bot Station (URL parameter `key` = contents of `.mcp_key`) and attach it to your bot.

**Firmware** (macOS, see `firmware/README.md` for the full toolchain notes):

```sh
cd firmware
python3 scripts/bootstrap.py --install-idf
git -C third_party/esp-mosaico-bsp apply ../../patches/mosaico_module_mgr-psram-stacks.patch
cp sdkconfig.local.example sdkconfig.local   # add CONFIG_MYBOT_APP_ID and CONFIG_MYBOT_APP_CERT
# set your laptop's LAN address in main/nadi_report.c and main/nadi_camera.c
bash scripts/idf.sh --preview set-target esp32s31
bash scripts/idf.sh build
bash scripts/idf.sh -p /dev/cu.usbmodemXXXX flash   # device in download mode: hold Boot, press Power
```

Pair the device in Bot Station with the code on its screen.

## Tuning

Thresholds live at the top of `firmware/main/nadi_motion.c`. Push detection uses peaks above a slow baseline of total acceleration (0.30 g, 300 ms refractory); a fall is free fall under 0.4 g, impact over 2.5 g, then 3 s of stillness. Rate target is 100 to 120 per minute.

## Known limits

- Depth is not measured; rate and rhythm are.
- The voice call and extra TLS traffic compete for DMA memory on the device, so telemetry goes to the laptop over plain HTTP on the local network and task stacks live in PSRAM.
- Prototype only. Not a medical device.

## Credits

The firmware starts from [mosaico-BotStation](https://github.com/qiuyanli1990/mosaico-BotStation), the Agora MyBot demo for ESP-Mosaico shared for the hackathon; see `firmware/SOURCE.md` and `firmware/THIRD_PARTY.md`. Nadi's additions are the `nadi_*` files, the screen changes in `main/ui.c`, the server and the patch in `patches/`.
