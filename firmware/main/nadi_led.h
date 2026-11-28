#pragma once

#include "esp_err.h"

/* Drives the 8x8 LED board from Nadi motion state: push flashes, red pause
 * warning, SOS strobe after a fall. Waits quietly if no board is fitted. */
esp_err_t nadi_led_start(void);
