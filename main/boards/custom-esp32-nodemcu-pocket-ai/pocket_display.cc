#include "pocket_display.h"
#include <esp_random.h>
#include <esp_wifi.h>
#include <algorithm>
#include <cstring>
#include "application.h"
#include "assets/lang_config.h"
#include "companion_text.h"
#include "config.h"
#include "lvgl_theme.h"
#include "pocket_clock.h"

LV_FONT_DECLARE(BUILTIN_TEXT_FONT);
static const char* TAG = "CompanionUI";
using pocket::face::Mode;
namespace {
using pocket::face::Activity;
uint64_t Now() { return esp_timer_get_time() / 1000; }
constexpr struct {
    const char* name;
    Activity activity;
    const char* caption;
} kActivities[] = {{"normal", Activity::None, ""},
                   {"work", Activity::Work, "Work mode"},
                   {"study", Activity::Study, "Study time!"},
                   {"music", Activity::Music, "Music mode"},
                   {"sleep", Activity::Sleep, "Good night..."},
                   {"workout", Activity::Workout, "Let's go!"},
                   {"cooking", Activity::Cooking, "Chef mode"},
                   {"party", Activity::Party, "Party time!"},
                   {"chill", Activity::Chill, "Chill mode"},
                   {"coffee", Activity::Coffee, "Coffee break"},
                   {"gaming", Activity::Gaming, "Game on!"}};
}  // namespace

PocketDisplay::PocketDisplay(esp_lcd_panel_io_handle_t io, esp_lcd_panel_handle_t panel,
                             PocketAudioCodec* audio)
    : SpiLcdDisplay(io, panel, DISPLAY_WIDTH, DISPLAY_HEIGHT, DISPLAY_OFFSET_X, DISPLAY_OFFSET_Y,
                    DISPLAY_MIRROR_X, DISPLAY_MIRROR_Y, DISPLAY_SWAP_XY, 0x0000),
      audio_(audio),
      engine_(esp_random()) {
    current_theme_ = LvglThemeManager::GetInstance().GetTheme("dark");
    pocket::LoadClockTimezone();
}

PocketDisplay::~PocketDisplay() {
    DisplayLockGuard lock(this);
    if (animation_)
        lv_timer_delete(animation_);
    if (display_)
        lv_display_remove_event_cb_with_user_data(display_, RefreshEvent, this);
    costume_.reset();
    renderer_.reset();
    clock_renderer_.reset();
    scene_renderer_.reset();
    panel_diagnostics_.reset();
    if (caption_)
        lv_obj_delete(caption_);
}

void PocketDisplay::RefreshEvent(lv_event_t* event) {
    auto* self = static_cast<PocketDisplay*>(lv_event_get_user_data(event));
    if (lv_event_get_code(event) == LV_EVENT_RENDER_START) {
        self->refresh_started_ = esp_timer_get_time();
    } else if (lv_event_get_code(event) == LV_EVENT_RENDER_READY && self->refresh_started_) {
        const uint32_t elapsed = esp_timer_get_time() - self->refresh_started_;
        self->refresh_started_ = 0;
        self->refresh_us_.store(elapsed);
        if (elapsed > self->max_refresh_us_.load())
            self->max_refresh_us_.store(elapsed);
        self->refreshes_.fetch_add(1);
    }
}

void PocketDisplay::SetupUI() {
    DisplayLockGuard lock(this);
    if (!lock || IsSetupUICalled() || !display_)
        return;
    Display::SetupUI();
    auto* screen = lv_display_get_screen_active(display_);
    // This board owns one screen. Discard any pre-existing objects and overlays
    // before creating the companion; never invoke the inherited chat SetupUI.
    lv_obj_clean(screen);
    lv_obj_clean(lv_display_get_layer_top(display_));
    lv_obj_clean(lv_display_get_layer_sys(display_));
    renderer_ = std::make_unique<pocket::face::Renderer>(screen);
    costume_ = std::make_unique<pocket::face::CostumeRenderer>(renderer_->Root());
    caption_ = lv_label_create(screen);
    lv_obj_set_pos(caption_, 10, 185);
    lv_obj_set_size(caption_, 260, 49);
    lv_obj_set_style_text_font(caption_, &BUILTIN_TEXT_FONT, 0);
    lv_obj_set_style_text_color(caption_, lv_color_hex(pocket::face::kEye), 0);
    lv_obj_set_style_text_align(caption_, LV_TEXT_ALIGN_CENTER, 0);
    lv_label_set_long_mode(caption_, LV_LABEL_LONG_DOT);
    lv_label_set_text_static(caption_, displayed_caption_);
    lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    clock_renderer_ = std::make_unique<pocket::ClockRenderer>(screen);
    scene_renderer_ = std::make_unique<pocket::SceneRenderer>(screen);
    panel_diagnostics_ = std::make_unique<pocket::PanelDiagnostics>(screen);
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
    panel_test_auto_ = true;
#endif
    boot_at_ = activity_at_ = Now();
    lv_display_add_event_cb(display_, RefreshEvent, LV_EVENT_ALL, this);
    animation_ = lv_timer_create(
        [](lv_timer_t* timer) {
            static_cast<PocketDisplay*>(lv_timer_get_user_data(timer))->Tick();
        },
        33, this);
    Tick();
    ESP_LOGI(
        TAG,
        "Landscape %dx%d, offsets=%d/%d, flipped=%d; target active 30fps, idle 15fps, sleepy 10fps",
        DISPLAY_WIDTH, DISPLAY_HEIGHT, DISPLAY_OFFSET_X, DISPLAY_OFFSET_Y,
        POCKET_LANDSCAPE_FLIPPED);
}

