#include "scene_renderer.h"
#include <algorithm>
#include <cmath>
#include <cstring>

namespace pocket {
namespace {

constexpr int kWidth = 280;
constexpr int kHeight = 240;
constexpr float kTwoPi = 6.2831853f;

inline uint32_t Hash(uint32_t x) {
    x ^= x >> 16;
    x *= 0x7feb352dU;
    x ^= x >> 15;
    x *= 0x846ca68bU;
    x ^= x >> 16;
    return x;
}

inline void FillRect(lv_layer_t* layer, int x1, int y1, int x2, int y2, uint32_t color,
                     lv_opa_t opa = LV_OPA_COVER, int32_t radius = 0) {
    if (x2 < x1 || y2 < y1)
        return;
    lv_area_t area{x1, y1, x2, y2};
    if (area.x1 > layer->_clip_area.x2 || area.x2 < layer->_clip_area.x1 ||
        area.y1 > layer->_clip_area.y2 || area.y2 < layer->_clip_area.y1)
        return;
    lv_draw_rect_dsc_t dsc;
    lv_draw_rect_dsc_init(&dsc);
    dsc.bg_color = lv_color_hex(color);
    dsc.bg_opa = opa;
    dsc.radius = radius;
    lv_draw_rect(layer, &dsc, &area);
}

inline void FillCircle(lv_layer_t* layer, int cx, int cy, int r, uint32_t color,
                       lv_opa_t opa = LV_OPA_COVER) {
    if (r <= 0)
        return;
    FillRect(layer, cx - r, cy - r, cx + r, cy + r, color, opa, LV_RADIUS_CIRCLE);
}

uint32_t SceneBackground(Scene scene, uint32_t frame) {
    switch (scene) {
        case Scene::Snow:
            return 0x081326;
        case Scene::Fire:
            return 0x160602;
        case Scene::Rain:
            return 0x081422;
        case Scene::Storm: {
            const uint32_t phase = frame % 46;
            if (phase == 12 || phase == 14)
                return 0x2e3f5c;
            return 0x060b14;
        }
        case Scene::Stars:
            return 0x030612;
        case Scene::Moon:
            return 0x070d24;
        case Scene::Sun:
            return 0x14385c;
        case Scene::Hearts:
            return 0x1a0612;
        case Scene::Matrix:
            return 0x000000;
        case Scene::Confetti:
            return 0x0c0c18;
        case Scene::Ocean:
            return 0x071a30;
        case Scene::Rainbow:
            return 0x0c1b30;
        default:
            return 0x000000;
    }
}

void DrawSnow(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Soft night horizon glow + snow bank along the bottom edge.
    FillRect(layer, b.x1, b.y1 + 206, b.x2, b.y2, 0xd8e8f8, LV_OPA_COVER);
    FillRect(layer, b.x1, b.y1 + 198, b.x2, b.y1 + 208, 0xb8d4f0, LV_OPA_COVER);
    FillCircle(layer, b.x1 + 52, b.y1 + 216, 42, 0xeef6ff);
    FillCircle(layer, b.x1 + 146, b.y1 + 220, 48, 0xeef6ff);
    FillCircle(layer, b.x1 + 236, b.y1 + 214, 46, 0xeef6ff);
    // Faint moon glow in top-right corner.
    FillCircle(layer, b.x1 + 234, b.y1 + 40, 26, 0x243b60, LV_OPA_70);
    FillCircle(layer, b.x1 + 234, b.y1 + 40, 14, 0xdcecff, LV_OPA_90);
    for (int i = 0; i < 28; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 2654435761U + 11U);
        const int base_x = static_cast<int>(h % kWidth);
        const int speed = 2 + static_cast<int>((h >> 8) % 4);
        const int offset_y = static_cast<int>((h >> 12) % (kHeight + 16));
        const int y = (offset_y + static_cast<int>(frame) * speed) % (kHeight + 16) - 8;
        const float sway =
            std::sin(static_cast<float>(frame) * 0.14f + static_cast<float>(i) * 0.9f);
        const int x = (base_x + static_cast<int>(sway * 10.0f) + kWidth) % kWidth;
        const int r = 2 + static_cast<int>((h >> 18) % 3);
        const uint32_t color = (i % 3 == 0) ? 0xcde6ff : 0xffffff;
        FillCircle(layer, b.x1 + x, b.y1 + y, r, color, (i % 4 == 0) ? LV_OPA_70 : LV_OPA_COVER);
    }
}

void DrawFire(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Glowing bed of coals.
    FillRect(layer, b.x1 + 36, b.y1 + 216, b.x1 + 244, b.y2, 0x4a1004);
    FillCircle(layer, b.x1 + 140, b.y1 + 208, 72, 0x6e1804, LV_OPA_60);
    // Layered dancing flame tongues (back red -> orange -> yellow -> white core).
    for (int i = 0; i < 9; ++i) {
        const float phase = static_cast<float>(frame) * 0.36f + static_cast<float>(i) * 1.15f;
        const int cx = 62 + i * 19 + static_cast<int>(std::sin(phase * 0.8f) * 6.0f);
        const int edge_dist = std::abs(i - 4);
        const int base_h = 112 - edge_dist * 17;
        const int pulse = static_cast<int>((std::sin(phase) + std::cos(phase * 1.7f)) * 12.0f);
        const int h = std::max(38, base_h + pulse);
        const int w = 22 - edge_dist * 2;
        FillCircle(layer, b.x1 + cx, b.y1 + 216 - h / 3, w + 4, 0xd82806, LV_OPA_90);
        FillCircle(layer, b.x1 + cx, b.y1 + 216 - (h * 2) / 3, std::max(8, w - 3), 0xff5a08,
                   LV_OPA_90);
        FillCircle(layer, b.x1 + cx, b.y1 + 216 - h, std::max(5, w / 2), 0xffb01a, LV_OPA_80);
    }
    // Bright inner core.
    const int core_pulse = static_cast<int>(std::sin(static_cast<float>(frame) * 0.45f) * 7.0f);
    FillCircle(layer, b.x1 + 140, b.y1 + 188, 34 + core_pulse / 2, 0xffd23f, LV_OPA_90);
    FillCircle(layer, b.x1 + 140, b.y1 + 202, 22, 0xfff5c0, LV_OPA_COVER);
    // Rising embers and sparks.
    for (int i = 0; i < 18; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 2246822519U + 7U);
        const int life = 190;
        const int age = (static_cast<int>(h % life) +
                         static_cast<int>(frame) * (3 + static_cast<int>((h >> 9) % 4))) %
                        life;
        const int y = 202 - age;
        const float drift = std::sin(static_cast<float>(frame) * 0.25f + static_cast<float>(i));
        const int x = 80 + static_cast<int>((h >> 12) % 120) + static_cast<int>(drift * 14.0f);
        const uint32_t color = (age < 70) ? 0xffe066 : (age < 130 ? 0xff7b1a : 0xff3b0f);
        const lv_opa_t opa = (age > 150) ? LV_OPA_50 : LV_OPA_COVER;
        FillCircle(layer, b.x1 + x, b.y1 + y, (i % 4 == 0) ? 3 : 2, color, opa);
    }
}

