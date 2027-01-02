package io.lazurio.app.trial

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.webkit.WebView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import io.lazurio.app.BuildConfig
import io.lazurio.app.R

/** „Výsledek zkoušky“: the record as a text, and a button that shares the same text. */
class TrialActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContentView(R.layout.trial)
        findViewById<View>(R.id.trial_window).setOnApplyWindowInsetsListener { view, insets ->
            val edges =
                insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
                )
            view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
            WindowInsets.CONSUMED
        }
        findViewById<View>(R.id.trial_back).setOnClickListener { finish() }
        findViewById<View>(R.id.trial_share).setOnClickListener {
            val share =
                Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, findViewById<TextView>(R.id.trial_text).text.toString())
            startActivity(Intent.createChooser(share, getString(R.string.trial_title)))
        }
    }

    override fun onStart() {
        super.onStart()
        val record = (application as TrialApplication).record
        findViewById<TextView>(R.id.trial_text).text =
            TrialReport(device(), record.entries(), record.lastByte()).text()
    }

    private fun device() =
        TrialDevice(
            model = "${Build.MANUFACTURER} ${Build.MODEL}",
            android = "${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})",
            webView = WebView.getCurrentWebViewPackage()?.versionName ?: "neznámé",
            app = BuildConfig.VERSION_NAME,
        )
}
