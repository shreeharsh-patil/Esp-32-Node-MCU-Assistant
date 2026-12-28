#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include "face_animation.h"

// Costumes, desk props and little emotes, described as a short list of shapes.
// Pure functions of time: no LVGL, heap, timers or random state, so the same
// code runs on the device, in the host tests and in the preview simulator.
namespace pocket::face {

enum class Shape : uint8_t { Box, Line, Triangle, Arc };

struct Op {
    Shape shape = Shape::Box;
    uint8_t group = 0;  // Redrawn together. kLoose shapes are tracked one by one.
    uint8_t opacity = 255;
    uint8_t reserved = 0;
    // Box: x y w h radius | Line: x1 y1 x2 y2 width | Triangle: three points
    // Arc: cx cy radius width start end (degrees, clockwise from the right)
    int16_t v[6] = {};
    uint32_t color = 0;
    bool operator==(const Op& o) const { return std::memcmp(this, &o, sizeof(Op)) == 0; }
    // Only the part of the circle that is drawn, including its round ends.
    Rect ArcBounds() const {
        const int span = v[5] - v[4] + (v[5] < v[4] ? 360 : 0);
        const float r = v[2] - v[3] / 2.0f;
        float x1 = 1000, y1 = 1000, x2 = -1000, y2 = -1000;
        const auto include = [&](int degrees) {
            const float a = degrees * 3.14159265f / 180;
            x1 = std::min(x1, r * std::cos(a));
            x2 = std::max(x2, r * std::cos(a));
            y1 = std::min(y1, r * std::sin(a));
            y2 = std::max(y2, r * std::sin(a));
        };
        include(v[4]);
        include(v[4] + span);
        for (int axis = 0; axis < 720; axis += 90)
            if (axis > v[4] && axis < v[4] + span)
                include(axis);
        const int pad = v[3] / 2 + 3;
        const int left = static_cast<int>(std::floor(x1)), top = static_cast<int>(std::floor(y1));
        return {v[0] + left - pad, v[1] + top - pad,
                static_cast<int>(std::ceil(x2)) - left + 2 * pad + 1,
                static_cast<int>(std::ceil(y2)) - top + 2 * pad + 1};
    }
    Rect Bounds() const {
        if (shape == Shape::Box)
            return {v[0], v[1], v[2], v[3]};
        if (shape == Shape::Arc)
            return ArcBounds();
        const bool tri = shape == Shape::Triangle;
        const int pad = tri ? 1 : v[4] / 2 + 2;
        const int x1 = std::min<int>(std::min(v[0], v[2]), tri ? v[4] : v[0]);
        const int x2 = std::max<int>(std::max(v[0], v[2]), tri ? v[4] : v[0]);
        const int y1 = std::min<int>(std::min(v[1], v[3]), tri ? v[5] : v[1]);
        const int y2 = std::max<int>(std::max(v[1], v[3]), tri ? v[5] : v[1]);
        return {x1 - pad, y1 - pad, x2 - x1 + 2 * pad + 1, y2 - y1 + 2 * pad + 1};
    }
};
static_assert(sizeof(Op) == 20, "Op must have no padding: it is compared with memcmp");

constexpr int kMaxOps = 96;
constexpr uint8_t kLoose = 255;
struct OpList {
    std::array<Op, kMaxOps> ops{};
    int count = 0;
    bool overflow = false;
};

struct CostumeInput {
    Frame frame;
    Mode mode = Mode::Idle;
    Activity activity = Activity::None;
    uint32_t age_ms = 0;  // Since the costume appeared.
    float leaving = 0;    // 0 worn .. 1 gone.
    float caption = 0;    // 1 when a caption needs the bottom of the screen.
    uint64_t now = 0;
    float mic = 0, voice = 0;
};

class Costume {
public:
    static void Build(const CostumeInput& in, OpList& out) { Costume(in, out).Run(); }

private:
    enum Group : uint8_t { Head, Desk, Left, Right, Face, Top };
    static constexpr uint32_t kPaw = 0xffe3d1, kPink = 0xff8fab, kSky = 0x8fd3ff, kGold = 0xffd166,
                              kWhite = 0xffffff, kRed = 0xff4d5e;

    Costume(const CostumeInput& in, OpList& out) : in_(in), out_(out) {
        out.count = 0;
        out.overflow = false;
        t_ = static_cast<float>(in.age_ms) / 1000;
        clock_ = static_cast<float>(in.now % 3600000) / 1000;
        cx_ = 140.0f + in.frame.head_x * 0.4f;  // Eyes glance further than hats move.
        oy_ = in.frame.head_y - 5.0f;
    }

