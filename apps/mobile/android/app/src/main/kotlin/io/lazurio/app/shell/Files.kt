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
import java.net.Authenticator
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.PasswordAuthentication
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.util.concurrent.Executors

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
            val connection = connect(download)
            try {
                val sink = resolver.openOutputStream(target, "wt") ?: throw IOException("no file")
                sink.use { file -> connection.inputStream.use { it.copyTo(file, BUFFER) } }
            } finally {
                connection.disconnect()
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
    private fun connect(download: Download): HttpURLConnection {
        var address = download.address
        repeat(MAX_REDIRECTS) {
            if (destinationOf(address) != Destination.Lazurio) throw IOException("a foreign address")
            val connection = open(address)
            connection.instanceFollowRedirects = false
            connection.connectTimeout = TIMEOUT_MILLIS
            connection.readTimeout = TIMEOUT_MILLIS
            connection.setRequestProperty("User-Agent", download.userAgent)
            CookieManager.getInstance().getCookie(address)?.let {
                connection.setRequestProperty("Cookie", it)
            }
            val status = connection.responseCode
            if (status == HttpURLConnection.HTTP_OK) return connection
            val next = connection.getHeaderField("Location")
            connection.disconnect()
            if (status !in 300..399 || next == null) throw IOException("no file")
            address =
                try {
                    URI(address).resolve(next).toString()
                } catch (error: IllegalArgumentException) {
                    throw IOException(error)
                } catch (error: java.net.URISyntaxException) {
                    throw IOException(error)
                }
        }
        throw IOException("too many redirects")
    }

    private fun open(address: String): HttpURLConnection {
        if (!tailnet.serves(address)) return URL(address).openConnection() as HttpURLConnection
        val access = proxy() ?: throw IOException("no way into the network")
        Authenticator.setDefault(OnlyOurProxy(access))
        val way = InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), access.port)
        return URL(address).openConnection(Proxy(Proxy.Type.HTTP, way)) as HttpURLConnection
    }

    /** Gives the proxy's password to the proxy and to no server that asks for one. */
    private class OnlyOurProxy(private val access: ProxyAccess) : Authenticator() {
        override fun getPasswordAuthentication(): PasswordAuthentication? =
            if (
                requestorType == RequestorType.PROXY &&
                    requestingPort == access.port &&
                    requestingSite?.isLoopbackAddress == true
            ) {
                PasswordAuthentication(access.username, access.password.toCharArray())
            } else {
                null
            }
    }

    private fun say(text: Int) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    fun close() {
        waitingAnswer?.onReceiveValue(null)
        waitingAnswer = null
        worker.shutdown()
    }

    private companion object {
        const val MAX_REDIRECTS = 5
        const val TIMEOUT_MILLIS = 30_000
        const val BUFFER = 64 * 1024
    }
}
