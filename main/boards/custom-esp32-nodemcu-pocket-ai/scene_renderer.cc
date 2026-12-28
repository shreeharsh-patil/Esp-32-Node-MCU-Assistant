#include "scene_renderer.h"
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstring>

LV_FONT_DECLARE(pocket_clock_digits_64);
LV_FONT_DECLARE(font_noto_sans_basic_16_4);
LV_FONT_DECLARE(lv_font_montserrat_20);

namespace pocket {
namespace {

constexpr int kWidth = 280;
constexpr int kHeight = 240;
constexpr float kTwoPi = 6.2831853f;

// Weather icon animation bounds (strictly encloses all icon motion).
constexpr int kWeatherIconX1 = 12;
constexpr int kWeatherIconY1 = 46;
constexpr int kWeatherIconX2 = 112;
constexpr int kWeatherIconY2 = 146;
constexpr int kWeatherIconCx = 62;
constexpr int kWeatherIconCy = 96;

enum WeatherKind : uint8_t {
    kWeatherClearDay = 0,
    kWeatherClearNight,
    kWeatherPartlyCloudyDay,
    kWeatherPartlyCloudyNight,
    kWeatherCloudy,
    kWeatherFog,
    kWeatherDrizzle,
    kWeatherRain,
    kWeatherSnow,
    kWeatherThunderstorm,
};

inline uint32_t Hash(uint32_t x) {
    x ^= x >> 16;
    x *= 0x7feb352dU;
    x ^= x >> 15;
    x *= 0x846ca68bU;
    x ^= x >> 16;
    return x;
}

inline bool Intersects(const lv_area_t& a, const lv_area_t& b) {
    return a.x1 <= b.x2 && a.x2 >= b.x1 && a.y1 <= b.y2 && a.y2 >= b.y1;
}

inline void FillRect(lv_layer_t* layer, int x1, int y1, int x2, int y2, uint32_t color,
                     lv_opa_t opa = LV_OPA_COVER, int32_t radius = 0) {
    if (opa == 0 || x2 < x1 || y2 < y1)
        return;
    lv_area_t area{x1, y1, x2, y2};
    if (!Intersects(area, layer->_clip_area))
        return;
    lv_draw_rect_dsc_t dsc;
    lv_draw_rect_dsc_init(&dsc);
    dsc.bg_color = lv_color_hex(color);
    dsc.bg_opa = opa;
    dsc.radius = radius;
    lv_draw_rect(layer, &dsc, &area);
}

inline void StrokeRect(lv_layer_t* layer, int x1, int y1, int x2, int y2, uint32_t border_color,
                       lv_opa_t border_opa, int32_t border_width, int32_t radius = 0,
                       uint32_t bg_color = 0, lv_opa_t bg_opa = LV_OPA_TRANSP) {
    if (x2 < x1 || y2 < y1 || (bg_opa == 0 && (border_opa == 0 || border_width <= 0)))
        return;
    lv_area_t area{x1, y1, x2, y2};
    if (!Intersects(area, layer->_clip_area))
        return;
    lv_draw_rect_dsc_t dsc;
    lv_draw_rect_dsc_init(&dsc);
    dsc.bg_color = lv_color_hex(bg_color);
    dsc.bg_opa = bg_opa;
    dsc.border_color = lv_color_hex(border_color);
    dsc.border_opa = border_opa;
    dsc.border_width = border_width;
    dsc.radius = radius;
    lv_draw_rect(layer, &dsc, &area);
}

inline void FillGradRect(lv_layer_t* layer, int x1, int y1, int x2, int y2, uint32_t c_start,
                         uint32_t c_end, lv_grad_dir_t dir = LV_GRAD_DIR_VER,
                         lv_opa_t opa = LV_OPA_COVER) {
    if (opa == 0 || x2 < x1 || y2 < y1)
        return;
    // Pass unclipped rect bounds to preserve gradient interpolation across strips.
    lv_area_t area{x1, y1, x2, y2};
    if (!Intersects(area, layer->_clip_area))
        return;
    lv_draw_rect_dsc_t dsc;
    lv_draw_rect_dsc_init(&dsc);
    dsc.bg_color = lv_color_hex(c_start);
    dsc.bg_opa = opa;
    dsc.bg_grad.dir = dir;
    dsc.bg_grad.stops_count = 2;
    dsc.bg_grad.stops[0] = {lv_color_hex(c_start), opa, 0};
    dsc.bg_grad.stops[1] = {lv_color_hex(c_end), opa, 255};
    lv_draw_rect(layer, &dsc, &area);
}

inline void FillCircle(lv_layer_t* layer, int cx, int cy, int r, uint32_t color,
                       lv_opa_t opa = LV_OPA_COVER) {
    if (r <= 0 || opa == 0)
        return;
    FillRect(layer, cx - r, cy - r, cx + r, cy + r, color, opa, LV_RADIUS_CIRCLE);
}

inline void DrawArc(lv_layer_t* layer, int cx, int cy, int r, int width, int start_deg, int end_deg,
                    uint32_t color, lv_opa_t opa = LV_OPA_COVER, bool rounded = false) {
    if (r <= 0 || width <= 0 || opa == 0)
        return;
    if (width > r)
        width = r;
    lv_area_t area{cx - r - 2, cy - r - 2, cx + r + 2, cy + r + 2};
    if (!Intersects(area, layer->_clip_area))
        return;
    lv_draw_arc_dsc_t dsc;
    lv_draw_arc_dsc_init(&dsc);
    dsc.center = {cx, cy};
    dsc.radius = static_cast<uint16_t>(r);
    dsc.width = width;
    dsc.color = lv_color_hex(color);
    dsc.opa = opa;
    dsc.start_angle = static_cast<lv_value_precise_t>(start_deg);
    dsc.end_angle = static_cast<lv_value_precise_t>(end_deg);
    dsc.rounded = rounded ? 1 : 0;
    lv_draw_arc(layer, &dsc);
}

inline void DrawLine(lv_layer_t* layer, int x1, int y1, int x2, int y2, int width, uint32_t color,
                     lv_opa_t opa = LV_OPA_COVER, bool round = true) {
    if (width <= 0 || opa == 0)
        return;
    const int pad = width / 2 + 1;
    lv_area_t area{std::min(x1, x2) - pad, std::min(y1, y2) - pad, std::max(x1, x2) + pad,
                   std::max(y1, y2) + pad};
    if (!Intersects(area, layer->_clip_area))
        return;
    if (x1 == x2 && y1 == y2) {
        FillCircle(layer, x1, y1, std::max(1, width / 2), color, opa);
        return;
    }
    lv_draw_line_dsc_t dsc;
    lv_draw_line_dsc_init(&dsc);
    dsc.p1 = {static_cast<lv_value_precise_t>(x1), static_cast<lv_value_precise_t>(y1)};
    dsc.p2 = {static_cast<lv_value_precise_t>(x2), static_cast<lv_value_precise_t>(y2)};
    dsc.color = lv_color_hex(color);
    dsc.width = width;
    dsc.opa = opa;
    dsc.round_start = round ? 1 : 0;
    dsc.round_end = round ? 1 : 0;
    lv_draw_line(layer, &dsc);
}

inline void FillTriangle(lv_layer_t* layer, int x1, int y1, int x2, int y2, int x3, int y3,
                         uint32_t color, lv_opa_t opa = LV_OPA_COVER) {
    if (opa == 0)
        return;
    const int min_x = std::min(x1, std::min(x2, x3));
    const int max_x = std::max(x1, std::max(x2, x3));
    const int min_y = std::min(y1, std::min(y2, y3));
    const int max_y = std::max(y1, std::max(y2, y3));
    if (max_x < min_x || max_y < min_y || (min_y == max_y && min_x == max_x))
        return;
    lv_area_t area{min_x, min_y, max_x, max_y};
    if (!Intersects(area, layer->_clip_area))
        return;
    lv_draw_triangle_dsc_t dsc;
    lv_draw_triangle_dsc_init(&dsc);
    dsc.p[0] = {static_cast<lv_value_precise_t>(x1), static_cast<lv_value_precise_t>(y1)};
    dsc.p[1] = {static_cast<lv_value_precise_t>(x2), static_cast<lv_value_precise_t>(y2)};
    dsc.p[2] = {static_cast<lv_value_precise_t>(x3), static_cast<lv_value_precise_t>(y3)};
    dsc.color = lv_color_hex(color);
    dsc.opa = opa;
    lv_draw_triangle(layer, &dsc);
}

// True mathematical scanline ellipse (not an LV_RADIUS_CIRCLE stadium pill).
// Uses non-overlapping horizontal strips so translucent opacity stays uniform.
void FillEllipse(lv_layer_t* layer, int cx, int cy, int rx, int ry, uint32_t color,
                 lv_opa_t opa = LV_OPA_COVER) {
    if (rx <= 0 || ry <= 0 || opa == 0)
        return;
    if (rx == ry) {
        FillCircle(layer, cx, cy, rx, color, opa);
        return;
    }
    lv_area_t bbox{cx - rx, cy - ry, cx + rx, cy + ry};
    if (!Intersects(bbox, layer->_clip_area))
        return;
    const int step = (ry > 24) ? 2 : 1;
    const int y_start = std::max(static_cast<int>(bbox.y1), static_cast<int>(layer->_clip_area.y1));
    const int y_end = std::min(static_cast<int>(bbox.y2), static_cast<int>(layer->_clip_area.y2));
    // Align scanlines to ellipse top so strip boundaries never wobble or overlap.
    int y = static_cast<int>(bbox.y1) + ((y_start - static_cast<int>(bbox.y1)) / step) * step;
    const float inv_ry = 1.0f / static_cast<float>(ry);
    while (y <= y_end) {
        const int band_y1 = std::max(y, y_start);
        const int band_y2 = std::min(y + step - 1, y_end);
        const float dy =
            (static_cast<float>(band_y1 + band_y2) * 0.5f - static_cast<float>(cy)) * inv_ry;
        const float rem = 1.0f - dy * dy;
        if (rem > 0.0f) {
            const int hw = static_cast<int>(std::lround(static_cast<float>(rx) * std::sqrt(rem)));
            if (hw >= 0)
                FillRect(layer, cx - hw, band_y1, cx + hw, band_y2, color, opa);
        }
        y += step;
    }
}

inline void DrawLabel(lv_layer_t* layer, const char* text, int x1, int y1, int x2, int y2,
                      const lv_font_t* font, uint32_t color,
                      lv_text_align_t align = LV_TEXT_ALIGN_LEFT, lv_opa_t opa = LV_OPA_COVER) {
    if (!text || !text[0] || !font || opa == 0 || x2 < x1 || y2 < y1)
        return;
    lv_area_t area{x1, y1, x2, y2};
    if (!Intersects(area, layer->_clip_area))
        return;
    lv_draw_label_dsc_t dsc;
    lv_draw_label_dsc_init(&dsc);
    dsc.font = font;
    dsc.text = text;
    dsc.text_static = 1;
    dsc.color = lv_color_hex(color);
    dsc.opa = opa;
    dsc.align = align;
    lv_draw_label(layer, &dsc, &area);
}

inline void DrawDiamondStar(lv_layer_t* layer, int cx, int cy, int r, uint32_t color,
                            lv_opa_t opa = LV_OPA_COVER) {
    if (r <= 1) {
        FillCircle(layer, cx, cy, 1, color, opa);
        return;
    }
    const int waist = std::max(1, r / 3);
    FillTriangle(layer, cx, cy - r, cx - waist, cy, cx + waist, cy, color, opa);
    FillTriangle(layer, cx, cy + r, cx - waist, cy, cx + waist, cy, color, opa);
    FillTriangle(layer, cx - r, cy, cx, cy - waist, cx, cy + waist, color, opa);
    FillTriangle(layer, cx + r, cy, cx, cy - waist, cx, cy + waist, color, opa);
}

// Structured flat-bottomed cloud silhouette (avoids overlapping blob soup).
void DrawFlatCloud(lv_layer_t* layer, int cx, int base_y, int w, int h, uint32_t top_color,
                   uint32_t base_color) {
    const int half_w = w / 2;
    const int x1 = cx - half_w;
    const int x2 = cx + half_w;
    if (base_y < static_cast<int>(layer->_clip_area.y1) - 4 ||
        base_y - h > static_cast<int>(layer->_clip_area.y2) + 4 ||
        x2 < static_cast<int>(layer->_clip_area.x1) || x1 > static_cast<int>(layer->_clip_area.x2))
        return;
    // Upper domes
    FillCircle(layer, cx - w / 9, base_y - (h * 44) / 100, (h * 54) / 100, top_color);
    FillCircle(layer, cx + (w * 18) / 100, base_y - (h * 34) / 100, (h * 42) / 100, top_color);
    FillCircle(layer, cx - (w * 28) / 100, base_y - (h * 27) / 100, (h * 30) / 100, top_color);
    // Flat rounded cloud belly + subtle shaded underside rim
    FillRect(layer, x1, base_y - (h * 34) / 100, x2, base_y, top_color, LV_OPA_COVER,
             std::max(3, h / 5));
    FillRect(layer, x1 + 2, base_y - std::max(3, h / 5), x2 - 2, base_y, base_color, LV_OPA_COVER,
             std::max(2, h / 8));
}

void DrawPineTree(lv_layer_t* layer, int cx, int base_y, int h, int w, uint32_t color,
                  uint32_t cap_color = 0, bool snow_caps = false) {
    const int half_w = w / 2;
    const int trunk_h = std::max(4, h / 7);
    const int trunk_w = std::max(2, w / 9);
    FillRect(layer, cx - trunk_w, base_y - trunk_h, cx + trunk_w, base_y, color);
    // 3 stacked tapered tiers
    const int top_y = base_y - h;
    const int t1_bot = base_y - (h * 54) / 100;
    const int t2_top = base_y - (h * 72) / 100;
    const int t2_bot = base_y - (h * 30) / 100;
    const int t3_top = base_y - (h * 48) / 100;
    const int t3_bot = base_y - trunk_h + 2;
    FillTriangle(layer, cx, t3_top, cx - half_w, t3_bot, cx + half_w, t3_bot, color);
    FillTriangle(layer, cx, t2_top, cx - (half_w * 80) / 100, t2_bot, cx + (half_w * 80) / 100,
                 t2_bot, color);
    FillTriangle(layer, cx, top_y, cx - (half_w * 56) / 100, t1_bot, cx + (half_w * 56) / 100,
                 t1_bot, color);
    if (snow_caps) {
        FillTriangle(layer, cx, top_y, cx - (half_w * 28) / 100, top_y + (h * 19) / 100,
                     cx + (half_w * 28) / 100, top_y + (h * 19) / 100, cap_color);
    }
}

void DrawHeartShape(lv_layer_t* layer, int cx, int cy, int r, uint32_t color, bool highlight) {
    if (r <= 1)
        return;
    const int d = (r * 85) / 100;
    const int ly = cy - (r * 45) / 100;
    FillCircle(layer, cx - d, ly, r, color);
    FillCircle(layer, cx + d, ly, r, color);
    // Seal tiny inner cleft above tangent triangle
    const int shoulder_x = d + (r * 72) / 100;
    const int shoulder_y = cy + (r * 25) / 100;
    FillRect(layer, cx - d / 2, cy - r / 5, cx + d / 2, shoulder_y + 1, color);
    FillTriangle(layer, cx - shoulder_x, shoulder_y, cx + shoulder_x, shoulder_y, cx,
                 cy + (r * 182) / 100, color);
    if (highlight && r >= 6)
        FillCircle(layer, cx - d - r / 4, ly - r / 4, std::max(1, r / 4), 0xffc6d9, LV_OPA_70);
}

void DrawSunRays(lv_layer_t* layer, int cx, int cy, int inner_r, int long_r, int short_r, int count,
                 float angle_offset, uint32_t color, lv_opa_t opa) {
    for (int i = 0; i < count; ++i) {
        const float a = angle_offset + (static_cast<float>(i) * kTwoPi / static_cast<float>(count));
        const float ca = std::cos(a);
        const float sa = std::sin(a);
        const float half_ang = (i % 2 == 0) ? 0.14f : 0.10f;
        const int outer_r = (i % 2 == 0) ? long_r : short_r;
        const int tx = cx + static_cast<int>(std::lround(ca * static_cast<float>(outer_r)));
        const int ty = cy + static_cast<int>(std::lround(sa * static_cast<float>(outer_r)));
        const int bx1 = cx + static_cast<int>(
                                 std::lround(std::cos(a - half_ang) * static_cast<float>(inner_r)));
        const int by1 = cy + static_cast<int>(
                                 std::lround(std::sin(a - half_ang) * static_cast<float>(inner_r)));
        const int bx2 = cx + static_cast<int>(
                                 std::lround(std::cos(a + half_ang) * static_cast<float>(inner_r)));
        const int by2 = cy + static_cast<int>(
                                 std::lround(std::sin(a + half_ang) * static_cast<float>(inner_r)));
        FillTriangle(layer, bx1, by1, bx2, by2, tx, ty, color, opa);
    }
}

void WeatherSkyColors(uint8_t kind, uint32_t& top, uint32_t& bottom) {
    switch (kind) {
        case kWeatherClearDay:
            top = 0x165a9c;
            bottom = 0x3b92db;
            break;
        case kWeatherClearNight:
            top = 0x071029;
            bottom = 0x172857;
            break;
        case kWeatherPartlyCloudyDay:
            top = 0x1f5685;
            bottom = 0x4d88b8;
            break;
        case kWeatherPartlyCloudyNight:
            top = 0x0c1630;
            bottom = 0x22345e;
            break;
        case kWeatherCloudy:
            top = 0x2a394a;
            bottom = 0x4b6078;
            break;
        case kWeatherFog:
            top = 0x364552;
            bottom = 0x627382;
            break;
        case kWeatherDrizzle:
        case kWeatherRain:
            top = 0x16293d;
            bottom = 0x2a4663;
            break;
        case kWeatherThunderstorm:
            top = 0x0d1324;
            bottom = 0x22304a;
            break;
        case kWeatherSnow:
            top = 0x274261;
            bottom = 0x5c80a6;
            break;
        default:
            top = 0x165a9c;
            bottom = 0x3b92db;
            break;
    }
}

uint32_t SceneBackground(Scene scene, uint32_t frame) {
    switch (scene) {
        case Scene::Snow:
            return 0x071226;
        case Scene::Fire:
            return 0x0f0708;
        case Scene::Rain:
            return 0x111f30;
        case Scene::Storm: {
            const uint32_t phase = frame % 52;
            if (phase == 10 || phase == 12)
                return 0x283a5a;
            if (phase == 11 || phase == 13)
                return 0x16233a;
            return 0x070a16;
        }
        case Scene::Stars:
            return 0x02040f;
        case Scene::Moon:
            return 0x081129;
        case Scene::Sun:
            return 0x1b6ca8;
        case Scene::Hearts:
            return 0x1a0614;
        case Scene::Matrix:
            return 0x000000;
        case Scene::Confetti:
            return 0x0c0f22;
        case Scene::Ocean:
            return 0x123254;
        case Scene::Rainbow:
            return 0x3892d6;
        default:
            return 0x000000;
    }
}

void DrawSnow(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Deep indigo twilight gradient sky
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 140, 0x071226, 0x102446);
    FillGradRect(layer, b.x1, b.y1 + 141, b.x2, b.y2, 0x102446, 0x223e66);
    // Subtle stars in upper night sky
    static constexpr int kStarX[] = {24, 62, 108, 152, 184, 258};
    static constexpr int kStarY[] = {22, 48, 16, 36, 20, 68};
    for (int i = 0; i < 6; ++i) {
        const float tw = std::sin(static_cast<float>(frame) * 0.12f + static_cast<float>(i) * 1.4f);
        FillCircle(layer, b.x1 + kStarX[i], b.y1 + kStarY[i], 1, 0xcfe4ff,
                   tw > 0.2f ? LV_OPA_90 : LV_OPA_40);
    }
    // Glowing moon in upper-right
    FillCircle(layer, b.x1 + 226, b.y1 + 46, 30, 0x304d7a, LV_OPA_40);
    FillCircle(layer, b.x1 + 226, b.y1 + 46, 15, 0xe8f3ff, LV_OPA_90);
    // Distant alpine ridge silhouettes
    FillTriangle(layer, b.x1 - 10, b.y1 + 206, b.x1 + 64, b.y1 + 150, b.x1 + 146, b.y1 + 206,
                 0x172d4d);
    FillTriangle(layer, b.x1 + 112, b.y1 + 206, b.x1 + 204, b.y1 + 142, b.x1 + 294, b.y1 + 206,
                 0x142847);
    // Pine forest ridge flanking a quiet clearing
    DrawPineTree(layer, b.x1 + 18, b.y1 + 206, 62, 34, 0x0c1a30, 0xd8ebfc, true);
    DrawPineTree(layer, b.x1 + 52, b.y1 + 210, 48, 28, 0x0a1529, 0xd8ebfc, true);
    DrawPineTree(layer, b.x1 + 88, b.y1 + 212, 36, 22, 0x0e1f38);
    DrawPineTree(layer, b.x1 + 196, b.y1 + 212, 40, 24, 0x0e1f38);
    DrawPineTree(layer, b.x1 + 230, b.y1 + 208, 54, 30, 0x0a1529, 0xd8ebfc, true);
    DrawPineTree(layer, b.x1 + 264, b.y1 + 206, 66, 36, 0x0c1a30, 0xd8ebfc, true);
    // Layered smooth snowdrift banks
    FillEllipse(layer, b.x1 + 68, b.y1 + 220, 108, 24, 0xa8c6e0);
    FillEllipse(layer, b.x1 + 224, b.y1 + 216, 104, 24, 0xa8c6e0);
    FillEllipse(layer, b.x1 + 136, b.y1 + 232, 136, 24, 0xe8f3fd);
    FillEllipse(layer, b.x1 + 12, b.y1 + 234, 72, 20, 0xdcf0ff);
    FillEllipse(layer, b.x1 + 270, b.y1 + 234, 72, 20, 0xdcf0ff);
    // Parallax falling snow (back tiny dots, front crisp flakes)
    for (int i = 0; i < 24; ++i) {
        const bool fore = i >= 14;
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 2654435761U + 11U);
        const int speed =
            fore ? (3 + static_cast<int>((h >> 8) % 2)) : (1 + static_cast<int>((h >> 8) % 2));
        const int base_x = static_cast<int>(h % kWidth);
        const int offset_y = static_cast<int>((h >> 12) % (kHeight + 16));
        const int y = (offset_y + static_cast<int>(frame) * speed) % (kHeight + 16) - 8;
        const float wind = static_cast<float>(frame) * (fore ? 0.14f : 0.08f);
        const int drift =
            static_cast<int>(std::sin(wind + static_cast<float>(i) * 1.1f) * (fore ? 10.0f : 5.0f));
        const int x =
            (base_x + drift + static_cast<int>(frame / 2) * (fore ? 1 : 0) + kWidth) % kWidth;
        if (!fore) {
            FillCircle(layer, b.x1 + x, b.y1 + y, 1, 0xa8c8eb, LV_OPA_70);
        } else {
            const int r = (i % 3 == 0) ? 3 : 2;
            FillCircle(layer, b.x1 + x, b.y1 + y, r, 0xf2f8ff, LV_OPA_90);
            if (i == 16 || i == 20 || i == 23) {
                DrawLine(layer, b.x1 + x - 3, b.y1 + y, b.x1 + x + 3, b.y1 + y, 1, 0xffffff,
                         LV_OPA_80, false);
                DrawLine(layer, b.x1 + x, b.y1 + y - 3, b.x1 + x, b.y1 + y + 3, 1, 0xffffff,
                         LV_OPA_80, false);
            }
        }
    }
}

