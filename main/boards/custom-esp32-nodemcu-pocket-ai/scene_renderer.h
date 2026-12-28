#pragma once
#include <lvgl.h>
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
};

Scene ParseSceneName(const char* name);
const char* SceneName(Scene scene);

// Zero-heap, single-widget procedural animated scene renderer (280x240 RGB565).
// Uses only lv_draw_rect primitives clipped against LVGL's active strip buffer
// so it stays fast and memory-safe on a no-PSRAM classic ESP32 over 10 MHz SPI.
class SceneRenderer {
public:
    explicit SceneRenderer(lv_obj_t* screen);
    ~SceneRenderer();
    SceneRenderer(const SceneRenderer&) = delete;
    SceneRenderer& operator=(const SceneRenderer&) = delete;

    void Show(Scene scene, uint64_t now_ms);
    void Hide();
    void Update(uint64_t now_ms);
    bool Active() const { return scene_ != Scene::None; }
    Scene Current() const { return scene_; }

private:
    lv_obj_t* root_ = nullptr;
    Scene scene_ = Scene::None;
    uint64_t started_ms_ = 0;
    uint32_t frame_ = 0;

    static void Draw(lv_event_t* event);
};

}  // namespace pocket