void PocketDisplay::Caption(const char* text, uint32_t duration_ms, bool dialogue) {
    pocket::CopyUtf8(caption_buffer_, text);
    caption_until_ = Now() + duration_ms;
    caption_is_dialogue_ = dialogue;
}

void PocketDisplay::SetTimerPeriod(uint32_t period_ms) {
    if (period_ms != timer_period_ms_) {
        timer_period_ms_ = period_ms;
        if (animation_)
            lv_timer_set_period(animation_, period_ms);
    }
}

void PocketDisplay::Tick() {
    if (!renderer_)
        return;
    const uint64_t now = Now();
    const auto state = Application::GetInstance().GetDeviceState();
    if (last_tick_ && now - last_tick_ > std::max<uint32_t>(145, timer_period_ms_ + 80))
        slow_ticks_.fetch_add(1);
    last_tick_ = now;
    ticks_.fetch_add(1);
    if (panel_test_auto_ && now - boot_at_ >= 1650) {
        panel_test_auto_ = false;
        BeginPanelTest(pocket::PanelPattern::Black, true);
    }
    if (panel_test_active_) {
        if (panel_test_sequence_ && now >= panel_test_next_) {
            if (++panel_test_stage_ >= pocket::kPanelTestStages) {
                EndPanelTest();
            } else {
                const auto pattern = static_cast<pocket::PanelPattern>(panel_test_stage_);
                panel_diagnostics_->Show(pattern);
                panel_test_next_ = now + pocket::kPanelTestHoldMs;
                ESP_LOGI("PocketPanel", "DISPLAY TEST %u/%u: %s; hold 3s; visual result PENDING",
                         panel_test_stage_ + 1, pocket::kPanelTestStages,
                         pocket::PanelPatternName(pattern));
            }
        }
        if (panel_test_active_)
            return;  // UI only: audio, Wi-Fi and the application keep running.
    }
    const bool listening = state == kDeviceStateListening || state == kDeviceStateAudioTesting;
    const uint32_t microphone = listening ? audio_->Rms() : 0;
    const uint32_t playback = audio_->PlaybackRms();
    const bool speaking =
        state == kDeviceStateSpeaking || state == kDeviceStateNotifying || playback > 0;
    // A state transition into Listening is not user speech. The physical
    // capture frame counter and output queue prevent stale RMS / speaker echo.
    clock_state_.Observe(now, listening,
                         speaking || !Application::GetInstance().GetAudioService().IsPlaybackIdle(),
                         microphone, audio_->InputFrames());
    UpdateClockMode();
    if (state == kDeviceStateSpeaking || (listening && previous_state_ != state) ||
        state == kDeviceStateWifiConfiguring)
        turn_pose_.Reset();
    turn_pose_.Observe(now, listening, microphone);
    if (listening || speaking || state != previous_state_)
        activity_at_ = now;
    previous_state_ = state;
    if (scene_renderer_ && scene_renderer_->Active()) {
        const bool disconnected_now =
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
            false;
#else
            !connected_ && state == kDeviceStateIdle && now - boot_at_ > 4000;
#endif
        const bool new_error = error_ && error_seq_ != scene_error_seq_;
        if (now >= scene_until_ || color_test_ || new_error || disconnected_now ||
            state == kDeviceStateFatalError || clock_state_.Mode() == pocket::DisplayMode::CLOCK) {
            scene_renderer_->Hide();
            scene_until_ = 0;
            const bool clock = clock_state_.Mode() == pocket::DisplayMode::CLOCK;
            renderer_->Visible(!clock);
            clock_renderer_->Visible(clock);
            rendered_mode_ = clock ? pocket::DisplayMode::CLOCK : pocket::DisplayMode::FACE;
        } else {
            renderer_->Visible(false);
            clock_renderer_->Visible(false);
            lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
            const auto current_scene = scene_renderer_->Current();
            if (current_scene != pocket::Scene::Drawing)
                scene_renderer_->Update(now);
            const uint32_t scene_period = current_scene == pocket::Scene::Drawing   ? 250
                                          : current_scene == pocket::Scene::Weather ? 200
                                                                                    : 80;
            SetTimerPeriod(scene_period);
            return;
        }
    }
    if (clock_state_.Mode() == pocket::DisplayMode::CLOCK) {
        const auto epoch = std::time(nullptr);
        std::tm local{};
        localtime_r(&epoch, &local);
        clock_renderer_->Update(pocket::FormatClock(epoch, local));
        // Continue microphone observation at 20Hz without redrawing an
        // unchanged clock. LVGL invalidates digits/date only on actual changes.
        SetTimerPeriod(50);
        return;
    }
    if (turn_pose_.TimedOut(now)) {
        turn_pose_.Reset();
        error_ = true;
        ++error_seq_;
        Caption("Let's try again.\nReconnecting...", 15000);
    }
#if CONFIG_POCKET_HARDWARE_DIAGNOSTICS
    const bool setup = false;
    const bool disconnected = false;
#else
    const bool setup = state == kDeviceStateWifiConfiguring;
    const bool disconnected = !connected_ && state == kDeviceStateIdle && now - boot_at_ > 4000;
#endif
    Mode mode = Mode::Idle;
    if (error_ || disconnected || state == kDeviceStateFatalError)
        mode = Mode::Error;
    else if (speaking)
        mode = Mode::Speaking;
    else if (setup)
        mode = Mode::Setup;
    else if (turn_pose_.Thinking(now))
        mode = Mode::Thinking;
    else if (listening)
        mode = Mode::Listening;
    else if (state == kDeviceStateConnecting || state == kDeviceStateActivating ||
             state == kDeviceStateUpgrading)
        mode = Mode::Processing;
    else if (now < emotion_until_)
        mode = emotion_mode_;
    else if (power_save_ || now - activity_at_ > 120000)
        mode = Mode::Sleepy;
    if (!error_ && !disconnected && !setup && now < emotion_until_ && emotion_mode_ != Mode::Idle &&
        state != kDeviceStateFatalError)
        mode = emotion_mode_;
    if (now - boot_at_ < 1650 && state != kDeviceStateFatalError)
        mode = Mode::Boot;
    if (listening || speaking)
        preview_until_ = 0;
    if (now < preview_until_)
        mode = preview_mode_;
    const char* text = "";
    if (color_test_)
        text = "RED   GREEN   BLUE\nLandscape · 280 x 240";
    else if (setup && setup_hint_[0] && !(wifi_feedback_ && now < caption_until_))
        text = setup_hint_;
    else if (now < caption_until_ && (!caption_is_dialogue_ || !subtitle_hidden_))
        text = caption_buffer_;
    else if (disconnected)
        text = "Connection lost.\nTrying again...";
    if (mode == Mode::Boot)
        text = "";
    const bool compact = text[0] != '\0';
    if (std::strcmp(displayed_caption_, text) != 0) {
        pocket::CopyUtf8(displayed_caption_, text);
        lv_label_set_text_static(caption_, displayed_caption_);
    }
    if (compact)
        lv_obj_remove_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    else
        lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    if (vibe_ != Activity::None) {
        if (speaking) {
            vibe_played_ = true;
            vibe_at_ = now;
        } else if (now - vibe_at_ > (vibe_played_ ? 1200 : 15000)) {
            vibe_ = Activity::None;
        }
    }
    wardrobe_.Request(vibe_ != Activity::None ? vibe_ : activity_.load());
    wardrobe_.Update(now);
    pocket::face::CostumeInput costume;
    costume.activity = wardrobe_.Worn();
    costume.age_ms = wardrobe_.AgeMs();
    costume.leaving = wardrobe_.Leaving();
    costume.frame =
        engine_.Step(now, mode, microphone, playback, compact, costume.activity, costume.age_ms);
    // The soft rim around the eyes is hardly visible next to a costume, yet it
    // is redrawn with every shape that touches it.
    if (costume.activity != Activity::None)
        costume.frame.glow = 0;
    renderer_->Draw(costume.frame);
    const float elapsed = costume_tick_ ? std::min<uint64_t>(now - costume_tick_, 200) / 220.0f : 1;
    costume_tick_ = now;
    caption_level_ = std::clamp(caption_level_ + (compact ? elapsed : -elapsed), 0.0f, 1.0f);
    costume.caption = pocket::face::Ease(caption_level_);
    costume.mode = mode;
    costume.now = now;
    costume.mic = engine_.MicEnvelope();
    costume.voice = engine_.VoiceEnvelope();
    costume_->Draw(costume);
    // Hands-free listening never ends, so draw it calmly until somebody talks.
    uint32_t period = mode == Mode::Sleepy                                      ? 100
                      : engine_.Resting() || costume.activity != Activity::None ? 66
                                                                                : 33;
    // Leave the processor a gap after every frame, however long it took to draw.
    // Average it so a single expensive frame does not slow the ones after it.
    draw_ms_ += (refresh_us_.load() / 1000.0f - draw_ms_) * 0.2f;
    period = std::clamp<uint32_t>(static_cast<uint32_t>(draw_ms_) + 15, period, 160);
    SetTimerPeriod(period);
}

