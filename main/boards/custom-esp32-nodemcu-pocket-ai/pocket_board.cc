#include <driver/spi_common.h>
#include <driver/uart.h>
#include <esp_app_desc.h>
#include <esp_chip_info.h>
#include <esp_flash.h>
#include <esp_heap_caps.h>
#include <esp_lcd_panel_io.h>
#include <esp_lcd_panel_ops.h>
#include <esp_lcd_panel_vendor.h>
#include <esp_system.h>
#include <nvs_flash.h>
#include <array>
#include <cstdlib>
#include <cstring>
#include "application.h"
#include "barge_in.h"
#include "config.h"
#include "device_state_machine.h"
#include "hands_free_policy.h"
#include "pocket_audio_codec.h"
#include "pocket_backend.h"
#include "pocket_clock.h"
#include "pocket_display.h"
#include "pocket_panel.h"
#include "pocket_wifi.h"
#include "system_info.h"
#include "wifi_board.h"
#include "wifi_manager.h"

static const char* TAG = "PocketBoard";

class PocketBoard : public WifiBoard {
public:
    PocketBoard() {
        spi_bus_config_t bus = {};
        bus.mosi_io_num = DISPLAY_MOSI;
        bus.miso_io_num = -1;
        bus.sclk_io_num = DISPLAY_SCK;
        bus.quadwp_io_num = bus.quadhd_io_num = -1;
        bus.max_transfer_sz = DISPLAY_WIDTH * 20 * 2;
        esp_err_t error = spi_bus_initialize(SPI3_HOST, &bus, SPI_DMA_CH_AUTO);
        esp_lcd_panel_io_handle_t io = nullptr;
        esp_lcd_panel_handle_t panel = nullptr;
        esp_lcd_panel_io_spi_config_t io_config = {};
        io_config.cs_gpio_num = DISPLAY_CS;
        io_config.dc_gpio_num = DISPLAY_DC;
        io_config.spi_mode = 0;
        io_config.pclk_hz = DISPLAY_SPI_HZ;
        io_config.trans_queue_depth = 4;
        io_config.lcd_cmd_bits = io_config.lcd_param_bits = 8;
        if (error == ESP_OK)
            error = esp_lcd_new_panel_io_spi(SPI3_HOST, &io_config, &io);
        esp_lcd_panel_dev_config_t device = {};
        device.reset_gpio_num = DISPLAY_RST;
        device.rgb_ele_order = DISPLAY_BGR ? LCD_RGB_ELEMENT_ORDER_BGR : LCD_RGB_ELEMENT_ORDER_RGB;
        device.bits_per_pixel = 16;
        if (error == ESP_OK)
            error = esp_lcd_new_panel_st7789(io, &device, &panel);
        if (error == ESP_OK)
            error = InitializePocketPanel(io, panel);
        if (error == ESP_OK)
            display_ = new PocketDisplay(io, panel, &audio_);
        else {
            ESP_LOGE(TAG, "TFT driver initialization FAIL: %s; serial interface remains available",
                     esp_err_to_name(error));
            if (panel)
                esp_lcd_panel_del(panel);
            if (io)
                esp_lcd_panel_io_del(io);
        }
        gpio_config_t button = {};
        button.pin_bit_mask = 1ULL << POCKET_PTT_GPIO;
        button.mode = GPIO_MODE_INPUT;
        button.pull_up_en = GPIO_PULLUP_ENABLE;
        gpio_config(&button);
        if (uart_driver_install(UART_NUM_0, 512, 0, 0, nullptr, 0) == ESP_OK) {
            xTaskCreate([](void* context) { static_cast<PocketBoard*>(context)->ControlTask(); },
                        "pocket_control", 4096, this, 1, nullptr);
        } else
            ESP_LOGE(TAG, "Serial command UART initialization failed");
    }