void DrawFire(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Warm charcoal ember-lit night backdrop
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 128, 0x0f0708, 0x1c0b07);
    FillGradRect(layer, b.x1, b.y1 + 129, b.x2, b.y2, 0x1c0b07, 0x3b1206);
    const float f = static_cast<float>(frame);
    const int glow_pulse = static_cast<int>(std::sin(f * 0.28f) * 6.0f);
    // Warm radial-style ambient hearth glow
    FillEllipse(layer, b.x1 + 140, b.y1 + 178, 92 + glow_pulse, 62, 0x7d1e07, LV_OPA_30);
    FillEllipse(layer, b.x1 + 140, b.y1 + 190, 62 + glow_pulse / 2, 42, 0xb83609, LV_OPA_40);
    // Ground hearth bed
    FillEllipse(layer, b.x1 + 140, b.y1 + 224, 118, 22, 0x240b06);
    // Clean tapered layered flame tongues (crimson -> amber -> gold -> white core)
    const int s1 = static_cast<int>(std::sin(f * 0.34f) * 8.0f);
    const int s2 = static_cast<int>(std::sin(f * 0.43f + 1.4f) * 7.0f);
    const int s3 = static_cast<int>(std::cos(f * 0.31f + 0.7f) * 6.0f);
    // Outer deep crimson tongues
    FillEllipse(layer, b.x1 + 140, b.y1 + 188, 52, 26, 0xb81c0c);
    FillTriangle(layer, b.x1 + 88, b.y1 + 188, b.x1 + 132, b.y1 + 188, b.x1 + 104 + s2,
                 b.y1 + 108 + s1 / 2, 0xb81c0c);
    FillTriangle(layer, b.x1 + 148, b.y1 + 188, b.x1 + 192, b.y1 + 188, b.x1 + 176 - s3,
                 b.y1 + 114 - s2 / 2, 0xb81c0c);
    FillTriangle(layer, b.x1 + 102, b.y1 + 188, b.x1 + 178, b.y1 + 188, b.x1 + 140 + s1,
                 b.y1 + 74 + s3, 0xc9240b);
    // Mid bright amber tongues
    FillEllipse(layer, b.x1 + 140, b.y1 + 192, 40, 22, 0xf25c05);
    FillTriangle(layer, b.x1 + 102, b.y1 + 192, b.x1 + 138, b.y1 + 192, b.x1 + 118 + s3,
                 b.y1 + 126 - s1 / 2, 0xf25c05);
    FillTriangle(layer, b.x1 + 142, b.y1 + 192, b.x1 + 178, b.y1 + 192, b.x1 + 162 - s2,
                 b.y1 + 130 + s2 / 2, 0xf25c05);
    FillTriangle(layer, b.x1 + 112, b.y1 + 192, b.x1 + 168, b.y1 + 192, b.x1 + 140 - s2 / 2,
                 b.y1 + 96 + s1, 0xff7b00);
    // Inner golden tongues
    FillEllipse(layer, b.x1 + 140, b.y1 + 196, 26, 16, 0xffb703);
    FillTriangle(layer, b.x1 + 118, b.y1 + 196, b.x1 + 162, b.y1 + 196, b.x1 + 140 + s3 / 2,
                 b.y1 + 128 - s2 / 2, 0xffc824);
    // Pale hot core
    FillEllipse(layer, b.x1 + 140, b.y1 + 200, 15, 10, 0xfff3b0);
    FillTriangle(layer, b.x1 + 126, b.y1 + 200, b.x1 + 154, b.y1 + 200, b.x1 + 140 - s1 / 3,
                 b.y1 + 158 + s3 / 2, 0xfff3b0);
    // Crossed charred firewood logs with warm ember highlights
    DrawLine(layer, b.x1 + 78, b.y1 + 220, b.x1 + 202, b.y1 + 204, 13, 0x2a150e);
    DrawLine(layer, b.x1 + 94, b.y1 + 212, b.x1 + 186, b.y1 + 200, 2, 0x8f3410, LV_OPA_80);
    DrawLine(layer, b.x1 + 80, b.y1 + 204, b.x1 + 204, b.y1 + 222, 13, 0x21100a);
    DrawLine(layer, b.x1 + 98, b.y1 + 202, b.x1 + 184, b.y1 + 214, 2, 0xb84a14, LV_OPA_80);
    // Glowing ember coals between logs
    static constexpr int kCoalX[] = {104, 122, 138, 154, 170, 184};
    for (int i = 0; i < 6; ++i) {
        const bool hot = ((static_cast<int>(frame) + i * 3) % 8) < 4;
        FillRect(layer, b.x1 + kCoalX[i] - 4, b.y1 + 213, b.x1 + kCoalX[i] + 4, b.y1 + 217,
                 hot ? 0xff7b1a : 0x99260a, LV_OPA_90, 2);
    }
    // Sparse rising bright sparks fading naturally
    for (int i = 0; i < 14; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 2246822519U + 7U);
        const int life = 165;
        const int age = (static_cast<int>(h % life) +
                         static_cast<int>(frame) * (2 + static_cast<int>((h >> 9) % 3))) %
                        life;
        const int y = 186 - age;
        const int x = 96 + static_cast<int>((h >> 12) % 88) +
                      static_cast<int>(std::sin(f * 0.2f + static_cast<float>(i) * 1.3f) * 12.0f);
        const uint32_t color = (age < 55) ? 0xffe885 : (age < 110 ? 0xff8c24 : 0xd93814);
        const lv_opa_t opa = (age > 130) ? LV_OPA_40 : ((age > 90) ? LV_OPA_70 : LV_OPA_COVER);
        DrawLine(layer, b.x1 + x, b.y1 + y, b.x1 + x + (i % 2 ? 1 : -1), b.y1 + y - 3,
                 (i % 4 == 0) ? 2 : 1, color, opa);
    }
}