    void Run() {
        const uint8_t face = in_.frame.opacity;
        if (in_.mode != Mode::Boot && face > 0) {
            Tongue();
            Emotes();
        }
        if (in_.activity == Activity::None || in_.mode == Mode::Boot)
            return;
        // Hats leave upward, desk props drop below the screen.
        hat_ = oy_ - 120 * in_.leaving;
        desk_ = 75 * std::max(in_.leaving, in_.caption);
        switch (in_.activity) {
            case Activity::Work:
                Work();
                break;
            case Activity::Study:
                Study();
                break;
            case Activity::Music:
                Music();
                break;
            case Activity::Sleep:
                Sleep();
                break;
            case Activity::Workout:
                Workout();
                break;
            case Activity::Cooking:
                Cooking();
                break;
            case Activity::Party:
                Party();
                break;
            case Activity::Chill:
                Chill();
                break;
            case Activity::Coffee:
                Coffee();
                break;
            case Activity::Gaming:
                Gaming();
                break;
            default:
                break;
        }
    }

    // ---- Shapes ---------------------------------------------------------
    static int16_t I(float value) {
        return static_cast<int16_t>(std::lround(std::clamp(value, -400.0f, 700.0f)));
    }
    void Add(Shape shape, uint8_t group, uint32_t color, float opacity, float a, float b, float c,
             float d, float e = 0, float f = 0) {
        const int alpha = static_cast<int>(std::lround(std::clamp(opacity, 0.0f, 1.0f) * 255));
        if (alpha < 6)
            return;
        if (out_.count >= kMaxOps) {
            out_.overflow = true;
            return;
        }
        Op op;
        op.shape = shape;
        op.group = group;
        op.opacity = static_cast<uint8_t>(alpha);
        op.color = color;
        const float values[] = {a, b, c, d, e, f};
        for (int i = 0; i < 6; ++i)
            op.v[i] = I(values[i]);
        const Rect box = op.Bounds();
        if (box.w <= 0 || box.h <= 0 || box.x >= kWidth || box.y >= kHeight || box.x + box.w <= 0 ||
            box.y + box.h <= 0)
            return;
        out_.ops[out_.count++] = op;
    }
    void Box(uint8_t g, uint32_t c, float x, float y, float w, float h, float r, float o = 1) {
        if (w >= 1 && h >= 1)
            Add(Shape::Box, g, c, o, x, y, w, h, r);
    }
    void Dot(uint8_t g, uint32_t c, float x, float y, float r, float o = 1) {
        Box(g, c, x - r, y - r, 2 * r, 2 * r, r, o);
    }
    void Line(uint8_t g, uint32_t c, float x1, float y1, float x2, float y2, float w, float o = 1) {
        Add(Shape::Line, g, c, o, x1, y1, x2, y2, w);
    }
    void Tri(uint8_t g, uint32_t c, float x1, float y1, float x2, float y2, float x3, float y3,
             float o = 1) {
        Add(Shape::Triangle, g, c, o, x1, y1, x2, y2, x3, y3);
    }
    void Arc(uint8_t g, uint32_t c, float x, float y, float r, float w, float from, float to,
             float o = 1) {
        if (r >= 1)
            Add(Shape::Arc, g, c, o, x, y, r, w, from, to);
    }
    void Heart(uint8_t g, uint32_t c, float x, float y, float s, float o = 1) {
        Dot(g, c, x - s * 0.5f, y - s * 0.3f, s * 0.56f, o);
        Dot(g, c, x + s * 0.5f, y - s * 0.3f, s * 0.56f, o);
        Tri(g, c, x - s, y, x + s, y, x, y + s * 1.1f, o);
    }
    void Sparkle(uint8_t g, uint32_t c, float x, float y, float s, float o = 1) {
        const float n = std::max(1.0f, s * 0.28f);
        Tri(g, c, x - n, y, x + n, y, x, y - s, o);
        Tri(g, c, x - n, y, x + n, y, x, y + s, o);
        Tri(g, c, x, y - n, x, y + n, x - s, y, o);
        Tri(g, c, x, y - n, x, y + n, x + s, y, o);
    }
    void Drop(uint8_t g, float x, float y, float s, float o = 1) {
        Dot(g, kSky, x, y, s, o);
        Tri(g, kSky, x - s * 0.9f, y - s * 0.4f, x + s * 0.9f, y - s * 0.4f, x, y - s * 2.3f, o);
    }
    void Zed(uint8_t g, float x, float y, float s, float o) {
        Line(g, kSky, x, y, x + s, y, 3, o);
        Line(g, kSky, x + s, y, x, y + s, 3, o);
        Line(g, kSky, x, y + s, x + s, y + s, 3, o);
    }
    void Note(uint8_t g, uint32_t c, float x, float y, float o) {
        Dot(g, c, x, y, 5, o);
        Line(g, c, x + 4, y - 1, x + 4, y - 18, 3, o);
        Line(g, c, x + 4, y - 18, x + 11, y - 13, 3, o);
    }
    void Paw(float x, float y, uint8_t g = Desk) {
        Dot(g, kPaw, x, y, 11);
        Dot(g, kPink, x, y + 2, 4, 0.55f);
    }
    void Steam(float x, float y, uint8_t g = Desk) {
        for (int i = 0; i < 3; ++i) {
            const float p = Cycle(clock_ + i * 0.7f, 2.1f);
            const float sx = x + (i - 1) * 14 + 3 * std::sin(clock_ * 3 + i);
            Line(g, kWhite, sx, y - 14 * p, sx + 3, y - 14 * p - 8, 3, 0.45f * Pulse(p, 0, 1));
        }
    }
    static float Overshoot(float p) {
        p = std::clamp(p, 0.0f, 1.0f) - 1;
        return 1 + p * p * (2.7f * p + 1.7f);
    }
    float Enter(float from, float seconds) const { return Overshoot((t_ - from) / seconds); }
    // Headwear drops in from above with a little bounce.
    float DropIn(float from = 0) const { return hat_ - 130 * (1 - Enter(from, 0.55f)); }
    // Desk props rise from below once the headwear is on.
    float Rise(float from) const { return desk_ + 75 * (1 - Ease((t_ - from) / 0.45f)); }

