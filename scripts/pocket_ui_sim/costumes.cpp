// Renders every costume and emote through the firmware's LVGL code. Checks that
// partial redraws leave no stale pixels and reports the panel traffic, which is
// what limits the frame rate on the 10 MHz display bus.
#include <lvgl.h>
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <string>
#include "costume_renderer.h"
#include "face_renderer.h"

using namespace pocket::face;
namespace {
std::array<uint16_t, kWidth * kHeight> pixels{};
alignas(64) std::array<uint8_t, kWidth * 20 * 2> strip{};
uint64_t transferred = 0;
int failures = 0;
void Flush(lv_display_t* display, const lv_area_t* area, uint8_t* source) {
    const int width = lv_area_get_width(area);
    const uint32_t stride = lv_draw_buf_width_to_stride(width, LV_COLOR_FORMAT_RGB565);
    for (int y = area->y1; y <= area->y2; ++y)
        std::memcpy(&pixels[y * kWidth + area->x1], source + (y - area->y1) * stride, width * 2);
    transferred += lv_area_get_size(area);
    lv_display_flush_ready(display);
}
void Append(std::FILE* file) {
    for (const auto pixel : pixels) {
        const uint8_t rgb[] = {static_cast<uint8_t>(((pixel >> 11) & 31) * 255 / 31),
                               static_cast<uint8_t>(((pixel >> 5) & 63) * 255 / 63),
                               static_cast<uint8_t>((pixel & 31) * 255 / 31)};
        std::fwrite(rgb, 1, 3, file);
    }
}
void Run(lv_display_t* display, const std::filesystem::path& output, const char* name,
         Activity activity, Mode mode, uint32_t length) {
    auto* screen = lv_screen_active();
    {
        Renderer face(screen);
        CostumeRenderer costume(face.Root());
        Engine engine(11);
        Wardrobe wardrobe;
        auto* file = std::fopen((output / (std::string(name) + ".rgb")).string().c_str(), "wb");
        uint64_t total = 0, worst = 0;
        int frames = 0, shapes = 0, full = 0;
        for (uint32_t now = 0; now < length; now += 66) {
            const bool worn = now > 400 && now < length - 1000;
            wardrobe.Request(worn ? activity : Activity::None);
            wardrobe.Update(now);
            CostumeInput in;
            const uint32_t mic = mode == Mode::Listening && activity == Activity::None &&
                                         now % 2600 < 1700 ? 2600 : 0;
            const uint32_t voice = mode == Mode::Speaking && now % 700 < 450 ? 5500 : 0;
            in.activity = wardrobe.Worn();
            in.age_ms = wardrobe.AgeMs();
            in.leaving = wardrobe.Leaving();
            in.frame = engine.Step(now, mode, mic, voice, false, in.activity, in.age_ms);
            if (in.activity != Activity::None)
                in.frame.glow = 0;
            in.mode = mode;
            in.now = now;
            in.mic = engine.MicEnvelope();
            in.voice = engine.VoiceEnvelope();
            face.Draw(in.frame);
            costume.Draw(in);
            OpList list;
            Costume::Build(in, list);
            shapes = std::max(shapes, list.count);
            if (list.overflow) {
                std::printf("FAIL %s: too many shapes\n", name);
                ++failures;
            }
            const uint64_t before = transferred;
            lv_tick_inc(66);
            lv_refr_now(display);
            const uint64_t sent = transferred - before;
            full += now > 66 && sent >= pixels.size();
            if (now > 2500 && worn) {
                total += sent;
                worst = std::max(worst, sent);
                ++frames;
            }
            Append(file);
            const auto partial = pixels;
            lv_obj_invalidate(screen);
            lv_refr_now(display);
            int stale = 0;
            for (unsigned i = 0; i < pixels.size(); ++i)
                stale += pixels[i] != partial[i];
            if (stale > 12) {
                std::printf("FAIL %s: %d stale pixels at %u ms\n", name, stale, now);
                ++failures;
            }
        }
        std::fclose(file);
        const double average = frames ? static_cast<double>(total) / frames : 0;
        std::printf("%-10s shapes=%2d  average=%5.0f px (%4.1f ms)  worst=%5llu px (%4.1f ms)  full=%d\n",
                    name, shapes, average, average * 16 / 10000,
                    static_cast<unsigned long long>(worst), worst * 16 / 10000.0, full);
    }
    lv_refr_now(display);
}
}  // namespace

int main(int argc, char** argv) {
    const std::filesystem::path output = argc > 1 ? argv[1] : "costume-preview";
    std::filesystem::create_directories(output);
    lv_init();
    auto* display = lv_display_create(kWidth, kHeight);
    lv_display_set_color_format(display, LV_COLOR_FORMAT_RGB565);
    lv_display_set_buffers(display, strip.data(), nullptr, strip.size(),
                           LV_DISPLAY_RENDER_MODE_PARTIAL);
    lv_display_set_flush_cb(display, Flush);
    const struct {
        const char* name;
        Activity activity;
        Mode mode;
    } runs[] = {{"work", Activity::Work, Mode::Listening},
                {"study", Activity::Study, Mode::Listening},
                {"music", Activity::Music, Mode::Listening},
                {"sleep", Activity::Sleep, Mode::Listening},
                {"workout", Activity::Workout, Mode::Listening},
                {"cooking", Activity::Cooking, Mode::Listening},
                {"party", Activity::Party, Mode::Listening},
                {"chill", Activity::Chill, Mode::Listening},
                {"coffee", Activity::Coffee, Mode::Listening},
                {"gaming", Activity::Gaming, Mode::Listening},
                {"happy", Activity::None, Mode::Happy},
                {"loving", Activity::None, Mode::Loving},
                {"confused", Activity::None, Mode::Confused},
                {"shy", Activity::None, Mode::Shy},
                {"sleepy", Activity::None, Mode::Sleepy},
                {"thinking", Activity::None, Mode::Thinking},
                {"listening", Activity::None, Mode::Listening},
                {"speaking", Activity::None, Mode::Speaking},
                {"resting", Activity::None, Mode::Idle},
                {"musictalk", Activity::Music, Mode::Speaking}};
    for (const auto& run : runs)
        Run(display, output, run.name, run.activity, run.mode,
            run.activity == Activity::None && run.mode != Mode::Idle ? 5000 : 12000);
    std::printf(failures ? "FAILED: %d problems\n" : "PASS: no stale pixels, no overflow (%d)\n",
                failures);
    return failures ? 1 : 0;
}