void DrawRain(lv_layer_t* layer, const lv_area_t& b, uint32_t frame, bool storm) {
    // Cloud bank across the top.
    const uint32_t cloud_col = storm ? 0x1e2636 : 0x2a3b52;
    for (int i = 0; i < 6; ++i) {
        const int cx =
            24 + i * 48 + static_cast<int>(std::sin(static_cast<float>(frame) * 0.05f + i) * 5.0f);
        FillCircle(layer, b.x1 + cx, b.y1 + 20 + (i % 2) * 8, 30, cloud_col, LV_OPA_COVER);
    }
    // Lightning bolt during storm flash frames.
    if (storm && (frame % 46 == 12 || frame % 46 == 14)) {
        const int lx = 115 + static_cast<int>((frame / 46) % 3) * 32;
        FillRect(layer, b.x1 + lx, b.y1 + 36, b.x1 + lx + 5, b.y1 + 92, 0xffffe0);
        FillRect(layer, b.x1 + lx - 12, b.y1 + 88, b.x1 + lx + 12, b.y1 + 96, 0xfff8b0);
        FillRect(layer, b.x1 + lx - 16, b.y1 + 94, b.x1 + lx - 10, b.y1 + 148, 0xffffe0);
        FillRect(layer, b.x1 + lx - 24, b.y1 + 144, b.x1 + lx - 4, b.y1 + 152, 0xfff8b0);
        FillRect(layer, b.x1 + lx - 8, b.y1 + 150, b.x1 + lx - 3, b.y1 + 216, 0xffffff);
    }
    // Wet ground reflection strip.
    FillRect(layer, b.x1, b.y1 + 224, b.x2, b.y2, storm ? 0x162233 : 0x1b3450);
    // Falling rain streaks.
    for (int i = 0; i < 26; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 3266489917U + 3U);
        const int speed = 13 + static_cast<int>((h >> 6) % 7);
        const int x = static_cast<int>(h % kWidth);
        const int y =
            (static_cast<int>((h >> 10) % 210) + static_cast<int>(frame) * speed) % 198 + 30;
        const int len = 10 + static_cast<int>((h >> 16) % 9);
        const uint32_t drop_col = (i % 3 == 0) ? 0xc2e6ff : 0x6cb4ee;
        FillRect(layer, b.x1 + x, b.y1 + y, b.x1 + x + 1, b.y1 + y + len, drop_col, LV_OPA_90, 1);
        if (y + len >= 220) {
            const int rw = 4 + ((static_cast<int>(frame) + i) % 8);
            FillRect(layer, b.x1 + x - rw, b.y1 + 227, b.x1 + x + rw, b.y1 + 229, 0x9cd4ff,
                     LV_OPA_70, 1);
        }
    }
}