    // A band wrapped around an invisible round forehead. u is -1..1.
    float BandY(float u, float y) const { return y + 13 * u * u; }
    void Band(uint32_t color, float y, float width, float reach = 94, uint8_t g = Head) {
        // Plain rectangles in one-pixel steps: thick slanted lines cost the
        // ESP32 many times more to draw.
        const float r = width / 2;
        float inner = 0;
        for (int step = 0; step <= 13; ++step) {
            const float outer = std::min(reach, reach * std::sqrt((step + 0.5f) / 13));
            const float top = std::round(y) - r + step;
            if (step == 0) {
                Box(g, color, cx_ - outer, top, 2 * outer, width, 0);
            } else {
                const float left = std::round(cx_ - outer), right = std::round(cx_ + inner);
                Box(g, color, left, top, std::round(cx_ - inner) - left, width, 0);
                Box(g, color, right, top, std::round(cx_ + outer) - right, width, 0);
            }
            inner = outer;
        }
        Dot(g, color, cx_ - reach, y + 13, r);
        Dot(g, color, cx_ + reach, y + 13, r);
    }
    void Brows(float inner, float outer, uint32_t color = kEye) {
        for (int side = 0; side < 2; ++side) {
            const float s = side ? -1 : 1;
            const float x = 91 + side * 98 + in_.frame.head_x;
            const float y = static_cast<float>(in_.frame.eyes[side].y) - 11;
            Line(Face, color, x - s * 20, y + outer, x + s * 19, y + inner, 6);
        }
    }

    // ---- Small expressions ----------------------------------------------
    void Tongue() {
        const auto& m = in_.frame.mouth;
        if (in_.frame.mouth_opacity > 180 && m.h >= 15)
            Box(Face, kPink, m.x + m.w * 0.25f, m.y + m.h - 4 - m.h * 0.3f, m.w * 0.5f, m.h * 0.3f,
                m.h * 0.15f);
    }
    void Emotes() {
        const float bob = 2 * std::sin(clock_ * 3);
        switch (in_.mode) {
            case Mode::Happy:
                for (int i = 0; i < 3; ++i) {
                    const float p = Cycle(clock_ + i * 0.45f, 1.35f);
                    Sparkle(kLoose, kGold,
                            i == 0   ? 34
                            : i == 1 ? 246
                                     : 228,
                            i == 1 ? 58 : 34 + i * 45, 9 * Pulse(p, 0, 1));
                }
                break;
            case Mode::Loving:
                for (int i = 0; i < 4; ++i) {
                    const float p = Cycle(clock_ + i * 0.65f, 2.6f);
                    const float x = (i % 2 ? 243.0f : 32.0f) + 9 * std::sin(clock_ * 2 + i * 2);
                    Heart(kLoose, i < 2 ? kRed : kPink, x, 165 - 130 * p, 5 + 5 * Pulse(p, 0, 1),
                          Pulse(p, 0, 1) * 1.4f);
                }
                break;
            case Mode::Confused:
                Arc(Right, kGold, 243, 44 + bob, 11, 5, 180, 60);
                Line(Right, kGold, 246, 53 + bob, 243, 61 + bob, 5);
                Dot(Right, kGold, 243, 71 + bob, 3);
                break;
            case Mode::Surprised:
                Line(Right, kGold, 246, 30, 243, 56, 7);
                Dot(Right, kGold, 242, 69, 4);
                break;
            case Mode::Shy:
                for (int side = 0; side < 2; ++side)
                    for (int i = 0; i < 3; ++i) {
                        const auto& cheek = in_.frame.cheeks[side];
                        const float x = cheek.x + 11.0f + i * 8;
                        Line(Face, kRed, x + 3, cheek.y + 7, x - 1, cheek.y + 17, 3, 0.75f);
                    }
                break;
            case Mode::Error:
                Drop(Right, 233 + in_.frame.head_x, 66 + oy_ + 14 * Cycle(clock_, 1.8f), 6,
                     1.5f * Pulse(Cycle(clock_, 1.8f), 0, 1));
                break;
            case Mode::Sleepy:
                Zees();
                break;
            case Mode::Thinking:
                if (in_.activity == Activity::None) {
                    for (int i = 0; i < 3; ++i) {
                        const float lit = 0.5f + 0.5f * std::sin(clock_ * 4 - i * 1.1f);
                        Dot(Top, 0x3a4157, 218 + i * 17, 32 - 4.0f * lit, 6);
                        Dot(Top, kSky, 218 + i * 17, 32 - 4.0f * lit, 5, 0.25f + 0.75f * lit);
                    }
                    Dot(Top, 0x3a4157, 222, 50, 3);
                }
                break;
            case Mode::Listening:
                // Sound ripples grow with the real microphone level.
                if (in_.activity == Activity::None && in_.mic > 0.12f) {
                    for (int i = 0; i < 2; ++i) {
                        const float r = 14 + i * 11 + 4 * in_.mic;
                        const float o = std::clamp(in_.mic * 1.5f - i * 0.35f, 0.0f, 0.85f);
                        Arc(Left, kPink, 40, 106 + oy_, r, 4, 145, 215, o);
                        Arc(Right, kPink, 240, 106 + oy_, r, 4, 325, 35, o);
                    }
                }
                break;
            default:
                break;
        }
    }
    void Zees() {
        for (int i = 0; i < 3; ++i) {
            const float p = Cycle(clock_ + i * 1.0f, 3.0f);
            Zed(kLoose, 218 + 26 * p + 4 * std::sin(clock_ * 2 + i), 72 - 58 * p, 6 + 9 * p,
                1.3f * Pulse(p, 0, 1));
        }
    }

