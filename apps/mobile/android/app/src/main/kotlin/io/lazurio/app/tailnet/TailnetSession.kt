package io.lazurio.app.tailnet

import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import com.google.protobuf.ByteString
import com.google.protobuf.InvalidProtocolBufferException
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import lazurio.app.helper.v1.Helper.AppMessage
import lazurio.app.helper.v1.Helper.HelperMessage
import lazurio.app.tailnet.v1.Tailnet.NodeState
import lazurio.app.tailnet.v1.Tailnet.StartNode
import org.json.JSONObject

/** What the app knows of its node in the Organization's network. */
sealed interface NodeStatus {
    data object Starting : NodeStatus

    /** The network waits until the person signs in at the address, in the system's browser. */
    class NeedsSignIn(val address: String) : NodeStatus

    data object Running : NodeStatus

    data class Failed(val reason: NodeFailure) : NodeStatus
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
    private val tailnet: Tailnet,
    private val directory: File,
    private val hostname: String,
    private val listener: Listener,
) {
    interface Listener {
        fun nodeChanged(status: NodeStatus)

        /** A new proxy, on another port and with another password than one before. */
        fun proxyChanged(proxy: ProxyAccess)
    }

    private val main = Handler(Looper.getMainLooper())
    private val keys = StateKeys(File(directory, "state-key"))
    private var conversation: Conversation? = null
    private var restartWanted = false
    private var network = PhoneNetwork.None

    var status: NodeStatus = NodeStatus.Starting
        private set

    var proxy: ProxyAccess? = null
        private set

    /** Whether this phone has never had a node, so a sign-in is about to be asked for. */
    var firstRun: Boolean = !keys.exists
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

    /** Starts over with a new conversation, once the old one has let go of the node's state. */
    fun restart() {
        report(NodeStatus.Starting)
        val running = conversation
        if (running == null) {
            start(network)
        } else {
            restartWanted = true
            running.end()
        }
    }

    private fun report(next: NodeStatus) {
        status = next
        listener.nodeChanged(next)
    }

    private inner class Conversation {
        private val toLibrary = ParcelFileDescriptor.createPipe()
        private val fromLibrary = ParcelFileDescriptor.createPipe()
        private val phone = ParcelFileDescriptor.createPipe()
        private val requests = ParcelFileDescriptor.AutoCloseOutputStream(toLibrary[1])
        private val events = ParcelFileDescriptor.AutoCloseOutputStream(phone[1])
        private val writer = Executors.newSingleThreadExecutor { Thread(it, "tailnet-writer") }

        fun begin() {
            tell(network.toEvent().put("directory", File(directory, "library").path))
            val input = toLibrary[0].detachFd()
            val output = fromLibrary[1].detachFd()
            val phoneEvents = phone[0].detachFd()
            thread(name = "tailnet") {
                TailnetLibrary.serve(input, output, phoneEvents)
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

        private fun startNode() =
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
                val start =
                    StartNode.newBuilder()
                        .setTailnet(tailnet.name)
                        .setControlUrl(tailnet.controlUrl)
                        .setHostname(hostname)
                        .setStateDirectory(File(directory, "node").path)
                        .addAllDomains(tailnet.domains)
                        .setStateKey(ByteString.copyFrom(key))
                AppMessage.newBuilder()
                    .setRequestId(START_REQUEST)
                    .setStartNode(start)
                    .build()
                    .writeDelimitedTo(requests)
                requests.flush()
            }

        private fun received(message: HelperMessage) {
            if (conversation !== this || restartWanted) return
            when (message.kindCase) {
                HelperMessage.KindCase.PROXY_ENDPOINT -> {
                    val endpoint = message.proxyEndpoint
                    val access =
                        ProxyAccess(endpoint.port, endpoint.username, endpoint.password)
                    proxy = access
                    listener.proxyChanged(access)
                    startNode()
                }
                HelperMessage.KindCase.NODE_STATE -> nodeChanged(message.nodeState)
                HelperMessage.KindCase.FAILURE ->
                    when (message.failure.code) {
                        "proxy_lost" -> restart()
                        "state_unreadable" -> failed(NodeFailure.Key)
                        else -> failed(NodeFailure.Stopped)
                    }
                else -> Unit
            }
        }

        private fun nodeChanged(state: NodeState) {
            when (state.stateCase) {
                NodeState.StateCase.STARTING -> report(NodeStatus.Starting)
                NodeState.StateCase.RUNNING -> {
                    // A node that starts anew later on is no first sign-in.
                    firstRun = false
                    report(NodeStatus.Running)
                }
                NodeState.StateCase.NEEDS_LOGIN -> {
                    val address = state.needsLogin.loginUrl
                    if (tailnet.mayOpenSignIn(address)) report(NodeStatus.NeedsSignIn(address))
                    else failed(NodeFailure.Stopped)
                }
                NodeState.StateCase.STOPPED -> failed(NodeFailure.Stopped)
                else -> Unit
            }
        }

        private fun failed(reason: NodeFailure) {
            if (conversation === this) report(NodeStatus.Failed(reason))
        }

        private fun ended() {
            write { requests.close() }
            write { events.close() }
            writer.shutdown()
            if (conversation !== this) return
            conversation = null
            proxy = null
            if (restartWanted) {
                restartWanted = false
                start(network)
            } else {
                report(NodeStatus.Failed(NodeFailure.Stopped))
            }
        }
    }

    private companion object {
        const val START_REQUEST = 1L
    }
}