    AudioCodec* GetAudioCodec() override { return &audio_; }
    bool UsesCustomBackend() const override {
#if CONFIG_POCKET_CUSTOM_BACKEND
        return true;
#else
        return false;
#endif
    }
    std::string GetCustomBackendUrl() const override { return pocket::BackendUrl(); }
    std::string GetCustomBackendToken() const override { return pocket::BackendToken(); }
    std::string GetTimeZone() const override { return pocket::ClockTimezone(); }
    std::string GetSessionMode() const override {
        return display_ ? display_->ActivityName() : "normal";
    }
    Display* GetDisplay() override {
        return display_ ? static_cast<Display*>(display_) : &fallback_;
    }
    // Optional capabilities remain absent: no GPIO backlight, battery, camera, touch.
    void StartNetwork() override {
        uint32_t capacity = 0;
        if (esp_flash_get_size(nullptr, &capacity) != ESP_OK || capacity < 4 * 1024 * 1024) {
            GetDisplay()->SetStatus("Flash capacity error");
            GetDisplay()->SetChatMessage("system", "This release requires at least 4 MB flash.");
            ESP_LOGE(TAG, "Flash verification FAIL: detected %lu bytes", capacity);
            return;
        }
        if (!audio_.Ready()) {
            GetDisplay()->SetChatMessage("system", "I2S allocation failed. Use diag over serial.");
        }
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
        Application::GetInstance().SetDeviceState(kDeviceStateWifiConfiguring);
        GetDisplay()->SetStatus("Hardware diagnostics");
        GetDisplay()->SetChatMessage("system",
                                     "Offline: colors / tone / testaudio / diag over serial");
        ESP_LOGI(TAG, "Diagnostic build: network and cloud disabled");
#else
        if (!network_.Start(display_, [this](NetworkEvent event, const std::string& data) {
                if (network_event_callback_)
                    network_event_callback_(event, data);
            })) {
            ESP_LOGE(TAG, "Wi-Fi initialization failed");
            if (display_)
                display_->WifiFeedback("Wi-Fi initialization failed");
        }
#endif
    }

private:
    PocketAudioCodec audio_;
    PocketDisplay* display_ = nullptr;
    NoDisplay fallback_;
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
    PocketWifi network_;
    pocket::HandsFreePolicy hands_free_policy_;
    std::atomic<bool> hands_free_enabled_{true};
    bool was_speaking_ = false;
    pocket::BargeInDetector barge_in_;
    std::atomic<bool> barge_in_enabled_{true};
    bool monitoring_reply_ = false;
    uint32_t reply_mic_peak_ = 0, reply_speaker_peak_ = 0;
#endif
    std::atomic<bool> pressed_{false};
    bool armed_ = false;
    int64_t start_time_ = 0;
    int64_t test_until_ = 0;
    uint32_t test_rx_before_ = 0;
    uint32_t test_tx_before_ = 0;
    uint32_t test_rx_errors_ = 0, test_tx_errors_ = 0, test_peak_ = 0;
    uint32_t test_overruns_ = 0;
    int64_t test_finish_ = 0;
    std::array<char, 160> command_{};
    size_t command_length_ = 0;
    bool command_overflow_ = false;

    void StartTalk() {
        if (test_until_ || pressed_)
            return;
        if (display_)
            display_->ShowClock(false);
        auto& app = Application::GetInstance();
        const auto state = app.GetDeviceState();
        if (state != kDeviceStateIdle && state != kDeviceStateSpeaking &&
            state != kDeviceStateNotifying && state != kDeviceStateWifiConfiguring)
            return;
        if (!audio_.Ready()) {
            GetDisplay()->ShowNotification("I2S not ready");
            return;
        }
        if (display_)
            display_->Thinking(false);
        pressed_ = true;
        start_time_ = esp_timer_get_time();
        if (state == kDeviceStateSpeaking) {
            // Flush queued reply audio immediately so buffered speech cannot
            // bleed into the mic before HandleStartListeningEvent() aborts.
            app.GetAudioService().ResetDecoder();
        }
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
        hands_free_policy_.Reset(static_cast<uint64_t>(start_time_ / 1000));
#endif
        app.StartListening();
    }