    // ---- Costumes ---------------------------------------------------------
    // 0.00 ribbon flies in rippling, 0.55 both ends pull tight, 0.95 the knot
    // pops with a puff, 1.20 determined brows, then the laptop comes up.
    void Work() {
        const float fly = Ease(t_ / 0.55f);
        const float tight = Pulse(t_, 0.55f, 0.95f);
        const float y = 59 + hat_ + 2 * tight;
        const bool tied = t_ > 0.95f;
        if (tied) {
            Band(kRed, y, 16);
            Line(Head, 0xff8a94, cx_ - 40, y - 3, cx_ + 40, y - 3, 3);
        }
        for (int layer = 0; layer < 2 && !tied; ++layer) {
            float px = 0, py = 0;
            for (int i = 0; i <= 4; ++i) {
                const float u = -1 + i / 2.0f;
                const float ripple = (1 - fly) * 16 * std::sin(i * 2.2f - clock_ * 16);
                const float x = cx_ + 94 * u * (1 + 0.05f * tight) - 290 * (1 - fly);
                const float yy = BandY(u, y) + ripple - layer * 4;
                if (i)
                    Line(Head, layer ? 0xff8a94 : kRed, px, py, x, yy, layer ? 3 : 17 - 6 * tight);
                px = x;
                py = yy;
            }
        }
        if (fly >= 1)
            Sparkle(Head, kWhite, cx_, y, 8);
        const float knot = Enter(0.95f, 0.3f);
        if (tied) {
            const float kx = cx_ + 94, ky = BandY(1, y);
            for (int tail = 0; tail < 2; ++tail) {
                float x = kx, yy = ky;
                for (int i = 1; i <= 3; ++i) {
                    const float wave = 3.5f * i * std::sin(clock_ * 5 - i * 0.9f + tail);
                    const float nx = kx + knot * i * (tail ? 3.0f : 10.0f);
                    const float ny = ky + knot * (i * (tail ? 17.0f : 12.0f) + wave);
                    // Overlapping dots: cheaper than thick slanted lines.
                    for (int dot = 1; dot <= 4; ++dot)
                        Dot(Right, tail ? 0xd93a4c : kRed, x + (nx - x) * dot / 4,
                            yy + (ny - yy) * dot / 4, 6.5f - i * 0.6f);
                    x = nx;
                    yy = ny;
                }
            }
            // Two bow loops that flap a little.
            const float flap = 2 * std::sin(clock_ * 5);
            Tri(Right, kRed, kx, ky, kx + 6 * knot, ky - (29 + flap) * knot, kx + 27 * knot,
                ky - (20 + flap) * knot);
            Tri(Right, 0xd93a4c, kx, ky, kx + 34 * knot, ky - (12 + flap) * knot, kx + 35 * knot,
                ky + (7 - flap) * knot);
            Dot(Right, 0xff8a94, kx, ky, 9 * knot);
            const float puff = (t_ - 0.95f) / 0.6f;
            if (puff < 1) {
                Dot(Left, kWhite, 26 - 12 * puff, 70, 4 + 7 * puff, 0.8f * (1 - puff));
                Dot(Left, kWhite, 34 - 8 * puff, 86, 3 + 5 * puff, 0.8f * (1 - puff));
            }
        }
        if (t_ > 1.2f && in_.leaving < 0.2f)
            Brows(5 * Ease((t_ - 1.2f) / 0.2f), -3);
        const float sweat = Cycle(t_, 7);
        if (t_ > 5 && sweat < 0.2f)
            Drop(Left, 44 + in_.frame.head_x, 86 + oy_ + 150 * sweat, 5, 1 - sweat * 4);
        const float d = Rise(1.4f);
        if (d >= 74)
            return;
        // Laptop lid seen from the front, screen light on the keys, busy paws.
        const float beat = t_ * 9;
        Paw(66, 224 + d - 7 * std::max(0.0f, std::sin(beat)), kLoose);
        Paw(214, 224 + d - 7 * std::max(0.0f, std::sin(beat + 2.4f)), kLoose);
        Box(Desk, 0x7d8db3, 82, 186 + d, 116, 60, 9);
        Box(Desk, 0x55648a, 85, 189 + d, 110, 60, 7);
        Heart(Desk, kPink, 140, 212 + d, OnBeat(t_, 2) ? 11 : 9);
        // Finished tasks float away as little ticks.
        const float done = Cycle(t_, 4.5f);
        if (t_ > 4 && done < 0.4f && in_.caption < 0.1f) {
            const float x = 222, yy = 190 - 60 * done, o = 1 - done * 2.4f;
            Line(Top, 0x7ee08a, x, yy, x + 5, yy + 6, 4, o);
            Line(Top, 0x7ee08a, x + 5, yy + 6, x + 15, yy - 7, 4, o);
        }
    }