void DrawRainOrStorm(lv_layer_t* layer, const lv_area_t& b, uint32_t frame, bool storm) {
    const uint32_t phase = frame % 52;
    const bool flash_peak = storm && (phase == 10 || phase == 12);
    const bool flash_fade = storm && (phase == 11 || phase == 13);
    // Banded moody dusk / storm sky
    if (flash_peak) {
        FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 128, 0x283a5a, 0x3b4e73);
        FillGradRect(layer, b.x1, b.y1 + 129, b.x2, b.y1 + 196, 0x3b4e73, 0x2a3b59);
    } else if (flash_fade) {
        FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 128, 0x16233a, 0x22324d);
        FillGradRect(layer, b.x1, b.y1 + 129, b.x2, b.y1 + 196, 0x22324d, 0x19253b);
    } else if (storm) {
        FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 128, 0x070a16, 0x101729);
        FillGradRect(layer, b.x1, b.y1 + 129, b.x2, b.y1 + 196, 0x101729, 0x192338);
    } else {
        FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 120, 0x111f30, 0x1e334a);
        FillGradRect(layer, b.x1, b.y1 + 121, b.x2, b.y1 + 196, 0x1e334a, 0x2b455e);
    }
    // Distant twilight hill & low skyline silhouette
    const uint32_t ridge_col = storm ? (flash_peak ? 0x111a2c : 0x060911) : 0x0f1a29;
    FillTriangle(layer, b.x1 - 10, b.y1 + 198, b.x1 + 78, b.y1 + 162, b.x1 + 178, b.y1 + 198,
                 ridge_col);
    FillTriangle(layer, b.x1 + 120, b.y1 + 198, b.x1 + 216, b.y1 + 158, b.x1 + 296, b.y1 + 198,
                 ridge_col);
    if (!storm) {
        FillRect(layer, b.x1 + 38, b.y1 + 170, b.x1 + 60, b.y1 + 198, ridge_col);
        FillRect(layer, b.x1 + 102, b.y1 + 176, b.x1 + 120, b.y1 + 198, ridge_col);
        FillRect(layer, b.x1 + 224, b.y1 + 168, b.x1 + 242, b.y1 + 198, ridge_col);
        // Tiny warm distant windows
        FillRect(layer, b.x1 + 43, b.y1 + 176, b.x1 + 45, b.y1 + 179, 0xf2c97d, LV_OPA_70);
        FillRect(layer, b.x1 + 52, b.y1 + 182, b.x1 + 54, b.y1 + 185, 0xf2c97d, LV_OPA_60);
        FillRect(layer, b.x1 + 230, b.y1 + 175, b.x1 + 232, b.y1 + 178, 0xf2c97d, LV_OPA_70);
    }
    // Lightning bolt behind lower cloud edge during storm flash
    if (flash_peak) {
        const int lx = 112 + static_cast<int>((frame / 52) % 3) * 34;
        DrawLine(layer, b.x1 + lx, b.y1 + 46, b.x1 + lx - 14, b.y1 + 88, 6, 0x99ccff, LV_OPA_40);
        DrawLine(layer, b.x1 + lx - 14, b.y1 + 88, b.x1 + lx + 4, b.y1 + 98, 6, 0x99ccff,
                 LV_OPA_40);
        DrawLine(layer, b.x1 + lx + 4, b.y1 + 98, b.x1 + lx - 18, b.y1 + 150, 5, 0x99ccff,
                 LV_OPA_40);
        DrawLine(layer, b.x1 + lx - 18, b.y1 + 150, b.x1 + lx - 4, b.y1 + 192, 4, 0x99ccff,
                 LV_OPA_30);
        // Crisp bright core + fork
        DrawLine(layer, b.x1 + lx, b.y1 + 46, b.x1 + lx - 14, b.y1 + 88, 2, 0xffffea);
        DrawLine(layer, b.x1 + lx - 14, b.y1 + 88, b.x1 + lx + 4, b.y1 + 98, 2, 0xffffea);
        DrawLine(layer, b.x1 + lx + 4, b.y1 + 98, b.x1 + lx - 18, b.y1 + 150, 2, 0xffffff);
        DrawLine(layer, b.x1 + lx - 18, b.y1 + 150, b.x1 + lx - 4, b.y1 + 192, 1, 0xffffff);
        DrawLine(layer, b.x1 + lx + 2, b.y1 + 100, b.x1 + lx + 24, b.y1 + 132, 1, 0xfff5c0,
                 LV_OPA_90);
        DrawLine(layer, b.x1 + lx - 10, b.y1 + 132, b.x1 + lx - 34, b.y1 + 154, 1, 0xe8f4ff,
                 LV_OPA_80);
    }
    // Structured flat-bottomed storm cloud deck across top
    const int drift = static_cast<int>(std::sin(static_cast<float>(frame) * 0.04f) * 6.0f);
    const uint32_t back_top = storm ? (flash_peak ? 0x26324a : 0x111726) : 0x1a2838;
    const uint32_t back_base = storm ? 0x090d17 : 0x121c29;
    const uint32_t front_top = storm ? (flash_peak ? 0x334463 : 0x192236) : 0x24354a;
    const uint32_t front_base = storm ? (flash_peak ? 0x212c42 : 0x0c111e) : 0x182536;
    DrawFlatCloud(layer, b.x1 + 54 + drift, b.y1 + 38, 128, 34, back_top, back_base);
    DrawFlatCloud(layer, b.x1 + 220 - drift, b.y1 + 42, 140, 38, back_top, back_base);
    DrawFlatCloud(layer, b.x1 + 138 + drift / 2, b.y1 + 50, 160, 40, front_top, front_base);
    FillRect(layer, b.x1, b.y1, b.x2, b.y1 + 18, storm ? 0x0a0e1a : 0x131e2b);
    // Wet reflective puddle surface
    FillGradRect(layer, b.x1, b.y1 + 196, b.x2, b.y2,
                 storm ? (flash_peak ? 0x20314d : 0x0d1626) : 0x162a3d,
                 storm ? 0x050912 : 0x0a1420);
    // Horizon shimmer line
    FillRect(layer, b.x1, b.y1 + 196, b.x2, b.y1 + 196, flash_peak ? 0x8db8eb : 0x45698c,
             LV_OPA_60);
    // Lightning water reflection during flash
    if (flash_peak) {
        const int rx = 108 + static_cast<int>((frame / 52) % 3) * 34;
        FillRect(layer, b.x1 + rx - 18, b.y1 + 200, b.x1 + rx + 18, b.y1 + 202, 0xd8ecff, LV_OPA_70,
                 1);
        FillRect(layer, b.x1 + rx - 10, b.y1 + 208, b.x1 + rx + 10, b.y1 + 210, 0x99ccff, LV_OPA_50,
                 1);
    }
    // Concentric expanding puddle ripple rings
    for (int i = 0; i < 4; ++i) {
        const int p = (static_cast<int>(frame) + i * 7) % 24;
        const int rx = 4 + p;
        const int ry = 2 + p / 5;
        const int cx = 42 + i * 64 + ((i % 2) ? 8 : -6);
        const int cy = 208 + (i % 2) * 14;
        const lv_opa_t opa = static_cast<lv_opa_t>(std::max(0, 180 - p * 7));
        StrokeRect(layer, b.x1 + cx - rx, b.y1 + cy - ry, b.x1 + cx + rx, b.y1 + cy + ry,
                   flash_peak ? 0xd0e8ff : 0x8dc2e8, opa, 1, LV_RADIUS_CIRCLE);
    }
    // Angled diagonal rain streaks at consistent wind angle (2 parallax layers)
    const int count = storm ? 30 : 24;
    const int dx = storm ? -7 : -4;
    for (int i = 0; i < count; ++i) {
        const bool fore = i >= count / 2;
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 3266489917U + 3U);
        const int speed = (storm ? 17 : 13) + static_cast<int>((h >> 6) % 6);
        const int x = static_cast<int>(h % (kWidth + 24)) - 12;
        const int y =
            (static_cast<int>((h >> 10) % 180) + static_cast<int>(frame) * speed) % 170 + 30;
        const int len = (fore ? 15 : 10) + static_cast<int>((h >> 16) % 6);
        const uint32_t col =
            fore ? (flash_peak ? 0xffffff : 0xbde0ff) : (storm ? 0x5c7da3 : 0x6ea0c7);
        const lv_opa_t opa = fore ? LV_OPA_90 : LV_OPA_50;
        DrawLine(layer, b.x1 + x, b.y1 + y, b.x1 + x + dx, b.y1 + y + len, 1, col, opa, false);
    }
}

