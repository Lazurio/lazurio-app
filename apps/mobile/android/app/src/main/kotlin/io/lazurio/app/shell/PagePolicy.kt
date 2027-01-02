package io.lazurio.app.shell

import android.annotation.SuppressLint
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.lazurio.app.pages.GITHUB_HOST
import io.lazurio.app.pages.LAZURIO_AUTH_HOST
import io.lazurio.app.pages.LAZURIO_DOMAINS
import io.lazurio.app.pages.LAZURIO_HOSTS

/**
 * Keeps a server's redirect of a form or of a frame inside Lazurio. The web view tells the app of
 * neither before the request has left (NavigationGuard.kt), but it holds to the page's own content
 * policy, also for redirects. So every page of Lazurio gets one more policy before its first script
 * runs, which the page cannot take back. It gives the page no way to the app.
 *
 * It refuses more than the other rules: a form whose answer leads to another site does not open in
 * the system's browser either. The Dashboard and the Launchpad forbid that themselves.
 */
object PagePolicy {
    val supported: Boolean
        get() = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)

    @SuppressLint("RequiresFeature") // The window opens no page unless [supported].
    fun use(web: WebView) {
        WebViewCompat.addDocumentStartJavaScript(web, SCRIPT, setOf("*"))
    }

    private val lazurio: List<String> =
        LAZURIO_DOMAINS.flatMap { listOf("https://$it:*", "https://*.$it:*") } +
            LAZURIO_HOSTS.map { "https://$it:*" }

    /** What a page of this host may put into its frames and where its forms may lead. */
    fun of(host: String): String {
        val own = lazurio.joinToString(" ")
        // Only there a sign-in begins that may go on at GitHub.
        val signIn = if (host == LAZURIO_AUTH_HOST) " https://$GITHUB_HOST" else ""
        // A page's own data in a frame leads to no site.
        return "frame-src $own blob: data:; form-action $own$signIn"
    }

    /**
     * A policy counts only from inside the head, which does not exist yet, so it gets one for a moment.
     * The observer runs before any script of the page does.
     */
    private val SCRIPT =
        """
        (() => {
          const host = location.hostname;
          const ours = ${quoted(LAZURIO_HOSTS)}.includes(host) ||
            ${quoted(LAZURIO_DOMAINS)}.some((domain) => host === domain || host.endsWith('.' + domain));
          if (location.protocol !== 'https:' || !ours) return;
          const policy = host === '$LAZURIO_AUTH_HOST' ? '${of(LAZURIO_AUTH_HOST)}' : '${of("")}';
          const use = () => {
            const root = document.documentElement;
            if (!root) return false;
            const xhtml = 'http://www.w3.org/1999/xhtml';
            const head = document.createElementNS(xhtml, 'head');
            const meta = document.createElementNS(xhtml, 'meta');
            meta.setAttribute('http-equiv', 'Content-Security-Policy');
            meta.setAttribute('content', policy);
            head.append(meta);
            root.prepend(head);
            head.remove();
            return true;
          };
          if (use()) return;
          new MutationObserver((_, observer) => {
            if (use()) observer.disconnect();
          }).observe(document, { childList: true });
        })();
        """
            .trimIndent()

    private fun quoted(names: List<String>): String = names.joinToString(",", "[", "]") { "'$it'" }
}