void DrawStars(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    for (int i = 0; i < 32; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 668265263U + 19U);
        const int x = static_cast<int>(h % (kWidth - 12)) + 6;
        const int y = static_cast<int>((h >> 10) % (kHeight - 16)) + 8;
        const float tw = std::sin(static_cast<float>(frame) * 0.22f + static_cast<float>(i) * 1.7f);
        const int r = (tw > 0.45f) ? 3 : ((tw > -0.2f) ? 2 : 1);
        const uint32_t col = (i % 5 == 0) ? 0xffe9a6 : ((i % 4 == 0) ? 0xbde0ff : 0xffffff);
        FillCircle(layer, b.x1 + x, b.y1 + y, r, col, tw > -0.5f ? LV_OPA_COVER : LV_OPA_50);
    }
    // Occasional shooting star sweeping diagonally.
    const int p = static_cast<int>(frame % 36);
    if (p < 14) {
        const int sx = 30 + p * 18;
        const int sy = 28 + p * 9;
        for (int t = 0; t < 5; ++t) {
            FillCircle(layer, b.x1 + sx - t * 9, b.y1 + sy - t * 4, std::max(1, 3 - t / 2),
                       t == 0 ? 0xffffff : 0x9fd2ff, static_cast<lv_opa_t>(240 - t * 45));
        }
    }
}

void DrawMoon(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    for (int i = 0; i < 20; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 374761393U + 5U);
        const int x = static_cast<int>(h % (kWidth - 12)) + 6;
        const int y = static_cast<int>((h >> 8) % 170) + 8;
        const float tw = std::sin(static_cast<float>(frame) * 0.16f + static_cast<float>(i) * 1.3f);
        FillCircle(layer, b.x1 + x, b.y1 + y, tw > 0.4f ? 2 : 1, 0xfff5d6,
                   tw > 0 ? LV_OPA_COVER : LV_OPA_50);
    }
    // Crescent moon made from glowing circle + sky-colored cutout.
    FillCircle(layer, b.x1 + 140, b.y1 + 104, 62, 0x1a284f, LV_OPA_70);
    FillCircle(layer, b.x1 + 140, b.y1 + 104, 46, 0xffeeb0, LV_OPA_COVER);
    FillCircle(layer, b.x1 + 158, b.y1 + 92, 42, 0x070d24, LV_OPA_COVER);
    // Drifting soft cloud across lower frame.
    const int cx = (static_cast<int>(frame) * 2) % (kWidth + 120) - 60;
    FillCircle(layer, b.x1 + cx, b.y1 + 188, 28, 0x203152, LV_OPA_90);
    FillCircle(layer, b.x1 + cx + 30, b.y1 + 182, 34, 0x283c63, LV_OPA_90);
    FillCircle(layer, b.x1 + cx + 62, b.y1 + 190, 26, 0x203152, LV_OPA_90);
}

