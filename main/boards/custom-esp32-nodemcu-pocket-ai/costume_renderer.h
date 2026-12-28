#pragma once
#include <lvgl.h>
#include "costume.h"

namespace pocket::face {
// One transparent LVGL object that paints the costume list and invalidates only
// the shapes that changed. Allocates nothing after construction.
class CostumeRenderer {
public:
    // Parent it to Renderer::Root() so scenes and the clock hide it too.
    explicit CostumeRenderer(lv_obj_t* parent);
    CostumeRenderer(const CostumeRenderer&) = delete;
    CostumeRenderer& operator=(const CostumeRenderer&) = delete;
    void Draw(const CostumeInput& input);
    bool Overflowed() const { return lists_[current_].overflow; }

private:
    static void Paint(lv_event_t* event);
    lv_obj_t* root_ = nullptr;
    OpList lists_[2];
    int current_ = 0;
};
}  // namespace pocket::face