    void StopTalk() {
        if (!pressed_)
            return;
        pressed_ = false;
        auto& app = Application::GetInstance();
        const auto state = app.GetDeviceState();
        if (state == kDeviceStateListening || state == kDeviceStateAudioTesting ||
            state == kDeviceStateNotifying)
            app.StopListening();
        if (state == kDeviceStateListening) {
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            hands_free_policy_.Reset(static_cast<uint64_t>(esp_timer_get_time() / 1000));
#endif
            if (display_) {
                display_->Thinking(true);
                display_->SetChatMessage("system", "Thinking...");
            }
        }
    }

#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
    void PollBargeIn() {
        auto& app = Application::GetInstance();
        const bool active = barge_in_enabled_.load() && hands_free_enabled_.load() && !pressed_ &&
                            !test_until_ && audio_.Ready() &&
                            app.GetDeviceState() == kDeviceStateSpeaking;
        uint32_t mic = 0;
        if (!active) {
            if (monitoring_reply_)
                ESP_LOGI(TAG, "Barge-in: reply ended, echo coupling=%.2f, peak mic=%lu speaker=%lu",
                         barge_in_.Coupling(), reply_mic_peak_, reply_speaker_peak_);
            monitoring_reply_ = false;
            return;
        }
        if (!monitoring_reply_) {
            monitoring_reply_ = true;
            barge_in_.Reset();
            reply_mic_peak_ = reply_speaker_peak_ = 0;
            // Drop the tail of the question still sitting in the DMA ring.
            for (int i = 0; i < 8 && audio_.MonitorMic(mic); ++i) {
            }
            return;
        }
        for (int i = 0; i < 8 && audio_.MonitorMic(mic); ++i) {
            const uint32_t reference = audio_.EchoReferenceRms();
            reply_mic_peak_ = std::max(reply_mic_peak_, mic);
            reply_speaker_peak_ = std::max(reply_speaker_peak_, reference);
            if (!barge_in_.Feed(mic, reference))
                continue;
            ESP_LOGI(TAG, "Barge-in: voice mic=%lu over echo threshold=%.0f", mic,
                     barge_in_.Threshold(reference));
            monitoring_reply_ = false;
            app.Schedule([]() { Application::GetInstance().InterruptReply(); });
            return;
        }
    }

    void PollHandsFree(uint64_t now_ms) {
        auto& app = Application::GetInstance();
        const auto state = app.GetDeviceState();
        const bool enabled = hands_free_enabled_.load();
        const bool speaking = state == kDeviceStateSpeaking || state == kDeviceStateNotifying;
        if (was_speaking_ && !speaking && state == kDeviceStateIdle)
            hands_free_policy_.RearmAfterReply(now_ms);
        was_speaking_ = speaking;
        if (!enabled && !pressed_ && state == kDeviceStateListening)
            app.StopListening();
        const bool ready = state == kDeviceStateIdle && !pressed_ && !test_until_ &&
                           audio_.Ready() && WifiManager::GetInstance().IsConnected() &&
                           app.GetAudioService().IsPlaybackIdle();
        if (!hands_free_policy_.ShouldStart(now_ms, enabled, ready, state == kDeviceStateListening))
            return;
        // Recheck on the application task. A reply, setup request or manual
        // recording may have started since the control task observed Idle.
        app.Schedule([this]() {
            auto& app = Application::GetInstance();
            if (hands_free_enabled_.load() && !pressed_ &&
                app.GetDeviceState() == kDeviceStateIdle &&
                WifiManager::GetInstance().IsConnected() &&
                app.GetAudioService().IsPlaybackIdle()) {
                ESP_LOGI(TAG, "Hands-free: start automatic listening; server detects speech end");
                app.ToggleChatState();
            }
        });
    }
#endif

    void Diagnostics() {
        esp_chip_info_t chip = {};
        esp_chip_info(&chip);
        uint32_t flash = 0;
        esp_flash_get_size(nullptr, &flash);
        const auto* app = esp_app_get_description();
        ESP_LOGI(TAG, "CHIP model=%d cores=%d flash=%lu version=%s SDK=%s reset=%d", chip.model,
                 chip.cores, flash, app->version, app->idf_ver, esp_reset_reason());
        ESP_LOGI(TAG, "HEAP internal_free=%u minimum=%u largest=%u dma_free=%u dma_largest=%u",
                 heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                 heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                 heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                 heap_caps_get_free_size(MALLOC_CAP_DMA),
                 heap_caps_get_largest_free_block(MALLOC_CAP_DMA));
        ESP_LOGI(TAG,
                 "AUDIO rms=%lu peak=%lu rx_frames=%lu tx_frames=%lu rx_errors=%lu tx_errors=%lu "
                 "overruns=%lu",
                 audio_.Rms(), audio_.Peak(), audio_.InputFrames(), audio_.OutputFrames(),
                 audio_.RxErrors(), audio_.TxErrors(), audio_.Overruns());
        ESP_LOGI(TAG,
                 "DMA sample storage=16384B; RX queue margin=56ms; PCM scratch=2048B; "
                 "TFT strip=11200B; PSRAM disabled");
        ESP_LOGI(TAG, "AUDIO mic_clipped_total=%lu tx_pcm16_rms=%lu tx_pcm16_peak=%lu (after gain)",
                 audio_.MicClipped(), audio_.TxRms(), audio_.TxPeak());
        audio_.PrintSignalExpectations();
        Application::GetInstance().GetAudioService().PrintDiagnostics();
        if (display_)
            display_->PrintUiDiagnostics();
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
        network_.Diagnostics();
        ESP_LOGI(TAG,
                 "HANDS_FREE enabled=%d barge_in=%d; server VAD, speak over the reply or press "
                 "PTT to interrupt",
                 hands_free_enabled_.load(), barge_in_enabled_.load());
#endif
        ESP_LOGI(TAG, "STATE %s; physical tests require observed signals/sound; no synthetic PASS",
                 DeviceStateMachine::GetStateName(Application::GetInstance().GetDeviceState()));
    }

