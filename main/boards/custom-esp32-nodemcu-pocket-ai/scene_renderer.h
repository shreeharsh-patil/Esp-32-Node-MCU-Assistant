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
};

enum class DrawKind : uint8_t {
    Circle = 0,
    Rect,
    Ellipse,
    Triangle,
    Line,
};

struct DrawOp {
    DrawKind kind = DrawKind::Circle;
    uint8_t opa = 255;
    int16_t a = 0;
    int16_t b = 0;
    int16_t c = 0;
    int16_t d = 0;
    int16_t e = 0;
    int16_t f = 0;
    uint32_t color = 0xffffff;
};

Scene ParseSceneName(const char* name);
const char* SceneName(Scene scene);

// Zero-heap, single-widget procedural animated scene and vector drawing renderer
// (280x240 RGB565). Uses only lv_draw_rect primitives clipped against LVGL's
// active strip buffer so it stays fast and safe on a no-PSRAM classic ESP32.
class SceneRenderer {
public:
    static constexpr size_t kMaxDrawOps = 64;

    explicit SceneRenderer(lv_obj_t* screen);
    ~SceneRenderer();
    SceneRenderer(const SceneRenderer&) = delete;
    SceneRenderer& operator=(const SceneRenderer&) = delete;

    void Show(Scene scene, uint64_t now_ms);
    bool ShowDrawing(const char* spec, uint64_t now_ms);
    void Hide();
    void Update(uint64_t now_ms);
    bool Active() const { return scene_ != Scene::None; }
    Scene Current() const { return scene_; }
    size_t DrawingOps() const { return op_count_; }

private:
    lv_obj_t* root_ = nullptr;
    Scene scene_ = Scene::None;
    uint64_t started_ms_ = 0;
    uint32_t frame_ = 0;
    uint32_t draw_bg_ = 0x0b1224;
    std::array<DrawOp, kMaxDrawOps> ops_{};
    size_t op_count_ = 0;

    static void Draw(lv_event_t* event);
};

}  // namespace pocket