    void Study() {
        const float y = 101 + 5 + DropIn();
        for (int side = 0; side < 2; ++side) {
            const float x = cx_ - 49 + side * 98;
            Arc(Head, kGold, x, y, 41, 5, 0, 360);
            const float glint = Cycle(t_, 5) * 5;
            if (t_ > 1 && glint < 0.5f)
                Line(Head, kWhite, x - 24 + 60 * glint, y + 20, x - 4 + 60 * glint, y - 20, 4,
                     0.55f);
        }
        Line(Head, kGold, cx_ - 9, y - 4, cx_ + 9, y - 4, 5);
        const float aha = Cycle(t_, 11);
        if (aha > 0.86f) {
            const float s = Overshoot((aha - 0.86f) * 25);
            Dot(Top, kGold, 252, 34, 10 * s);
            Box(Top, 0xb9c2d6, 247, 43, 10, 7, 2);
            Line(Top, kGold, 234, 20, 229, 15, 3);
            Line(Top, kGold, 252, 16, 252, 9, 3);
            Line(Top, kGold, 234, 40, 228, 43, 3);
        }
        const float d = Rise(0.5f);
        if (d >= 74)
            return;
        Box(Desk, 0xff8a5c, 58, 196 + d, 164, 60, 8);
        Box(Desk, 0xfff3e0, 65, 190 + d, 74, 60, 6);
        Box(Desk, 0xfff3e0, 141, 190 + d, 74, 60, 6);
        for (int i = 0; i < 4; ++i) {
            Line(Desk, 0xc8a98c, 74, 201 + i * 10 + d, i == 2 ? 112 : 128, 201 + i * 10 + d, 2);
            Line(Desk, 0xc8a98c, 152, 201 + i * 10 + d, i == 1 ? 184 : 206, 201 + i * 10 + d, 2);
        }
        const float turn = (Cycle(t_, 4.8f) - 0.86f) / 0.14f;
        if (turn > 0) {
            const float x = 140 + 74 * std::cos(turn * 3.14159f);
            const float lift = 16 * std::sin(turn * 3.14159f);
            Tri(Desk, 0xffe0bd, 140, 190 + d, x, 190 - lift + d, x, 240 - lift + d);
            Tri(Desk, 0xffe0bd, 140, 190 + d, x, 240 - lift + d, 140, 242 + d);
        }
        Paw(58, 226 + d);
        Paw(222, 226 + d);
    }

