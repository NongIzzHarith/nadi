#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

/* Nadi motion: reads the on-board BMI270 and turns raw acceleration into
 * CPR push counts and fall events. Runs in its own task at 100 Hz. */

typedef struct {
    bool imu_ok;          /* false if the motion sensor failed to start */
    bool cpr_active;      /* pushes seen recently */
    bool paused;          /* CPR was active but no push for PAUSE_MS */
    int rate_per_min;     /* average of the last few push intervals, 0 if unknown */
    uint32_t pushes;      /* pushes in the current CPR run */
    bool fall_alert;      /* drop -> impact -> still pattern detected */
} nadi_motion_state_t;

esp_err_t nadi_motion_start(void);
void nadi_motion_get(nadi_motion_state_t *out);
