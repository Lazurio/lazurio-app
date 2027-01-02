package io.lazurio.app.trial

/** The trial's two calls into the tailnet library (helpers/tailnet/mobile_trial_android.go). */
object TrialLibrary {
    init {
        // The same file as TailnetLibrary's; the system loads it once.
        System.loadLibrary("lazurio_tailnet")
    }

    /** Gives the descriptor that gets the measurement's lines. */
    @JvmStatic external fun observe(output: Int)

    /** Notes this moment under the number; later lines say how long after it they came. */
    @JvmStatic external fun mark(id: Long)
}