    // One arc is far cheaper on the ESP32 than a chain of thick lines.
    void HeadphoneBand(uint32_t color, float y) {
        Arc(Head, color, cx_, y + 24, 103, 10, 194, 346);
    }
    void Cup(float x, float y, uint32_t shell, uint32_t pad, float squash) {
        Box(Head, shell, x - 12 - squash, y - 29, 24 + 2 * squash, 58, 11);
        Box(Head, pad, x - 6, y - 19, 12, 38, 6);
    }
    void Music() {
        const float y = 98 + DropIn();
        const float beat = OnBeat(t_, 1) ? 1.0f : 0.0f;
        const float level = std::max(in_.voice, in_.mic);
        HeadphoneBand(0x9b7bff, y);
        Cup(cx_ - 97, y + 8, 0x9b7bff, kPink, 2 * beat);
        Cup(cx_ + 97, y + 8, 0x9b7bff, kPink, 2 * beat);
        if (in_.leaving > 0)
            return;
        static constexpr uint32_t colors[] = {kPink, kGold, kSky, 0x7ee08a};
        for (int i = 0; i < 4 && t_ > 0.6f; ++i) {
            const float p = Cycle(t_ + i * 0.8f, 3.2f);
            const float x = (i % 2 ? 252.0f : 18.0f) + 7 * std::sin(t_ * 2.4f + i);
            Note(kLoose, colors[i], x, 208 - 175 * p, 1.5f * Pulse(p, 0, 1));
        }
        const float d = Rise(0.4f);
        for (int i = 0; i < 9 && d < 40; ++i) {
            const float wave = 0.5f + 0.5f * std::sin(t_ * (5 + i % 3 * 1.7f) + i * 1.9f);
            const float h = 5 + wave * (10 + 24 * std::max(level, 0.25f * beat));
            Box(Desk, colors[i % 4], 73 + i * 15, 234 - h + d, 10, h, 4);
        }
    }

    void Sleep() {
        const float y = 62 + DropIn();
        const float swing = 5 * std::sin(clock_ * 1.3f);
        Tri(Head, 0x6f7dff, cx_ - 62, y, cx_ + 62, y, cx_ + 34, y - 52);
        Tri(Head, 0x5a67e0, cx_ + 34, y - 52, cx_ + 62, y, cx_ + 98 + swing, y - 6);
        Band(0xf4f1ff, y - 1, 15, 68);
        Dot(Head, kWhite, cx_ + 98 + swing, y + 2, 9);
        Sparkle(Head, kGold, cx_ + 6, y - 22, 7);
        if (in_.leaving > 0)
            return;
        Dot(Left, kGold, 30, 38, 15);
        Dot(Left, 0x000000, 37, 33, 13);
        for (int i = 0; i < 3; ++i)
            Sparkle(kLoose, kWhite,
                    i == 0   ? 60
                    : i == 1 ? 20
                             : 262,
                    i == 0   ? 18
                    : i == 1 ? 84
                             : 132,
                    3 + 3 * (0.5f + 0.5f * std::sin(clock_ * 1.6f + i * 2)), 0.8f);
        if (in_.mode == Mode::Speaking)
            return;
        Zees();
        const float r = 5 + 8 * (0.5f + 0.5f * std::sin(clock_ * 1.3f));
        const float bx = cx_ + 14 + r * 0.7f, by = 151 + oy_ + r * 0.5f;
        Dot(Face, kSky, bx, by, r, 0.45f);
        Dot(Face, kWhite, bx - r * 0.35f, by - r * 0.35f, std::max(1.0f, r * 0.2f), 0.9f);
    }

    void Workout() {
        const float y = 59 + DropIn();
        Band(0x3fb6ff, y, 17);
        Box(Head, kWhite, cx_ - 40, y - 2, 80, 4, 2);
        const float phase = Cycle(t_, 1.9f);
        const float lift = 0.5f - 0.5f * std::cos(phase * 6.2831853f);
        if (lift > 0.5f && in_.leaving < 0.2f)
            Brows(4, -2);
        if (phase > 0.5f && in_.leaving <= 0 && t_ > 1) {
            const float p = (phase - 0.5f) * 2;
            Drop(Left, 40 - 22 * p, 74 - 20 * p + 40 * p * p, 5, 1.2f - p);
            Drop(Right, 240 + 22 * p, 74 - 20 * p + 40 * p * p, 5, 1.2f - p);
        }
        const float d = Rise(0.5f);
        if (d >= 74)
            return;
        const float by = 218 - 24 * lift + d;
        const float bend = 3 * lift;
        Line(Desk, 0xc3ccdb, 62, by + bend, 140, by, 6);
        Line(Desk, 0xc3ccdb, 140, by, 218, by + bend, 6);
        for (int side = 0; side < 2; ++side) {
            const float x = side ? 214.0f : 66.0f, s = side ? 1 : -1;
            Box(Desk, kRed, x - 7, by - 21 + bend, 14, 42, 5);
            Box(Desk, kGold, x + s * 13 - 6, by - 14 + bend, 12, 28, 4);
            Paw(140 + s * 34, by + 2);
        }
    }