void DrawSun(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    const int cx = 140;
    const int cy = 114;
    const float pulse = std::sin(static_cast<float>(frame) * 0.18f);
    // Rotating sun rays.
    for (int i = 0; i < 12; ++i) {
        const float angle =
            static_cast<float>(frame) * 0.05f + (static_cast<float>(i) * kTwoPi / 12.0f);
        const int rx = cx + static_cast<int>(std::cos(angle) * (68.0f + pulse * 5.0f));
        const int ry = cy + static_cast<int>(std::sin(angle) * (68.0f + pulse * 5.0f));
        FillCircle(layer, b.x1 + rx, b.y1 + ry, 9, 0xffc93c, LV_OPA_80);
    }
    FillCircle(layer, b.x1 + cx, b.y1 + cy, 52 + static_cast<int>(pulse * 3.0f), 0xffa62b,
               LV_OPA_60);
    FillCircle(layer, b.x1 + cx, b.y1 + cy, 42, 0xffd147, LV_OPA_COVER);
    FillCircle(layer, b.x1 + cx - 6, b.y1 + cy - 6, 30, 0xffe885, LV_OPA_80);
    // Horizon hill silhouette at bottom.
    FillCircle(layer, b.x1 + 70, b.y1 + 258, 92, 0x1c6e46);
    FillCircle(layer, b.x1 + 220, b.y1 + 266, 98, 0x155938);
}

void DrawHeart(lv_layer_t* layer, int cx, int cy, int s, uint32_t color) {
    FillCircle(layer, cx - s / 2, cy - s / 4, s / 2 + 1, color);
    FillCircle(layer, cx + s / 2, cy - s / 4, s / 2 + 1, color);
    FillRect(layer, cx - s / 2 - 2, cy, cx + s / 2 + 2, cy + s / 3, color, LV_OPA_COVER, 2);
    FillRect(layer, cx - s / 3, cy + s / 3, cx + s / 3, cy + (s * 2) / 3, color, LV_OPA_COVER, 2);
    FillCircle(layer, cx, cy + (s * 3) / 4, std::max(2, s / 4), color);
}

void DrawHearts(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    static constexpr uint32_t kColors[] = {0xff4d7d, 0xff7aa2, 0xe82e68, 0xffa6c1};
    for (int i = 0; i < 12; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 2654435761U + 29U);
        const int base_x = 24 + static_cast<int>(h % (kWidth - 48));
        const int speed = 3 + static_cast<int>((h >> 7) % 3);
        const int y =
            kHeight + 20 -
            ((static_cast<int>((h >> 11) % (kHeight + 40)) + static_cast<int>(frame) * speed) %
             (kHeight + 40));
        const int sway = static_cast<int>(
            std::sin(static_cast<float>(frame) * 0.16f + static_cast<float>(i)) * 8.0f);
        const int size = 10 + static_cast<int>((h >> 16) % 10);
        DrawHeart(layer, b.x1 + base_x + sway, b.y1 + y, size, kColors[i % 4]);
    }
}

void DrawMatrix(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    for (int col = 0; col < 14; ++col) {
        const uint32_t h = Hash(static_cast<uint32_t>(col) * 1597334677U + 31U);
        const int x = 10 + col * 20;
        const int speed = 6 + static_cast<int>((h >> 8) % 6);
        const int head =
            (static_cast<int>((h >> 12) % 280) + static_cast<int>(frame) * speed) % 300 - 30;
        for (int s = 0; s < 10; ++s) {
            const int y = head - s * 12;
            if (y < -8 || y > kHeight)
                continue;
            const uint32_t color =
                (s == 0) ? 0xd9ffe0 : (s < 3 ? 0x26ff6b : (s < 6 ? 0x0ea844 : 0x064f1f));
            FillRect(layer, b.x1 + x, b.y1 + y, b.x1 + x + 8, b.y1 + y + 7, color, LV_OPA_COVER, 2);
        }
    }
}

void DrawConfetti(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    static constexpr uint32_t kColors[] = {0xff595e, 0xffca3a, 0x8ac926,
                                           0x1982c4, 0x6a4c93, 0xff85c0};
    for (int i = 0; i < 24; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 3266489917U + 41U);
        const int base_x = static_cast<int>(h % (kWidth - 12)) + 6;
        const int speed = 3 + static_cast<int>((h >> 7) % 5);
        const int y =
            (static_cast<int>((h >> 11) % (kHeight + 16)) + static_cast<int>(frame) * speed) %
                (kHeight + 16) -
            8;
        const int sway = static_cast<int>(
            std::sin(static_cast<float>(frame) * 0.25f + static_cast<float>(i)) * 9.0f);
        const bool flat = ((static_cast<int>(frame) + i) / 3) % 2 == 0;
        const int w = flat ? 8 : 5;
        const int ht = flat ? 4 : 8;
        FillRect(layer, b.x1 + base_x + sway, b.y1 + y, b.x1 + base_x + sway + w, b.y1 + y + ht,
                 kColors[i % 6], LV_OPA_COVER, 1);
    }
}