void DrawStars(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Rich deep midnight gradient sky
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 128, 0x02040f, 0x071026);
    FillGradRect(layer, b.x1, b.y1 + 129, b.x2, b.y2, 0x071026, 0x112040);
    // Subtle diagonal Milky Way glow band
    for (int i = 0; i < 5; ++i) {
        FillEllipse(layer, b.x1 + 36 + i * 52, b.y1 + 148 - i * 32, 42, 18, 0x243b6b, LV_OPA_20);
    }
    // Pinprick background stars
    for (int i = 0; i < 22; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 668265263U + 19U);
        const int x = 6 + static_cast<int>(h % (kWidth - 12));
        const int y = 6 + static_cast<int>((h >> 10) % 162);
        const float tw = std::sin(static_cast<float>(frame) * 0.16f + static_cast<float>(i) * 1.9f);
        const uint32_t col = (i % 5 == 0) ? 0xffe8a8 : ((i % 3 == 0) ? 0xc2dfff : 0xffffff);
        FillCircle(layer, b.x1 + x, b.y1 + y, 1, col, tw > -0.2f ? LV_OPA_90 : LV_OPA_30);
    }
    // Hero crisp 4-point diamond glint stars
    static constexpr int kHeroX[] = {32, 74, 122, 168, 212, 248, 96, 194};
    static constexpr int kHeroY[] = {38, 86, 28, 66, 34, 78, 128, 114};
    static constexpr uint32_t kHeroCol[] = {0xffffff, 0xffe8a8, 0xc2e2ff, 0xffffff,
                                            0xc2e2ff, 0xffe8a8, 0xffffff, 0xc2e2ff};
    for (int i = 0; i < 8; ++i) {
        const float tw = std::sin(static_cast<float>(frame) * 0.22f + static_cast<float>(i) * 2.1f);
        const int r = (tw > 0.55f) ? 6 : ((tw > 0.0f) ? 4 : 2);
        DrawDiamondStar(layer, b.x1 + kHeroX[i], b.y1 + kHeroY[i], r, kHeroCol[i],
                        tw > -0.5f ? LV_OPA_COVER : LV_OPA_60);
    }
    // Graceful shooting star streak with tapered tail & head glint
    const int p = static_cast<int>(frame % 48);
    if (p < 14) {
        const int sx = 28 + p * 18;
        const int sy = 24 + p * 8;
        DrawLine(layer, b.x1 + sx - 48, b.y1 + sy - 21, b.x1 + sx - 20, b.y1 + sy - 9, 1, 0x72b4f2,
                 LV_OPA_40);
        DrawLine(layer, b.x1 + sx - 20, b.y1 + sy - 9, b.x1 + sx, b.y1 + sy, 2, 0xd8eeff,
                 LV_OPA_90);
        DrawDiamondStar(layer, b.x1 + sx, b.y1 + sy, 4, 0xffffff, LV_OPA_COVER);
    }
    // Layered mountain ridge silhouette along bottom
    FillTriangle(layer, b.x1 - 8, b.y1 + 240, b.x1 + 58, b.y1 + 178, b.x1 + 144, b.y1 + 240,
                 0x0c162b);
    FillTriangle(layer, b.x1 + 124, b.y1 + 240, b.x1 + 216, b.y1 + 170, b.x1 + 294, b.y1 + 240,
                 0x0c162b);
    DrawLine(layer, b.x1 + 124, b.y1 + 240, b.x1 + 216, b.y1 + 170, 1, 0x2c4775, LV_OPA_70);
    FillTriangle(layer, b.x1 - 12, b.y1 + 240, b.x1 + 92, b.y1 + 196, b.x1 + 192, b.y1 + 240,
                 0x050812);
    FillTriangle(layer, b.x1 + 168, b.y1 + 240, b.x1 + 258, b.y1 + 194, b.x1 + 300, b.y1 + 240,
                 0x050812);
    FillRect(layer, b.x1, b.y1 + 226, b.x2, b.y2, 0x050812);
}

void DrawMoon(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Uniform deep midnight upper sky so crescent cutout matches seamlessly
    FillRect(layer, b.x1, b.y1, b.x2, b.y1 + 132, 0x081129);
    FillGradRect(layer, b.x1, b.y1 + 133, b.x2, b.y2, 0x081129, 0x1a2d54);
    // Quiet twinkling starfield
    for (int i = 0; i < 16; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 374761393U + 5U);
        const int x = 8 + static_cast<int>(h % (kWidth - 16));
        const int y = 8 + static_cast<int>((h >> 8) % 140);
        if (std::abs(x - 140) < 56 && std::abs(y - 90) < 54)
            continue;
        const float tw = std::sin(static_cast<float>(frame) * 0.14f + static_cast<float>(i) * 1.3f);
        FillCircle(layer, b.x1 + x, b.y1 + y, 1, 0xfff5d6, tw > 0.1f ? LV_OPA_90 : LV_OPA_40);
    }
    // Subtle lunar halo + sharp crescent moon
    FillCircle(layer, b.x1 + 140, b.y1 + 90, 56, 0x1e305c, LV_OPA_30);
    FillCircle(layer, b.x1 + 140, b.y1 + 90, 44, 0x2d457a, LV_OPA_40);
    FillCircle(layer, b.x1 + 140, b.y1 + 90, 34, 0xfff2c2);
    FillCircle(layer, b.x1 + 153, b.y1 + 81, 30, 0x081129);
    // Two parallax drifting flat-bottomed clouds
    const int c1 = (static_cast<int>(frame) * 1) % (kWidth + 140) - 70;
    const int c2 = (kWidth + 140) - ((static_cast<int>(frame) * 2) % (kWidth + 140)) - 70;
    DrawFlatCloud(layer, b.x1 + c1, b.y1 + 136, 98, 26, 0x1c2c4d, 0x14203b);
    DrawFlatCloud(layer, b.x1 + c2, b.y1 + 168, 120, 30, 0x283e66, 0x1a2a47);
    // Dark hill & pine silhouette with subtle silver moonlight rim
    FillEllipse(layer, b.x1 + 72, b.y1 + 228, 118, 30, 0x3b537d);
    FillEllipse(layer, b.x1 + 72, b.y1 + 230, 118, 30, 0x081021);
    FillEllipse(layer, b.x1 + 216, b.y1 + 224, 118, 32, 0x45608c);
    FillEllipse(layer, b.x1 + 216, b.y1 + 226, 118, 32, 0x070e1c);
    DrawPineTree(layer, b.x1 + 28, b.y1 + 210, 48, 24, 0x070e1c);
    DrawPineTree(layer, b.x1 + 248, b.y1 + 206, 52, 26, 0x070e1c);
    FillRect(layer, b.x1, b.y1 + 226, b.x2, b.y2, 0x070e1c);
}

void DrawSun(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Bright crisp morning sky fading to warm peach horizon
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 132, 0x1b6ca8, 0x5aa9e6);
    FillGradRect(layer, b.x1, b.y1 + 133, b.x2, b.y1 + 208, 0x5aa9e6, 0xffc994);
    const int cx = 140;
    const int cy = 104;
    const float f = static_cast<float>(frame);
    const float pulse = std::sin(f * 0.14f);
    // Soft atmospheric breathing halo + rotating crisp geometric tapered rays
    FillCircle(layer, b.x1 + cx, b.y1 + cy, 56 + static_cast<int>(pulse * 4.0f), 0xffe49e,
               LV_OPA_30);
    DrawSunRays(layer, b.x1 + cx, b.y1 + cy, 38, 72 + static_cast<int>(pulse * 3.0f),
                56 - static_cast<int>(pulse * 2.0f), 12, f * 0.03f, 0xffd24c, LV_OPA_80);
    // Central crisp sun disc + warm core highlight
    FillCircle(layer, b.x1 + cx, b.y1 + cy, 34, 0xffc436);
    FillCircle(layer, b.x1 + cx - 3, b.y1 + cy - 3, 25, 0xfff0a3, LV_OPA_90);
    // Tiny drifting white cloud wisps
    const int w1 = (static_cast<int>(frame) + 40) % (kWidth + 90) - 45;
    const int w2 = (static_cast<int>(frame) / 2 + 190) % (kWidth + 90) - 45;
    DrawFlatCloud(layer, b.x1 + w1, b.y1 + 56, 62, 18, 0xffffff, 0xdcedfa);
    DrawFlatCloud(layer, b.x1 + w2, b.y1 + 150, 56, 16, 0xfff7eb, 0xf2d9c2);
    // Layered rolling green-to-teal valley hills
    FillEllipse(layer, b.x1 + 210, b.y1 + 206, 145, 36, 0x2d8a7e);
    FillEllipse(layer, b.x1 + 78, b.y1 + 218, 138, 38, 0x207a5c);
    FillEllipse(layer, b.x1 + 218, b.y1 + 230, 142, 34, 0x165a44);
    FillRect(layer, b.x1, b.y1 + 226, b.x2, b.y2, 0x165a44);
}

void DrawHearts(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Refined deep rose-plum vertical gradient
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 128, 0x1a0614, 0x2e0b22);
    FillGradRect(layer, b.x1, b.y1 + 129, b.x2, b.y2, 0x2e0b22, 0x42112e);
    // Soft floating translucent bokeh discs
    for (int i = 0; i < 8; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 1597334677U + 61U);
        const int bx = 18 + static_cast<int>(h % (kWidth - 36));
        const int by = 24 + static_cast<int>((h >> 9) % (kHeight - 48)) +
                       static_cast<int>(std::sin(static_cast<float>(frame) * 0.06f + i) * 5.0f);
        const int r = 10 + static_cast<int>((h >> 15) % 14);
        FillCircle(layer, b.x1 + bx, b.y1 + by, r, (i % 2) ? 0xff7da6 : 0xc44b7a, LV_OPA_20);
    }
    // Clean geometric hearts rising with parallax scale & sway
    static constexpr uint32_t kBackColors[] = {0x942f59, 0xad3869};
    static constexpr uint32_t kForeColors[] = {0xff4f87, 0xff7ea8, 0xe6356f, 0xff9ec0};
    for (int i = 0; i < 10; ++i) {
        const bool fore = i >= 4;
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 2654435761U + 29U);
        const int base_x = 24 + static_cast<int>(h % (kWidth - 48));
        const int speed = fore ? (3 + static_cast<int>((h >> 7) % 2)) : 2;
        const int travel = kHeight + 48;
        const int y =
            kHeight + 24 -
            ((static_cast<int>((h >> 11) % travel) + static_cast<int>(frame) * speed) % travel);
        const int sway = static_cast<int>(
            std::sin(static_cast<float>(frame) * (fore ? 0.14f : 0.09f) + static_cast<float>(i)) *
            (fore ? 9.0f : 5.0f));
        const int r =
            fore ? (7 + static_cast<int>((h >> 16) % 4)) : (4 + static_cast<int>((h >> 16) % 2));
        DrawHeartShape(layer, b.x1 + base_x + sway, b.y1 + y, r,
                       fore ? kForeColors[i % 4] : kBackColors[i % 2], fore);
    }
}

