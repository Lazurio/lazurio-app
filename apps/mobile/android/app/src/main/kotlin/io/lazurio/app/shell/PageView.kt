package io.lazurio.app.shell

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Message
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.HttpAuthHandler
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewFeature
import io.lazurio.app.BuildConfig
import io.lazurio.app.R
import io.lazurio.app.pages.Destination
import io.lazurio.app.pages.Frame
import io.lazurio.app.pages.IntegrationSignIn
import io.lazurio.app.pages.LAZURIO_AUTH_HOST
import io.lazurio.app.pages.OVERVIEW_ADDRESS
import io.lazurio.app.pages.PageName
import io.lazurio.app.pages.PageSignIn
import io.lazurio.app.pages.SignInRefusal
import io.lazurio.app.pages.WebAddress
import io.lazurio.app.pages.WindowOpen
import io.lazurio.app.pages.destinationOf
import io.lazurio.app.pages.pageNameOf
import io.lazurio.app.tailnet.HandOver
import io.lazurio.app.tailnet.ProxyAccess
import kotlin.math.roundToInt

/** The one web view of the app, with the rules of what it may show. Pages get no way to the app. */
@SuppressLint("ViewConstructor")
class PageView(context: Context, private val shell: Shell, start: String) : FrameLayout(context) {
    interface Shell {
        /** The page, its address or its state changed. */
        fun pageChanged()

        fun openInBrowser(address: String)

        fun pageFailed(code: Int)

        fun pageProcessGone(crashed: Boolean)

        /** Asks for the person's session at Lazurio Auth, which comes as [handedOver]. */
        fun handOver()

        /** Whether only the Organization's network reaches the address. */
        fun inNetwork(address: String): Boolean

        val proxy: ProxyAccess?

        fun chooseFiles(answer: ValueCallback<Array<Uri>>, wanted: WebChromeClient.FileChooserParams)

        fun download(download: Download)

        /** The person came to another page of Lazurio: the one the app starts at next time. */
        fun placeChanged(address: String)

        /** A page hands a sign-in to an Integration over, with its own session. */
        fun signInHandedOver(asked: IntegrationSignIn.Asked, cookies: String)

        /** That page is gone. [bySystem]: nobody left it, so the person has to hear of it. */
        fun signInsPageLeft(bySystem: Boolean)
    }

    // Read by the web view's own threads too.
    @Volatile private var guard = NavigationGuard()
    private var web: WebView = newWebView()
    private val signIn = PageSignIn(OVERVIEW_ADDRESS)
    private val integration = IntegrationSignIn()

    /** The last page a server answered with an error. */
    private var refusedPage: String? = null

    /** The window a page asked for, until its first address is known. */
    private var asked: WebView? = null

    /** The address in the main frame, for its name; the page's own title is never used. */
    var address: String = OVERVIEW_ADDRESS
        private set

    /** The last page of Lazurio outside a sign-in, where the app comes back to. */
    var place: String = start
        private set

    var state: PageState = PageState.Loading
        private set

    private val failure: PageState.Failed?
        get() = state as? PageState.Failed

