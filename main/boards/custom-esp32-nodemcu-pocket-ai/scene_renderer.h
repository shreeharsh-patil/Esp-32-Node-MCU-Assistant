#pragma once
#include <lvgl.h>
#include <array>
#include <cstddef>
#include <cstdint>

namespace pocket {

enum class Scene : uint8_t {
    None = 0,
    Snow,
    Fire,
    Rain,
    Storm,
    Stars,
    Moon,
    Sun,
    Hearts,
    Matrix,
    Confetti,
    Ocean,
    Rainbow,
    Drawing,
    Weather,
};

enum class DrawKind : uint8_t {
    Circle = 0,
    Rect,
    Ellipse,
    Triangle,
    Line,
    Arc,
    CircleStroke,
    RectStroke,
};

// Packed to 16 bytes exact so 128 ops occupy 2,048 bytes inline (zero heap).
// color_kind: bits [23:0] = 24-bit RGB, bits [31:24] = DrawKind.
// f_opa:      bits [8:0]  = f + 60 (range -60..451), bits [15:9] = opacity % (0..100).
struct DrawOp {
    static constexpr int kFOffset = 60;

    uint32_t color_kind = 0x00ffffffu;
    int16_t a = 0;
    int16_t b = 0;
    int16_t c = 0;
    int16_t d = 0;
    int16_t e = 0;
    uint16_t f_opa = static_cast<uint16_t>((100u << 9) | kFOffset);

    DrawKind kind() const { return static_cast<DrawKind>((color_kind >> 24) & 0xffu); }
    uint32_t color() const { return color_kind & 0x00ffffffu; }
    int f() const { return static_cast<int>(f_opa & 0x01ffu) - kFOffset; }
    int opa_pct() const { return static_cast<int>((f_opa >> 9) & 0x7fu); }
    lv_opa_t opa() const {
        const int raw = opa_pct();
        const int pct = raw < 0 ? 0 : (raw > 100 ? 100 : raw);
        return static_cast<lv_opa_t>((pct * 255) / 100);
    }

    void set_kind(DrawKind k) {
        color_kind = (color_kind & 0x00ffffffu) | (static_cast<uint32_t>(k) << 24);
    }
    void set_color(uint32_t rgb) { color_kind = (color_kind & 0xff000000u) | (rgb & 0x00ffffffu); }
    void set_f(int val) {
        const int clamped =
            val < -kFOffset ? -kFOffset : (val > 511 - kFOffset ? 511 - kFOffset : val);
        f_opa =
            static_cast<uint16_t>((f_opa & 0xfe00u) | static_cast<uint16_t>(clamped + kFOffset));
    }
    void set_opa_pct(int pct) {
        const int clamped = pct < 0 ? 0 : (pct > 100 ? 100 : pct);
        f_opa = static_cast<uint16_t>((f_opa & 0x01ffu) | (static_cast<uint16_t>(clamped) << 9));
    }
};
static_assert(sizeof(DrawOp) == 16, "DrawOp must stay packed to 16 bytes");

Scene ParseSceneName(const char* name);
const char* SceneName(Scene scene);

// Zero-heap, single-widget procedural animated scene, weather card, and vector
// drawing renderer (280x240 RGB565). Clips primitives against LVGL's active
// strip buffer so it stays fast and safe on a no-PSRAM classic ESP32.
class SceneRenderer {
public:
    static constexpr size_t kMaxDrawOps = 128;
    // Maximum drawing spec length excluding the optional "draw:" prefix.
    static constexpr size_t kMaxDrawSpecLen = 3200;

    explicit SceneRenderer(lv_obj_t* screen);
    ~SceneRenderer();
    SceneRenderer(const SceneRenderer&) = delete;
    SceneRenderer& operator=(const SceneRenderer&) = delete;

    void Show(Scene scene, uint64_t now_ms);
    bool ShowDrawing(const char* spec, uint64_t now_ms);
    // Wire format (without "weather:" prefix):
    // city|tempC|condition|humidity|windKmh|rainChance|feelsLike|isDay
    bool ShowWeather(const char* spec, uint64_t now_ms);
    void Hide();
    void Update(uint64_t now_ms);
    bool Active() const { return scene_ != Scene::None; }
    Scene Current() const { return scene_; }
    size_t DrawingOps() const { return op_count_; }

private:
    struct WeatherData {
        char city[25] = {};
        char condition[21] = {};
        char temp_str[6] = {};
        char feels_prefix[12] = {};
        char hum_str[8] = {};
        char wind_str[12] = {};
        char rain_str[8] = {};
        uint8_t kind = 0;
        bool is_day = true;
        bool valid = false;
    };

    lv_obj_t* root_ = nullptr;
    Scene scene_ = Scene::None;
    uint64_t started_ms_ = 0;
    uint32_t frame_ = 0;
    uint32_t draw_bg_ = 0x0b1224;
    uint32_t draw_bg_end_ = 0x0b1224;
    uint32_t last_bg_ = 0x000000;
    uint32_t last_bg_end_ = 0x000000;
    lv_grad_dir_t last_grad_dir_ = LV_GRAD_DIR_NONE;
    bool draw_grad_ = false;
    std::array<DrawOp, kMaxDrawOps> ops_{};
    size_t op_count_ = 0;
    WeatherData weather_{};

    void ApplyRootBg(uint32_t top, uint32_t bottom, bool gradient);
    static void Draw(lv_event_t* event);
};

}  // namespace pocket