void DrawMatrix(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Pure black OLED-style backdrop with ultra-faint guide columns
    for (int col = 0; col < 14; ++col) {
        const int x = 10 + col * 20;
        FillRect(layer, b.x1 + x + 4, b.y1, b.x1 + x + 4, b.y2, 0x051409);
    }
    for (int col = 0; col < 14; ++col) {
        const uint32_t h = Hash(static_cast<uint32_t>(col) * 1597334677U + 31U);
        const int x = 10 + col * 20;
        const int speed = 5 + static_cast<int>((h >> 8) % 6);
        const int head =
            (static_cast<int>((h >> 12) % 280) + static_cast<int>(frame) * speed) % 310 - 20;
        const int tail_len = 8 + static_cast<int>((h >> 16) % 5);
        for (int s = 0; s < tail_len; ++s) {
            const int y = head - s * 11;
            if (y < -10 || y > kHeight)
                continue;
            const uint32_t color =
                (s == 0) ? 0xe2ffec
                         : (s < 3 ? 0x1eff6a : (s < 6 ? 0x0ca642 : (s < 9 ? 0x054a1c : 0x02240d)));
            // Vary dash/block shapes slightly every few frames for crisp glyph feel
            const uint32_t gh = Hash(static_cast<uint32_t>(col * 31 + s * 17) + (frame / 3) * 97U);
            const int shape = static_cast<int>(gh % 4);
            if (shape == 0) {
                FillRect(layer, b.x1 + x + 1, b.y1 + y, b.x1 + x + 7, b.y1 + y + 2, color);
                FillRect(layer, b.x1 + x + 1, b.y1 + y + 4, b.x1 + x + 7, b.y1 + y + 6, color);
            } else if (shape == 1) {
                FillRect(layer, b.x1 + x + 1, b.y1 + y, b.x1 + x + 4, b.y1 + y + 7, color);
                FillRect(layer, b.x1 + x + 6, b.y1 + y + 2, b.x1 + x + 8, b.y1 + y + 6, color);
            } else if (shape == 2) {
                FillRect(layer, b.x1 + x + 2, b.y1 + y, b.x1 + x + 7, b.y1 + y + 2, color);
                FillRect(layer, b.x1 + x + 4, b.y1 + y + 2, b.x1 + x + 5, b.y1 + y + 7, color);
            } else {
                FillRect(layer, b.x1 + x + 1, b.y1 + y + 1, b.x1 + x + 8, b.y1 + y + 6, color);
                FillRect(layer, b.x1 + x + 3, b.y1 + y + 3, b.x1 + x + 6, b.y1 + y + 4, 0x000000);
            }
        }
    }
}

void DrawConfetti(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Refined dark indigo celebration stage
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y2, 0x0c0f22, 0x161b36);
    // Subtle angled stage spotlight beams from top corners
    FillTriangle(layer, b.x1 + 10, b.y1, b.x1 + 165, b.y2, b.x1 + 88, b.y2, 0x4cc9f0, LV_OPA_10);
    FillTriangle(layer, b.x1 + 270, b.y1, b.x1 + 115, b.y2, b.x1 + 192, b.y2, 0xffd166, LV_OPA_10);
    static constexpr uint32_t kColors[] = {0xff5c77, 0xffd166, 0x43e0b0,
                                           0x4cc9f0, 0xa78bfa, 0xfff3d6};
    // Fluttering tilted ribbon strips & crisp diamond sparks
    for (int i = 0; i < 20; ++i) {
        const uint32_t h = Hash(static_cast<uint32_t>(i) * 3266489917U + 41U);
        const int base_x = 12 + static_cast<int>(h % (kWidth - 24));
        const int speed = 2 + static_cast<int>((h >> 7) % 4);
        const int travel = kHeight + 24;
        const int y =
            (static_cast<int>((h >> 11) % travel) + static_cast<int>(frame) * speed) % travel - 12;
        const float phase = static_cast<float>(frame) * 0.2f + static_cast<float>(i) * 1.15f;
        const int x = base_x + static_cast<int>(std::sin(phase) * 9.0f);
        const uint32_t color = kColors[i % 6];
        if (i < 12) {
            // Tumbling ribbon segment rotating angle continuously
            const float ang = phase * 1.3f;
            const int half = 4 + static_cast<int>((h >> 16) % 3);
            const int dx = static_cast<int>(std::lround(std::cos(ang) * static_cast<float>(half)));
            const int dy = static_cast<int>(std::lround(std::sin(ang) * static_cast<float>(half)));
            const int thick = (std::abs(std::sin(phase * 0.9f)) > 0.45f) ? 3 : 2;
            DrawLine(layer, b.x1 + x - dx, b.y1 + y - dy, b.x1 + x + dx, b.y1 + y + dy, thick,
                     color, LV_OPA_COVER, false);
        } else {
            const int r = (std::sin(phase * 1.4f) > 0.1f) ? 3 : 2;
            DrawDiamondStar(layer, b.x1 + x, b.y1 + y, r, color, LV_OPA_90);
        }
    }
}

void DrawOcean(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Twilight amber-to-teal horizon gradient sky
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 74, 0x123254, 0x2a5c78);
    FillGradRect(layer, b.x1, b.y1 + 75, b.x2, b.y1 + 126, 0x2a5c78, 0xf29f6d);
    // Warm setting sun resting on the horizon
    FillCircle(layer, b.x1 + 140, b.y1 + 118, 40, 0xffb36b, LV_OPA_30);
    FillCircle(layer, b.x1 + 140, b.y1 + 118, 25, 0xffe29e, LV_OPA_COVER);
    // Deep ocean water gradient below horizon
    FillGradRect(layer, b.x1, b.y1 + 126, b.x2, b.y2, 0x0b4b6b, 0x05283d);
    // Broken horizontal sun reflection shimmer bars
    const float f = static_cast<float>(frame);
    for (int i = 0; i < 6; ++i) {
        const int ry = 130 + i * 7;
        const int rw =
            26 - i * 2 + static_cast<int>(std::sin(f * 0.25f + static_cast<float>(i)) * 5.0f);
        const int rx_off =
            static_cast<int>(std::cos(f * 0.18f + static_cast<float>(i) * 1.6f) * 3.0f);
        FillRect(layer, b.x1 + 140 - rw + rx_off, b.y1 + ry, b.x1 + 140 + rw + rx_off,
                 b.y1 + ry + 2, i < 3 ? 0xffe09c : 0xf2a66d, static_cast<lv_opa_t>(220 - i * 26),
                 1);
    }
    // Minimal crisp sailboat silhouette bobbing on the mid-wave
    const int bx = b.x1 + 188 + static_cast<int>(std::sin(f * 0.05f) * 6.0f);
    const int by = b.y1 + 166 + static_cast<int>(std::sin(f * 0.16f + 0.8f) * 3.0f);
    DrawLine(layer, bx, by - 30, bx, by - 1, 2, 0x102233, LV_OPA_COVER, false);
    FillTriangle(layer, bx + 1, by - 28, bx + 1, by - 4, bx + 18, by - 4, 0xfff3dc);
    FillTriangle(layer, bx - 1, by - 22, bx - 1, by - 4, bx - 13, by - 4, 0xf0dec4);
    FillTriangle(layer, bx - 18, by - 1, bx + 22, by - 1, bx + 14, by + 6, 0x0d1f2e);
    FillTriangle(layer, bx - 18, by - 1, bx + 14, by + 6, bx - 11, by + 6, 0x0d1f2e);
    // 3 clean layered rolling wave bands with subtle seafoam edge highlights
    static constexpr uint32_t kWaveCol[] = {0x0c4c73, 0x10668f, 0x1680ad};
    static constexpr int kWaveBase[] = {166, 188, 212};
    for (int row = 0; row < 3; ++row) {
        const float dir = (row % 2 == 0) ? 1.0f : -1.0f;
        const float phase = f * 0.14f * dir + static_cast<float>(row) * 1.6f;
        FillRect(layer, b.x1, b.y1 + kWaveBase[row] + 6, b.x2, b.y2, kWaveCol[row]);
        for (int x = -16; x < kWidth + 36; x += 44) {
            const int wy = kWaveBase[row] +
                           static_cast<int>(std::sin(phase + static_cast<float>(x) * 0.04f) * 5.0f);
            FillEllipse(layer, b.x1 + x, b.y1 + wy + 8, 28, 11, kWaveCol[row]);
            DrawArc(layer, b.x1 + x, b.y1 + wy + 9, 13, 1, 225, 315, 0xb8eef7, LV_OPA_70, true);
        }
    }
}

void DrawRainbow(lv_layer_t* layer, const lv_area_t& b, uint32_t frame) {
    // Crisp daytime blue sky fading pale at horizon
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y1 + 120, 0x3892d6, 0x7ec4ed);
    FillGradRect(layer, b.x1, b.y1 + 121, b.x2, b.y1 + 206, 0x7ec4ed, 0xdbf0fa);
    // Warm sunlight glow in upper-left sky
    FillCircle(layer, b.x1 + 38, b.y1 + 34, 40, 0xfff6cf, LV_OPA_30);
    // True smooth concentric 6-band rainbow arc (180..360 deg = top half)
    static constexpr uint32_t kArc[] = {0xe8505b, 0xf48c36, 0xf7d046, 0x4cc47c, 0x3ea0e8, 0x8c68d8};
    const int cx = 140;
    const int cy = 196;
    const int pulse = static_cast<int>(std::sin(static_cast<float>(frame) * 0.1f) * 2.0f);
    for (int i = 0; i < 6; ++i) {
        const int r = 122 - i * 9 + pulse;
        const int w = (i == 5) ? 9 : 11;  // Slight inward overlap hides AA hairline seams.
        DrawArc(layer, b.x1 + cx, b.y1 + cy, r, w, 180, 360, kArc[i], LV_OPA_COVER, false);
    }
    // Layered rolling green valley hills in front of rainbow base
    FillEllipse(layer, b.x1 + 216, b.y1 + 212, 148, 34, 0x509e7c);
    FillEllipse(layer, b.x1 + 66, b.y1 + 220, 142, 34, 0x38875b);
    FillEllipse(layer, b.x1 + 188, b.y1 + 234, 152, 30, 0x266945);
    FillRect(layer, b.x1, b.y1 + 226, b.x2, b.y2, 0x266945);
    // Clean layered flat-bottomed white clouds resting at both rainbow feet
    const int sway = static_cast<int>(std::sin(static_cast<float>(frame) * 0.06f) * 5.0f);
    DrawFlatCloud(layer, b.x1 + 48 + sway, b.y1 + 194, 78, 28, 0xffffff, 0xdcebf7);
    DrawFlatCloud(layer, b.x1 + 232 - sway, b.y1 + 194, 80, 28, 0xffffff, 0xdcebf7);
}

