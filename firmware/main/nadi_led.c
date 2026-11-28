#include "nadi_led.h"

#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"
#include "esp_heap_caps.h"
#include "led_strip.h"
#include "mosaico_matrix_led.h"
#include "mosaico_module_interact.h"
#include "mosaico_module_mgr.h"
#include "nadi_motion.h"

static const char *TAG = "NADI_LED";

#define FRAME_MS 50          /* 20 fps */
#define BRIGHT 60            /* base level, 0-255 */

/* Two possible light boards: the Interaction Module (6 LEDs) or the 8x8 matrix. */
static mosaico_interact_handle_t s_interact;
static led_strip_handle_t s_matrix;

static uint32_t s_last_rgb = 0xFFFFFFFF;

static void fill(uint8_t r, uint8_t g, uint8_t b)
{
    const uint32_t rgb = (r << 16) | (g << 8) | b;
    if (rgb == s_last_rgb) return;      /* skip identical frames: less bus and DMA traffic */
    s_last_rgb = rgb;
    if (s_interact) {
        mosaico_interact_led_fill(s_interact, (mosaico_interact_rgb_t){ r, g, b });
        return;
    }
    for (int x = 0; x < MOSAICO_MATRIX_LED_WIDTH; x++)
        for (int y = 0; y < MOSAICO_MATRIX_LED_HEIGHT; y++)
            mosaico_matrix_led_set_pixel(s_matrix, x, y, r, g, b);
    led_strip_refresh(s_matrix);
}

/* SOS pattern: alternate halves (Interaction) or a first-aid cross (matrix). */
static void sos(bool phase)
{
    s_last_rgb = 0xFFFFFFFF;
    if (s_interact) {
        mosaico_interact_rgb_t c[MOSAICO_INTERACT_LED_COUNT];
        for (int i = 0; i < (int)MOSAICO_INTERACT_LED_COUNT; i++) {
            bool on = (i < 3) == phase;
            c[i] = on ? (mosaico_interact_rgb_t){ 255, 255, 255 } : (mosaico_interact_rgb_t){ 255, 0, 0 };
        }
        mosaico_interact_led_write(s_interact, c, MOSAICO_INTERACT_LED_COUNT);
        return;
    }
    for (int x = 0; x < 8; x++)
        for (int y = 0; y < 8; y++) {
            bool on = (x >= 3 && x <= 4) || (y >= 3 && y <= 4);
            uint8_t v = phase ? 180 : 0;
            mosaico_matrix_led_set_pixel(s_matrix, x, y, on ? 180 : 0, on ? v : 0, on ? v : 0);
        }
    led_strip_refresh(s_matrix);
}

static bool find_board(void)
{
    mosaico_interact_config_t ic = MOSAICO_INTERACT_DEFAULT_CONFIG();
    ic.led_brightness = 255;          /* we scale colours ourselves */
    /* Nadi only drives the 6 LEDs; skip capacitive touch FSM/ISR & internal RAM. */
    ic.button_mode = MOSAICO_INTERACT_BUTTON_MODE_GPIO;
    if (mosaico_interact_open(&ic, &s_interact) == ESP_OK) {
        ESP_LOGI(TAG, "using Interaction Module LEDs");
        mosaico_interact_led_clear(s_interact);
        return true;
    }
    s_interact = NULL;

    const mosaico_module_mgr_claim_config_t claim = {
        .expected_type = MOSAICO_BOARD_TYPE_MATRIX_LED,
        .slot = MOSAICO_MODULE_MGR_SLOT_AUTO,
        .timeout_ms = 1000,
    };
    mosaico_module_lease_t lease;
    if (mosaico_module_mgr_claim(&claim, &lease) != ESP_OK) return false;
    if (mosaico_matrix_led_new((bsp_subboard_slot_t)lease.slot, &s_matrix) != ESP_OK) {
        mosaico_module_mgr_release(&lease);
        return false;
    }
    led_strip_clear(s_matrix);
    ESP_LOGI(TAG, "using 8x8 matrix LED board");
    return true;
}

static void led_task(void *arg)
{
    (void)arg;
    while (!find_board()) {
        vTaskDelay(pdMS_TO_TICKS(2000));    /* keep looking; a board may be plugged in later */
    }

    uint32_t last_pushes = 0;
    float flash = 0;                         /* 1.0 right after a push, fades to 0 */
    while (true) {
        nadi_motion_state_t m;
        nadi_motion_get(&m);
        const int64_t t = esp_timer_get_time() / 1000;

        if (m.fall_alert) {
            sos((t / 120) % 2 == 0);          /* strobe so rescuers can find the person */
        } else if (m.cpr_active && m.paused) {
            fill((t / 250) % 2 == 0 ? 200 : 0, 0, 0);   /* red, 2 Hz: "don't stop" */
        } else if (m.cpr_active) {
            if (m.pushes != last_pushes) flash = 1.0f;
            const bool good = m.rate_per_min >= 100 && m.rate_per_min <= 120;
            const uint8_t lv = (uint8_t)(200 * flash);
            if (good) fill(0, lv, lv / 2); else fill(lv, lv * 2 / 3, 0);  /* teal ok, amber off-pace */
            flash *= 0.80f;
        } else {
            float ph = (float)(t % 2000) / 2000.0f;     /* idle: slow dim teal breathing */
            uint8_t lv = (uint8_t)(BRIGHT / 2 * (ph < 0.5f ? ph * 2 : (1 - ph) * 2)) & 0xFC;  /* coarse steps */
            fill(0, lv, lv / 2);
        }
        last_pushes = m.pushes;
        vTaskDelay(pdMS_TO_TICKS(FRAME_MS));
    }
}

esp_err_t nadi_led_start(void)
{
    esp_err_t err = mosaico_module_mgr_init(NULL);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "module manager init failed: %s", esp_err_to_name(err));
        return err;
    }
    BaseType_t ok = xTaskCreateWithCaps(led_task, "nadi_led", 4096, NULL, tskIDLE_PRIORITY + 1, NULL, MALLOC_CAP_SPIRAM);
    return ok == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