void PocketDisplay::SetStatus(const char* status) {
    ESP_LOGI(TAG, "Status: %s", status ? status : "");
    DisplayLockGuard lock(this);
    if (!lock)
        return;
    if (status &&
        (std::strcmp(status, Lang::Strings::ERROR) == 0 || std::strstr(status, "error"))) {
        error_ = true;
        ++error_seq_;
        Caption("Something went wrong.\nPlease try again.", 15000);
    } else if (status && (std::strcmp(status, Lang::Strings::STANDBY) == 0 ||
                          std::strcmp(status, Lang::Strings::LISTENING) == 0 ||
                          std::strcmp(status, Lang::Strings::CONNECTING) == 0 ||
                          std::strcmp(status, Lang::Strings::ACTIVATION) == 0 ||
                          std::strcmp(status, Lang::Strings::SPEAKING) == 0 ||
                          std::strcmp(status, Lang::Strings::CONNECTION_SUCCESSFUL) == 0)) {
        error_ = false;
    }
}

void PocketDisplay::WifiSetup(const char* ssid, const char* key, bool instructions) {
    DisplayLockGuard lock(this);
    if (!lock)
        return;
    if (instructions)
        snprintf(setup_hint_, sizeof(setup_hint_), "Open 192.168.4.1\nChoose 2.4GHz Wi-Fi");
    else
        snprintf(setup_hint_, sizeof(setup_hint_), "Join %.31s\nKey: %.16s", ssid, key);
    wifi_feedback_ = false;
    error_ = false;
    connected_ = false;
}