void DrawWeatherIcon(lv_layer_t* layer, const lv_area_t& b, uint8_t kind, uint32_t frame) {
    // Strictly stays within kWeatherIconX1..X2 (12..112), Y1..Y2 (46..146).
    const int cx = static_cast<int>(b.x1) + kWeatherIconCx;
    const int cy = static_cast<int>(b.y1) + kWeatherIconCy;
    const int icon_y2 = static_cast<int>(b.y1) + kWeatherIconY2;
    const float f = static_cast<float>(frame);
    const int sway = static_cast<int>(std::sin(f * 0.28f) * 3.0f);
    switch (kind) {
        case kWeatherClearDay: {
            const int pulse = static_cast<int>(std::sin(f * 0.35f) * 2.0f);
            FillCircle(layer, cx, cy, 34 + pulse, 0xffe49e, LV_OPA_30);
            DrawSunRays(layer, cx, cy, 24, 39 + pulse, 33, 8, f * 0.08f, 0xffd24c, LV_OPA_90);
            FillCircle(layer, cx, cy, 20, 0xffc436);
            FillCircle(layer, cx - 2, cy - 2, 14, 0xfff0a3, LV_OPA_90);
            break;
        }
        case kWeatherClearNight: {
            FillCircle(layer, cx, cy, 34, 0x2d457a, LV_OPA_30);
            FillCircle(layer, cx, cy, 23, 0xfff2c2);
            FillCircle(layer, cx + 9, cy - 7, 20, 0x0e1a3a);
            const int r1 = (frame % 8 < 4) ? 5 : 3;
            const int r2 = (frame % 8 < 4) ? 3 : 5;
            DrawDiamondStar(layer, cx + 26, cy - 22, r1, 0xffe8a8);
            DrawDiamondStar(layer, cx - 26, cy + 20, r2, 0xc2e2ff);
            FillCircle(layer, cx + 22, cy + 22, 1, 0xffffff, LV_OPA_80);
            break;
        }
        case kWeatherPartlyCloudyDay: {
            DrawSunRays(layer, cx + 14, cy - 18, 16, 23, 20, 8, f * 0.08f, 0xffd24c, LV_OPA_80);
            FillCircle(layer, cx + 14, cy - 18, 13, 0xffc436);
            FillCircle(layer, cx + 12, cy - 20, 9, 0xfff0a3, LV_OPA_90);
            DrawFlatCloud(layer, cx - 4 + sway, cy + 22, 64, 28, 0xffffff, 0xcfe2f2);
            break;
        }
        case kWeatherPartlyCloudyNight: {
            FillCircle(layer, cx + 15, cy - 18, 15, 0xfff2c2);
            FillCircle(layer, cx + 21, cy - 22, 13, 0x13203f);
            DrawDiamondStar(layer, cx - 22, cy - 24, (frame % 8 < 4) ? 4 : 2, 0xffe8a8);
            DrawFlatCloud(layer, cx - 4 + sway, cy + 22, 64, 28, 0xd8e4f2, 0x99adc4);
            break;
        }
        case kWeatherCloudy:
            DrawFlatCloud(layer, cx + 10 - sway / 2, cy + 2, 54, 24, 0xb8c8d8, 0x8599ad);
            DrawFlatCloud(layer, cx - 6 + sway, cy + 22, 68, 28, 0xf2f6fa, 0xbdcddc);
            break;
        case kWeatherFog: {
            DrawFlatCloud(layer, cx, cy - 4, 64, 26, 0xd9e3eb, 0xa8b7c4);
            const int m = static_cast<int>(std::sin(f * 0.25f) * 4.0f);
            DrawLine(layer, cx - 28 + m, cy + 8, cx + 26 + m, cy + 8, 4, 0xd4e1eb, LV_OPA_80);
            DrawLine(layer, cx - 22 - m, cy + 19, cx + 30 - m, cy + 19, 4, 0xc2d1de, LV_OPA_70);
            DrawLine(layer, cx - 26 + m, cy + 30, cx + 20 + m, cy + 30, 4, 0xb2c2cf, LV_OPA_60);
            break;
        }
        case kWeatherDrizzle:
        case kWeatherRain: {
            const bool heavy = (kind == kWeatherRain);
            DrawFlatCloud(layer, cx, cy - 6, 68, 26, heavy ? 0xcad6e3 : 0xdde7f0,
                          heavy ? 0x7e93a8 : 0x9fb2c4);
            const int drops = heavy ? 6 : 4;
            for (int i = 0; i < drops; ++i) {
                const int ox = (i - drops / 2) * (heavy ? 10 : 14) + 5;
                const int p = (static_cast<int>(frame) * (heavy ? 6 : 4) + i * 9) % 30;
                const int dy = cy + 2 + p;
                const int len = heavy ? 9 : 5;
                if (dy + len <= icon_y2 - 4) {
                    DrawLine(layer, cx + ox, dy, cx + ox - 3, dy + len, 2,
                             heavy ? 0x8fd0ff : 0xb2e0ff, LV_OPA_90);
                }
            }
            break;
        }
        case kWeatherSnow: {
            DrawFlatCloud(layer, cx, cy - 6, 68, 26, 0xe8f2fa, 0xb0c6db);
            for (int i = 0; i < 6; ++i) {
                const int p = (static_cast<int>(frame) * 3 + i * 7) % 32;
                const int fx = cx - 24 + i * 10 +
                               static_cast<int>(std::sin(f * 0.4f + static_cast<float>(i)) * 3.0f);
                const int fy = cy + 4 + p;
                if (fy <= icon_y2 - 6)
                    FillCircle(layer, fx, fy, (i % 2) ? 3 : 2, 0xf2f8ff, LV_OPA_90);
            }
            break;
        }
        case kWeatherThunderstorm: {
            DrawFlatCloud(layer, cx, cy - 8, 72, 28, 0x9fb0c4, 0x5c6e85);
            const bool bolt_on = (frame % 10) < 4;
            const uint32_t bolt_col = bolt_on ? 0xffe45e : 0xd4a935;
            FillTriangle(layer, cx + 3, cy - 2, cx - 10, cy + 16, cx + 2, cy + 16, bolt_col);
            FillTriangle(layer, cx - 2, cy + 13, cx + 10, cy + 13, cx - 6, cy + 36, bolt_col);
            for (int i = 0; i < 4; ++i) {
                const int ox = (i < 2) ? (-26 + i * 10) : (14 + (i - 2) * 10);
                const int p = (static_cast<int>(frame) * 6 + i * 8) % 28;
                const int dy = cy + 2 + p;
                if (dy + 8 <= icon_y2 - 4)
                    DrawLine(layer, cx + ox, dy, cx + ox - 3, dy + 8, 2, 0x8fd0ff, LV_OPA_80);
            }
            break;
        }
    }
}

void DrawWeather(lv_layer_t* layer, const lv_area_t& b, uint8_t kind, uint32_t frame,
                 const char* city, const char* condition, const char* temp_str,
                 const char* feels_prefix, const char* hum_str, const char* wind_str,
                 const char* rain_str) {
    uint32_t top = 0x165a9c;
    uint32_t bottom = 0x3b92db;
    WeatherSkyColors(kind, top, bottom);
    FillGradRect(layer, b.x1, b.y1, b.x2, b.y2, top, bottom, LV_GRAD_DIR_VER);
    // Subtle background stars on clear night weather card
    if (kind == kWeatherClearNight || kind == kWeatherPartlyCloudyNight) {
        static constexpr int kSx[] = {132, 168, 214, 246, 264, 18};
        static constexpr int kSy[] = {44, 22, 42, 18, 56, 48};
        for (int i = 0; i < 6; ++i)
            FillCircle(layer, b.x1 + kSx[i], b.y1 + kSy[i], 1, 0xd8ecff,
                       (i % 2) ? LV_OPA_70 : LV_OPA_40);
    }
    // Animated icon strictly within (12..112, 46..146)
    DrawWeatherIcon(layer, b, kind, frame);
    // Header: city name across top (auto-fit font so 24-char names never clip)
    lv_point_t city_size{};
    const lv_font_t* city_font = &lv_font_montserrat_20;
    lv_text_get_size(&city_size, city, city_font, 0, 0, 260, LV_TEXT_FLAG_NONE);
    if (static_cast<int>(city_size.x) > 248)
        city_font = &font_noto_sans_basic_16_4;
    DrawLabel(layer, city, b.x1 + 16, b.y1 + 12, b.x1 + 264, b.y1 + 36, city_font, 0xf5f9ff,
              LV_TEXT_ALIGN_LEFT);
    // Right hero block (x: 122..268, width 146)
    lv_point_t temp_size{};
    lv_text_get_size(&temp_size, temp_str, &pocket_clock_digits_64, 0, 0, 130, LV_TEXT_FLAG_NONE);
    const int temp_w = static_cast<int>(temp_size.x);
    const int unit_block = temp_w + 27;  // gap(4) + deg ring(10) + gap(2) + 'C'(~11..15)
    const int tx = b.x1 + 122 + std::max(0, (146 - unit_block) / 2);
    DrawLabel(layer, temp_str, tx, b.y1 + 52, tx + temp_w + 2, b.y1 + 100, &pocket_clock_digits_64,
              0xffffff, LV_TEXT_ALIGN_LEFT);
    // Crisp vector degree ring + 'C' (zero tofu risk)
    DrawArc(layer, tx + temp_w + 7, b.y1 + 60, 5, 2, 0, 360, 0xeaf4ff, LV_OPA_COVER);
    DrawLabel(layer, "C", tx + temp_w + 13, b.y1 + 54, b.x1 + 272, b.y1 + 78,
              &lv_font_montserrat_20, 0xeaf4ff, LV_TEXT_ALIGN_LEFT);
    // Condition & "Feels XX°C" centered in right column
    DrawLabel(layer, condition, b.x1 + 120, b.y1 + 104, b.x1 + 270, b.y1 + 124,
              &font_noto_sans_basic_16_4, 0xeaf3ff, LV_TEXT_ALIGN_CENTER);
    lv_point_t feels_size{};
    lv_text_get_size(&feels_size, feels_prefix, &font_noto_sans_basic_16_4, 0, 0, 120,
                     LV_TEXT_FLAG_NONE);
    const int fw = static_cast<int>(feels_size.x);
    const int f_total = fw + 17;  // tiny deg ring + 'C'
    const int fx = b.x1 + 120 + std::max(0, (150 - f_total) / 2);
    DrawLabel(layer, feels_prefix, fx, b.y1 + 126, fx + fw + 2, b.y1 + 146,
              &font_noto_sans_basic_16_4, 0xc7dcf2, LV_TEXT_ALIGN_LEFT);
    DrawArc(layer, fx + fw + 4, b.y1 + 131, 3, 1, 0, 360, 0xc7dcf2, LV_OPA_COVER);
    DrawLabel(layer, "C", fx + fw + 8, b.y1 + 126, b.x1 + 272, b.y1 + 146,
              &font_noto_sans_basic_16_4, 0xc7dcf2, LV_TEXT_ALIGN_LEFT);
    // Bottom frosted translucent metrics card (x: 10..269, y: 160..228)
    StrokeRect(layer, b.x1 + 10, b.y1 + 160, b.x1 + 269, b.y1 + 228, 0xffffff, LV_OPA_20, 1, 14,
               0x060f1e, LV_OPA_50);
    // Subtle vertical dividers between the 3 columns
    FillRect(layer, b.x1 + 96, b.y1 + 174, b.x1 + 96, b.y1 + 214, 0xffffff, LV_OPA_20);
    FillRect(layer, b.x1 + 183, b.y1 + 174, b.x1 + 183, b.y1 + 214, 0xffffff, LV_OPA_20);
    // 3 evenly spaced metric columns
    struct MetricCol {
        int x1;
        int x2;
        const char* label;
        const char* value;
        uint32_t accent;
    };
    const MetricCol cols[3] = {
        {b.x1 + 12, b.x1 + 95, "HUM", hum_str, 0x5cc8ff},
        {b.x1 + 97, b.x1 + 182, "WIND", wind_str, 0x6ee7b7},
        {b.x1 + 184, b.x1 + 267, "RAIN", rain_str, 0x93b4ff},
    };
    for (const auto& col : cols) {
        const int mid_x = (col.x1 + col.x2) / 2;
        DrawLabel(layer, col.label, col.x1, b.y1 + 170, col.x2, b.y1 + 190,
                  &font_noto_sans_basic_16_4, 0xa8c5e3, LV_TEXT_ALIGN_CENTER);
        FillRect(layer, mid_x - 10, b.y1 + 193, mid_x + 10, b.y1 + 194, col.accent, LV_OPA_90, 1);
        DrawLabel(layer, col.value, col.x1, b.y1 + 198, col.x2, b.y1 + 219,
                  &font_noto_sans_basic_16_4, 0xffffff, LV_TEXT_ALIGN_CENTER);
    }
}

