package io.lazurio.app.shell

import java.io.File
import java.io.IOException

/**
 * The page the app was left on, for its next start, also after the person ended the app: Android
 * itself keeps such a thing only while it may bring the window back.
 */
class LastPlace(private val file: File) {
    fun read(): String? =
        try {
            file.readText().ifEmpty { null }
        } catch (_: IOException) {
            null
        }

    /** Without it the app only starts at the Overview, so a full disk is no failure. */
    fun keep(address: String) {
        val next = File(file.path + ".new")
        try {
            next.writeText(address)
            next.renameTo(file)
        } catch (_: IOException) {
            next.delete()
        }
    }

    fun forget() {
        file.delete()
    }
}