    init {
        addView(web, LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
    }

    /** Follows the system's look and the size of its text, which the page itself does not hear of. */
    fun dress() {
        web.setBackgroundColor(context.getColor(R.color.surface))
        web.settings.textZoom = (100 * resources.configuration.fontScale).roundToInt()
    }

    /** Opens a page of Lazurio. Anything else does not come from here, so it opens the Overview. */
    fun open(address: String) {
        val target =
            address.takeIf { destinationOf(it) == Destination.Lazurio } ?: OVERVIEW_ADDRESS
        if (state != PageState.Shown) this.address = target
        // The web view does not ask about an address the app itself gives it.
        if (!answered(target)) web.loadUrl(target)
    }

    fun openPlace() = open(place)

    /** Loads the failed page again and leaves its screen on until the page is there. */
    fun retryFailed() {
        if (failure != null || state == PageState.SignIn) open(address)
    }

    /** The person signed in, so the page that waited for it sets out again. */
    fun signedIn() {
        if (state == PageState.SignIn) become(PageState.Loading) else if (failure == null) return
        open(address)
    }

    /** Whether the app answers the main frame's next address instead of letting it load. */
    private fun answered(address: String): Boolean {
        when (signIn.asked(address)) {
            PageSignIn.Step.Load -> return false
            PageSignIn.Step.Ask -> shell.handOver()
            PageSignIn.Step.SignIn -> waitForSignIn()
        }
        return true
    }

    /** The library's answer to a page that asked for the session. */
    fun handedOver(answer: HandOver) {
        when (answer) {
            is HandOver.Cookies -> {
                val cookies = CookieManager.getInstance()
                answer.lines.forEach { cookies.setCookie("https://$LAZURIO_AUTH_HOST/", it) }
                goOn(withForms = false)
            }
            HandOver.Forms -> goOn(withForms = true)
            HandOver.SignIn -> if (signIn.stopped()) waitForSignIn()
        }
    }

    private fun goOn(withForms: Boolean) {
        val waited = signIn.goesOn(withForms)
        if (waited != null) web.loadUrl(waited) else retryFailed()
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        integration.touched(SystemClock.elapsedRealtime())
        return super.dispatchTouchEvent(event)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // The volume and the way back are keys of the phone, not of the page.
        if (!event.isSystem) integration.touched(SystemClock.elapsedRealtime())
        return super.dispatchKeyEvent(event)
    }

    /** Whether the library decides about the main frame's next address (pages/IntegrationSignIn.kt). */
    private fun signInHandedOver(request: WebResourceRequest): Boolean {
        val address = request.url.toString()
        val page = if (state == PageState.Shown) this.address else ""
        val asked =
            integration.asked(
                address,
                page,
                top = !guard.framed,
                signingIn = guard.signingIn,
                now = SystemClock.elapsedRealtime(),
            ) ?: return false
        if (!guard.framed) {
            handOver(asked)
            return true
        }
        // Android does not say which frame asks. The page itself knows whether any of its frames may take
        // the window away; where none may, only the page can have asked.
        web.evaluateJavascript(FRAMES_STAY) { stay ->
            if (this.address == page) handOver(asked.copy(top = stay == "true"))
        }
        return true
    }

    private fun handOver(asked: IntegrationSignIn.Asked) =
        shell.signInHandedOver(
            asked,
            CookieManager.getInstance().getCookie(asked.address).orEmpty(),
        )

    /** The app does not take the sign-in over: the address loads as in any browser. */
    fun signInGoesOn() {
        integration.goesOn()?.let(web::loadUrl)
    }

    private fun waitForSignIn() {
        address = signIn.began
        become(PageState.SignIn)
    }

    /**
     * Loads the failed page again, unless its answer is still on the way: a page that needs longer
     * than the time between two attempts would never open.
     */
    fun askAgain() {
        if (web.progress == LOADED) retryFailed()
    }

    /**
     * Tells the page that its connection is worth another try now, by the events a browser itself
     * raises: the Chat then does not wait for its next attempt. The web view asks the app for the
     * password of a new proxy only for a page or its resource and never for a WebSocket, so the page
     * asks for something small first.
     */
    fun wake(newProxy: Boolean = false) {
        if (state != PageState.Shown || destinationOf(address) != Destination.Lazurio) return
        web.evaluateJavascript(if (newProxy) "$ASK.finally(() => { $WAKE });0" else "$WAKE;0", null)
    }

    /** Only where a page shows its own form. Leaves the screen of a refused sign-in for GitHub's page, which is still there. */
    fun backToSignIn() = become(PageState.Shown)

    /** Whether there was anything to go back to. */
    fun goBack(): Boolean =
        when {
            state is PageState.SignInAtProvider || state is PageState.SignInElsewhere -> {
                backToSignIn()
                true
            }
            state == PageState.SignIn -> false
            web.canGoBack() -> {
                web.goBack()
                true
            }
            pageNameOf(address) != PageName.Overview -> {
                open(OVERVIEW_ADDRESS)
                true
            }
            else -> false
        }

    fun left() {
        web.onPause()
        CookieManager.getInstance().flush()
    }

    fun returned() = web.onResume()

    /** Takes everything out of the web view that pages left in it: cookies, storage and the cache. */
    @SuppressLint("RequiresFeature") // Lint does not see through the variable.
    fun empty(done: () -> Unit) {
        val storage = WebStorage.getInstance()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
            return WebStorageCompat.deleteBrowsingData(storage, context.mainExecutor, done)
        }
        storage.deleteAllData()
        web.clearCache(true)
        CookieManager.getInstance().removeAllCookies { done() }
    }