void PocketDisplay::WifiFeedback(const char* status, const char* detail) {
    DisplayLockGuard lock(this);
    if (!lock)
        return;
    char text[128];
    snprintf(text, sizeof(text), "%s%s%s", status, detail && detail[0] ? "\n" : "",
             detail ? detail : "");
    Caption(text, std::strcmp(status, "Connecting to Wi-Fi") == 0 ||
                          std::strcmp(status, "Reconnecting") == 0
                      ? 30000
                      : 6000);
    wifi_feedback_ = true;
    if (std::strstr(status, "failed") != nullptr) {
        error_ = true;
        ++error_seq_;
    } else {
        error_ = false;
    }
    connected_ = std::strcmp(status, "Connected") == 0;
    if (connected_ || std::strcmp(status, "Connecting to Wi-Fi") == 0) {
        setup_hint_[0] = 0;
        turn_pose_.Reset();
    }
}

void PocketDisplay::ShowNotification(const std::string& message, int duration_ms) {
    ShowNotification(message.c_str(), duration_ms);
}
void PocketDisplay::ShowNotification(const char* message, int duration_ms) {
    ESP_LOGI(TAG, "Notification: %s", message ? message : "");
    DisplayLockGuard lock(this);
    if (!lock || pocket::TechnicalMessage(message))
        return;
    if (message && std::strstr(message, "Volume"))
        Caption("Volume updated", std::clamp(duration_ms, 500, 10000));
}

