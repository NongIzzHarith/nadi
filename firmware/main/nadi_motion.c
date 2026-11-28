#include "nadi_motion.h"

#include <math.h>
#include <string.h>

#include "bsp/imu.h"
#include "bsp/motor.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"
#include "esp_heap_caps.h"

static const char *TAG = "NADI";

/* All thresholds are first guesses; tune them from the NADI log lines. */
#define SAMPLE_MS            10      /* 100 Hz, matches the BMI270 default ODR */
#define BASELINE_ALPHA       0.02f   /* slow average (~0.5 s) removed from |a| */
#define PUSH_THRESHOLD_G     0.30f   /* |a| above baseline that counts as a push */
#define PUSH_REFRACTORY_MS   300     /* max ~200 pushes/min, ignores rebound */
#define RATE_WINDOW          4       /* intervals averaged for the rate */
#define START_PUSHES         3       /* pushes before we call it CPR */
#define PAUSE_MS             2000    /* no push for this long = paused */
#define END_MS               10000   /* no push for this long = CPR over */
#define PAUSE_BUZZ_EVERY_MS  1000

#define FREEFALL_G           0.40f
#define FREEFALL_MIN_MS      100
#define IMPACT_G             2.50f
#define IMPACT_WINDOW_MS     1000
#define STILL_WINDOW_MS      3000
#define STILL_MAX_DEV_G      0.12f
#define FALL_ALERT_HOLD_MS   30000

static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static nadi_motion_state_t s_state;

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

static void buzz(int ms)
{
    bsp_motor_set(true);
    vTaskDelay(pdMS_TO_TICKS(ms));
    bsp_motor_set(false);
}

static void publish(const nadi_motion_state_t *next)
{
    taskENTER_CRITICAL(&s_lock);
    s_state = *next;
    taskEXIT_CRITICAL(&s_lock);
}

void nadi_motion_get(nadi_motion_state_t *out)
{
    taskENTER_CRITICAL(&s_lock);
    *out = s_state;
    taskEXIT_CRITICAL(&s_lock);
}

typedef enum { FALL_IDLE, FALL_FREEFALL, FALL_AWAIT_IMPACT, FALL_AWAIT_STILL } fall_phase_t;

