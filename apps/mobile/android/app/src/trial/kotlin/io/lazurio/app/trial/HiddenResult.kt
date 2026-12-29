package io.lazurio.app.trial

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.Window
import android.view.WindowInsets
import io.lazurio.app.shell.MainActivity
import kotlin.math.abs

/**
 * Opens „Výsledek zkoušky“ when a finger rests at the top edge of the app for three seconds. Nothing
 * on the screen tells of it: most people who get the trial should see the app as it will be. Until then
 * the page below gets the touch as well.
 */
class HiddenResult : Application.ActivityLifecycleCallbacks {
    override fun onActivityCreated(activity: Activity, state: Bundle?) {
        if (activity is MainActivity) activity.window.callback = Hold(activity, activity.window.callback)
    }

    override fun onActivityStarted(activity: Activity) = Unit

    override fun onActivityResumed(activity: Activity) = Unit

    override fun onActivityPaused(activity: Activity) = Unit

    override fun onActivityStopped(activity: Activity) = Unit

    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit

    override fun onActivityDestroyed(activity: Activity) = Unit

    private class Hold(private val activity: Activity, private val before: Window.Callback) :
        Window.Callback by before {
        private val timer = Handler(Looper.getMainLooper())
        private val slop = 2 * ViewConfiguration.get(activity).scaledTouchSlop
        private var opened = false
        private var x = 0f
        private var y = 0f

        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    opened = false
                    x = event.x
                    y = event.y
                    if (y < edge()) timer.postDelayed(::open, HOLD_MILLIS)
                }
                MotionEvent.ACTION_MOVE ->
                    if (abs(event.x - x) > slop || abs(event.y - y) > slop) stop()
                else -> stop()
            }
            // The page has heard that the touch is over.
            return opened || before.dispatchTouchEvent(event)
        }

        override fun onWindowFocusChanged(hasFocus: Boolean) {
            if (!hasFocus) stop()
            before.onWindowFocusChanged(hasFocus)
        }

        private fun stop() = timer.removeCallbacksAndMessages(null)

        private fun open() {
            val now = SystemClock.uptimeMillis()
            val cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, x, y, 0)
            before.dispatchTouchEvent(cancel)
            cancel.recycle()
            opened = true
            activity.startActivity(Intent(activity, TrialActivity::class.java))
        }

        private fun edge(): Float {
            val insets = activity.window.decorView.rootWindowInsets
            val bars = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
            return (insets?.getInsets(bars)?.top ?: 0) + EDGE_DP * activity.resources.displayMetrics.density
        }
    }

    private companion object {
        const val HOLD_MILLIS = 3_000L
        const val EDGE_DP = 48
    }
}
