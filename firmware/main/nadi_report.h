#pragma once

#include "esp_err.h"

/* Posts Nadi motion status to the laptop server once a second, and starts the
 * voice conversation when a fall is detected. */
esp_err_t nadi_report_start(void);