void PocketDisplay::SetChatMessage(const char* role, const char* content) {
    const bool dialogue =
        role && (std::strcmp(role, "user") == 0 || std::strcmp(role, "assistant") == 0);
    DisplayLockGuard lock(this);
    if (!lock)
        return;
    if (dialogue) {
        // Work mode ignores conversation. Waiting for a reply that will not
        // come would otherwise end in a false connection error.
        if (activity_.load() == Activity::Work)
            return;
        if (std::strcmp(role, "user") == 0 && content && content[0]) {
            clock_state_.UserText(content);
            UpdateClockMode();
        }
        if (std::strcmp(role, "user") == 0 && content && content[0] &&
            Application::GetInstance().GetDeviceState() == kDeviceStateListening)
            turn_pose_.AwaitReply(Now());
        Caption(content, 10000, true);
        return;
    }
    ESP_LOGI(TAG, "System: %s", content ? content : "");
    const auto state = Application::GetInstance().GetDeviceState();
    if (state == kDeviceStateStarting || pocket::TechnicalMessage(content))
        return;
    if (!content || !content[0]) {
        caption_until_ = 0;
        return;
    }
    if (state == kDeviceStateWifiConfiguring) {
        const char* ssid = std::strstr(content, Lang::Strings::CONNECT_TO_HOTSPOT);
        const char* url = std::strstr(content, Lang::Strings::ACCESS_VIA_BROWSER);
        if (ssid && url && url > ssid) {
            ssid += std::strlen(Lang::Strings::CONNECT_TO_HOTSPOT);
            const int length = std::min<int>(url - ssid, 32);
            url += std::strlen(Lang::Strings::ACCESS_VIA_BROWSER);
            if (std::strncmp(url, "http://", 7) == 0)
                url += 7;
            snprintf(setup_hint_, sizeof(setup_hint_), "Join %.*s\nOpen %.48s", length, ssid, url);
        }
    } else if (state == kDeviceStateActivating) {
        // Raw service details stay on serial; SetActivationCode displays the real code.
    } else if (error_) {
        Caption("Let's try again.\nReconnecting...", 15000);
    }
}

void PocketDisplay::SetActivationCode(const std::string& code) {
    DisplayLockGuard lock(this);
    if (!lock)
        return;
    char text[96];
    snprintf(text, sizeof(text), "Pair at xiaozhi.me\n%.32s", code.c_str());
    Caption(text, 600000);
}
void PocketDisplay::ClearChatMessages() {
    DisplayLockGuard lock(this);
    if (lock)
        caption_until_ = 0;
}
void PocketDisplay::SetEmotion(const char* emotion) {
    DisplayLockGuard lock(this);
    if (!lock)
        return;
    if (emotion && std::strncmp(emotion, "scene:", 6) == 0) {
        ApplyScene(emotion + 6, 20000);
        return;
    }
    if (emotion && std::strncmp(emotion, "draw:", 5) == 0) {
        ApplyDrawing(emotion + 5, 25000);
        return;
    }
    if (emotion && std::strncmp(emotion, "weather:", 8) == 0) {
        ApplyWeather(emotion + 8, 25000);
        return;
    }
    if (emotion && std::strncmp(emotion, "mode:", 5) == 0) {
        ApplyActivity(emotion + 5, false);
        return;
    }
    if (emotion && std::strncmp(emotion, "vibe:", 5) == 0) {
        ApplyActivity(emotion + 5, true);
        return;
    }
    emotion_mode_ = Mode::Idle;
    if (emotion) {
        if (std::strcmp(emotion, "happy") == 0 || std::strcmp(emotion, "laughing") == 0 ||
            std::strcmp(emotion, "funny") == 0)
            emotion_mode_ = Mode::Happy;
        else if (std::strcmp(emotion, "loving") == 0)
            emotion_mode_ = Mode::Loving;
        else if (std::strcmp(emotion, "confused") == 0)
            emotion_mode_ = Mode::Confused;
        else if (std::strcmp(emotion, "surprised") == 0)
            emotion_mode_ = Mode::Surprised;
        else if (std::strcmp(emotion, "embarrassed") == 0 || std::strcmp(emotion, "shy") == 0)
            emotion_mode_ = Mode::Shy;
        else if (std::strcmp(emotion, "curious") == 0)
            emotion_mode_ = Mode::Curious;
        else if (std::strcmp(emotion, "sleepy") == 0)
            emotion_mode_ = Mode::Sleepy;
    }
    emotion_until_ = Now() + 5500;
}

bool PocketDisplay::ApplyActivity(const char* name, bool vibe) {
    for (const auto& choice : kActivities) {
        if (std::strcmp(name, choice.name) != 0)
            continue;
        const uint64_t now = Now();
        if (vibe) {
            vibe_ = choice.activity;
            vibe_played_ = false;
            vibe_at_ = now;
            return true;
        }
        const auto previous = activity_.exchange(choice.activity);
        if (previous == choice.activity)
            return true;
        vibe_ = Activity::None;
        if (scene_renderer_ && scene_renderer_->Active())
            ApplyScene("clear", 0);
        clock_state_.Face();
        UpdateClockMode();
        turn_pose_.Reset();
        caption_until_ = 0;
        if (previous == Activity::Work) {
            const unsigned minutes = static_cast<unsigned>((now - activity_since_) / 60000);
            char text[64];
            if (minutes)
                snprintf(text, sizeof(text), "Great work!\n%u min focused", minutes);
            else
                snprintf(text, sizeof(text), "Work mode off");
            Caption(text, 4000);
            emotion_mode_ = Mode::Happy;
            emotion_until_ = now + 4000;
        } else if (choice.caption[0]) {
            Caption(choice.caption, 1500);
        }
        activity_since_ = now;
        ESP_LOGI(TAG, "Costume mode: %s", choice.name);
        return true;
    }
    ESP_LOGW(TAG, "Unknown costume mode: %s", name);
    return false;
}

