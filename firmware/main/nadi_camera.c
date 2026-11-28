#include "nadi_camera.h"

#include <string.h>

#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_jpeg_enc.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mosaico_module_camera.h"

static const char *TAG = "NADI_CAM";

/* Same server as nadi_report.c; keep the two in sync if the tunnel changes. */
#define NADI_PHOTO_URL "https://earthquake-engines-assignments-reputation.trycloudflare.com/photo"
#define JPEG_QUALITY 60
#define WARMUP_FRAMES 4          /* let auto-exposure settle */

static esp_err_t upload(const uint8_t *jpg, int len)
{
    esp_http_client_config_t cfg = {
        .url = NADI_PHOTO_URL,
        .method = HTTP_METHOD_POST,
        .timeout_ms = 8000,
        .buffer_size = 1024,
        .buffer_size_tx = 2048,
        .crt_bundle_attach = esp_crt_bundle_attach,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (!c) return ESP_ERR_NO_MEM;
    esp_http_client_set_header(c, "Content-Type", "image/jpeg");
    esp_http_client_set_post_field(c, (const char *)jpg, len);
    esp_err_t err = esp_http_client_perform(c);
    int status = esp_http_client_get_status_code(c);
    esp_http_client_cleanup(c);
    if (err == ESP_OK && status != 200) err = ESP_FAIL;
    return err;
}

void nadi_camera_snap(void)
{
    mosaico_camera_handle_t cam = NULL;
    uint8_t *jpg = NULL;
    jpeg_enc_handle_t enc = NULL;

    mosaico_camera_config_t cfg = MOSAICO_CAMERA_DEFAULT_CONFIG();   /* UYVY, left slot auto */
    esp_err_t err = mosaico_camera_new(&cfg, &cam);
    if (err == ESP_OK) err = mosaico_camera_open(cam);
    if (err == ESP_OK) err = mosaico_camera_start_stream(cam);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "camera unavailable: %s", esp_err_to_name(err));
        goto done;
    }
    mosaico_camera_discard_frames(cam, WARMUP_FRAMES);

    mosaico_camera_frame_t f;
    if ((err = mosaico_camera_get_frame(cam, &f)) != ESP_OK) {
        ESP_LOGW(TAG, "no frame: %s", esp_err_to_name(err));
        goto done;
    }
    if (f.bytes_per_line && f.bytes_per_line != f.width * 2) {
        ESP_LOGW(TAG, "padded rows (%lu bytes for %lu px) not supported", (unsigned long)f.bytes_per_line, (unsigned long)f.width);
        mosaico_camera_return_frame(cam, &f);
        goto done;
    }

    jpeg_enc_config_t ec = DEFAULT_JPEG_ENC_CONFIG();
    ec.width = f.width;
    ec.height = f.height;
    ec.src_type = JPEG_PIXEL_FORMAT_CbYCrY;
    ec.subsampling = JPEG_SUBSAMPLE_422;
    ec.quality = JPEG_QUALITY;
    const int cap = f.width * f.height;          /* generous for q60 */
    jpg = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int out_len = 0;
    if (jpg && jpeg_enc_open(&ec, &enc) == JPEG_ERR_OK &&
        jpeg_enc_process(enc, (const uint8_t *)f.data, f.size, jpg, cap, &out_len) == JPEG_ERR_OK) {
        mosaico_camera_return_frame(cam, &f);
        ESP_LOGI(TAG, "photo %lux%lu -> %d bytes, uploading", (unsigned long)f.width, (unsigned long)f.height, out_len);
        err = upload(jpg, out_len);
        ESP_LOGI(TAG, "upload %s", err == ESP_OK ? "ok" : esp_err_to_name(err));
    } else {
        mosaico_camera_return_frame(cam, &f);
        ESP_LOGW(TAG, "JPEG encode failed");
    }

done:
    if (enc) jpeg_enc_close(enc);
    free(jpg);
    if (cam) {
        mosaico_camera_stop_stream(cam);
        mosaico_camera_close(cam);
        mosaico_camera_del(cam);
    }
}
