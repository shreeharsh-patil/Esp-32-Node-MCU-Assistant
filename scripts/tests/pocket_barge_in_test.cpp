#include <cassert>
#include "barge_in.h"

int main() {
    pocket::BargeInDetector detector;
    // Echo alone, including level changes, never interrupts.
    for (int i = 0; i < 2000; ++i) {
        const uint32_t reference = 2000 + (i % 7) * 900;
        assert(!detector.Feed(reference / 2, reference));
    }
    // A short click is ignored.
    for (int i = 0; i < 5; ++i)
        assert(!detector.Feed(20000, 4000));
    for (int i = 0; i < 100; ++i)
        assert(!detector.Feed(2000, 4000));
    // Sustained speech well above the echo interrupts within the window.
    int fired_after = 0;
    for (int i = 1; i <= pocket::BargeInDetector::kWindowBlocks && !fired_after; ++i)
        if (detector.Feed(8000, 4000))
            fired_after = i;
    assert(fired_after == pocket::BargeInDetector::kTriggerBlocks);
    // Nothing playing, or still learning the echo: never fires.
    detector.Reset();
    for (int i = 0; i < 100; ++i)
        assert(!detector.Feed(20000, 0));
    for (int i = 0; i < pocket::BargeInDetector::kLearnBlocks; ++i)
        assert(!detector.Feed(20000, 4000));
    // Room noise during a nearly silent start must not disable interruption.
    detector.Reset();
    for (int i = 0; i < 200; ++i)
        assert(!detector.Feed(313, 1));
    for (int i = 0; i < 200; ++i)
        assert(!detector.Feed(2000, 4000));
    assert(detector.Coupling() < 1);
    fired_after = 0;
    for (int i = 1; i <= pocket::BargeInDetector::kWindowBlocks && !fired_after; ++i)
        if (detector.Feed(8000, 4000))
            fired_after = i;
    assert(fired_after);
    // Quiet room noise stays under the floor even with a very weak echo.
    detector.Reset();
    for (int i = 0; i < 500; ++i)
        assert(!detector.Feed(800, 20000));
}
