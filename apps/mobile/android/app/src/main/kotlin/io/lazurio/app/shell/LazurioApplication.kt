package io.lazurio.app.shell

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.system.Os
import io.lazurio.app.BuildConfig
import io.lazurio.app.tailnet.HandOver
import io.lazurio.app.tailnet.IntegrationSaid
import io.lazurio.app.tailnet.NodeFailure
import io.lazurio.app.tailnet.NodeStatus
import io.lazurio.app.tailnet.PhoneNetwork
import io.lazurio.app.tailnet.PhoneNetworks
import io.lazurio.app.tailnet.ProxyAccess
import io.lazurio.app.tailnet.Tailnet
import io.lazurio.app.tailnet.TailnetSession
import io.lazurio.app.tailnet.Tailnets
import java.io.File
import java.io.FileOutputStream

/** What lives as long as the process: the node in the network, and whether the app is in front. */
open class LazurioApplication : Application(), TailnetSession.Listener {
    open val events: AppEvents
        get() = AppEvents.None

    /** The window, when there is one; it hears of every change. */
    interface Window {
        fun changed()

        /** [sameProxy] when only the domains are others. */
        fun wayChanged(proxy: ProxyAccess, domains: List<String>, sameProxy: Boolean)

        fun returned()

        /** A network carries connections, also again after each return. */
        fun wayOpen(tailnet: String)

        /** A network that is not the same any more: what its page waited for may be here now. */
        fun tailnetRuns(tailnet: Tailnet)

        /** This device joined a network that the account got later. */
        fun joined(tailnet: String)

        /** The person is done in the system's window: the node waits no more, or the app goes on. */
        fun windowDone()

        /** The person's sign-in is to open in the system's window. */
        fun signInOpens(address: String)

        /** Lazurio Auth signed the person in. */
        fun signedIn()

        fun handedOver(answer: HandOver)

        fun integration(said: IntegrationSaid)

        /** The Environment the person is in, if any, whose way back the library looks after. */
        val host: String?
    }

    var window: Window? = null

    lateinit var session: TailnetSession
        private set

    lateinit var lastPlace: LastPlace
        private set

    private lateinit var networks: PhoneNetworks
    private val front = Front()

    val network: PhoneNetwork
        get() = networks.current

    override fun onCreate() {
        super.onCreate()
        // The library's log, which holds no addresses, is only for the emulator's tests. A released
        // app has no use for it, and the system throws standard error away.
        if (BuildConfig.DEBUG) {
            FileOutputStream(File(cacheDir, "tailnet.log"), true).use { Os.dup2(it.fd, 2) }
        }
        lastPlace = LastPlace(File(noBackupFilesDir, "last-place"))
        session =
            TailnetSession(File(noBackupFilesDir, "tailnet"), nodeName(Build.MODEL), this)
        networks =
            PhoneNetworks(this) {
                events.networkChanged(it.kind, front.isFront)
                session.networkChanged(it)
                window?.changed()
            }
        registerActivityLifecycleCallbacks(front)
    }

    private var joined = false

    /** Joins the network once the person opens the app, not when the system starts the process. */
    open fun join() {
        if (joined) return
        joined = true
        networks.follow()
        session.start(networks.current)
    }

    override fun tailnetsChanged(before: Tailnets?) {
        val now = session.tailnets ?: return
        for (tailnet in now.all) {
            val earlier = before?.all?.find { it.name == tailnet.name }?.node
            if (tailnet.node == earlier) continue
            events.nodeChanged(tailnet.node)
            if (tailnet.node == NodeStatus.Running) {
                window?.tailnetRuns(tailnet)
                window?.wayOpen(tailnet.name)
            }
        }
        window?.changed()
    }

    override fun libraryChanged(failure: NodeFailure?) {
        events.nodeChanged(failure?.let(NodeStatus::Failed) ?: NodeStatus.Starting)
        window?.changed()
    }

    override fun windowDone() {
        window?.windowDone()
    }

    private var proxy: ProxyAccess? = null

    override fun wayChanged(proxy: ProxyAccess, domains: List<String>) {
        val same = proxy === this.proxy
        this.proxy = proxy
        window?.wayChanged(proxy, domains, same)
    }

    override fun wayOpen(tailnet: String) {
        window?.wayOpen(tailnet)
    }

    override fun joined(tailnet: String) {
        window?.joined(tailnet)
    }

    override fun signInOpens(address: String) {
        window?.signInOpens(address)
    }

    override fun signedIn() {
        window?.signedIn()
    }

    override fun handedOver(answer: HandOver) {
        window?.handedOver(answer)
    }

    /** A sign-in that was interrupted while there was no window to say so; the next one does. */
    private var unheard: IntegrationSaid? = null

    override fun integration(said: IntegrationSaid) {
        val window = window
        if (window != null) return window.integration(said)
        // The system ended the window below the browser's and kept the process.
        if (said.interrupted) unheard = said
        if (said.close || said.interrupted) {
            startActivity(
                Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
    }

    fun takeUnheard(): IntegrationSaid? = unheard.also { unheard = null }

    /** Counts the app's windows in front, so one of its windows over another is no departure. */
    private inner class Front : ActivityLifecycleCallbacks {
        private var started = 0
        private var leftAt = 0L
        private var leftAwake = 0L

        val isFront: Boolean
            get() = started > 0

        override fun onActivityPreStarted(activity: Activity) {
            started += 1
            if (started > 1 || leftAt == 0L) return
            val away = SystemClock.elapsedRealtime() - leftAt
            val awake = SystemClock.uptimeMillis() - leftAwake
            leftAt = 0
            events.returnedToFront(Away(away, (away - awake).coerceAtLeast(0)))
            session.returned(away, window?.host)
            window?.returned()
        }

        override fun onActivityStopped(activity: Activity) {
            started -= 1
            if (started > 0) return
            leftAt = SystemClock.elapsedRealtime()
            leftAwake = SystemClock.uptimeMillis()
            events.leftFront()
            session.left()
        }

        override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit

        override fun onActivityStarted(activity: Activity) = Unit

        override fun onActivityResumed(activity: Activity) = Unit

        override fun onActivityPaused(activity: Activity) = Unit

        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit

        override fun onActivityDestroyed(activity: Activity) = Unit
    }
}

/** The name the Organization's Admin sees among the devices: the app and the phone's model. */
internal fun nodeName(model: String): String {
    val plain = model.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-').take(40).trim('-')
    return if (plain.isEmpty()) "lazurio-app-android" else "lazurio-app-$plain"
}
