#include "face_renderer.h"
#include <cmath>

namespace pocket::face {
namespace {
lv_obj_t* Shape(lv_obj_t* parent, uint32_t color, int radius = LV_RADIUS_CIRCLE) {
    auto* obj = lv_obj_create(parent);
    lv_obj_remove_style_all(obj);
    lv_obj_remove_flag(obj, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(obj, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_style_bg_color(obj, lv_color_hex(color), 0);
    lv_obj_set_style_bg_opa(obj, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(obj, radius, 0);
    return obj;
}
void Bounds(lv_obj_t* obj, const Rect& rect) {
    // LVGL setters skip invalidation for unchanged integer geometry.
    lv_obj_set_pos(obj, rect.x, rect.y);
    lv_obj_set_size(obj, rect.w, rect.h);
}
void SetHidden(lv_obj_t* obj, bool hidden) {
    const bool is_hidden = lv_obj_has_flag(obj, LV_OBJ_FLAG_HIDDEN);
    if (hidden && !is_hidden)
        lv_obj_add_flag(obj, LV_OBJ_FLAG_HIDDEN);
    else if (!hidden && is_hidden)
        lv_obj_remove_flag(obj, LV_OBJ_FLAG_HIDDEN);
}
void BgOpacity(lv_obj_t* obj, uint8_t value) {
    if (lv_obj_get_style_bg_opa(obj, LV_PART_MAIN) != value)
        lv_obj_set_style_bg_opa(obj, value, 0);
}
void LineOpacity(lv_obj_t* obj, uint8_t value) {
    if (lv_obj_get_style_line_opa(obj, LV_PART_MAIN) != value)
        lv_obj_set_style_line_opa(obj, value, 0);
}
void MouthOpacity(lv_obj_t* obj, uint8_t value) {
    if (lv_obj_get_style_bg_opa(obj, LV_PART_MAIN) != value)
        lv_obj_set_style_bg_opa(obj, value, 0);
    if (lv_obj_get_style_border_opa(obj, LV_PART_MAIN) != value)
        lv_obj_set_style_border_opa(obj, value, 0);
}
Rect Expand(const Rect& rect, int amount) {
    return {rect.x - amount, rect.y - amount, rect.w + 2 * amount, rect.h + 2 * amount};
}
uint32_t Shade(uint32_t color, uint32_t brightness) {
    return (((color >> 16) & 255) * brightness / 255 << 16) |
           (((color >> 8) & 255) * brightness / 255 << 8) | ((color & 255) * brightness / 255);
}
lv_obj_t* Line(lv_obj_t* parent, int width) {
    auto* line = lv_line_create(parent);
    lv_obj_remove_style_all(line);
    lv_obj_set_style_line_color(line, lv_color_hex(kEye), 0);
    lv_obj_set_style_line_width(line, width, 0);
    lv_obj_set_style_line_rounded(line, true, 0);
    return line;
}
void Curve(lv_obj_t* line, std::array<lv_point_precise_t, 6>& points, int width, int bend) {
    bool changed = false;
    for (int i = 0; i < static_cast<int>(points.size()); ++i) {
        lv_point_precise_t point = {static_cast<lv_value_precise_t>(i * width / 5),
                                    static_cast<lv_value_precise_t>(
                                        std::lround(10 + bend * std::sin(i * 3.14159265f / 5)))};
        if (points[i].x != point.x || points[i].y != point.y)
            changed = true;
        points[i] = point;
    }
    if (changed)
        lv_line_set_points(line, points.data(), points.size());
}
}  // namespace

Renderer::Renderer(lv_obj_t* screen) {
    lv_obj_remove_style_all(screen);
    lv_obj_set_style_bg_color(screen, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, 0);
    lv_obj_set_style_opa(screen, LV_OPA_COVER, 0);
    lv_obj_remove_flag(screen, LV_OBJ_FLAG_SCROLLABLE);
    root_ = lv_obj_create(screen);
    lv_obj_remove_style_all(root_);
    lv_obj_set_pos(root_, 0, 0);
    lv_obj_set_style_bg_color(root_, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(root_, LV_OPA_COVER, 0);
    lv_obj_set_style_opa(root_, LV_OPA_COVER, 0);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(root_, kWidth, kHeight);
    for (int i = 0; i < 2; ++i) {
        rim_[i] = Shape(root_, 0x000000, 43 - i * 3);
        lv_obj_add_flag(rim_[i], LV_OBJ_FLAG_HIDDEN);
    }
    plate_ = Shape(root_, 0x000000, 38);
    lv_obj_add_flag(plate_, LV_OBJ_FLAG_HIDDEN);
    for (auto& eye : eyes_) {
        for (auto& glow : eye.glow)
            glow = Shape(root_, kEye);
        eye.body = Shape(root_, kEye);
        lv_obj_set_style_bg_grad_color(eye.body, lv_color_hex(0xe1e5ef), 0);
        lv_obj_set_style_bg_grad_dir(eye.body, LV_GRAD_DIR_VER, 0);
        eye.highlight = Shape(root_, kHighlight);
        eye.sparkle = Shape(root_, 0xffffff);
        eye.smile = Line(root_, 7);
        lv_obj_add_flag(eye.smile, LV_OBJ_FLAG_HIDDEN);
    }
    for (auto& cheek : cheeks_) {
        for (auto*& layer : cheek)
            layer = Shape(root_, kBlush);
    }
    smile_ = Line(root_, 4);
    mouth_ = Shape(root_, 0x5c1f2e);
    lv_obj_set_style_border_color(mouth_, lv_color_hex(kEye), 0);
    lv_obj_set_style_border_width(mouth_, 3, 0);
    lv_obj_add_flag(mouth_, LV_OBJ_FLAG_HIDDEN);
    for (auto& dot : dots_) {
        dot = Shape(root_, kCoral);
        lv_obj_add_flag(dot, LV_OBJ_FLAG_HIDDEN);
    }
    for (int i = 0; i < 3; ++i) {
        colors_[i] = Shape(screen, i == 0 ? 0xff0000 : i == 1 ? 0x00ff00 : 0x0000ff, 6);
        Bounds(colors_[i], {8 + i * 89, 8, 86, 180});
        lv_obj_add_flag(colors_[i], LV_OBJ_FLAG_HIDDEN);
    }
}

void Renderer::Draw(const Frame& frame) {
    if (color_test_)
        return;
    // plate_ and rim_[0..1] are pure 0x000000 on the 0x000000 root_ background
    // with no border or gradient; keeping them permanently hidden eliminates
    // full-screen rounded-rect invalidations and LVGL opacity-layer stalls.
    const bool show_cheeks = frame.blush > 0 && frame.opacity > 0;
    for (int i = 0; i < 2; ++i) {
        auto& eye = eyes_[i];
        const auto& rect = frame.eyes[i];
        for (int j = 0; j < 2; ++j) {
            const uint8_t glow_opa = static_cast<uint8_t>(
                frame.glow * frame.opacity / (j ? 255 : 510) * (255 - frame.happy_eyes) / 255);
            if (glow_opa == 0) {
                SetHidden(eye.glow[j], true);
            } else {
                SetHidden(eye.glow[j], false);
                Bounds(eye.glow[j], Expand(rect, j ? 3 : 7));
                BgOpacity(eye.glow[j], glow_opa);
            }
        }
        const uint8_t normal_opa =
            static_cast<uint8_t>(frame.opacity * (255 - frame.happy_eyes) / 255);
        if (normal_opa == 0) {
            SetHidden(eye.body, true);
            SetHidden(eye.highlight, true);
            SetHidden(eye.sparkle, true);
        } else {
            SetHidden(eye.body, false);
            Bounds(eye.body, rect);
            const lv_color_t eye_color = lv_color_hex(frame.eye_color);
            if (!drawn_ ||
                !lv_color_eq(lv_obj_get_style_bg_color(eye.body, LV_PART_MAIN), eye_color))
                lv_obj_set_style_bg_color(eye.body, eye_color, 0);
            BgOpacity(eye.body, normal_opa);
            const uint8_t highlight_opa =
                rect.h > 20 ? static_cast<uint8_t>(normal_opa * 150 / 255) : 0;
            if (highlight_opa == 0) {
                SetHidden(eye.highlight, true);
            } else {
                SetHidden(eye.highlight, false);
                Bounds(eye.highlight,
                       {rect.x + 7, rect.y + 6, std::max(1, rect.w - 14), std::max(1, rect.h / 3)});
                BgOpacity(eye.highlight, highlight_opa);
            }
            const uint8_t sparkle_opa =
                rect.h > 22 ? static_cast<uint8_t>(normal_opa * 190 / 255) : 0;
            if (sparkle_opa == 0) {
                SetHidden(eye.sparkle, true);
            } else {
                SetHidden(eye.sparkle, false);
                Bounds(eye.sparkle, {rect.x + 10, rect.y + 9, 6, 4});
                BgOpacity(eye.sparkle, sparkle_opa);
            }
        }
        const uint8_t happy_opa = static_cast<uint8_t>(frame.happy_eyes * frame.opacity / 255);
        if (happy_opa == 0) {
            SetHidden(eye.smile, true);
        } else {
            SetHidden(eye.smile, false);
            Curve(eye.smile, eye.points, rect.w, frame.eye_curve);
            lv_obj_set_pos(eye.smile, rect.x, rect.y + rect.h / 2 - 10);
            LineOpacity(eye.smile, happy_opa);
        }
        // Preblend five oval shades against our black background. Repeated very
        // low-alpha RGB565 mixing otherwise shifts dim pink toward green.
        // All objects are allocated once; LVGL invalidates their old/new bounds.
        for (int layer = 0; layer < 5; ++layer) {
            auto* cheek_obj = cheeks_[i][layer];
            if (!show_cheeks) {
                SetHidden(cheek_obj, true);
                continue;
            }
            SetHidden(cheek_obj, false);
            const auto& cheek = frame.cheeks[i];
            const int width = cheek.w * (100 - layer * 18) / 100;
            const int height = std::max(6, cheek.h * (100 - layer * 18) / 100);
            Bounds(cheek_obj, {cheek.x + (cheek.w - width) / 2, cheek.y + (cheek.h - height) / 2,
                               width, height});
            if (!drawn_ || frame.blush != previous_.blush || frame.opacity != previous_.opacity) {
                const uint32_t brightness =
                    (35 + layer * 33) * frame.blush * frame.opacity / (128 * 255);
                const lv_color_t color = lv_color_hex(Shade(kBlush, brightness));
                if (!drawn_ ||
                    !lv_color_eq(lv_obj_get_style_bg_color(cheek_obj, LV_PART_MAIN), color))
                    lv_obj_set_style_bg_color(cheek_obj, color, 0);
            }
        }
    }
    const uint8_t smile_opa =
        static_cast<uint8_t>((255 - frame.mouth_opacity) * frame.opacity / 255);
    if (smile_opa == 0) {
        SetHidden(smile_, true);
    } else {
        SetHidden(smile_, false);
        Curve(smile_, smile_points_, frame.smile_width, frame.smile_curve);
        lv_obj_set_pos(smile_, 140 + frame.head_x - frame.smile_width / 2, 147 + frame.head_y);
        // Shade instead of blending: translucent rounded joints show as dots.
        const lv_color_t shade = lv_color_hex(Shade(kEye, smile_opa));
        if (!lv_color_eq(lv_obj_get_style_line_color(smile_, LV_PART_MAIN), shade))
            lv_obj_set_style_line_color(smile_, shade, 0);
    }
    const uint8_t mouth_opa = static_cast<uint8_t>(frame.mouth_opacity * frame.opacity / 255);
    if (mouth_opa == 0) {
        SetHidden(mouth_, true);
    } else {
        SetHidden(mouth_, false);
        Bounds(mouth_, frame.mouth);
        MouthOpacity(mouth_, mouth_opa);
    }
    for (int i = 0; i < 3; ++i) {
        if (frame.dots[i] == 0) {
            SetHidden(dots_[i], true);
        } else {
            SetHidden(dots_[i], false);
            Bounds(dots_[i],
                   {127 + i * 10, std::min(173, frame.plate.y + frame.plate.h - 17), 5, 5});
            BgOpacity(dots_[i], frame.dots[i]);
        }
    }
    previous_ = frame;
    drawn_ = true;
}

void Renderer::ColorTest(bool show) {
    color_test_ = show;
    for (auto* color : colors_) {
        if (show)
            lv_obj_remove_flag(color, LV_OBJ_FLAG_HIDDEN);
        else
            lv_obj_add_flag(color, LV_OBJ_FLAG_HIDDEN);
    }
}
void Renderer::Destroy() {
    for (auto*& color : colors_) {
        if (color)
            lv_obj_delete(color);
        color = nullptr;
    }
    if (root_)
        lv_obj_delete(root_);
    root_ = nullptr;
}
}  // namespace pocket::face