    void Cooking() {
        const float y = DropIn();
        Dot(Head, 0xf1f1f6, cx_ - 35, 32 + y, 18);
        Dot(Head, 0xf1f1f6, cx_ + 35, 32 + y, 18);
        Dot(Head, kWhite, cx_, 28 + y, 23);
        Box(Head, 0xe3e5ef, cx_ - 46, 40 + y, 92, 20, 5);
        Line(Head, 0xc5c9da, cx_ - 40, 54 + y, cx_ + 40, 54 + y, 2);
        const float d = Rise(0.5f);
        if (d >= 74)
            return;
        const float phase = Cycle(t_, 2.6f);
        const float air = Pulse(phase, 0.1f, 0.65f);
        const float tilt = 5 * Pulse(phase, 0, 0.18f) - 3 * Pulse(phase, 0.62f, 0.75f);
        for (int i = 0; i < 4; ++i) {
            const float h = 9 + 4 * std::sin(t_ * 11 + i * 2);
            Tri(Desk, i % 2 ? kGold : 0xff8a3d, 101 + i * 21, 240 + d, 115 + i * 21, 240 + d,
                108 + i * 21, 240 - h + d);
        }
        Line(Desk, 0x8a5a44, 186, 218 - tilt + d, 244, 210 - tilt * 2 + d, 8);
        Paw(246, 211 - tilt * 2 + d);
        Box(Desk, 0x5b6170, 86, 212 - tilt + d, 108, 16, 8);
        Box(Desk, 0x343945, 91, 213 - tilt + d, 98, 6, 3);
        const float flip =
            std::abs(std::cos(std::clamp((phase - 0.1f) / 0.55f, 0.0f, 1.0f) * 6.2831853f));
        const float ey = 209 - tilt - 34 * air + d, eh = 5 + 13 * (1 - flip) + 2;
        Box(Desk, kWhite, 118, ey - eh / 2, 44, eh, eh / 2);
        Box(Desk, kGold, 131, ey - eh / 2 - (flip > 0.6f ? 3 : 0), 18, std::max(5.0f, eh * 0.75f),
            4);
        if (air < 0.05f)
            Steam(140, 200 + d);
    }

    void Party() {
        const float y = DropIn();
        Tri(Head, 0xff6fae, cx_ - 33, 57 + y, cx_ + 33, 57 + y, cx_ + 6, 8 + y);
        Line(Head, kGold, cx_ - 20, 46 + y, cx_ + 24, 46 + y, 5);
        Line(Head, kSky, cx_ - 9, 31 + y, cx_ + 16, 31 + y, 5);
        Dot(Head, kGold, cx_ + 6, 9 + y, 7 + 1.5f * std::sin(t_ * 8));
        if (in_.leaving > 0)
            return;
        static constexpr uint32_t colors[] = {kPink, kGold, kSky, 0x7ee08a, 0xb79bff};
        for (int i = 0; i < 8 && t_ > 0.4f; ++i) {
            const float p = Cycle(t_ + i * 0.53f, 2.8f + (i % 3) * 0.5f);
            const float side = i % 2 ? 232.0f : 6.0f;
            const float x = side + (i * 17) % 36 + 6 * std::sin(t_ * 3 + i);
            const float spin = std::abs(std::sin(t_ * 6 + i));
            Box(kLoose, colors[i % 5], x, -10 + 250 * p, 4 + 5 * spin, 9 - 4 * spin, 2);
        }
        const float d = Rise(0.5f);
        if (d >= 74)
            return;
        Line(Desk, kSky, 140, 206 + d, 140, 194 + d, 5);
        const float flick = 1.5f * std::sin(t_ * 17);
        Tri(Desk, 0xff9f43, 135, 191 + d, 145, 191 + d, 140 + flick, 180 + d);
        Dot(Desk, kGold, 140, 190 + d, 4);
        Box(Desk, 0xfff0f5, 98, 204 + d, 84, 14, 7);
        for (int i = 0; i < 4; ++i)
            Dot(Desk, 0xfff0f5, 108 + i * 21, 216 + d, 6);
        Box(Desk, 0xff9ec4, 98, 218 + d, 84, 30, 4);
        for (int i = 0; i < 3; ++i)
            Dot(Desk, kRed, 119 + i * 21, 230 + d, 3);
    }

