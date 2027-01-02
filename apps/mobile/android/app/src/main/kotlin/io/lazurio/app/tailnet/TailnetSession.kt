package io.lazurio.app.tailnet

import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.util.Base64
import com.google.protobuf.InvalidProtocolBufferException
import io.lazurio.app.pages.IntegrationSignIn
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import lazurio.app.helper.v1.Helper.HelperMessage
import org.json.JSONObject

/** What the app knows of its node in one network. */
sealed interface NodeStatus {
    data object Starting : NodeStatus

    /** The network waits for this device. What the person can do about it is in [Device]. */
    data object NeedsSignIn : NodeStatus

    data object Running : NodeStatus

    data class Failed(val reason: NodeFailure) : NodeStatus
}

/**
 * What the library says of this device in the network (helpers/tailnet/mobile_registration.go,
 * deviceEvent).
 */
data class Device(
    val step: Step? = null,
    val problem: Problem? = null,
    /** How whoever approves the device knows it. */
    val name: String? = null,
    val code: String? = null,
    val address: String? = null,
    /** Lazurio's operator approves the devices of this network, not an Organization's Admin. */
    val personal: Boolean = false,
    /** The device was confirmed, but not by this app as far as it knows. */
    val accountUnknown: Boolean = false,
) {
    /** How far the registration is while the network waits for the device. */
    enum class Step(val word: String) {
        Connecting("connecting"),
        SignIn("signIn"),
        /** The person's tap connects it. */
        Tap("tap"),
        Failed("failed"),
        /** Only the control server's page can finish it. */
        Browser("browser"),
    }

    enum class Problem(val word: String) {
        Unreachable("unreachable"),
        Refused("refused"),
        NotFinished("notFinished"),
        SwitchedOff("switchedOff"),
    }

    companion object {
        fun parse(event: JSONObject): Device {
            fun text(name: String) = event.optString(name).ifEmpty { null }
            return Device(
                step = Step.entries.find { it.word == text("step") },
                problem = Problem.entries.find { it.word == text("problem") },
                name = text("name"),
                code = text("code"),
                address = text("address"),
                personal = event.optBoolean("personal"),
                accountUnknown = event.optBoolean("accountUnknown"),
            )
        }
    }
}

/** What a page that needs a sign-in gets from the library. */
sealed interface HandOver {
    /** The Set-Cookie lines of Lazurio Auth, which sign the web view in. */
    class Cookies(val lines: List<String>) : HandOver

    /** The person has to sign in, in the system's window. */
    data object SignIn : HandOver

    /** Lazurio Auth offers no hand-over, so the pages show forms of their own. */
    data object Forms : HandOver
}

/** What the library says of a sign-in to an Integration (helpers/tailnet/mobile_integration.go). */
class IntegrationSaid(
    /** The app does not take it over, so the page goes on by itself. */
    val goesOn: Boolean = false,
    /** The service's address, for the system's window. Never for a log. */
    val open: String? = null,
    /** The window has nothing more to do. */
    val close: Boolean = false,
    /** What the Environment sets in the web view. */
    val cookies: List<String> = emptyList(),
    val environment: String? = null,
    /** It ended and no page tells the person. With [environment] the library waits for its cookies. */
    val interrupted: Boolean = false,
) {
    companion object {
        fun parse(event: JSONObject): IntegrationSaid {
            val cookies = event.optJSONArray("cookies")
            return IntegrationSaid(
                goesOn = event.optBoolean("goesOn"),
                open = event.optString("open").ifEmpty { null },
                close = event.optBoolean("close"),
                cookies = List(cookies?.length() ?: 0) { cookies!!.getString(it) },
                environment = event.optString("environment").ifEmpty { null },
                interrupted = event.optBoolean("interrupted"),
            )
        }
    }
}

enum class NodeFailure {
    /** The phone could not open the node's key or its saved state. */
    Key,
    /** The node or the library stopped. */
    Stopped,
}

/** The way through the node for the web view: a proxy on this phone, with a password. */
class ProxyAccess(val port: Int, val username: String, val password: String)

/**
 * The app's side of the conversation with the tailnet library, for as long as the process lives.
 * Everything here runs on the main thread, except the writes, the reads and the library itself.
 */
