#include "costume_renderer.h"

namespace pocket::face {
namespace {
struct Extent {
    int x1 = kWidth, y1 = kHeight, x2 = -1, y2 = -1;
    void Include(const Rect& rect) {
        x1 = std::min(x1, rect.x);
        y1 = std::min(y1, rect.y);
        x2 = std::max(x2, rect.x + rect.w - 1);
        y2 = std::max(y2, rect.y + rect.h - 1);
    }
    void Invalidate(lv_obj_t* obj) const {
        lv_area_t area = {std::max(0, x1), std::max(0, y1), std::min(kWidth - 1, x2),
                          std::min(kHeight - 1, y2)};
        if (area.x1 <= area.x2 && area.y1 <= area.y2)
            lv_obj_invalidate_area(obj, &area);
    }
};
}  // namespace

CostumeRenderer::CostumeRenderer(lv_obj_t* parent) {
    root_ = lv_obj_create(parent);
    lv_obj_remove_style_all(root_);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_remove_flag(root_, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_pos(root_, 0, 0);
    lv_obj_set_size(root_, kWidth, kHeight);
    lv_obj_add_event_cb(root_, Paint, LV_EVENT_DRAW_MAIN, this);
}

void CostumeRenderer::Draw(const CostumeInput& input) {
    const OpList& before = lists_[current_];
    OpList& after = lists_[current_ ^ 1];
    Costume::Build(input, after);
    current_ ^= 1;
    // LVGL keeps at most 32 dirty areas and repaints everything beyond that.
    // Collect grouped shapes into a few rectangles; moving loose shapes get one
    // small rectangle each that covers both the old and the new position.
    std::array<Extent, 8> groups{};
    int a = 0, b = 0;
    for (uint8_t group = 0; group < groups.size(); ++group) {
        a = b = 0;
        while (true) {
            while (a < before.count && before.ops[a].group != group)
                ++a;
            while (b < after.count && after.ops[b].group != group)
                ++b;
            const bool has_a = a < before.count, has_b = b < after.count;
            if (!has_a && !has_b)
                break;
            if (!(has_a && has_b && before.ops[a] == after.ops[b])) {
                if (has_a)
                    groups[group].Include(before.ops[a].Bounds());
                if (has_b)
                    groups[group].Include(after.ops[b].Bounds());
            }
            a += has_a;
            b += has_b;
        }
        groups[group].Invalidate(root_);
    }
    // Neighbouring loose shapes of one figure (a note, a Z) overlap; join them.
    Extent joined;
    bool open = false;
    const auto touches = [&joined](const Rect& r) {
        return r.x <= joined.x2 + 6 && r.x + r.w >= joined.x1 - 6 && r.y <= joined.y2 + 6 &&
               r.y + r.h >= joined.y1 - 6;
    };
    a = b = 0;
    while (true) {
        while (a < before.count && before.ops[a].group != kLoose)
            ++a;
        while (b < after.count && after.ops[b].group != kLoose)
            ++b;
        const bool has_a = a < before.count, has_b = b < after.count;
        if (!has_a && !has_b)
            break;
        if (!(has_a && has_b && before.ops[a] == after.ops[b])) {
            for (int i = 0; i < 2; ++i) {
                if (!(i ? has_b : has_a))
                    continue;
                const Rect rect = i ? after.ops[b].Bounds() : before.ops[a].Bounds();
                if (open && !touches(rect)) {
                    joined.Invalidate(root_);
                    joined = Extent{};
                }
                joined.Include(rect);
                open = true;
            }
        }
        a += has_a;
        b += has_b;
    }
    if (open)
        joined.Invalidate(root_);
}

void CostumeRenderer::Paint(lv_event_t* event) {
    const auto* self = static_cast<CostumeRenderer*>(lv_event_get_user_data(event));
    auto* layer = lv_event_get_layer(event);
    const lv_area_t clip = layer->_clip_area;
    const OpList& list = self->lists_[self->current_];
    for (int i = 0; i < list.count; ++i) {
        const Op& op = list.ops[i];
        const Rect box = op.Bounds();
        if (box.x > clip.x2 || box.y > clip.y2 || box.x + box.w <= clip.x1 ||
            box.y + box.h <= clip.y1)
            continue;
        const lv_color_t color = lv_color_hex(op.color);
        switch (op.shape) {
            case Shape::Box: {
                lv_draw_rect_dsc_t dsc;
                lv_draw_rect_dsc_init(&dsc);
                dsc.bg_color = color;
                dsc.bg_opa = op.opacity;
                dsc.radius = op.v[4];
                const lv_area_t area = {op.v[0], op.v[1], op.v[0] + op.v[2] - 1,
                                        op.v[1] + op.v[3] - 1};
                lv_draw_rect(layer, &dsc, &area);
                break;
            }
            case Shape::Line: {
                lv_draw_line_dsc_t dsc;
                lv_draw_line_dsc_init(&dsc);
                dsc.color = color;
                dsc.opa = op.opacity;
                dsc.width = op.v[4];
                dsc.round_start = dsc.round_end = 1;
                dsc.p1 = {static_cast<lv_value_precise_t>(op.v[0]),
                          static_cast<lv_value_precise_t>(op.v[1])};
                dsc.p2 = {static_cast<lv_value_precise_t>(op.v[2]),
                          static_cast<lv_value_precise_t>(op.v[3])};
                lv_draw_line(layer, &dsc);
                break;
            }
            case Shape::Triangle: {
                lv_draw_triangle_dsc_t dsc;
                lv_draw_triangle_dsc_init(&dsc);
                dsc.color = color;
                dsc.opa = op.opacity;
                for (int p = 0; p < 3; ++p)
                    dsc.p[p] = {static_cast<lv_value_precise_t>(op.v[p * 2]),
                                static_cast<lv_value_precise_t>(op.v[p * 2 + 1])};
                lv_draw_triangle(layer, &dsc);
                break;
            }
            case Shape::Arc: {
                lv_draw_arc_dsc_t dsc;
                lv_draw_arc_dsc_init(&dsc);
                dsc.color = color;
                dsc.opa = op.opacity;
                dsc.center = {op.v[0], op.v[1]};
                dsc.radius = op.v[2];
                dsc.width = op.v[3];
                dsc.start_angle = op.v[4];
                dsc.end_angle = op.v[5];
                dsc.rounded = op.v[5] - op.v[4] != 360;
                lv_draw_arc(layer, &dsc);
                break;
            }
        }
    }
}
}  // namespace pocket::face