void DrawVector(lv_layer_t* layer, const lv_area_t& b,
                const std::array<DrawOp, SceneRenderer::kMaxDrawOps>& ops, size_t count) {
    const int bx = static_cast<int>(b.x1);
    const int by = static_cast<int>(b.y1);
    for (size_t i = 0; i < count; ++i) {
        const auto& op = ops[i];
        const uint32_t color = op.color();
        const lv_opa_t opa = op.opa();
        switch (op.kind()) {
            case DrawKind::Circle:
                FillCircle(layer, bx + op.a, by + op.b, op.c, color, opa);
                break;
            case DrawKind::Rect:
                FillRect(layer, bx + op.a, by + op.b, bx + op.a + op.c - 1, by + op.b + op.d - 1,
                         color, opa, op.e);
                break;
            case DrawKind::Ellipse:
                FillEllipse(layer, bx + op.a, by + op.b, op.c, op.d, color, opa);
                break;
            case DrawKind::Triangle:
                FillTriangle(layer, bx + op.a, by + op.b, bx + op.c, by + op.d, bx + op.e,
                             by + op.f(), color, opa);
                break;
            case DrawKind::Line:
                DrawLine(layer, bx + op.a, by + op.b, bx + op.c, by + op.d, op.e, color, opa, true);
                break;
            case DrawKind::Arc: {
                const int sweep = static_cast<int>(op.e) - static_cast<int>(op.d);
                if (sweep > 0) {
                    DrawArc(layer, bx + op.a, by + op.b, op.c, op.f(), op.d, op.e, color, opa,
                            sweep < 360);
                }
                break;
            }
            case DrawKind::CircleStroke: {
                const int r = static_cast<int>(op.c);
                const int bw = std::min(static_cast<int>(op.d), r);
                StrokeRect(layer, bx + op.a - r, by + op.b - r, bx + op.a + r, by + op.b + r, color,
                           opa, bw, LV_RADIUS_CIRCLE);
                break;
            }
            case DrawKind::RectStroke: {
                const int w = static_cast<int>(op.c);
                const int h = static_cast<int>(op.d);
                const int max_bw = std::max(1, (std::min(w, h) + 1) / 2);
                const int bw = std::min(op.f(), max_bw);
                StrokeRect(layer, bx + op.a, by + op.b, bx + op.a + w - 1, by + op.b + h - 1, color,
                           opa, bw, op.e);
                break;
            }
        }
    }
}

void SkipSpaces(const char*& p) {
    while (*p == ' ' || *p == '\t')
        ++p;
}

bool EqualsIgnoreCase(const char* a, const char* b) {
    if (!a || !b)
        return false;
    while (*a && *b) {
        if (std::tolower(static_cast<unsigned char>(*a)) !=
            std::tolower(static_cast<unsigned char>(*b)))
            return false;
        ++a;
        ++b;
    }
    return *a == '\0' && *b == '\0';
}

bool ContainsIgnoreCase(const char* haystack, const char* needle) {
    if (!haystack || !needle || !needle[0])
        return false;
    const size_t nlen = std::strlen(needle);
    for (const char* p = haystack; *p; ++p) {
        size_t i = 0;
        while (i < nlen && p[i] &&
               std::tolower(static_cast<unsigned char>(p[i])) ==
                   std::tolower(static_cast<unsigned char>(needle[i]))) {
            ++i;
        }
        if (i == nlen)
            return true;
    }
    return false;
}

bool ParseInt(const char*& p, int& out) {
    SkipSpaces(p);
    bool neg = false;
    if (*p == '-') {
        neg = true;
        ++p;
    } else if (*p == '+') {
        ++p;
    }
    if (*p < '0' || *p > '9')
        return false;
    int64_t val = 0;
    while (*p >= '0' && *p <= '9') {
        if (val < 100000)
            val = val * 10 + (*p - '0');
        ++p;
    }
    out = static_cast<int>(neg ? -val : val);
    return true;
}

bool ParseStrictIntRange(const char* text, int min_val, int max_val, int& out) {
    if (!text || !text[0])
        return false;
    const char* p = text;
    int v = 0;
    if (!ParseInt(p, v))
        return false;
    SkipSpaces(p);
    if (*p != '\0' || v < min_val || v > max_val)
        return false;
    out = v;
    return true;
}

bool ExpectComma(const char*& p) {
    SkipSpaces(p);
    if (*p != ',')
        return false;
    ++p;
    return true;
}

bool EndOfOp(const char*& p) {
    SkipSpaces(p);
    return *p == '\0' || *p == ';';
}

bool ParseHexColor(const char*& p, uint32_t& out) {
    SkipSpaces(p);
    if (*p == '#')
        ++p;
    uint32_t val = 0;
    for (int i = 0; i < 6; ++i) {
        if (*p == '\0')
            return false;
        const char ch = *p++;
        val <<= 4;
        if (ch >= '0' && ch <= '9')
            val |= static_cast<uint32_t>(ch - '0');
        else if (ch >= 'a' && ch <= 'f')
            val |= static_cast<uint32_t>(ch - 'a' + 10);
        else if (ch >= 'A' && ch <= 'F')
            val |= static_cast<uint32_t>(ch - 'A' + 10);
        else
            return false;
    }
    out = val;
    return true;
}

size_t BoundedStrLen(const char* s, size_t max_len) {
    size_t len = 0;
    while (len < max_len && s[len] != '\0')
        ++len;
    return len;
}

int ClampOpaPct(int pct) { return std::clamp(pct, 10, 100); }

bool NormalizeArcAngles(int raw_start, int raw_end, int& out_start, int& out_end) {
    const int s_raw = std::clamp(raw_start, -360, 720);
    const int e_raw = std::clamp(raw_end, -360, 720);
    if (s_raw == e_raw)
        return false;
    if (e_raw - s_raw >= 360 || s_raw - e_raw >= 360) {
        out_start = 0;
        out_end = 360;
        return true;
    }
    int s = ((s_raw % 360) + 360) % 360;
    int e = ((e_raw % 360) + 360) % 360;
    if (e <= s)
        e += 360;
    out_start = s;
    out_end = e;
    return true;
}

bool ExtractPipeField(const char*& p, char* out, size_t cap, bool last, bool strict_ascii = false) {
    if (!p || cap == 0)
        return false;
    const char* start = p;
    while (*p && *p != '|')
        ++p;
    if (last ? (*p != '\0') : (*p != '|'))
        return false;
    const char* end = p;
    while (start < end && (*start == ' ' || *start == '\t'))
        ++start;
    while (end > start && (end[-1] == ' ' || end[-1] == '\t'))
        --end;
    size_t len = 0;
    for (const char* s = start; s < end; ++s) {
        const unsigned char c = static_cast<unsigned char>(*s);
        if (c >= 0x20 && c <= 0x7e) {
            if (len < cap - 1) {
                out[len++] = static_cast<char>(c);
            } else if (strict_ascii) {
                return false;
            }
        } else if (strict_ascii) {
            return false;
        }
    }
    out[len] = '\0';
    if (!last)
        ++p;
    return len > 0;
}

bool ParseNextDrawOp(const char*& p, DrawOp& op) {
    while (*p == ';' || *p == ' ' || *p == '\t')
        ++p;
    if (!*p)
        return false;
    const char kind = *p++;
    op = {};
    bool ok = false;
    uint32_t color = 0xffffffu;
    int v1 = 0, v2 = 0, v3 = 0, v4 = 0, v5 = 0, v6 = 0, opt = 0;
    if (kind == 'c' || kind == 'C') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseHexColor(p, color);
        if (ok) {
            op.set_kind(DrawKind::Circle);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, 1, 160));
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt) && EndOfOp(p);
                if (ok)
                    op.set_opa_pct(ClampOpaPct(opt));
            } else {
                ok = EndOfOp(p);
            }
        }
    } else if (kind == 'r' || kind == 'R') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseInt(p, v4) &&
             ExpectComma(p) && ParseHexColor(p, color);
        if (ok) {
            op.set_kind(DrawKind::Rect);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, 1, kWidth + 120));
            op.d = static_cast<int16_t>(std::clamp(v4, 1, kHeight + 120));
            op.e = 0;
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt);
                if (ok) {
                    op.e = static_cast<int16_t>(std::clamp(opt, 0, 120));
                    SkipSpaces(p);
                    if (*p == ',') {
                        ++p;
                        ok = ParseInt(p, opt) && EndOfOp(p);
                        if (ok)
                            op.set_opa_pct(ClampOpaPct(opt));
                    } else {
                        ok = EndOfOp(p);
                    }
                }
            } else {
                ok = EndOfOp(p);
            }
        }
    } else if (kind == 'e' || kind == 'E') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseInt(p, v4) &&
             ExpectComma(p) && ParseHexColor(p, color);
        if (ok) {
            op.set_kind(DrawKind::Ellipse);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, 1, 160));
            op.d = static_cast<int16_t>(std::clamp(v4, 1, 140));
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt) && EndOfOp(p);
                if (ok)
                    op.set_opa_pct(ClampOpaPct(opt));
            } else {
                ok = EndOfOp(p);
            }
        }
    } else if (kind == 't' || kind == 'T') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseInt(p, v4) &&
             ExpectComma(p) && ParseInt(p, v5) && ExpectComma(p) && ParseInt(p, v6) &&
             ExpectComma(p) && ParseHexColor(p, color);
        if (ok) {
            op.set_kind(DrawKind::Triangle);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, -60, kWidth + 60));
            op.d = static_cast<int16_t>(std::clamp(v4, -60, kHeight + 60));
            op.e = static_cast<int16_t>(std::clamp(v5, -60, kWidth + 60));
            op.set_f(std::clamp(v6, -60, kHeight + 60));
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt) && EndOfOp(p);
                if (ok)
                    op.set_opa_pct(ClampOpaPct(opt));
            } else {
                ok = EndOfOp(p);
            }
        }
    } else if (kind == 'l' || kind == 'L') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseInt(p, v4) &&
             ExpectComma(p) && ParseInt(p, v5) && ExpectComma(p) && ParseHexColor(p, color);
        if (ok) {
            op.set_kind(DrawKind::Line);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, -60, kWidth + 60));
            op.d = static_cast<int16_t>(std::clamp(v4, -60, kHeight + 60));
            op.e = static_cast<int16_t>(std::clamp(v5, 1, 24));
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt) && EndOfOp(p);
                if (ok)
                    op.set_opa_pct(ClampOpaPct(opt));
            } else {
                ok = EndOfOp(p);
            }
        }
    } else if (kind == 'a' || kind == 'A') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseInt(p, v4) &&
             ExpectComma(p) && ParseInt(p, v5) && ExpectComma(p) && ParseInt(p, v6) &&
             ExpectComma(p) && ParseHexColor(p, color);
        int start_deg = 0, end_deg = 0;
        if (ok && NormalizeArcAngles(v4, v5, start_deg, end_deg)) {
            op.set_kind(DrawKind::Arc);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, 1, 160));
            op.d = static_cast<int16_t>(start_deg);
            op.e = static_cast<int16_t>(end_deg);
            op.set_f(std::clamp(v6, 1, 24));
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt) && EndOfOp(p);
                if (ok)
                    op.set_opa_pct(ClampOpaPct(opt));
            } else {
                ok = EndOfOp(p);
            }
        } else {
            ok = false;
        }
    } else if (kind == 'k' || kind == 'K') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseInt(p, v4) &&
             ExpectComma(p) && ParseHexColor(p, color);
        if (ok) {
            op.set_kind(DrawKind::CircleStroke);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, 1, 160));
            op.d = static_cast<int16_t>(std::clamp(v4, 1, 24));
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt) && EndOfOp(p);
                if (ok)
                    op.set_opa_pct(ClampOpaPct(opt));
            } else {
                ok = EndOfOp(p);
            }
        }
    } else if (kind == 'b' || kind == 'B') {
        ok = ExpectComma(p) && ParseInt(p, v1) && ExpectComma(p) && ParseInt(p, v2) &&
             ExpectComma(p) && ParseInt(p, v3) && ExpectComma(p) && ParseInt(p, v4) &&
             ExpectComma(p) && ParseInt(p, v5) && ExpectComma(p) && ParseInt(p, v6) &&
             ExpectComma(p) && ParseHexColor(p, color);
        if (ok) {
            op.set_kind(DrawKind::RectStroke);
            op.set_color(color);
            op.a = static_cast<int16_t>(std::clamp(v1, -60, kWidth + 60));
            op.b = static_cast<int16_t>(std::clamp(v2, -60, kHeight + 60));
            op.c = static_cast<int16_t>(std::clamp(v3, 1, kWidth + 120));
            op.d = static_cast<int16_t>(std::clamp(v4, 1, kHeight + 120));
            op.e = static_cast<int16_t>(std::clamp(v5, 0, 120));
            op.set_f(std::clamp(v6, 1, 24));
            SkipSpaces(p);
            if (*p == ',') {
                ++p;
                ok = ParseInt(p, opt) && EndOfOp(p);
                if (ok)
                    op.set_opa_pct(ClampOpaPct(opt));
            } else {
                ok = EndOfOp(p);
            }
        }
    }
    while (*p && *p != ';')
        ++p;
    return ok;
}