bool PocketDisplay::SetActivity(const char* name) {
    DisplayLockGuard lock(this);
    return lock && name && ApplyActivity(name, false);
}

const char* PocketDisplay::ActivityName() const {
    const auto activity = activity_.load();
    for (const auto& choice : kActivities)
        if (choice.activity == activity)
            return choice.name;
    return "normal";
}

bool PocketDisplay::ApplyScene(const char* name, uint32_t duration_ms) {
    if (!scene_renderer_ || !renderer_ || !clock_renderer_ || !name)
        return false;
    if (std::strcmp(name, "clear") == 0 || std::strcmp(name, "off") == 0 ||
        std::strcmp(name, "face") == 0 || std::strcmp(name, "none") == 0) {
        scene_renderer_->Hide();
        scene_until_ = 0;
        clock_state_.Face();
        if (!panel_test_active_) {
            renderer_->Visible(true);
            clock_renderer_->Visible(false);
            rendered_mode_ = pocket::DisplayMode::FACE;
        }
        caption_until_ = 0;
        ESP_LOGI(TAG, "Scene cleared; restored FACE");
        return true;
    }
    const auto scene = pocket::ParseSceneName(name);
    if (scene == pocket::Scene::None) {
        ESP_LOGW(TAG, "Unknown scene: %s", name);
        return false;
    }
    if (Application::GetInstance().GetDeviceState() == kDeviceStateFatalError)
        return false;
    if (panel_test_active_)
        EndPanelTest();
    color_test_ = false;
    renderer_->ColorTest(false);
    clock_state_.Face();
    rendered_mode_ = pocket::DisplayMode::FACE;
    renderer_->Visible(false);
    clock_renderer_->Visible(false);
    lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    const uint64_t now = Now();
    scene_renderer_->Show(scene, now);
    scene_until_ = now + duration_ms;
    scene_error_seq_ = error_seq_;
    SetTimerPeriod(80);
    ESP_LOGI(TAG, "Scene %s active for %lums", pocket::SceneName(scene),
             static_cast<unsigned long>(duration_ms));
    return true;
}

bool PocketDisplay::ShowScene(const char* name, uint32_t duration_ms) {
    DisplayLockGuard lock(this);
    if (!lock)
        return false;
    return ApplyScene(name, duration_ms);
}

bool PocketDisplay::ApplyDrawing(const char* spec, uint32_t duration_ms) {
    if (!scene_renderer_ || !renderer_ || !clock_renderer_ || !spec)
        return false;
    if (Application::GetInstance().GetDeviceState() == kDeviceStateFatalError)
        return false;
    const uint64_t now = Now();
    if (!scene_renderer_->ShowDrawing(spec, now)) {
        ESP_LOGW(TAG, "Invalid drawing spec");
        return false;
    }
    if (panel_test_active_)
        EndPanelTest();
    color_test_ = false;
    renderer_->ColorTest(false);
    clock_state_.Face();
    rendered_mode_ = pocket::DisplayMode::FACE;
    renderer_->Visible(false);
    clock_renderer_->Visible(false);
    lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    scene_until_ = now + duration_ms;
    scene_error_seq_ = error_seq_;
    SetTimerPeriod(250);
    ESP_LOGI(TAG, "Drawing active: %u shapes for %lums",
             static_cast<unsigned>(scene_renderer_->DrawingOps()),
             static_cast<unsigned long>(duration_ms));
    return true;
}

bool PocketDisplay::ShowDrawing(const char* spec, uint32_t duration_ms) {
    DisplayLockGuard lock(this);
    if (!lock)
        return false;
    return ApplyDrawing(spec, duration_ms);
}

bool PocketDisplay::ApplyWeather(const char* spec, uint32_t duration_ms) {
    if (!scene_renderer_ || !renderer_ || !clock_renderer_ || !spec)
        return false;
    if (Application::GetInstance().GetDeviceState() == kDeviceStateFatalError)
        return false;
    const uint64_t now = Now();
    if (!scene_renderer_->ShowWeather(spec, now)) {
        ESP_LOGW(TAG, "Invalid weather spec");
        return false;
    }
    if (panel_test_active_)
        EndPanelTest();
    color_test_ = false;
    renderer_->ColorTest(false);
    clock_state_.Face();
    rendered_mode_ = pocket::DisplayMode::FACE;
    renderer_->Visible(false);
    clock_renderer_->Visible(false);
    lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    scene_until_ = now + duration_ms;
    scene_error_seq_ = error_seq_;
    SetTimerPeriod(200);
    ESP_LOGI(TAG, "Weather active for %lums", static_cast<unsigned long>(duration_ms));
    return true;
}

