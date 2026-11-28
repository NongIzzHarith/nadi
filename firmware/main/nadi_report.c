#include "nadi_report.h"

#include <stdio.h>
#include <string.h>

#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"
#include "nadi_motion.h"
#include "nadi_camera.h"
#include "network.h"
#include "session.h"

static const char *TAG = "NADI_RPT";

/* Public address of the laptop's Nadi server (cloudflared quick tunnel).
 * If the tunnel restarts it gets a new name: update this and reflash. */
/* Cloudflare quick tunnel to the laptop's Nadi server; works across any Wi-Fi
 * (including client-isolated guest networks). Update if cloudflared restarts. */
#define NADI_STATUS_URL "https://earthquake-engines-assignments-reputation.trycloudflare.com/status"
#define REPORT_EVERY_MS 1000

static bool s_snap_requested;
static char s_resp_buf[128];
static size_t s_resp_len;

static esp_err_t http_ev(esp_http_client_event_t *evt)
{
    if (evt->event_id == HTTP_EVENT_ON_DATA && evt->data && evt->data_len > 0) {
        size_t avail = sizeof(s_resp_buf) - 1 - s_resp_len;
        size_t copy = (size_t)evt->data_len < avail ? (size_t)evt->data_len : avail;
        if (copy > 0) {
            memcpy(s_resp_buf + s_resp_len, evt->data, copy);
            s_resp_len += copy;
            s_resp_buf[s_resp_len] = '\0';
        }
        if (strstr(s_resp_buf, "\"snap\":true") != NULL) {
            s_snap_requested = true;
        }
    }
    return ESP_OK;
}

static esp_http_client_handle_t make_client(void)
{
    esp_http_client_config_t cfg = {
        .url = NADI_STATUS_URL,
        .method = HTTP_METHOD_POST,
        .timeout_ms = 5000,
        .buffer_size = 1024,
        .buffer_size_tx = 1024,
        .keep_alive_enable = true,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .event_handler = http_ev,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (c) {
        esp_http_client_set_header(c, "Content-Type", "application/json");
    }
    return c;
}

static void report_task(void *arg)
{
    (void)arg;
    esp_http_client_handle_t client = NULL;
    bool prev_fall = false;
    int failures = 0;
    char body[192];

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(REPORT_EVERY_MS));
        nadi_motion_state_t m;
        nadi_motion_get(&m);

        /* A fall wakes the voice agent so Nadi speaks first. */
        if (m.fall_alert && !prev_fall) {
            nadi_camera_snap();         /* scene photo first, while the call is not using memory */
            if (!session_requested()) {
                ESP_LOGW(TAG, "fall detected: starting the Nadi conversation");
                session_request(true);
            }
        }
        prev_fall = m.fall_alert;
        static int heap_tick;
        if (++heap_tick % 5 == 0) {
            ESP_LOGI(TAG, "heap internal=%u (largest %u) dma=%u (largest %u)",
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                     (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                     (unsigned)heap_caps_get_free_size(MALLOC_CAP_DMA),
                     (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_DMA));
        }

        if (!network_is_connected() || !network_time_ready()) {
            continue;
        }
        if (!client && !(client = make_client())) {
            continue;
        }
        int n = snprintf(body, sizeof(body),
                         "{\"imu_ok\":%s,\"cpr_active\":%s,\"paused\":%s,\"rate_per_min\":%d,"
                         "\"pushes\":%lu,\"fall_alert\":%s}",
                         m.imu_ok ? "true" : "false", m.cpr_active ? "true" : "false",
                         m.paused ? "true" : "false", m.rate_per_min, (unsigned long)m.pushes,
                         m.fall_alert ? "true" : "false");
        s_resp_len = 0;
        s_resp_buf[0] = '\0';
        s_snap_requested = false;
        esp_http_client_set_post_field(client, body, n);
        esp_err_t err = esp_http_client_perform(client);
        if (err != ESP_OK) {
            if (++failures % 10 == 1) {
                ESP_LOGW(TAG, "status post failed: %s", esp_err_to_name(err));
            }
            esp_http_client_cleanup(client);   /* rebuild the connection next time */
            client = NULL;
        } else {
            failures = 0;
            if (s_snap_requested) {
                s_snap_requested = false;
                ESP_LOGI(TAG, "remote scene photo requested by ranger");
                nadi_camera_snap();
            }
        }
    }
}

esp_err_t nadi_report_start(void)
{
    BaseType_t ok = xTaskCreateWithCaps(report_task, "nadi_report", 12288, NULL, tskIDLE_PRIORITY + 2, NULL, MALLOC_CAP_SPIRAM);
    return ok == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