uint8_t ClassifyWeather(const char* condition, bool is_day) {
    if (ContainsIgnoreCase(condition, "thunder") || ContainsIgnoreCase(condition, "storm"))
        return kWeatherThunderstorm;
    if (ContainsIgnoreCase(condition, "snow") || ContainsIgnoreCase(condition, "sleet") ||
        ContainsIgnoreCase(condition, "blizzard") || ContainsIgnoreCase(condition, "ice"))
        return kWeatherSnow;
    if (ContainsIgnoreCase(condition, "drizzle"))
        return kWeatherDrizzle;
    if (ContainsIgnoreCase(condition, "rain") || ContainsIgnoreCase(condition, "shower"))
        return kWeatherRain;
    if (ContainsIgnoreCase(condition, "fog") || ContainsIgnoreCase(condition, "mist") ||
        ContainsIgnoreCase(condition, "haze") || ContainsIgnoreCase(condition, "smoke"))
        return kWeatherFog;
    if (ContainsIgnoreCase(condition, "partly") || ContainsIgnoreCase(condition, "scattered") ||
        ContainsIgnoreCase(condition, "few"))
        return is_day ? kWeatherPartlyCloudyDay : kWeatherPartlyCloudyNight;
    if (ContainsIgnoreCase(condition, "cloud") || ContainsIgnoreCase(condition, "overcast"))
        return kWeatherCloudy;
    return is_day ? kWeatherClearDay : kWeatherClearNight;
}

}  // namespace

Scene ParseSceneName(const char* name) {
    if (!name || !name[0])
        return Scene::None;
    if (EqualsIgnoreCase(name, "snow") || EqualsIgnoreCase(name, "winter"))
        return Scene::Snow;
    if (EqualsIgnoreCase(name, "fire") || EqualsIgnoreCase(name, "flame") ||
        EqualsIgnoreCase(name, "campfire"))
        return Scene::Fire;
    if (EqualsIgnoreCase(name, "rain"))
        return Scene::Rain;
    if (EqualsIgnoreCase(name, "storm") || EqualsIgnoreCase(name, "lightning") ||
        EqualsIgnoreCase(name, "thunder"))
        return Scene::Storm;
    if (EqualsIgnoreCase(name, "stars") || EqualsIgnoreCase(name, "star") ||
        EqualsIgnoreCase(name, "night") || EqualsIgnoreCase(name, "space"))
        return Scene::Stars;
    if (EqualsIgnoreCase(name, "moon"))
        return Scene::Moon;
    if (EqualsIgnoreCase(name, "sun") || EqualsIgnoreCase(name, "sunny"))
        return Scene::Sun;
    if (EqualsIgnoreCase(name, "hearts") || EqualsIgnoreCase(name, "heart") ||
        EqualsIgnoreCase(name, "love"))
        return Scene::Hearts;
    if (EqualsIgnoreCase(name, "matrix") || EqualsIgnoreCase(name, "code"))
        return Scene::Matrix;
    if (EqualsIgnoreCase(name, "confetti") || EqualsIgnoreCase(name, "party"))
        return Scene::Confetti;
    if (EqualsIgnoreCase(name, "ocean") || EqualsIgnoreCase(name, "waves") ||
        EqualsIgnoreCase(name, "sea"))
        return Scene::Ocean;
    if (EqualsIgnoreCase(name, "rainbow"))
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
        case Scene::Drawing:
            return "drawing";
        case Scene::Weather:
            return "weather";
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

void SceneRenderer::ApplyRootBg(uint32_t top, uint32_t bottom, bool gradient) {
    if (!root_)
        return;
    const lv_grad_dir_t dir = gradient ? LV_GRAD_DIR_VER : LV_GRAD_DIR_NONE;
    if (top != last_bg_) {
        last_bg_ = top;
        lv_obj_set_style_bg_color(root_, lv_color_hex(top), 0);
    }
    if (dir != last_grad_dir_) {
        last_grad_dir_ = dir;
        lv_obj_set_style_bg_grad_dir(root_, dir, 0);
    }
    if (gradient && bottom != last_bg_end_) {
        last_bg_end_ = bottom;
        lv_obj_set_style_bg_grad_color(root_, lv_color_hex(bottom), 0);
    }
}

void SceneRenderer::Show(Scene scene, uint64_t now_ms) {
    if (scene == Scene::None) {
        Hide();
        return;
    }
    if (scene == Scene::Weather && !weather_.valid)
        return;
    scene_ = scene;
    started_ms_ = now_ms;
    frame_ = 0;
    uint32_t bg = SceneBackground(scene_, frame_);
    uint32_t bg_end = bg;
    bool gradient = false;
    if (scene_ == Scene::Weather) {
        uint32_t bottom = 0;
        WeatherSkyColors(weather_.kind, bg, bottom);
        bg_end = bg;
    } else if (scene_ == Scene::Drawing) {
        bg = draw_bg_;
        bg_end = draw_bg_end_;
        gradient = draw_grad_;
    }
    ApplyRootBg(bg, bg_end, gradient);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_invalidate(root_);
}

bool SceneRenderer::ShowDrawing(const char* spec, uint64_t now_ms) {
    if (!spec || !spec[0])
        return false;
    if (BoundedStrLen(spec, kMaxDrawSpecLen + 1) > kMaxDrawSpecLen)
        return false;
    const char* p = spec;
    uint32_t bg_top = 0x0b1224;
    if (!ParseHexColor(p, bg_top))
        return false;
    uint32_t bg_bot = bg_top;
    SkipSpaces(p);
    if (*p == '-') {
        ++p;
        if (!ParseHexColor(p, bg_bot))
            return false;
        SkipSpaces(p);
    }
    if (*p != '|')
        return false;
    ++p;
    const char* ops_start = p;
    // Pass 1: verify at least one valid op without clobbering active state or using big stack.
    bool has_valid = false;
    DrawOp tmp{};
    while (*p && !has_valid) {
        if (ParseNextDrawOp(p, tmp))
            has_valid = true;
    }
    if (!has_valid)
        return false;
    // Pass 2: store validated ops directly in member storage.
    p = ops_start;
    size_t count = 0;
    while (*p && count < kMaxDrawOps) {
        if (ParseNextDrawOp(p, tmp))
            ops_[count++] = tmp;
    }
    draw_bg_ = bg_top;
    draw_bg_end_ = bg_bot;
    draw_grad_ = (bg_top != bg_bot);
    op_count_ = count;
    scene_ = Scene::Drawing;
    started_ms_ = now_ms;
    frame_ = 0;
    ApplyRootBg(draw_bg_, draw_bg_end_, draw_grad_);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_invalidate(root_);
    return true;
}

bool SceneRenderer::ShowWeather(const char* spec, uint64_t now_ms) {
    if (!spec || !spec[0])
        return false;
    const char* p = spec;
    WeatherData next{};
    char temp_raw[12] = {};
    char hum_raw[12] = {};
    char wind_raw[12] = {};
    char rain_raw[12] = {};
    char feels_raw[12] = {};
    char day_raw[8] = {};
    if (!ExtractPipeField(p, next.city, sizeof(next.city), false) ||
        !ExtractPipeField(p, temp_raw, sizeof(temp_raw), false, true) ||
        !ExtractPipeField(p, next.condition, sizeof(next.condition), false) ||
        !ExtractPipeField(p, hum_raw, sizeof(hum_raw), false, true) ||
        !ExtractPipeField(p, wind_raw, sizeof(wind_raw), false, true) ||
        !ExtractPipeField(p, rain_raw, sizeof(rain_raw), false, true) ||
        !ExtractPipeField(p, feels_raw, sizeof(feels_raw), false, true) ||
        !ExtractPipeField(p, day_raw, sizeof(day_raw), true, true)) {
        return false;
    }
    int temp_c = 0, hum = 0, wind = 0, rain = 0, feels = 0, is_day = 0;
    if (!ParseStrictIntRange(temp_raw, -60, 60, temp_c) ||
        !ParseStrictIntRange(hum_raw, 0, 100, hum) ||
        !ParseStrictIntRange(wind_raw, 0, 300, wind) ||
        !ParseStrictIntRange(rain_raw, 0, 100, rain) ||
        !ParseStrictIntRange(feels_raw, -60, 60, feels) ||
        !ParseStrictIntRange(day_raw, 0, 1, is_day)) {
        return false;
    }
    next.is_day = (is_day == 1);
    next.kind = ClassifyWeather(next.condition, next.is_day);
    std::snprintf(next.temp_str, sizeof(next.temp_str), "%d", temp_c);
    std::snprintf(next.feels_prefix, sizeof(next.feels_prefix), "Feels %d", feels);
    std::snprintf(next.hum_str, sizeof(next.hum_str), "%d%%", hum);
    std::snprintf(next.wind_str, sizeof(next.wind_str), "%d km/h", wind);
    std::snprintf(next.rain_str, sizeof(next.rain_str), "%d%%", rain);
    next.valid = true;
    weather_ = next;
    scene_ = Scene::Weather;
    started_ms_ = now_ms;
    frame_ = 0;
    uint32_t bg_top = 0x165a9c;
    uint32_t bg_bottom = 0x3b92db;
    WeatherSkyColors(weather_.kind, bg_top, bg_bottom);
    ApplyRootBg(bg_top, bg_top, false);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_invalidate(root_);
    return true;
}

void SceneRenderer::Hide() {
    scene_ = Scene::None;
    op_count_ = 0;
    if (root_)
        lv_obj_add_flag(root_, LV_OBJ_FLAG_HIDDEN);
}

void SceneRenderer::Update(uint64_t now_ms) {
    if (scene_ == Scene::None || scene_ == Scene::Drawing || now_ms < started_ms_)
        return;
    const uint64_t period_ms = (scene_ == Scene::Weather) ? 200ULL : 80ULL;
    const uint32_t next_frame = static_cast<uint32_t>((now_ms - started_ms_) / period_ms);
    if (next_frame == frame_)
        return;
    frame_ = next_frame;
    if (scene_ == Scene::Weather) {
        // Animate only the icon area to avoid redrawing labels or bottom metrics.
        const lv_area_t icon_area{kWeatherIconX1, kWeatherIconY1, kWeatherIconX2, kWeatherIconY2};
        lv_obj_invalidate_area(root_, &icon_area);
        return;
    }
    const uint32_t bg = SceneBackground(scene_, frame_);
    ApplyRootBg(bg, bg, false);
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
            DrawRainOrStorm(layer, b, self->frame_, false);
            break;
        case Scene::Storm:
            DrawRainOrStorm(layer, b, self->frame_, true);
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
        case Scene::Drawing:
            DrawVector(layer, b, self->ops_, self->op_count_);
            break;
        case Scene::Weather:
            if (self->weather_.valid) {
                DrawWeather(layer, b, self->weather_.kind, self->frame_, self->weather_.city,
                            self->weather_.condition, self->weather_.temp_str,
                            self->weather_.feels_prefix, self->weather_.hum_str,
                            self->weather_.wind_str, self->weather_.rain_str);
            }
            break;
        default:
            break;
    }
}

}  // namespace pocket
