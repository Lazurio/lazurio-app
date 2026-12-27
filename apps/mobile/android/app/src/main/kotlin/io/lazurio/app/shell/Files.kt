package io.lazurio.app.shell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import io.lazurio.app.R
import io.lazurio.app.pages.Destination
import io.lazurio.app.pages.destinationOf
import io.lazurio.app.tailnet.ProxyAccess
import io.lazurio.app.tailnet.Tailnet
import java.io.IOException
import java.util.concurrent.Executors
import okhttp3.Request
import okhttp3.Response

/** A file a page offers, as the web view describes it. */
class Download(
    val address: String,
    val userAgent: String,
    val disposition: String?,
    val type: String?,
)

/** Files between a page and the phone, each chosen or placed by the person in the system's picker. */
class Files(
    private val activity: ComponentActivity,
    private val tailnet: Tailnet,
    private val proxy: () -> ProxyAccess?,
) {
    private var waitingAnswer: ValueCallback<Array<Uri>>? = null
    private var waitingDownload: Download? = null
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "download") }

    private val chooser =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            waitingAnswer?.onReceiveValue(chosen(it))
            waitingAnswer = null
        }

    private val place =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            val download = waitingDownload
            waitingDownload = null
            val target = it.data?.data
            if (download != null && it.resultCode == Activity.RESULT_OK && target != null) {
                say(R.string.download_started)
                worker.execute { save(download, target) }
            }
        }

    fun choose(answer: ValueCallback<Array<Uri>>, wanted: WebChromeClient.FileChooserParams) {
        // A page's field stays blocked until its callback gets an answer, even an empty one.
        waitingAnswer?.onReceiveValue(null)
        waitingAnswer = answer
        val intent = wanted.createIntent()
        if (wanted.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        try {
            chooser.launch(intent)
        } catch (_: ActivityNotFoundException) {
            waitingAnswer = null
            answer.onReceiveValue(null)
        }
    }

    private fun chosen(result: ActivityResult): Array<Uri>? {
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) return null
        val several = data.clipData
        val chosen =
            if (several == null) listOfNotNull(data.data)
            else List(several.itemCount) { several.getItemAt(it).uri }
        // Whatever answers the picker could name a file of this very app, such as the node's state.
        return chosen
            .filter { it.scheme == ContentResolver.SCHEME_CONTENT }
            .toTypedArray()
            .takeIf { it.isNotEmpty() }
    }

    fun offer(download: Download) {
        // A blob: or data: file lives only inside the page. Fetching it needs a script in the page
        // that hands the bytes to the app, and pages have no way to the app.
        if (destinationOf(download.address) != Destination.Lazurio) {
            say(R.string.download_in_page)
            return
        }
        waitingDownload = download
        val intent =
            Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(download.type?.ifEmpty { null } ?: "application/octet-stream")
                .putExtra(
                    Intent.EXTRA_TITLE,
                    URLUtil.guessFileName(download.address, download.disposition, download.type),
                )
        try {
            place.launch(intent)
        } catch (_: ActivityNotFoundException) {
            waitingDownload = null
            say(R.string.download_failed)
        }
    }

    private fun save(download: Download, target: Uri) {
        val resolver = activity.contentResolver
        try {
            fetch(download).use { response ->
                val sink = resolver.openOutputStream(target, "wt") ?: throw IOException("no file")
                sink.use { response.body.byteStream().copyTo(it, BUFFER) }
            }
            activity.runOnUiThread { say(R.string.download_done) }
        } catch (_: IOException) {
            // A part of a file would look like the whole one.
            try {
                DocumentsContract.deleteDocument(resolver, target)
            } catch (_: Exception) {
                // The place does not let its files be deleted; the message says enough.
            }
            activity.runOnUiThread { say(R.string.download_failed) }
        }
    }

    /** Asks for the file as the page would, and checks every redirect as a page's. */
    private fun fetch(download: Download): Response {
        var address = download.address
        repeat(MAX_REDIRECTS) {
            if (destinationOf(address) != Destination.Lazurio) throw IOException("a foreign address")
            val access =
                if (tailnet.serves(address)) proxy() ?: throw IOException("no way into the network")
                else null
            val request =
                Request.Builder().url(address).header("User-Agent", download.userAgent)
            CookieManager.getInstance().getCookie(address)?.let { request.header("Cookie", it) }
            val response = fileClient(access).newCall(request.build()).execute()
            if (response.code == HTTP_OK) return response
            val next = response.header("Location")?.let(response.request.url::resolve)
            response.close()
            if (!response.isRedirect || next == null) throw IOException("no file")
            address = next.toString()
        }
        throw IOException("too many redirects")
    }

    private fun say(text: Int) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    fun close() {
        waitingAnswer?.onReceiveValue(null)
        waitingAnswer = null
        worker.shutdown()
    }

    private companion object {
        const val MAX_REDIRECTS = 5
        const val HTTP_OK = 200
        const val BUFFER = 64 * 1024
    }
}
