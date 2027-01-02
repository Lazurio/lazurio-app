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
 * policy, also for redirects. So every page the app shows, Lazurio's and those of a sign-in at GitHub,
 * gets one more policy before its first script runs, which the page cannot take back. It gives the page
 * no way to the app.
 *
 * The policy also stops a form that leads to another site directly, before the app hears of it. The
 * script then asks for that address as a link would, so the app's rules decide on it as before.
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
        // A sign-in's pages go on at GitHub or come back to Lazurio, and need no frame.
        if (host == GITHUB_HOST) return "frame-src 'none'; form-action https://$GITHUB_HOST $own"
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
          const signIn = host === '$GITHUB_HOST';
          if (location.protocol !== 'https:' || !(ours || signIn)) return;
          const lead = (form) => {
            try { return new URL(form.getAttribute('action') ?? '', document.baseURI); } catch { return null; }
          };
          // Only a form of this very page that itself names the other site, never what a server made of it.
          if (window === top) addEventListener('securitypolicyviolation', (event) => {
            if (event.effectiveDirective !== 'form-action') return;
            const stopped = event.blockedURI;
            const form = [...document.querySelectorAll('form')].reverse().find((candidate) => {
              const address = lead(candidate);
              const inside = ['', '_self', '_top', '_blank'].includes(candidate.getAttribute('target') ?? '');
              return inside && address && address.origin !== location.origin &&
                (stopped === address.origin || stopped.split('?')[0] === address.href.split(/[?#]/)[0]);
            });
            if (form) location.href = stopped.startsWith(lead(form).href.split('#')[0]) ? stopped : lead(form).href;
          }, true);
          const policy = signIn ? "${of(GITHUB_HOST)}"
            : host === '$LAZURIO_AUTH_HOST' ? "${of(LAZURIO_AUTH_HOST)}" : "${of("")}";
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
