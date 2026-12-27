package io.lazurio.app.shell

import android.content.Intent
import io.lazurio.app.tailnet.NetworkKind
import io.lazurio.app.tailnet.NodeStatus

/**
 * What the app tells whoever watches it from outside, which is only the trial (src/trial). It is
 * told what happened and never where: no address, name or content passes through here.
 */
interface AppEvents {
    fun leftFront() = Unit

    /** Called before the app itself acts on its return. */
    fun returnedToFront(away: Away) = Unit

    fun networkChanged(kind: NetworkKind, inFront: Boolean) = Unit

    fun nodeChanged(status: NodeStatus) = Unit

    /** [code] is one of the constants WebViewClient.ERROR_…. */
    fun pageFailed(code: Int) = Unit

    fun pageProcessGone(crashed: Boolean) = Unit

    object None : AppEvents
}

/** How long the app was away from the front, and how much of it the phone slept. */
data class Away(val millis: Long, val sleptMillis: Long)

/** One more button in the strip above the page. */
class StripAction(val icon: Int, val label: Int, val opens: Intent)