class TailnetSession(
    private val directory: File,
    private val hostname: String,
    private val listener: Listener,
) {
    interface Listener {
        /** The networks of the account, or their nodes and devices, are others now. */
        fun tailnetsChanged(before: Tailnets?)

        /** The library itself failed, or starts over when [failure] is null. */
        fun libraryChanged(failure: NodeFailure?)

        /**
         * The way for the web view: a proxy and the domains it is for. A new proxy is on another port and
         * has another password than one before.
         */
        fun wayChanged(proxy: ProxyAccess, domains: List<String>)

        /** The way into the network is open again after a return. */
        fun wayOpen(tailnet: String)

        /** This device joined a network that the account got later. */
        fun joined(tailnet: String)

        /** The person's sign-in is to open in the system's window. */
        fun signInOpens(address: String)

        /** Lazurio Auth signed the person in. */
        fun signedIn()

        /** The system's window has nothing more to do. */
        fun windowDone()

        fun handedOver(answer: HandOver)

        fun integration(said: IntegrationSaid)
    }

    /**
     * There while the pages are to be emptied, because another account signed in
     * (helpers/tailnet/mobile_sign_in.go). Whoever empties them removes it.
     */
    val emptyPages = File(directory, "library/empty-pages")

    private val main = Handler(Looper.getMainLooper())
    private val keys = StateKeys(File(directory, "state-key"))
    private var conversation: Conversation? = null
    private var restartWanted = false
    private var network = PhoneNetwork.None

    /** The networks of the account, or null while the library has not said. */
    var tailnets: Tailnets? = null
        private set

    /** Why the library itself does not run. */
    var failure: NodeFailure? = null
        private set

    var proxy: ProxyAccess? = null
        private set

    fun start(network: PhoneNetwork) {
        check(conversation == null) { "the session runs" }
        this.network = network
        conversation = Conversation().also(Conversation::begin)
    }

    fun networkChanged(network: PhoneNetwork) {
        this.network = network
        conversation?.tell(network.toEvent())
    }

    /** The app is away: the time that passes from now on says nothing about the connection. */
    fun left() {
        conversation?.tell(JSONObject().put("left", true))
    }

    /**
     * The app is in front again: the library checks its proxy, renews its connections and makes sure
     * that the way to the host opens, with a new node behind the same proxy when nothing else helps.
     */
    fun returned(awayMillis: Long, host: String?) {
        conversation?.tell(JSONObject().put("awayMillis", awayMillis).putOpt("host", host))
    }

    /** Asks for the address of the person's sign-in, which comes as [Listener.signInOpens]. */
    fun signIn() {
        conversation?.tell(JSONObject().put("signIn", true))
    }

    /** The person's tap: this device may connect, to every network that waits for it. */
    fun connect() {
        conversation?.tell(JSONObject().put("connect", true))
    }

    /** Asks for the control server's own page of this device, which comes as [Listener.signInOpens]. */
    fun openNode(tailnet: String) {
        conversation?.tell(JSONObject().put("openNode", tailnet))
    }

    /** The device is to connect to the network as a new one. */
    fun startOver(tailnet: String) {
        conversation?.tell(JSONObject().put("startOver", tailnet))
    }

    /** Starts the network's node, which failed, again. */
    fun tryAgain(tailnet: String) {
        conversation?.tell(JSONObject().put("tryAgain", tailnet))
    }

    /** The person came to where the networks of their account may have changed. */
    fun readNetworks() {
        conversation?.tell(JSONObject().put("readNetworks", true))
    }

    /** Asks for the session a page needs. The answer comes in any case. */
    fun handOver() {
        val running = conversation ?: return listener.handedOver(HandOver.SignIn)
        running.tell(JSONObject().put("handOver", true))
    }

    /** A page hands a sign-in to an Integration over. The library takes it or lets it go on. */
    fun signInHandedOver(asked: IntegrationSignIn.Asked, cookies: String) {
        val running =
            conversation ?: return listener.integration(IntegrationSaid(goesOn = true))
        val event =
            JSONObject()
                .put("address", asked.address)
                .put("page", asked.page)
                .put("top", asked.top)
                .putOpt("inputMillis", asked.inputMillis)
                .put("signingIn", asked.signingIn)
                .put("cookies", cookies)
        running.tell(JSONObject().put("integration", event))
    }

    /** The page of that sign-in is gone. */
    fun signInsPageLeft(bySystem: Boolean) = integration(if (bySystem) "lost" else "left", true)

    /** The person closed the system's window, or it did not open. */
    fun windowClosed() = integration("closed", true)

    /** The cookies for a sign-in an earlier run of the app left behind, which the library ends. */
    fun endInterrupted(environment: String, cookies: String) {
        val event = JSONObject().put("interrupted", environment).put("cookies", cookies)
        conversation?.tell(JSONObject().put("integration", event))
    }

    private fun integration(what: String, value: Any) {
        conversation?.tell(JSONObject().put("integration", JSONObject().put(what, value)))
    }

    /** Starts over with a new conversation, once the old one has let go of the node's state. */
    fun restart() {
        report(null)
        val running = conversation
        if (running == null) {
            start(network)
        } else {
            restartWanted = true
            running.end()
        }
    }

    private fun report(failure: NodeFailure?) {
        this.failure = failure
        listener.libraryChanged(failure)
    }

    private inner class Conversation {
        private val toLibrary = ParcelFileDescriptor.createPipe()
        private val fromLibrary = ParcelFileDescriptor.createPipe()
        private val phone = ParcelFileDescriptor.createPipe()
        private val said = ParcelFileDescriptor.createPipe()
        private val requests = ParcelFileDescriptor.AutoCloseOutputStream(toLibrary[1])
        private val events = ParcelFileDescriptor.AutoCloseOutputStream(phone[1])
        private var access: ProxyAccess? = null
        private val writer = Executors.newSingleThreadExecutor { Thread(it, "tailnet-writer") }

        fun begin() {
            tell(network.toEvent().put("directory", File(directory, "library").path))
            val input = toLibrary[0].detachFd()
            val output = fromLibrary[1].detachFd()
            val phoneEvents = phone[0].detachFd()
            val libraryEvents = said[1].detachFd()
            thread(name = "tailnet") {
                TailnetLibrary.serve(input, output, phoneEvents, libraryEvents)
                main.post(::ended)
            }
            thread(name = "tailnet-reader") {
                ParcelFileDescriptor.AutoCloseInputStream(fromLibrary[0]).use { answers ->
                    try {
                        while (true) {
                            val message = HelperMessage.parseDelimitedFrom(answers) ?: break
                            main.post { received(message) }
                        }
                    } catch (_: InvalidProtocolBufferException) {
                        // Cut off in the middle: the library ended, which ended() reports.
                    }
                }
            }
            thread(name = "tailnet-events") {
                ParcelFileDescriptor.AutoCloseInputStream(said[0]).bufferedReader().use { lines ->
                    lines.forEachLine { line ->
                        val event = JSONObject(line)
                        main.post { heard(event) }
                    }
                }
            }
        }

        fun tell(event: JSONObject) =
            write {
                events.write((event.toString() + "\n").toByteArray())
                events.flush()
            }

        /** The end of the requests ends the library's work in order. */
        fun end() {
            write { requests.close() }
        }

        private fun write(work: () -> Unit) =
            writer.execute {
                try {
                    work()
                } catch (_: IOException) {
                    // The library closed its end; ended() reports it.
                }
            }

        /** Gives the library what it needs to open what it keeps. */
        private fun openLibrary() =
            write {
                val key =
                    try {
                        directory.mkdirs()
                        keys.open()
                    } catch (_: GeneralSecurityException) {
                        null
                    } catch (_: IOException) {
                        null
                    }
                if (key == null) {
                    main.post { failed(NodeFailure.Key) }
                    return@write
                }
                val open =
                    JSONObject()
                        .put("key", Base64.encodeToString(key, Base64.NO_WRAP))
                        .put("hostname", hostname)
                        // Where the app before this one kept its only node.
                        .put("earlierNode", File(directory, "node").path)
                events.write((JSONObject().put("open", open).toString() + "\n").toByteArray())
                events.flush()
            }

        private fun tailnetsChanged(next: Tailnets) {
            val before = tailnets
            tailnets = next
            val access = access
            // The web view gets the way before it may open a page that needs it.
            if (access != null && (proxy !== access || before?.domains != next.domains)) {
                proxy = access
                listener.wayChanged(access, next.domains)
            }
            listener.tailnetsChanged(before)
        }

        private fun received(message: HelperMessage) {
            if (conversation !== this || restartWanted) return
            when (message.kindCase) {
                HelperMessage.KindCase.PROXY_ENDPOINT -> {
                    val endpoint = message.proxyEndpoint
                    access = ProxyAccess(endpoint.port, endpoint.username, endpoint.password)
                    openLibrary()
                }
                HelperMessage.KindCase.FAILURE ->
                    when (message.failure.code) {
                        "proxy_lost" -> restart()
                        else -> failed(NodeFailure.Stopped)
                    }
                else -> Unit
            }
        }

        /** One event of the library's fourth pipe (helpers/tailnet/mobile_sign_in.go, libraryEvent). */
        private fun heard(event: JSONObject) {
            if (conversation !== this || restartWanted) return
            if (event.has("open")) listener.signInOpens(event.getString("open"))
            if (event.optBoolean("signedIn")) listener.signedIn()
            if (event.optBoolean("close")) listener.windowDone()
            event.optJSONObject("networks")?.let { tailnetsChanged(Tailnets.parse(it)) }
            if (event.has("joined")) listener.joined(event.getString("joined"))
            if (event.has("wayOpen")) listener.wayOpen(event.getString("wayOpen"))
            event.optJSONObject("integration")?.let {
                listener.integration(IntegrationSaid.parse(it))
            }
            when (event.optString("handOver")) {
                "" -> Unit
                "cookies" -> {
                    val cookies = event.getJSONArray("cookies")
                    listener.handedOver(
                        HandOver.Cookies(List(cookies.length(), cookies::getString))
                    )
                }
                "page" -> listener.handedOver(HandOver.Forms)
                else -> listener.handedOver(HandOver.SignIn)
            }
        }

        private fun failed(reason: NodeFailure) {
            if (conversation === this) report(reason)
        }

        private fun ended() {
            write { requests.close() }
            write { events.close() }
            writer.shutdown()
            if (conversation !== this) return
            conversation = null
            proxy = null
            // Nobody answers a page that still waits.
            listener.handedOver(HandOver.SignIn)
            listener.integration(IntegrationSaid(goesOn = true))
            if (restartWanted) {
                restartWanted = false
                start(network)
            } else {
                report(NodeFailure.Stopped)
            }
        }
    }
}