    void HandleCommand(const char* command) {
        auto& app = Application::GetInstance();
        if (strcmp(command, "start") == 0)
            StartTalk();
        else if (strcmp(command, "stop") == 0) {
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            hands_free_enabled_.store(false);
#endif
            StopTalk();
            app.StopListening();
        }
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
        else if (strcmp(command, "handsfree on") == 0 || strcmp(command, "handsfree off") == 0) {
            const bool enabled = strcmp(command, "handsfree on") == 0;
            hands_free_enabled_.store(enabled);
            hands_free_policy_.Reset(esp_timer_get_time() / 1000);
            if (!enabled && !pressed_)
                app.StopListening();
            GetDisplay()->ShowNotification(enabled ? "Hands-free on" : "Hands-free paused");
        } else if (strcmp(command, "bargein on") == 0 || strcmp(command, "bargein off") == 0) {
            const bool enabled = strcmp(command, "bargein on") == 0;
            barge_in_enabled_.store(enabled);
            GetDisplay()->ShowNotification(enabled ? "Voice interrupt on" : "Voice interrupt off");
        }
#endif
        else if (strncmp(command, "mode ", 5) == 0 && display_) {
            if (!display_->SetActivity(command + 5))
                ESP_LOGW(TAG,
                         "Modes: normal work study music sleep workout cooking party chill coffee "
                         "gaming");
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            // The backend learns the mode from the next session hello.
            else if (app.GetDeviceState() == kDeviceStateListening)
                app.ToggleChatState();
#endif
        } else if (strcmp(command, "cancel") == 0) {
            pressed_ = false;
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            hands_free_policy_.Reset(static_cast<uint64_t>(esp_timer_get_time() / 1000));
#endif
            if (display_)
                display_->Thinking(false);
            app.GetAudioService().ResetDecoder();
            app.Schedule([&app]() {
                app.AbortSpeaking(kAbortReasonNone);
                app.StopListening();
                if (app.GetDeviceState() == kDeviceStateSpeaking)
                    app.SetDeviceState(kDeviceStateIdle);
            });
        } else if (strcmp(command, "diag") == 0 || strcmp(command, "info") == 0) {
            Diagnostics();
            char info[192];
            snprintf(info, sizeof(info),
                     "ESP32 / 4 MB / USB\n%s\nIDF %s\nHeap %u, min %u\nVolume %d (capped)",
                     esp_app_get_description()->version, esp_app_get_description()->idf_ver,
                     static_cast<unsigned>(esp_get_free_heap_size()),
                     static_cast<unsigned>(esp_get_minimum_free_heap_size()),
                     audio_.output_volume());
            GetDisplay()->SetChatMessage("system", info);
        } else if (strcmp(command, "clock") == 0 && display_) {
            display_->ShowClock(true);
        } else if (strncmp(command, "timezone ", 9) == 0) {
            ESP_LOGI("PocketClock", "Timezone save %s; next voice session uses the new zone",
                     pocket::SaveClockTimezone(command + 9) ? "OK" : "FAIL (unsupported zone)");
        } else if (strncmp(command, "face ", 5) == 0 && display_) {
            if (!display_->PreviewExpression(command + 5))
                ESP_LOGW(TAG, "Face preview requires idle/setup and a known expression");
        } else if (strncmp(command, "scene ", 6) == 0 && display_) {
            if (!display_->ShowScene(command + 6))
                ESP_LOGW(TAG,
                         "Scenes: snow fire rain storm stars moon sun hearts matrix confetti ocean "
                         "rainbow off");
        } else if (strncmp(command, "draw ", 5) == 0 && display_) {
            if (!display_->ShowDrawing(command + 5))
                ESP_LOGW(TAG, "Use draw <rrggbb>|<c/r/e/t/l ops>");
        } else if (strncmp(command, "weather ", 8) == 0 && display_) {
            if (!display_->ShowWeather(command + 8))
                ESP_LOGW(TAG,
                         "Use weather <city>|<tempC>|<condition>|<humidity>|<windKmh>|<rainChance>|"
                         "<feelsLike>|<isDay>");
        } else if (strcmp(command, "setup") == 0)
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            ESP_LOGI(TAG, "Offline diagnostics selected; use conversation firmware for Wi-Fi");
#else
            network_.Setup();
#endif
        else if (strcmp(command, "wifi-reset CONFIRM") == 0)
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            ESP_LOGI(TAG, "Use the conversation firmware to reset Wi-Fi only");
#else
            network_.Setup(true);
#endif
        else if (strcmp(command, "colors") == 0 && display_)
            display_->ColorTest(true);
        else if (strcmp(command, "displaytest") == 0 && display_)
            display_->StartDisplayTest();
        else if (strcmp(command, "display black") == 0 && display_)
            display_->HoldDisplayTest(pocket::PanelPattern::Black);
        else if (strcmp(command, "display white") == 0 && display_)
            display_->HoldDisplayTest(pocket::PanelPattern::White);
        else if (strcmp(command, "home") == 0 && display_) {
            display_->ColorTest(false);
            display_->ShowClock(false);
        } else if (strncmp(command, "volume ", 7) == 0) {
            char* end = nullptr;
            const long volume = std::strtol(command + 7, &end, 10);
            if (end == command + 7 || *end != '\0' || volume < 0 || volume > 100) {
                ESP_LOGW(TAG, "Use volume 0..100; the absolute output cap always applies");
                return;
            }
            audio_.SetOutputVolume(static_cast<int>(volume));
            GetDisplay()->ShowNotification("Volume set (output capped)");
        } else if (strcmp(command, "mic") == 0) {
            if (app.GetDeviceState() != kDeviceStateWifiConfiguring || test_until_ || pressed_ ||
                !app.GetAudioService().IsIdle()) {
                ESP_LOGW(TAG, "mic requires idle setup; wait for replay to finish");
                return;
            }
            ESP_LOGI(TAG,
                     "MIC capture %s; PCM export needs host CRC; speech PENDING host listening",
                     audio_.DiagnosticRecord() ? "PASS" : "FAIL");
        } else if (strcmp(command, "testaudio") == 0) {
            if (app.GetDeviceState() != kDeviceStateWifiConfiguring || test_until_ || pressed_ ||
                !app.GetAudioService().IsIdle()) {
                ESP_LOGW(TAG, "testaudio requires idle Wi-Fi setup mode; enter setup first");
                return;
            }
            test_rx_before_ = audio_.InputFrames();
            test_tx_before_ = audio_.OutputFrames();
            test_rx_errors_ = audio_.RxErrors();
            test_tx_errors_ = audio_.TxErrors();
            test_overruns_ = audio_.Overruns();
            StartTalk();
            test_until_ = esp_timer_get_time() + 1700000;
            ESP_LOGI(TAG, "TEST E/H recording real mic through upstream Opus loopback");
        } else if (strcmp(command, "tone") == 0 || strcmp(command, "tone long") == 0 ||
                   strcmp(command, "tone loud") == 0) {
            if (app.GetDeviceState() != kDeviceStateWifiConfiguring ||
                !app.GetAudioService().IsIdle() || pressed_) {
                ESP_LOGW(TAG, "Tone requires idle Wi-Fi setup mode");
                return;
            }
            const bool ok = audio_.DiagnosticTone(strcmp(command, "tone long") == 0,
                                                  strcmp(command, "tone loud") == 0);
            ESP_LOGI(TAG, "TEST F digital I2S tone transfer %s; audible/power check PENDING",
                     ok ? "PASS" : "FAIL");
        } else if (strcmp(command, "factory-reset CONFIRM") == 0) {
            app.Schedule([]() {
                ESP_LOGW(TAG, "Erasing NVS settings and device UUID by explicit serial command");
                if (nvs_flash_erase() == ESP_OK)
                    esp_restart();
            });
        } else
            ESP_LOGI(TAG,
                     "Commands: handsfree on/off bargein on/off start stop cancel setup diag info "
                     "colors home "
                     "displaytest display black/white "
                     "clock timezone IANA_NAME mode NAME face NAME scene NAME/off draw SPEC "
                     "weather SPEC mic "
                     "testaudio tone [long/loud] "
                     "volume N "
                     "wifi-reset CONFIRM factory-reset CONFIRM");
    }