bool PocketDisplay::ShowWeather(const char* spec, uint32_t duration_ms) {
    DisplayLockGuard lock(this);
    if (!lock)
        return false;
    return ApplyWeather(spec, duration_ms);
}
void PocketDisplay::SetTheme(Theme* theme) {
    DisplayLockGuard lock(this);
    if (lock && theme)
        current_theme_ = theme;
}
void PocketDisplay::UpdateStatusBar(bool all) {
    wifi_ap_record_t access_point = {};
    const bool connected = esp_wifi_sta_get_ap_info(&access_point) == ESP_OK;
    DisplayLockGuard lock(this);
    if (lock)
        connected_ = connected;
    (void)all;
}
void PocketDisplay::SetPowerSaveMode(bool on) {
    DisplayLockGuard lock(this);
    if (lock)
        power_save_ = on;
}
void PocketDisplay::SetHideSubtitle(bool hide) {
    DisplayLockGuard lock(this);
    if (lock)
        subtitle_hidden_ = hide;
}
void PocketDisplay::SetPreviewImage(std::unique_ptr<LvglImage> image) { (void)image; }
void PocketDisplay::Thinking(bool on) {
    DisplayLockGuard lock(this);
    if (lock) {
        if (on)
            turn_pose_.AwaitReply(Now());
        else
            turn_pose_.Reset();
    }
}
void PocketDisplay::ColorTest(bool show) {
    DisplayLockGuard lock(this);
    if (!lock || !renderer_)
        return;
    if (panel_test_active_)
        EndPanelTest();
    color_test_ = show;
    if (show) {
        const bool was_scene = scene_renderer_ && scene_renderer_->Active();
        if (was_scene) {
            scene_renderer_->Hide();
            scene_until_ = 0;
        }
        clock_state_.Face();
        if (was_scene && clock_renderer_) {
            renderer_->Visible(true);
            clock_renderer_->Visible(false);
            rendered_mode_ = pocket::DisplayMode::FACE;
        } else {
            UpdateClockMode();
        }
    }
    renderer_->ColorTest(show);
    if (!show)
        caption_until_ = 0;
}
bool PocketDisplay::PreviewExpression(const char* expression) {
    DisplayLockGuard lock(this);
    if (!lock || !expression)
        return false;
    const auto state = Application::GetInstance().GetDeviceState();
    if (state != kDeviceStateIdle && state != kDeviceStateWifiConfiguring)
        return false;
    const struct {
        const char* name;
        Mode mode;
    } choices[] = {{"boot", Mode::Boot},
                   {"idle", Mode::Idle},
                   {"listening", Mode::Listening},
                   {"thinking", Mode::Thinking},
                   {"speaking", Mode::Speaking},
                   {"happy", Mode::Happy},
                   {"confused", Mode::Confused},
                   {"sleepy", Mode::Sleepy},
                   {"error", Mode::Error},
                   {"curious", Mode::Curious},
                   {"shy", Mode::Shy},
                   {"surprised", Mode::Surprised},
                   {"processing", Mode::Processing},
                   {"loving", Mode::Loving}};
    for (const auto& choice : choices) {
        if (std::strcmp(expression, choice.name) == 0) {
            if (panel_test_active_)
                EndPanelTest();
            const bool was_scene = scene_renderer_ && scene_renderer_->Active();
            if (was_scene) {
                scene_renderer_->Hide();
                scene_until_ = 0;
            }
            color_test_ = false;
            if (renderer_)
                renderer_->ColorTest(false);
            clock_state_.Face();
            if (was_scene && renderer_ && clock_renderer_) {
                renderer_->Visible(true);
                clock_renderer_->Visible(false);
                rendered_mode_ = pocket::DisplayMode::FACE;
            } else {
                UpdateClockMode();
            }
            preview_mode_ = choice.mode;
            preview_until_ = Now() + 10000;
            ESP_LOGI(TAG,
                     "Face preview %s for 10s; service state and audio unchanged; no simulated "
                     "mouth amplitude",
                     expression);
            return true;
        }
    }
    return false;
}
void PocketDisplay::PrintUiDiagnostics() const {
    DisplayLockGuard lock(const_cast<PocketDisplay*>(this));
    if (lock) {
        const auto epoch = std::time(nullptr);
        std::tm local{};
        localtime_r(&epoch, &local);
        const auto text = pocket::FormatClock(epoch, local);
        ESP_LOGI("PocketClock", "CLOCK mode=%s valid=%d local=%s %s date=%s timezone=%s",
                 clock_state_.Mode() == pocket::DisplayMode::CLOCK ? "CLOCK" : "FACE", text.valid,
                 text.time, text.period, text.date, pocket::ClockTimezone().c_str());
    }
    ESP_LOGI(TAG,
             "UI ticks=%lu refreshes=%lu slow_ticks=%lu latest_refresh_us=%lu max_refresh_us=%lu; "
             "strip=%dB",
             ticks_.load(), refreshes_.load(), slow_ticks_.load(), refresh_us_.load(),
             max_refresh_us_.exchange(0), DISPLAY_WIDTH * 20 * 2);
}