void DrawOcean(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Sunset / moon glow near the horizon.
    FillCircle(layer, b.x1 + 140, b.y1 + 102, 42, 0xff9f45, LV_OPA_50);
    FillCircle(layer, b.x1 + 140, b.y1 + 102, 26, 0xffd380, LV_OPA_90);
    // 3 layered rolling wave bands.
    static constexpr uint32_t kWaveColors[] = {0x0c4c7a, 0x106fa3, 0x189cc7};
    static constexpr int kWaveBase[] = {132, 162, 194};
    for (int row = 0; row < 3; ++row) {
        const float dir = (row % 2 == 0) ? 1.0f : -1.0f;
        const float phase =
            static_cast<float>(frame) * 0.22f * dir + static_cast<float>(row) * 1.4f;
        FillRect(layer, b.x1, b.y1 + kWaveBase[row] + 10, b.x2, b.y2, kWaveColors[row]);
        for (int x = -12; x < kWidth + 24; x += 28) {
            const int wy = kWaveBase[row] +
                           static_cast<int>(std::sin(phase + static_cast<float>(x) * 0.05f) * 9.0f);
            FillCircle(layer, b.x1 + x, b.y1 + wy + 8, 22, kWaveColors[row]);
            FillRect(layer, b.x1 + x - 12, b.y1 + wy - 12, b.x1 + x + 12, b.y1 + wy - 10, 0xccf4ff,
                     LV_OPA_70, 1);
        }
    }
}

void DrawRainbow(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    static constexpr uint32_t kArc[] = {0xff3b30, 0xff9500, 0xffcc00, 0x34c759, 0x007aff, 0xaf52de};
    const int cx = 140;
    const int cy = 200;
    const int pulse = static_cast<int>(std::sin(static_cast<float>(frame) * 0.14f) * 3.0f);
    for (int i = 0; i < 6; ++i) {
        FillCircle(layer, b.x1 + cx, b.y1 + cy, 126 - i * 13 + pulse, kArc[i], LV_OPA_COVER);
    }
    FillCircle(layer, b.x1 + cx, b.y1 + cy, 48 + pulse, 0x0c1b30, LV_OPA_COVER);
    // Soft white drifting clouds at both ends.
    const int sway = static_cast<int>(std::sin(static_cast<float>(frame) * 0.08f) * 6.0f);
    FillCircle(layer, b.x1 + 42 + sway, b.y1 + 196, 26, 0xf2f6ff);
    FillCircle(layer, b.x1 + 74 + sway, b.y1 + 202, 22, 0xe4edff);
    FillCircle(layer, b.x1 + 236 - sway, b.y1 + 196, 26, 0xf2f6ff);
    FillCircle(layer, b.x1 + 204 - sway, b.y1 + 202, 22, 0xe4edff);
}

}  // namespace

Scene ParseSceneName(const char* name) {
    if (!name || !name[0])
        return Scene::None;
    if (std::strcmp(name, "snow") == 0 || std::strcmp(name, "winter") == 0)
        return Scene::Snow;
    if (std::strcmp(name, "fire") == 0 || std::strcmp(name, "flame") == 0 ||
        std::strcmp(name, "campfire") == 0)
        return Scene::Fire;
    if (std::strcmp(name, "rain") == 0)
        return Scene::Rain;
    if (std::strcmp(name, "storm") == 0 || std::strcmp(name, "lightning") == 0 ||
        std::strcmp(name, "thunder") == 0)
        return Scene::Storm;
    if (std::strcmp(name, "stars") == 0 || std::strcmp(name, "star") == 0 ||
        std::strcmp(name, "night") == 0 || std::strcmp(name, "space") == 0)
        return Scene::Stars;
    if (std::strcmp(name, "moon") == 0)
        return Scene::Moon;
    if (std::strcmp(name, "sun") == 0 || std::strcmp(name, "sunny") == 0)
        return Scene::Sun;
    if (std::strcmp(name, "hearts") == 0 || std::strcmp(name, "heart") == 0 ||
        std::strcmp(name, "love") == 0)
        return Scene::Hearts;
    if (std::strcmp(name, "matrix") == 0 || std::strcmp(name, "code") == 0)
        return Scene::Matrix;
    if (std::strcmp(name, "confetti") == 0 || std::strcmp(name, "party") == 0)
        return Scene::Confetti;
    if (std::strcmp(name, "ocean") == 0 || std::strcmp(name, "waves") == 0 ||
        std::strcmp(name, "sea") == 0)
        return Scene::Ocean;
    if (std::strcmp(name, "rainbow") == 0)
        return Scene::Rainbow;
    return Scene::None;
}