    void ControlTask() {
        // GPIO0 is never driven. Ignore startup holds and require release before arming.
        vTaskDelay(pdMS_TO_TICKS(2500));
        Diagnostics();
        ESP_LOGI(TAG, "Hardware tests A-N PENDING until run on the connected board");
        int stable = 1, previous = gpio_get_level(POCKET_PTT_GPIO);
        int64_t changed = esp_timer_get_time();
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
        int64_t next_heap = changed + 30000000;
#endif
        while (true) {
            const int64_t now = esp_timer_get_time();
            const int raw = gpio_get_level(POCKET_PTT_GPIO);
            if (raw != previous) {
                previous = raw;
                changed = now;
            }
            if (now - changed >= 35000) {
                if (!armed_ && raw == 1) {
                    armed_ = true;
                    stable = 1;
                }
                if (armed_ && raw != stable) {
                    stable = raw;
                    if (!test_until_) {
                        if (raw == 0)
                            StartTalk();
                        else
                            StopTalk();
                    }
                }
            }
            uint8_t byte = 0;
            while (uart_read_bytes(UART_NUM_0, &byte, 1, 0) == 1) {
                if (byte == '\r' || byte == '\n') {
                    if (command_overflow_) {
                        ESP_LOGW(TAG, "Serial command too long (max %u bytes); discarded",
                                 static_cast<unsigned>(command_.size() - 1));
                    } else if (command_length_) {
                        command_[command_length_] = 0;
                        HandleCommand(command_.data());
                    }
                    command_length_ = 0;
                    command_overflow_ = false;
                } else if (byte >= 32 && byte <= 126) {
                    if (command_length_ < command_.size() - 1)
                        command_[command_length_++] = byte;
                    else
                        command_overflow_ = true;
                }
            }
            if (test_until_ && now >= test_until_) {
                test_peak_ = audio_.Peak();
                StopTalk();
                test_until_ = 0;
                test_finish_ = now + 3000000;
                ESP_LOGI(TAG,
                         "TEST E input frames captured=%lu; TEST H playback pending; compare "
                         "tx_frames after 3 seconds (before=%lu)",
                         audio_.InputFrames() - test_rx_before_, test_tx_before_);
            }
            if (test_finish_ && now >= test_finish_) {
                test_finish_ = 0;
                const uint32_t captured = audio_.InputFrames() - test_rx_before_;
                const uint32_t played = audio_.OutputFrames() - test_tx_before_;
                ESP_LOGI(TAG,
                         "TEST E digital capture %s frames=%lu measured_peak=%lu; acoustic mic "
                         "check PENDING",
                         captured && audio_.RxErrors() == test_rx_errors_ &&
                                 audio_.Overruns() == test_overruns_
                             ? "PASS"
                             : "FAIL",
                         captured, test_peak_);
                ESP_LOGI(TAG, "TEST E RX dropped DMA blocks=%lu",
                         audio_.Overruns() - test_overruns_);
                ESP_LOGI(
                    TAG,
                    "TEST H Opus loopback digital output %s frames=%lu; audible comparison PENDING",
                    played && audio_.TxErrors() == test_tx_errors_ ? "PASS" : "FAIL", played);
            }
            if (pressed_ && now - start_time_ > 30000000)
                StopTalk();
#if !CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            PollHandsFree(static_cast<uint64_t>(now / 1000));
            PollBargeIn();
#endif
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            if (now > next_heap) {
                Diagnostics();
                next_heap = now + 30000000;
            }
#endif
            vTaskDelay(pdMS_TO_TICKS(20));
        }
    }
};

DECLARE_BOARD(PocketBoard);
