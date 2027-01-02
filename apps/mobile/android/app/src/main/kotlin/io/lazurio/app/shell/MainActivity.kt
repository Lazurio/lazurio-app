package io.lazurio.app.shell

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import io.lazurio.app.R
import io.lazurio.app.pages.Destination
import io.lazurio.app.pages.IntegrationSignIn
import io.lazurio.app.pages.OVERVIEW_ADDRESS
import io.lazurio.app.pages.PageName
import io.lazurio.app.pages.WebAddress
import io.lazurio.app.pages.destinationOf
import io.lazurio.app.pages.pageNameOf
import io.lazurio.app.tailnet.Device
import io.lazurio.app.tailnet.HandOver
import io.lazurio.app.tailnet.IntegrationSaid
import io.lazurio.app.tailnet.NodeFailure
import io.lazurio.app.tailnet.NodeStatus
import io.lazurio.app.tailnet.ProxyAccess

/** The app's one window: the page, and during a sign-in a strip above it that names the site. */
class MainActivity : ComponentActivity(), LazurioApplication.Window, PageView.Shell {
    private val app
        get() = application as LazurioApplication

    private lateinit var files: Files
    private val signInWindow by lazy { SignInWindow(this) }
    private var page: PageView? = null
    private var start = OVERVIEW_ADDRESS
    private var opened = false
    private var inFront = false
    private var wasOnline = false
    private var wasRunning = false
    private var shown: Screen? = null
    private var dressedFor = Configuration()
    private var interrupted: AlertDialog? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        files = Files(this, app.tailnet) { app.session.proxy }
        val last = app.lastPlace.read()
        if (last != null && destinationOf(last) == Destination.Lazurio) start = last
        if (WebProxy.supported && PagePolicy.supported) {
            page = PageView(this, this, start)
        }
        dress()
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (page?.goBack() != true) moveTaskToBack(true)
                }
            },
        )
        signInWindow.prepare()
        app.window = this
        app.join()
        app.session.proxy?.let(::proxyChanged)
        changed()
        app.takeUnheard()?.let(::integration)
    }

    /** Builds the app's own part of the window around the page, which stays as it is. */
    private fun dress() {
        enableEdgeToEdge()
        setContentView(R.layout.main)
        shown = null // Nothing of a screen is in the new views yet.
        findViewById<View>(R.id.window).setOnApplyWindowInsetsListener { view, insets ->
            val edges =
                insets.getInsets(
                    WindowInsets.Type.systemBars() or
                        WindowInsets.Type.displayCutout() or
                        WindowInsets.Type.ime()
                )
            view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
            WindowInsets.CONSUMED
        }
        dressedFor = Configuration(resources.configuration)
        val page = page ?: return
        val focused = page.hasFocus()
        (page.parent as? ViewGroup)?.removeView(page)
        findViewById<FrameLayout>(R.id.page).addView(page, 0)
        page.dress()
        if (focused) page.requestFocus()
    }

    // The system would start the window anew and load the page again, and with it goes what the
    // person was writing: every evening, on a phone that turns dark by itself.
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (newConfig.diff(dressedFor) and LOOK == 0) return
        findViewById<View>(R.id.window).removeCallbacks(askAgain)
        // The colors of a theme that is in use stay those it began with.
        theme.rebase()
        window.setBackgroundDrawableResource(R.color.surface)
        dress()
        show()
    }

    override fun onStart() {
        super.onStart()
        inFront = true
        if (signInWindow.cameBack()) app.session.windowClosed()
        page?.returned()
        askAgainLater()
    }

    override fun onStop() {
        inFront = false
        page?.left()
        findViewById<View>(R.id.window).removeCallbacks(askAgain)
        super.onStop()
    }

    override fun onDestroy() {
        if (app.window === this) app.window = null
        interrupted?.dismiss()
        files.close()
        signInWindow.close()
        page?.close()
        super.onDestroy()
    }

    override fun proxyChanged(proxy: ProxyAccess) {
        WebProxy.use(proxy, app.tailnet.domains, mainExecutor) {
            val page = page ?: return@use
            if (opened) {
                page.retryFailed()
                page.wake(newProxy = true)
            } else {
                openFirst()
            }
        }
    }

    /** Opens the first page, once nothing is left in the web view of an account before this one. */
    private fun openFirst() {
        if (app.session.emptyPages.exists()) return emptyPages()
        opened = true
        page?.open(start)
    }

    private fun emptyPages() {
        start = OVERVIEW_ADDRESS
        page?.close()
        app.lastPlace.forget()
        val next = PageView(this, this, start)
        page = next
        dress()
        show()
        next.empty {
            // While it stays, no page opens: the one before could still be there.
            if (app.session.emptyPages.delete() && !isDestroyed) openFirst()
        }
    }

    override fun windowDone() = closeSignIn()

    override fun signInOpens(address: String) {
        if (!inFront || !app.tailnet.mayOpenSignIn(address)) return
        orSayThatNoBrowserIsThere { signInWindow.open(address) }
    }

    override fun signedIn() {
        if (app.session.emptyPages.exists()) {
            opened = false
            openFirst()
        } else {
            page?.signedIn()
        }
    }

    /** This window over the sign-in's closes that one, as long as both are in one task. */
    private fun closeSignIn() {
        if (!inFront) startActivity(Intent(this, MainActivity::class.java))
    }

    override fun handedOver(answer: HandOver) {
        page?.handedOver(answer)
    }

    override fun handOver() = app.session.handOver()

    override fun signInHandedOver(asked: IntegrationSignIn.Asked, cookies: String) =
        app.session.signInHandedOver(asked, cookies)

    override fun signInsPageLeft(bySystem: Boolean) = app.session.signInsPageLeft(bySystem)

    override fun integration(said: IntegrationSaid) {
        val cookies = CookieManager.getInstance()
        said.environment?.let { site -> said.cookies.forEach { cookies.setCookie("$site/", it) } }
        if (said.goesOn) page?.signInGoesOn()
        said.open?.let(::openService)
        if (said.close || said.interrupted) closeSignIn()
        if (!said.interrupted || isDestroyed) return
        said.environment?.let {
            app.session.endInterrupted(it, cookies.getCookie("$it/api/integrations/cancel").orEmpty())
        }
        interrupted?.dismiss()
        interrupted =
            AlertDialog.Builder(this)
                .setTitle(R.string.integration_interrupted_title)
                .setMessage(R.string.integration_interrupted_lead)
                .setPositiveButton(android.R.string.ok, null)
                .show()
    }

    /** The library checked the address. A window nobody sees would leave the page waiting. */
    private fun openService(address: String) {
        var opened = false
        if (inFront) {
            orSayThatNoBrowserIsThere {
                signInWindow.open(address)
                opened = true
            }
        }
        if (!opened) app.session.windowClosed()
    }

    override fun returned() {
        page?.retryFailed()
    }

    override fun wayOpen() {
        page?.wake()
    }

    override val host: String?
        get() {
            val address = page?.takeIf { opened }?.address ?: start
            return if (app.tailnet.serves(address)) WebAddress.parse(address)?.host else null
        }

    override fun changed() {
        val online = app.network.online
        val running = app.session.status == NodeStatus.Running
        // Whatever the failed page waited for may be here now.
        if ((online && !wasOnline) || (running && !wasRunning)) page?.retryFailed()
        wasOnline = online
        wasRunning = running
        show()
    }

    override fun pageChanged() = show()

    private fun show() {
        val page = page
        val screen =
            if (page == null) Screen.UpdateWebView
            else
                screenOf(
                    page.state,
                    app.session.status,
                    app.device,
                    app.network.online,
                    app.session.firstRun,
                )
        val name = pageNameOf(page?.address ?: OVERVIEW_ADDRESS)
        val signIn = (name as? PageName.SignIn)?.host?.takeIf { screen != Screen.SignIn }
        findViewById<View>(R.id.strip).visibility = if (signIn == null) View.GONE else View.VISIBLE
        if (signIn != null) {
            findViewById<TextView>(R.id.strip_name).apply {
                val next = getString(R.string.page_sign_in, signIn)
                if (text.toString() != next) text = next
            }
        }
        findViewById<View>(R.id.offline).visibility =
            if (screen == Screen.None && !app.network.online) View.VISIBLE else View.GONE
        if (screen == shown) return
        shown = screen
        // The page below a screen is neither read aloud nor reached by the keyboard.
        page?.importantForAccessibility =
            if (screen == Screen.None) View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
            else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        page?.descendantFocusability =
            if (screen == Screen.None) FrameLayout.FOCUS_AFTER_DESCENDANTS
            else FrameLayout.FOCUS_BLOCK_DESCENDANTS
        fill(screen)
        askAgainLater()
    }

    private class Action(val label: Int, val run: () -> Unit)

    private fun fill(screen: Screen) {
        val view = findViewById<View>(R.id.screen)
        view.visibility = if (screen == Screen.None) View.GONE else View.VISIBLE
        if (screen == Screen.None) return
        val waits = screen == Screen.Loading || screen == Screen.Connecting
        findViewById<View>(R.id.screen_progress).visibility = if (waits) View.VISIBLE else View.GONE
        val (title, lead) = textsOf(screen)
        findViewById<TextView>(R.id.screen_title).text = title
        findViewById<TextView>(R.id.screen_lead).apply {
            text = lead
            visibility = if (lead == null) View.GONE else View.VISIBLE
        }
        findViewById<TextView>(R.id.screen_more).apply {
            text = moreOf(screen).joinToString("\n")
            visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
        }
        findViewById<TextView>(R.id.screen_help).apply {
            text = helpOf(screen)
            visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
        }
        val (first, second) = actionsOf(screen)
        bind(findViewById(R.id.screen_first), first)
        bind(findViewById(R.id.screen_second), second)
    }

    private fun bind(button: Button, action: Action?) {
        button.visibility = if (action == null) View.GONE else View.VISIBLE
        if (action == null) return
        button.setText(action.label)
        button.setOnClickListener { action.run() }
    }

    private fun textsOf(screen: Screen): Pair<String, String?> =
        when (screen) {
            Screen.None,
            Screen.Loading -> getString(R.string.loading_title) to null
            Screen.Connecting ->
                getString(R.string.connecting_title) to getString(R.string.connecting_lead)
            Screen.SignIn -> getString(R.string.sign_in_title) to getString(R.string.sign_in_lead)
            Screen.Offline -> getString(R.string.offline_title) to getString(R.string.offline_lead)
            is Screen.Connect ->
                getString(R.string.connect_title) to
                    getString(
                        when (screen.problem) {
                            null -> R.string.connect_lead
                            Device.Problem.Unreachable -> R.string.connect_unreachable
                            Device.Problem.Refused -> R.string.connect_refused
                            Device.Problem.NotFinished -> R.string.connect_not_finished
                            Device.Problem.SwitchedOff -> R.string.connect_switched_off
                            Device.Problem.NotListed -> R.string.connect_not_listed
                        }
                    )
            is Screen.WaitingForEnvironment ->
                getString(R.string.waiting_title) to getString(R.string.waiting_lead)
            is Screen.NetworkFailed ->
                getString(R.string.network_failed_title) to
                    getString(
                        when (screen.reason) {
                            NodeFailure.Key -> R.string.network_failed_key
                            NodeFailure.Stopped -> R.string.network_failed_stopped
                        }
                    )
            is Screen.PageFailed ->
                getString(R.string.page_failed_title) to
                    getString(
                        when (screen.reason) {
                            PageFailure.Certificate -> R.string.page_failed_certificate
                            PageFailure.Unreachable,
                            PageFailure.Connection -> R.string.page_failed_connection
                            PageFailure.Redirects -> R.string.page_failed_redirects
                            PageFailure.NotFound -> R.string.page_failed_not_found
                            PageFailure.Timeout -> R.string.page_failed_timeout
                            PageFailure.Other -> R.string.page_failed_other
                        }
                    )
            is Screen.InBrowser ->
                getString(R.string.in_browser_title) to
                    getString(R.string.in_browser_lead, screen.host)
            is Screen.SignInAtProvider ->
                getString(R.string.sign_in_provider_title, screen.host) to
                    getString(R.string.sign_in_provider_lead)
            is Screen.SignInElsewhere ->
                getString(R.string.sign_in_provider_title, screen.host) to
                    getString(R.string.sign_in_provider_lead)
            Screen.UpdateWebView ->
                getString(R.string.web_view_title) to getString(R.string.web_view_lead)
        }

    /** More lines below the lead: why the second button offers to start over. */
    private fun moreOf(screen: Screen): List<String> {
        val device = (screen as? Screen.WaitingForEnvironment)?.device
        return if (device?.accountUnknown == true)
            listOf(getString(R.string.device_account_unknown))
        else emptyList()
    }

    /** Quieter, below the buttons: what to do when it does not help. The app cannot tell why. */
    private fun helpOf(screen: Screen): String {
        // The address is for whoever helps.
        if (screen is Screen.PageFailed)
            return getString(R.string.page_failed_still_not) +
                "\n\n" +
                getString(R.string.device_address, screen.host)
        val device = (screen as? Screen.WaitingForEnvironment)?.device ?: return ""
        val advice =
            if (device.personal)
                listOf(R.string.waiting_first_time_personal, R.string.waiting_still_not_personal)
            else listOf(R.string.waiting_first_time, R.string.waiting_still_not)
        // How whoever approves this device knows it.
        val compare = buildList {
            if (device.name != null && device.code != null) {
                add(getString(R.string.device_compare))
                add(getString(R.string.device_name, device.name))
                add(getString(R.string.device_code, device.code))
                device.address?.let { add(getString(R.string.device_address, it)) }
            }
        }
        return (advice.map(::getString) + compare.joinToString("\n"))
            .filter { it.isNotEmpty() }
            .joinToString("\n\n")
    }

    private fun actionsOf(screen: Screen): Pair<Action?, Action?> {
        val again = Action(R.string.try_again) { page?.retryFailed() }
        val overview = Action(R.string.to_overview) { page?.open(OVERVIEW_ADDRESS) }
        val openNode = Action(R.string.open_node) { app.session.openNode() }
        return when (screen) {
            Screen.None,
            Screen.Loading,
            Screen.Connecting -> null to null
            Screen.SignIn -> Action(R.string.sign_in_action) { app.session.signIn() } to null
            Screen.Offline -> again to null
            is Screen.Connect ->
                when (screen.problem) {
                    null -> Action(R.string.connect_action) { app.session.connect() } to null
                    Device.Problem.Unreachable,
                    Device.Problem.Refused,
                    Device.Problem.NotFinished ->
                        Action(R.string.try_again) { app.session.connect() } to openNode
                    Device.Problem.SwitchedOff,
                    Device.Problem.NotListed -> openNode to null
                }
            is Screen.WaitingForEnvironment ->
                again to
                    if (screen.device.accountUnknown)
                        Action(R.string.start_over) { app.session.startOver() }
                    else overview
            is Screen.PageFailed -> again to overview
            is Screen.NetworkFailed ->
                Action(R.string.try_again) { app.session.restart() } to overview
            is Screen.InBrowser -> Action(R.string.try_again) { page?.openPlace() } to overview
            is Screen.SignInAtProvider,
            is Screen.SignInElsewhere ->
                Action(R.string.sign_in_provider_back) { page?.backToSignIn() } to null
            Screen.UpdateWebView -> Action(R.string.try_again) { recreate() } to null
        }
    }

    // The Admin approves the phone, or somebody starts the Environment, without the app hearing of
    // it, so an Environment that does not answer is asked again while the person looks.
    private val askAgain = Runnable {
        page?.askAgain()
        askAgainLater()
    }

    private fun askAgainLater() {
        val window = findViewById<View>(R.id.window)
        window.removeCallbacks(askAgain)
        if (inFront && shown is Screen.WaitingForEnvironment) {
            window.postDelayed(askAgain, ASK_AGAIN_MILLIS)
        }
    }

    override val proxy: ProxyAccess?
        get() = app.session.proxy

    override fun inNetwork(address: String): Boolean = app.tailnet.serves(address)

    override fun openInBrowser(address: String) {
        // A page in the background opens nothing.
        if (!inFront) return
        val intent =
            Intent(Intent.ACTION_VIEW, Uri.parse(address)).addCategory(Intent.CATEGORY_BROWSABLE)
        orSayThatNoBrowserIsThere { startActivity(intent) }
    }

    private fun orSayThatNoBrowserIsThere(open: () -> Unit) {
        try {
            open()
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.browser_missing, Toast.LENGTH_LONG).show()
        }
    }

    override fun pageFailed(code: Int) = app.events.pageFailed(code)

    override fun pageProcessGone(crashed: Boolean) = app.events.pageProcessGone(crashed)

    override fun chooseFiles(
        answer: ValueCallback<Array<Uri>>,
        wanted: WebChromeClient.FileChooserParams,
    ) = files.choose(answer, wanted)

    override fun download(download: Download) = files.offer(download)

    override fun placeChanged(address: String) = app.lastPlace.keep(address)

    private companion object {
        /** The changes after which the app's own views look different. Android 11 never names bold. */
        @SuppressLint("InlinedApi")
        const val LOOK =
            ActivityInfo.CONFIG_UI_MODE or
                ActivityInfo.CONFIG_FONT_SCALE or
                ActivityInfo.CONFIG_FONT_WEIGHT_ADJUSTMENT or
                ActivityInfo.CONFIG_DENSITY or
                ActivityInfo.CONFIG_LOCALE or
                ActivityInfo.CONFIG_LAYOUT_DIRECTION

        const val ASK_AGAIN_MILLIS = 15_000L
    }
}