static void motion_task(void *arg)
{
    (void)arg;
    nadi_motion_state_t st = { .imu_ok = true };

    float baseline = 1.0f;
    bool above = false;
    int64_t last_push = 0;
    int64_t intervals[RATE_WINDOW] = {0};
    int interval_count = 0;
    int64_t last_buzz = 0;
    int64_t last_log = 0;

    fall_phase_t fall = FALL_IDLE;
    int64_t fall_t = 0;
    float still_min = 0, still_max = 0;
    int64_t fall_alert_at = 0;

    TickType_t wake = xTaskGetTickCount();
    while (true) {
        xTaskDelayUntil(&wake, pdMS_TO_TICKS(SAMPLE_MS));
        float ax, ay, az;
        if (bsp_imu_get_accel(&ax, &ay, &az) != ESP_OK) {
            continue;
        }
        const float mag = sqrtf(ax * ax + ay * ay + az * az);
        const int64_t t = now_ms();

        /* ---- CPR push detection: peaks above a slow baseline ---- */
        baseline += BASELINE_ALPHA * (mag - baseline);
        const float d = mag - baseline;
        if (!above && d > PUSH_THRESHOLD_G && (t - last_push) > PUSH_REFRACTORY_MS) {
            above = true;
            if (last_push > 0 && (t - last_push) < PAUSE_MS) {
                intervals[interval_count % RATE_WINDOW] = t - last_push;
                interval_count++;
            } else {
                interval_count = 0;      /* new run after a gap */
                st.pushes = 0;
                st.rate_per_min = 0;
            }
            last_push = t;
            st.pushes++;
            int n = interval_count < RATE_WINDOW ? interval_count : RATE_WINDOW;
            if (n > 0) {
                int64_t sum = 0;
                for (int i = 0; i < n; i++) sum += intervals[i];
                st.rate_per_min = (int)(60000 * n / sum);
            }
            ESP_LOGI(TAG, "push #%lu peak=%.2fg rate=%d/min", (unsigned long)st.pushes, d, st.rate_per_min);
        } else if (above && d < PUSH_THRESHOLD_G * 0.5f) {
            above = false;
        }

        const int64_t since_push = last_push ? t - last_push : INT64_MAX;
        if (st.pushes >= START_PUSHES && since_push < END_MS) {
            st.cpr_active = true;
            st.paused = since_push > PAUSE_MS;
            if (st.paused && (t - last_buzz) > PAUSE_BUZZ_EVERY_MS) {
                last_buzz = t;
                ESP_LOGW(TAG, "paused %lld ms", since_push);
                buzz(150);
            }
        } else if (st.cpr_active && since_push >= END_MS) {
            ESP_LOGI(TAG, "CPR run ended after %lu pushes", (unsigned long)st.pushes);
            st.cpr_active = false;
            st.paused = false;
            st.rate_per_min = 0;
            st.pushes = 0;
        }

        /* ---- Fall detection: free fall -> impact -> stillness ---- */
        switch (fall) {
        case FALL_IDLE:
            if (mag < FREEFALL_G) { fall = FALL_FREEFALL; fall_t = t; }
            break;
        case FALL_FREEFALL:
            if (mag >= FREEFALL_G) {
                fall = (t - fall_t) >= FREEFALL_MIN_MS ? FALL_AWAIT_IMPACT : FALL_IDLE;
                fall_t = t;
            }
            break;
        case FALL_AWAIT_IMPACT:
            if (mag > IMPACT_G) {
                ESP_LOGI(TAG, "fall: impact %.2fg, checking stillness", mag);
                fall = FALL_AWAIT_STILL; fall_t = t; still_min = still_max = mag;
            } else if (t - fall_t > IMPACT_WINDOW_MS) {
                fall = FALL_IDLE;
            }
            break;
        case FALL_AWAIT_STILL:
            if (t - fall_t < 300) break;            /* let the impact settle */
            if (mag < still_min) still_min = mag;
            if (mag > still_max) still_max = mag;
            if (still_max - still_min > STILL_MAX_DEV_G) {
                ESP_LOGI(TAG, "fall: moving again, not a fall");
                fall = FALL_IDLE;
            } else if (t - fall_t > STILL_WINDOW_MS) {
                ESP_LOGW(TAG, "FALL DETECTED");
                st.fall_alert = true;
                fall_alert_at = t;
                fall = FALL_IDLE;
                buzz(600);
            }
            break;
        }
        if (st.fall_alert && (st.cpr_active || t - fall_alert_at > FALL_ALERT_HOLD_MS)) {
            st.fall_alert = false;
        }

        if (t - last_log > 1000) {
            last_log = t;
            ESP_LOGD(TAG, "|a|=%.2f base=%.2f cpr=%d paused=%d rate=%d", mag, baseline,
                     st.cpr_active, st.paused, st.rate_per_min);
        }
        publish(&st);
    }
}

esp_err_t nadi_motion_start(void)
{
    esp_err_t err = bsp_imu_init();
    if (err == ESP_OK) {
        const bsp_imu_config_t cfg = BSP_IMU_CONFIG_DEFAULT();
        err = bsp_imu_start(&cfg);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "motion sensor start failed: %s", esp_err_to_name(err));
        nadi_motion_state_t st = { .imu_ok = false };
        publish(&st);
        return err;
    }
    if (bsp_motor_init() != ESP_OK) {
        ESP_LOGW(TAG, "vibration motor unavailable");
    }
    BaseType_t ok = xTaskCreateWithCaps(motion_task, "nadi_motion", 4096, NULL, tskIDLE_PRIORITY + 3, NULL, MALLOC_CAP_SPIRAM);
    ESP_LOGI(TAG, "motion sensor running at 100 Hz");
    return ok == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
