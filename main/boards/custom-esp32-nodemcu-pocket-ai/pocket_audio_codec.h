#pragma once
#include <array>
#include <atomic>
#include <mutex>
#include "audio_codec.h"
#include "audio_math.h"

class Application;

class PocketAudioCodec : public AudioCodec {
public:
    PocketAudioCodec();
    void Start() override;
    void EnableInput(bool enable) override;
    void EnableOutput(bool enable) override;
    void SetOutputVolume(int volume) override;
    void SetInputGain(float gain) override;
    bool Ready() const { return ready_; }
    uint32_t Rms() const { return rms_.load(); }
    uint32_t Peak() const { return peak_.load(); }
    uint32_t RxErrors() const { return rx_errors_.load(); }
    uint32_t TxErrors() const { return tx_errors_.load(); }
    uint32_t Overruns() const { return overruns_.load(); }
    uint32_t InputFrames() const { return input_frames_.load(); }
    uint32_t OutputFrames() const { return output_frames_.load(); }
    uint32_t MicClipped() const { return mic_clipped_.load(); }
    uint32_t TxRms() const { return tx_rms_.load(); }
    uint32_t TxPeak() const { return tx_peak_.load(); }
    // PCM accepted by I2S, before safety gain. Not an acoustic measurement.
    uint32_t PlaybackRms() const;
    // Loudest speaker block of the last ~100 ms, after gain; 0 when silent.
    uint32_t EchoReferenceRms() const;
    // Non-blocking read of one microphone block while capture is paused.
    bool MonitorMic(uint32_t& rms);
    // Called by the board control task only while upstream playback is idle.
    bool DiagnosticTone(bool extended = false, bool loud = false);
    // Idle service only; bounded PCM stream with temporary high-speed UART and host ACK.
    bool DiagnosticRecord();
    void PrintSignalExpectations() const;

protected:
    int Read(int16_t* dest, int samples) override;
    int Write(const int16_t* data, int samples) override;

private:
    Application* application_;
    static constexpr int kChunk = 128;
    static constexpr int kDmaDescriptors = 8;
    static constexpr int kVoiceFadeInSamples = 80;   // 5 ms raised-cosine de-click fade-in.
    static constexpr uint32_t kVoiceIdleGapMs = 72;  // Exceeds 64 ms max TX DMA ring drain.
    bool ready_ = false;
    bool started_ = false;
    std::atomic<int> safe_volume_{80};
    std::atomic<float> mic_gain_{4.0f};
    std::atomic<bool> capture_{false}, playback_{false};
    std::atomic<uint32_t> rms_{0}, peak_{0}, rx_errors_{0}, tx_errors_{0}, overruns_{0};
    std::atomic<uint32_t> input_frames_{0}, output_frames_{0};
    std::atomic<uint32_t> mic_clipped_{0}, tx_rms_{0}, tx_peak_{0};
    std::atomic<bool> diagnostic_capture_{false};
    std::atomic<bool> diagnostic_playback_{false};
    std::atomic<bool> fresh_capture_{false};
    std::atomic<uint32_t> playback_rms_{0}, playback_at_ms_{0};
    std::array<int32_t, kChunk * 2> rx_words_{}, tx_words_{};
    std::array<float, kChunk> voice_samples_{};
    static constexpr int kEchoBlocks = 12;
    std::array<std::atomic<uint32_t>, kEchoBlocks> echo_history_{};
    uint32_t echo_index_ = 0;  // Guarded by output_mutex_.
    float monitor_dc_ = 0;     // Guarded by input_mutex_.
    float mic_dc_ = 0, speaker_previous_ = 0, speaker_filtered_ = 0;
    float speaker_gain_ = 2.0f;
    pocket::BiquadState voice_hpf_{};
    pocket::BiquadState voice_lpf_{};
    float voice_applied_gain_ = -1.0f;
    uint32_t last_voice_write_ms_ = 0;
    int voice_fade_pos_ = 0;
    uint32_t last_read_ms_ = 0;
    std::mutex output_mutex_;
    std::mutex input_mutex_;
    int WriteVoice(const int16_t* data, int samples, float output_gain, float voice_boost);
    int WriteSamples(const int16_t* data, int samples, float output_gain, float voice_boost = 1.0f);
    int ReadCaptured(int16_t* dest, int samples);
};
