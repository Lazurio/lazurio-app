package io.lazurio.app.shell

import android.app.Activity
import android.app.Service
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Binder
import android.os.IBinder
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.browser.customtabs.CustomTabsServiceConnection
import androidx.browser.customtabs.CustomTabsSession

/**
 * The person's sign-in in a window of their own browser over the app (RFC 8252), a Custom Tab. The app
 * sees neither its pages nor what the person writes there, and Google, Apple and passkeys work there.
 *
 * Android takes the network from an app five seconds after another one covered it, and freezes it after
 * a minute, but the sign-in returns to this very app. So the browser is told of [KeptAwake]: while its
 * window is open, it holds on to that, and the system lets the app run.
 */
class SignInWindow(private val activity: Activity) {
    private val browser: String? = CustomTabsClient.getPackageName(activity, null)
    private var session: CustomTabsSession? = null
    private var waiting: String? = null
    private var covers = false

    private val connection =
        object : CustomTabsServiceConnection() {
            override fun onCustomTabsServiceConnected(name: ComponentName, client: CustomTabsClient) {
                session = client.newSession(null)
                waiting?.let(::show)
            }

            override fun onServiceDisconnected(name: ComponentName) {
                session = null
            }
        }

    /** Makes the browser ready. */
    fun prepare() {
        if (browser != null) CustomTabsClient.bindCustomTabsService(activity, browser, connection)
    }

    /** A browser without such windows opens the address as any other. */
    @Throws(ActivityNotFoundException::class)
    fun open(address: String) {
        if (browser == null || session != null) return show(address)
        // A browser holds on to the app only after it answered: one that just starts needs a moment, and
        // one that was updated meanwhile has to be asked anew.
        waiting = address
        activity.unbindService(connection)
        prepare()
        activity.window.decorView.postDelayed({ waiting?.let(::show) }, PATIENCE_MILLIS)
    }

    private fun show(address: String) {
        waiting = null
        val window = CustomTabsIntent.Builder(session).build()
        window.intent.setPackage(browser)
        window.intent.putExtra(KEEP_ALIVE, Intent(activity, KeptAwake::class.java))
        window.launchUrl(activity, Uri.parse(address))
        covers = browser != null
    }

    /**
     * The app's window is in front again, so the browser's window that covered it is closed. A browser
     * without such windows is an app of its own, which says nothing of that kind.
     */
    fun cameBack(): Boolean = covers.also { covers = false }

    fun close() {
        waiting = null
        if (browser != null) activity.unbindService(connection)
    }

    private companion object {
        const val PATIENCE_MILLIS = 5000L

        /** Chromium's CustomTabsConnection, which binds to the service for as long as the window is open. */
        const val KEEP_ALIVE = "android.support.customtabs.extra.KEEP_ALIVE"
    }
}

/** Does nothing. Whoever is bound to it lends this app its own importance. */
class KeptAwake : Service() {
    override fun onBind(intent: Intent?): IBinder = Binder()
}