void PocketDisplay::UpdateClockMode() {
    const auto mode = clock_state_.Mode();
    if (panel_test_active_ || (scene_renderer_ && scene_renderer_->Active()) || !clock_renderer_ ||
        !renderer_ || rendered_mode_ == mode)
        return;
    rendered_mode_ = mode;
    const bool clock = mode == pocket::DisplayMode::CLOCK;
    renderer_->Visible(!clock);
    clock_renderer_->Visible(clock);
    lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    // No animation, screen load or intermediate clear: one normal LVGL refresh.
    if (!clock)
        caption_until_ = 0;
    ESP_LOGI("PocketClock", "Display mode %s", clock ? "CLOCK" : "FACE");
}
void PocketDisplay::ShowClock(bool show) {
    DisplayLockGuard lock(this);
    if (!lock)
        return;
    if (panel_test_active_)
        EndPanelTest();
    const bool was_scene = scene_renderer_ && scene_renderer_->Active();
    if (was_scene) {
        scene_renderer_->Hide();
        scene_until_ = 0;
    }
    if (show) {
        color_test_ = false;
        renderer_->ColorTest(false);
        clock_state_.Show();
    } else {
        clock_state_.Face();
    }
    if (was_scene && renderer_ && clock_renderer_) {
        rendered_mode_ = show ? pocket::DisplayMode::CLOCK : pocket::DisplayMode::FACE;
        renderer_->Visible(!show);
        clock_renderer_->Visible(show);
        lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
        if (!show)
            caption_until_ = 0;
        ESP_LOGI("PocketClock", "Display mode %s", show ? "CLOCK" : "FACE");
    } else {
        UpdateClockMode();
    }
}

void PocketDisplay::BeginPanelTest(pocket::PanelPattern pattern, bool sequence) {
    if (!panel_diagnostics_ || !renderer_ || !clock_renderer_)
        return;
    panel_test_auto_ = false;
    if (!panel_test_active_)
        panel_test_restore_clock_ = clock_state_.Mode() == pocket::DisplayMode::CLOCK;
    panel_test_active_ = true;
    panel_test_sequence_ = sequence;
    panel_test_stage_ = static_cast<unsigned>(pattern);
    panel_test_next_ = Now() + pocket::kPanelTestHoldMs;
    color_test_ = false;
    if (scene_renderer_ && scene_renderer_->Active()) {
        scene_renderer_->Hide();
        scene_until_ = 0;
    }
    renderer_->ColorTest(false);
    renderer_->Visible(false);
    clock_renderer_->Visible(false);
    lv_obj_add_flag(caption_, LV_OBJ_FLAG_HIDDEN);
    panel_diagnostics_->Show(pattern);
    ESP_LOGI("PocketPanel", "DISPLAY TEST %u/%u: %s; %s; visual result PENDING",
             panel_test_stage_ + 1, pocket::kPanelTestStages, pocket::PanelPatternName(pattern),
             sequence ? "hold 3s; automatic sequence" : "held until home/clock/displaytest");
}
void PocketDisplay::EndPanelTest() {
    panel_test_active_ = panel_test_sequence_ = false;
    panel_diagnostics_->Hide();
    if (panel_test_restore_clock_)
        clock_state_.Show();
    else
        clock_state_.Face();
    const bool clock = panel_test_restore_clock_;
    rendered_mode_ = clock ? pocket::DisplayMode::CLOCK : pocket::DisplayMode::FACE;
    renderer_->Visible(!clock);
    clock_renderer_->Visible(clock);
    caption_until_ = 0;
    ESP_LOGI("PocketPanel", "DISPLAY TEST ended: restored %s; physical panel result PENDING",
             clock ? "CLOCK" : "FACE");
}
void PocketDisplay::StartDisplayTest() {
    DisplayLockGuard lock(this);
    if (lock)
        BeginPanelTest(pocket::PanelPattern::Black, true);
}
void PocketDisplay::HoldDisplayTest(pocket::PanelPattern pattern) {
    DisplayLockGuard lock(this);
    if (lock)
        BeginPanelTest(pattern, false);
}