const char* SceneName(Scene scene) {
    switch (scene) {
        case Scene::Snow:
            return "snow";
        case Scene::Fire:
            return "fire";
        case Scene::Rain:
            return "rain";
        case Scene::Storm:
            return "storm";
        case Scene::Stars:
            return "stars";
        case Scene::Moon:
            return "moon";
        case Scene::Sun:
            return "sun";
        case Scene::Hearts:
            return "hearts";
        case Scene::Matrix:
            return "matrix";
        case Scene::Confetti:
            return "confetti";
        case Scene::Ocean:
            return "ocean";
        case Scene::Rainbow:
            return "rainbow";
        default:
            return "none";
    }
}

SceneRenderer::SceneRenderer(lv_obj_t* screen) {
    root_ = lv_obj_create(screen);
    lv_obj_remove_style_all(root_);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_pos(root_, 0, 0);
    lv_obj_set_size(root_, kWidth, kHeight);
    lv_obj_set_style_bg_opa(root_, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(root_, lv_color_black(), 0);
    lv_obj_add_event_cb(root_, Draw, LV_EVENT_DRAW_MAIN, this);
    Hide();
}

SceneRenderer::~SceneRenderer() {
    if (root_)
        lv_obj_delete(root_);
}

void SceneRenderer::Show(Scene scene, uint64_t now_ms) {
    if (scene == Scene::None) {
        Hide();
        return;
    }
    scene_ = scene;
    started_ms_ = now_ms;
    frame_ = 0;
    lv_obj_set_style_bg_color(root_, lv_color_hex(SceneBackground(scene_, frame_)), 0);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_invalidate(root_);
}

void SceneRenderer::Hide() {
    scene_ = Scene::None;
    if (root_)
        lv_obj_add_flag(root_, LV_OBJ_FLAG_HIDDEN);
}

void SceneRenderer::Update(uint64_t now_ms) {
    if (scene_ == Scene::None)
        return;
    const uint32_t next_frame = static_cast<uint32_t>((now_ms - started_ms_) / 80);  // ~12.5 fps
    if (next_frame == frame_)
        return;
    frame_ = next_frame;
    lv_obj_set_style_bg_color(root_, lv_color_hex(SceneBackground(scene_, frame_)), 0);
    lv_obj_invalidate(root_);
}

void SceneRenderer::Draw(lv_event_t* event) {
    auto* self = static_cast<SceneRenderer*>(lv_event_get_user_data(event));
    if (!self || self->scene_ == Scene::None)
        return;
    auto* layer = lv_event_get_layer(event);
    lv_area_t b;
    lv_obj_get_coords(self->root_, &b);
    switch (self->scene_) {
        case Scene::Snow:
            DrawSnow(layer, b, self->frame_);
            break;
        case Scene::Fire:
            DrawFire(layer, b, self->frame_);
            break;
        case Scene::Rain:
            DrawRain(layer, b, self->frame_, false);
            break;
        case Scene::Storm:
            DrawRain(layer, b, self->frame_, true);
            break;
        case Scene::Stars:
            DrawStars(layer, b, self->frame_);
            break;
        case Scene::Moon:
            DrawMoon(layer, b, self->frame_);
            break;
        case Scene::Sun:
            DrawSun(layer, b, self->frame_);
            break;
        case Scene::Hearts:
            DrawHearts(layer, b, self->frame_);
            break;
        case Scene::Matrix:
            DrawMatrix(layer, b, self->frame_);
            break;
        case Scene::Confetti:
            DrawConfetti(layer, b, self->frame_);
            break;
        case Scene::Ocean:
            DrawOcean(layer, b, self->frame_);
            break;
        case Scene::Rainbow:
            DrawRainbow(layer, b, self->frame_);
            break;
        default:
            break;
    }
}

}  // namespace pocket