    fun close() {
        if (integration.shows("", loaded = true)) shell.signInsPageLeft(bySystem = true)
        forgetAsked()
        removeAllViews()
        web.destroy()
    }

    private fun become(next: PageState) {
        state = next
        shell.pageChanged()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun newWebView(): WebView {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        return WebView(context).apply {
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                setSupportMultipleWindows(true)
                useWideViewPort = true
                builtInZoomControls = true
                displayZoomControls = false
                // Pages tell the app from a browser by this, for example the Overview, which then
                // leaves out its advice about Tailscale (apps/desktop/src/main/UserAgent.ts).
                // The last word: the app carries a sign-in to an Integration to the system's window
                // and back, so the Environment may hand one over.
                userAgentString =
                    "$userAgentString LazurioApp/${BuildConfig.VERSION_NAME} LazurioIntegrationReturn/1"
            }
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
            setBackgroundColor(context.getColor(R.color.surface))
            PagePolicy.use(this)
            webViewClient = Pages()
            webChromeClient = Windows()
            setDownloadListener { address, userAgent, disposition, type, _ ->
                shell.download(Download(address, userAgent, disposition, type))
                // An address that turned out to be a file leaves no page to wait for.
                if (state == PageState.Loading) openPlace()
            }
        }
    }

    private fun refused(refusal: Refusal) {
        val host = WebAddress.parse(refusal.address)?.shownHost.orEmpty()
        when {
            refusal.signIn == SignInRefusal.Provider -> become(PageState.SignInAtProvider(host))
            refusal.signIn == SignInRefusal.External -> become(PageState.SignInElsewhere(host))
            refusal.toBrowser -> {
                shell.openInBrowser(refusal.address)
                if (state != PageState.Shown) become(PageState.InBrowser(host))
            }
            state != PageState.Shown ->
                become(PageState.Failed(host, PageFailure.Other, inNetwork = false))
        }
    }

    private fun failed(address: String, reason: PageFailure, code: Int) {
        if (!guard.failed(address)) return
        signIn.ended()
        // The way back into a sign-in leads through its start: GitHub's page alone starts none.
        this.address =
            if (destinationOf(address) == Destination.Lazurio) address else place
        shell.pageFailed(code)
        become(
            PageState.Failed(
                WebAddress.parse(address)?.shownHost.orEmpty(),
                reason,
                shell.inNetwork(address),
            )
        )
    }