    void Chill() {
        const float y = DropIn();
        for (int side = 0; side < 2; ++side) {
            const float x = cx_ - 49 + side * 98;
            Box(Head, 0xff9f6b, x - 40, 78 + y, 80, 54, 18);
            Box(Head, 0x243a6b, x - 36, 82 + y, 72, 46, 15);
            Line(Head, 0x6f8fd6, x - 14, 118 + y, x + 4, 91 + y, 7, 0.7f);
            Line(Head, 0x6f8fd6, x + 4, 118 + y, x + 16, 100 + y, 4, 0.7f);
        }
        Line(Head, 0xff9f6b, cx_ - 14, 90 + y, cx_ + 14, 90 + y, 7);
        const float glint = Cycle(t_, 6) * 6;
        if (t_ > 0.6f && glint < 0.7f && in_.leaving <= 0)
            Sparkle(Top, kWhite, cx_ + 84, 80 + oy_, 13 * Pulse(glint, 0, 0.7f));
        if (in_.leaving > 0)
            return;
        Dot(Left, kGold, 30, 32, 13);
        for (int i = 0; i < 6; ++i) {
            const float a = t_ * 0.5f + i * 1.0472f;
            Line(Left, kGold, 30 + 18 * std::cos(a), 32 + 18 * std::sin(a), 30 + 24 * std::cos(a),
                 32 + 24 * std::sin(a), 3);
        }
        const float d = Rise(0.5f);
        if (d >= 74)
            return;
        Line(Desk, kRed, 236, 200 + d, 250, 176 + d, 4);
        Box(Desk, 0xb8e6ff, 214, 190 + d, 38, 56, 6, 0.5f);
        Box(Desk, 0xffb347, 217, 200 + d, 32, 44, 5);
        Arc(Desk, 0x7ee08a, 214, 192 + d, 10, 4, 0, 360);
        for (int i = 0; i < 2; ++i)
            Dot(Desk, kWhite, 226 + i * 13, 234 - 28 * Cycle(t_ + i, 2) + d, 2, 0.8f);
    }

    void Coffee() {
        if (in_.leaving <= 0 && t_ > 1.5f) {
            const float p = Cycle(t_, 6.5f);
            if (p > 0.86f)
                Heart(Top, kPink, 226, 80 - 200 * (p - 0.86f), 8, Pulse(p, 0.86f, 1) * 1.3f);
        }
        const float d = Rise(0.1f);
        if (d >= 74)
            return;
        const float sip = Ease(Pulse(Cycle(t_, 6.5f), 0.45f, 0.85f) * 1.8f);
        const float y = 194 - 30 * sip + d;
        if (sip < 0.1f)
            Steam(138, y - 4);
        Arc(Desk, 0xff9f7a, 176, y + 20, 14, 6, 270, 90);
        Box(Desk, 0xff9f7a, 106, y, 68, 46, 11);
        Box(Desk, 0x6b3f2a, 111, y + 2, 58, 7, 3);
        Heart(Desk, kWhite, 140, y + 25, 8);
        Paw(102, y + 26);
        Paw(180, y + 26);
    }

    void Gaming() {
        const float y = 98 + DropIn();
        HeadphoneBand(0x35d0a5, y);
        Cup(cx_ - 97, y + 8, 0x35d0a5, 0x1c6e5a, 0);
        Cup(cx_ + 97, y + 8, 0x35d0a5, 0x1c6e5a, 0);
        // Tongue out: maximum concentration.
        if (in_.frame.mouth_opacity < 40 && in_.leaving <= 0)
            Dot(Face, kPink, cx_ + 11, 157 + oy_, 5);
        const float d = Rise(0.5f);
        if (d >= 74)
            return;
        const float tap = t_ * 7;
        const float tilt = OnBeat(t_, 1.7f) ? 3.0f : OnBeat(t_ + 0.8f, 1.7f) ? -3.0f : 0.0f;
        Dot(Desk, 0x7a6cff, 92, 220 + tilt + d, 21);
        Dot(Desk, 0x7a6cff, 188, 220 - tilt + d, 21);
        Box(Desk, 0x7a6cff, 88, 198 + d, 104, 34, 15);
        Line(Desk, kWhite, 98, 214 + d, 116, 214 + d, 6);
        Line(Desk, kWhite, 107, 205 + d, 107, 223 + d, 6);
        static constexpr uint32_t colors[] = {kRed, kGold, kSky, 0x7ee08a};
        const int pressed = static_cast<int>(tap / 2) % 4;
        for (int i = 0; i < 4; ++i) {
            const float x = 173 + (i == 0 ? 9 : i == 2 ? -9 : 0);
            const float yy = 214 + (i == 1 ? -9 : i == 3 ? 9 : 0);
            Dot(Left, colors[i], x, yy + d, i == pressed ? 6 : 4);
        }
        Paw(72, 228 + tilt + d - 3 * std::max(0.0f, std::sin(tap)), kLoose);
        Paw(208, 228 - tilt + d - 3 * std::max(0.0f, std::cos(tap)), kLoose);
        const float coin = Cycle(t_, 3.4f);
        if (t_ > 2 && coin < 0.3f && in_.caption < 0.1f) {
            const float w = 8 * std::abs(std::cos(t_ * 7)) + 1;
            Box(Top, kGold, 140 - w, 180 - 40 * coin - 8, 2 * w, 16, w, 1.2f - coin * 3);
        }
    }

    const CostumeInput& in_;
    OpList& out_;
    float t_ = 0, clock_ = 0, cx_ = 140, oy_ = 0, hat_ = 0, desk_ = 0;
};

}  // namespace pocket::face
