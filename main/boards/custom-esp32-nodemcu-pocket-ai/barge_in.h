#pragma once
#include <algorithm>
#include <cstdint>

namespace pocket {
// Voice interruption without echo cancellation. Learns how loud the speaker is
// at the microphone, then reports speech that stands clearly above that echo.
// Feed one call per 8 ms microphone block while a reply is playing.
class BargeInDetector {
public:
    static constexpr uint32_t kMicFloor = 900;  // PCM16 RMS; ignore anything quieter.
    // Below this the speaker is nearly silent and mic/speaker says nothing.
    static constexpr uint32_t kMinReference = 300;
    static constexpr int kLearnBlocks = 60;    // ~0.5 s of playback before it can fire.
    static constexpr int kWindowBlocks = 24;   // ~190 ms
    static constexpr int kTriggerBlocks = 10;  // Loud blocks needed inside the window.
    static constexpr float kMargin = 1.8f;     // Required level above predicted echo.

    void Reset() {
        coupling_ = 0;
        learned_ = 0;
        window_ = 0;
    }

    // reference_rms is the recent peak speaker level; 0 means nothing is playing.
    bool Feed(uint32_t mic_rms, uint32_t reference_rms) {
        if (reference_rms == 0) {
            window_ = 0;
            return false;
        }
        const float ratio = static_cast<float>(mic_rms) / static_cast<float>(reference_rms);
        const bool audible = reference_rms >= kMinReference;
        if (learned_ < kLearnBlocks) {
            if (audible) {
                ++learned_;
                coupling_ = std::max(coupling_, ratio);
            }
            return false;
        }
        const bool loud =
            mic_rms > kMicFloor && static_cast<float>(mic_rms) > Threshold(reference_rms);
        window_ = ((window_ << 1) | (loud ? 1u : 0u)) & ((1u << kWindowBlocks) - 1u);
        if (!loud && audible)
            coupling_ = std::max(ratio, coupling_ * 0.998f);
        int hits = 0;
        for (uint32_t bits = window_; bits; bits &= bits - 1)
            ++hits;
        if (hits < kTriggerBlocks)
            return false;
        window_ = 0;
        return true;
    }

    float Threshold(uint32_t reference_rms) const {
        return coupling_ * static_cast<float>(std::max(reference_rms, kMinReference)) * kMargin;
    }
    float Coupling() const { return coupling_; }

private:
    float coupling_ = 0;
    int learned_ = 0;
    uint32_t window_ = 0;
};
}  // namespace pocket
