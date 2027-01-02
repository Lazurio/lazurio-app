// The tailnet helper as a library (helpers/tailnet/mobile_ios.go and mobile_trial_ios.go), built by
// library/build-library.sh.
#include <stdint.h>

// Has one whole conversation over three pipes and returns when it ends, 0 after an orderly end. The
// library takes the descriptors over and closes them. The first two carry the messages of
// proto/lazurio/app that the desktop app has with the helper's process; the third carries the
// phone's own events, a JSON object each: its networks first, then every change and every return.
int LazurioTailnetServe(int input, int output, int phone);

// How many packets the library may hold at once (library/mem_ios.go).
int LazurioTailnetPacketBuffers(void);

// The trial's measurement: where its lines go, and a moment to measure from.
void LazurioTrialObserve(int output);
void LazurioTrialMark(int64_t moment);