    private inner class Pages : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val frame = if (request.isForMainFrame) Frame.Main else Frame.Sub
            if (frame == Frame.Main && !request.isRedirect && signInHandedOver(request)) return true
            if (frame == Frame.Main && answered(request.url.toString())) return true
            val refusal =
                guard.asked(request.url.toString(), frame, request.isRedirect) ?: return false
            if (frame == Frame.Main) refused(refusal)
            return true
        }

        // Called from the web view's own threads.
        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? {
            val frame =
                when {
                    request.isForMainFrame -> Frame.Main
                    request.asksForDocument -> Frame.Sub
                    // Pictures, scripts and data a page of Lazurio asks for are the page's matter.
                    else -> return null
                }
            val refusal = guard.requested(request.url.toString(), frame) ?: return null
            if (frame == Frame.Main) post { refused(refusal) }
            return noPage()
        }

        // Comes before the page itself.
        override fun onReceivedHttpError(
            view: WebView,
            request: WebResourceRequest,
            response: WebResourceResponse,
        ) {
            if (request.isForMainFrame) refusedPage = request.url.toString()
        }

        override fun onPageStarted(view: WebView, address: String, icon: Bitmap?) {
            if (integration.shows(address, loaded = true)) shell.signInsPageLeft(bySystem = false)
            when (guard.shown(address)) {
                NavigationGuard.Shown.ErrorPage -> return
                NavigationGuard.Shown.Foreign -> {
                    view.stopLoading()
                    view.loadUrl("about:blank")
                    val host = WebAddress.parse(address)?.shownHost.orEmpty()
                    become(PageState.Failed(host, PageFailure.Other, inNetwork = false))
                    return
                }
                NavigationGuard.Shown.PageAfterSignIn -> view.clearHistory()
                NavigationGuard.Shown.Page -> if (address == "about:blank") return
            }
            signIn.ended()
            if (signIn.isForm(address) && address != refusedPage) {
                view.stopLoading()
                return waitForSignIn()
            }
            at(address)
            become(PageState.Shown)
        }

        // Also a page that changes its address by itself, without a load.
        override fun doUpdateVisitedHistory(view: WebView, address: String, reload: Boolean) {
            if (state == PageState.Shown && destinationOf(address) == Destination.Lazurio) {
                if (integration.shows(address, loaded = false)) {
                    shell.signInsPageLeft(bySystem = false)
                }
                at(address)
                shell.pageChanged()
            }
        }

        private fun at(address: String) {
            this@PageView.address = address
            if (guard.signingIn || pageNameOf(address) is PageName.SignIn) return
            if (place == address) return
            place = address
            shell.placeChanged(address)
        }

        override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: WebResourceError,
        ) {
            if (!request.isForMainFrame) return
            // A load that another one replaced is no failure.
            if (error.description == "net::ERR_ABORTED") return
            failed(request.url.toString(), reasonOf(error), error.errorCode)
        }

        // A certificate is never accepted by hand. The web view does not say which frame asked.
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (guard.awaits(error.url)) {
                failed(error.url, PageFailure.Certificate, ERROR_FAILED_SSL_HANDSHAKE)
            }
        }

        // Only our own proxy, by its address and its realm. No page reaches an address of the
        // phone past the proxy (WebProxy.proxied), so nothing else can ask under this name.
        override fun onReceivedHttpAuthRequest(
            view: WebView,
            handler: HttpAuthHandler,
            host: String,
            realm: String,
        ) {
            val proxy = shell.proxy
            val ours = host == WebProxy.PROXY_HOST || host == "${WebProxy.PROXY_HOST}:${proxy?.port}"
            if (proxy != null && ours && realm == WebProxy.PROXY_REALM) {
                handler.proceed(proxy.username, proxy.password)
            } else {
                handler.cancel()
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            shell.pageProcessGone(detail.didCrash())
            if (integration.shows("", loaded = true)) shell.signInsPageLeft(bySystem = true)
            forgetAsked()
            removeView(view)
            view.destroy()
            guard = NavigationGuard()
            web = newWebView()
            addView(web, LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
            signIn.stopped()
            state = PageState.Loading
            openPlace()
            shell.pageChanged()
            return true
        }
    }

    private inner class Windows : WebChromeClient() {
        // The phone shows one page, so a page's new window opens in its place. The new window's
        // first address is known only after it exists: an empty web view without scripts and
        // without a place on the screen waits for it and is thrown away.
        override fun onCreateWindow(
            view: WebView,
            dialog: Boolean,
            byPerson: Boolean,
            result: Message,
        ): Boolean {
            forgetAsked()
            val waiting = WebView(context)
            waiting.webViewClient =
                object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView,
                        request: WebResourceRequest,
                    ): Boolean {
                        windowAsked(waiting, request.url.toString())
                        return true
                    }

                    override fun shouldInterceptRequest(
                        view: WebView,
                        request: WebResourceRequest,
                    ): WebResourceResponse {
                        if (request.isForMainFrame) {
                            post { windowAsked(waiting, request.url.toString()) }
                        }
                        return noPage()
                    }

                    override fun onRenderProcessGone(
                        view: WebView,
                        detail: RenderProcessGoneDetail,
                    ): Boolean {
                        if (asked === waiting) forgetAsked()
                        return true
                    }
                }
            asked = waiting
            (result.obj as WebView.WebViewTransport).webView = waiting
            result.sendToTarget()
            return true
        }

        override fun onShowFileChooser(
            view: WebView,
            answer: ValueCallback<Array<Uri>>,
            wanted: FileChooserParams,
        ): Boolean {
            shell.chooseFiles(answer, wanted)
            return true
        }
    }

    private fun windowAsked(waiting: WebView, address: String) {
        // The same address may be reported by both of the calls above.
        if (asked !== waiting) return
        forgetAsked()
        when (guard.window(address)) {
            WindowOpen.Tab -> open(address)
            WindowOpen.SystemBrowser -> shell.openInBrowser(address)
            WindowOpen.SignInProvider ->
                become(
                    PageState.SignInAtProvider(WebAddress.parse(address)?.shownHost.orEmpty())
                )
            WindowOpen.Refused -> Unit
        }
    }

    private fun forgetAsked() {
        asked?.let { window -> post { window.destroy() } }
        asked = null
    }

    private companion object {
        /** The web view's progress when nothing loads. */
        const val LOADED = 100

        const val WAKE =
            "window.dispatchEvent(new Event('online'));" +
                "document.dispatchEvent(new Event('visibilitychange'))"

        const val ASK =
            "fetch('/favicon.ico', {method: 'HEAD', cache: 'no-store', redirect: 'manual'})" +
                ".catch(() => {})"

        /**
         * Whether none of the page's frames may navigate the window: each is a sandboxed iframe without
         * that permission. Any other frame counts as one that may. `window.length` also tells of an
         * object or an embed with a document, but of nothing in a shadow root. Only a closed root hides
         * its frames from this; the Platform's are open.
         */
        const val FRAMES_STAY =
            """
            (() => {
              let known = 0;
              const look = (root) => [...root.querySelectorAll('*')].every((element) => {
                if (element.shadowRoot && !look(element.shadowRoot)) return false;
                if (element.localName !== 'iframe' || !element.contentWindow) return true;
                if (root === document) known += 1;
                const sandbox = element.getAttribute('sandbox');
                return sandbox !== null && !/allow-top-navigation/i.test(sandbox);
              });
              return look(document) && known === window.length;
            })()
            """

        /** A frame's document, by what the web view asks for: only a document asks for HTML first. */
        val WebResourceRequest.asksForDocument: Boolean
            get() =
                requestHeaders.any { (name, value) ->
                    name.equals("Accept", ignoreCase = true) && value.startsWith("text/html")
                }

        /** An answer after which the web view stays where it is. */
        fun noPage() = WebResourceResponse(null, null, 204, "No Content", emptyMap(), null)

        fun reasonOf(error: WebResourceError): PageFailure =
            when {
                error.description == "net::ERR_TUNNEL_CONNECTION_FAILED" -> PageFailure.Unreachable
                error.description.startsWith("net::ERR_CERT_") -> PageFailure.Certificate
                else ->
                    when (error.errorCode) {
                        WebViewClient.ERROR_CONNECT -> PageFailure.Connection
                        WebViewClient.ERROR_IO -> PageFailure.Connection
                        WebViewClient.ERROR_FAILED_SSL_HANDSHAKE -> PageFailure.Certificate
                        WebViewClient.ERROR_REDIRECT_LOOP -> PageFailure.Redirects
                        WebViewClient.ERROR_HOST_LOOKUP -> PageFailure.NotFound
                        WebViewClient.ERROR_TIMEOUT -> PageFailure.Timeout
                        else -> PageFailure.Other
                    }
            }
    }
}
