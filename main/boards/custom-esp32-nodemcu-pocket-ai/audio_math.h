#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>

namespace pocket {
struct BiquadCoeffs {
    float b0, b1, b2, a1, a2;
};

struct BiquadState {
    float z1 = 0.0f;
    float z2 = 0.0f;
    void Reset() {
        z1 = 0.0f;
        z2 = 0.0f;
    }
};

// 2nd-order Butterworth HPF at 160 Hz (fs = 16 kHz, Q = 1/sqrt(2)).
// Removes DC offset, plosives, and sub-bass that overdrive a 0.5 W / 8 ohm
// unenclosed speaker and cause cone bottoming and supply-rail sag crackle.
inline constexpr BiquadCoeffs kVoiceHpf160 = {
    0.95654323f, -1.91308645f, 0.95654323f, -1.91119707f, 0.91497583f,
};

// 2nd-order Butterworth LPF at 6000 Hz (fs = 16 kHz, Q = 1/sqrt(2)).
// Tames harsh upper-sibilance and Nyquist fizz on a small bare speaker while
// keeping the speech band flat (-0.03 dB at 3 kHz, -0.27 dB at 4.5 kHz).
inline constexpr BiquadCoeffs kVoiceLpf6000 = {
    0.56903559f, 1.13807119f, 0.56903559f, 0.94280904f, 0.33333333f,
};

inline float ProcessBiquad(float input, const BiquadCoeffs& c, BiquadState& s) {
    if (!std::isfinite(input))
        input = 0.0f;
    if (!std::isfinite(s.z1) || !std::isfinite(s.z2))
        s.Reset();
    const float out = c.b0 * input + s.z1;
    s.z1 = c.b1 * input - c.a1 * out + s.z2;
    s.z2 = c.b2 * input - c.a2 * out;
    if (!std::isfinite(out) || !std::isfinite(s.z1) || !std::isfinite(s.z2)) {
        s.Reset();
        return 0.0f;
    }
    // Flush subnormals to zero to avoid slow soft-float handling on ESP32.
    if (std::abs(s.z1) < 1e-18f)
        s.z1 = 0.0f;
    if (std::abs(s.z2) < 1e-18f)
        s.z2 = 0.0f;
    return out;
}

inline float SoftLimit(float value, float ceiling) {
    if (!std::isfinite(value) || !std::isfinite(ceiling) || ceiling <= 0.0f)
        return 0.0f;
    const float knee = ceiling * 0.80f;
    const float abs_val = std::abs(value);
    if (abs_val <= knee)
        return value;
    const float headroom = ceiling - knee;
    const float excess = (abs_val - knee) / headroom;
    // C1-continuous rational soft-knee: linear below 80% of ceiling, strictly
    // asymptotic below ceiling with zero flat-top clipping or corner kink.
    const float limited = knee + headroom * (excess / (1.0f + excess));
    return value < 0.0f ? -limited : limited;
}

inline float RaisedCosineFadeIn(int index, int fade_samples) {
    if (fade_samples <= 0 || index >= fade_samples)
        return 1.0f;
    if (index <= 0)
        return 0.0f;
    const float phase = static_cast<float>(index) / static_cast<float>(fade_samples);
    return 0.5f * (1.0f - std::cos(3.14159265f * phase));
}

inline float FilterSpeaker(int16_t sample, float& previous, float& filtered) {
    if (!std::isfinite(previous) || !std::isfinite(filtered)) {
        previous = 0.0f;
        filtered = 0.0f;
    }
    const float value = static_cast<float>(sample) / 32768.0f;
    filtered = value - previous + 0.995f * filtered;
    previous = value;
    return filtered;
}

inline float VoiceTargetGain(float peak, int volume, float output_gain, float voice_boost) {
    const float fraction = std::clamp(volume, 0, 100) / 100.0f;
    const float safe_output_gain = std::isfinite(output_gain) ? output_gain : 0.0f;
    const float safe_boost = std::isfinite(voice_boost) ? voice_boost : 1.0f;
    const float safe_peak = std::isfinite(peak) && peak > 0.0f ? peak : 0.0f;
    const float cap = std::clamp(safe_output_gain, 0.0f, 0.80f);
    const float requested = fraction * fraction * cap * std::clamp(safe_boost, 1.0f, 2.0f);
    const float ceiling = std::min(cap, 0.65f);
    return safe_peak > 1e-6f ? std::min(requested, ceiling / safe_peak) : requested;
}

inline float StepVoiceGain(float current_gain, float target_gain, int frames) {
    if (!std::isfinite(current_gain) || current_gain < 0.0f)
        current_gain = 0.0f;
    if (!std::isfinite(target_gain) || target_gain < 0.0f)
        target_gain = 0.0f;
    // Attack ramps cleanly across the upcoming block prefix (handled per-sample
    // in WriteVoice) so peaks are attenuated without a step click or zipper buzz.
    if (target_gain <= current_gain)
        return target_gain;
    // Slow release (~200 ms time constant) avoids audible gain pumping.
    const float release = std::clamp(frames / 3200.0f, 0.0f, 1.0f);
    return current_gain + (target_gain - current_gain) * release;
}

inline float VoiceBlockGain(float peak, float& gain, int volume, int frames, float output_gain,
                            float voice_boost) {
    const float safe_gain = std::isfinite(gain) && gain >= 0.0f ? gain : 0.0f;
    const float target = VoiceTargetGain(peak, volume, output_gain, voice_boost);
    gain = StepVoiceGain(safe_gain, target, frames);
    return gain;
}

inline int32_t PackSpeaker(float value, float ceiling) {
    if (!std::isfinite(value) || !std::isfinite(ceiling) || ceiling <= 0.0f)
        return 0;
    const float safe_ceiling = std::min(ceiling, 1.0f);
    const float output = std::clamp(value, -safe_ceiling, safe_ceiling);
    return static_cast<int32_t>(std::lround(output * 32767.0f)) * 65536;
}

inline int32_t PackVoiceSpeaker(float value, float ceiling) {
    return PackSpeaker(SoftLimit(value, ceiling), ceiling);
}

inline int16_t ConvertMic(int32_t word, float& dc, float gain) {
    if (!std::isfinite(dc))
        dc = 0.0f;
    const float safe_gain = std::isfinite(gain) ? gain : 0.0f;
    // INMP441 signed 24-bit PCM is MSB aligned in a 32-bit Philips I2S slot.
    const float sample = static_cast<float>(word >> 16);
    dc += 0.002f * (sample - dc);
    return static_cast<int16_t>(std::clamp((sample - dc) * safe_gain, -32768.0f, 32767.0f));
}
inline int32_t ConvertSpeaker(int16_t sample, float& previous, float& filtered, int volume,
                              float output_gain = 0.80f) {
    FilterSpeaker(sample, previous, filtered);
    const float fraction = std::clamp(volume, 0, 100) / 100.0f;
    // Owner-selected 80% ceiling; quiet diagnostics explicitly supply 0.08.
    const float safe_output_gain = std::isfinite(output_gain) ? output_gain : 0.0f;
    const float cap = std::clamp(safe_output_gain, 0.0f, 0.80f);
    return PackSpeaker(filtered * fraction * fraction * cap, cap);
}
}  // namespace pocket
