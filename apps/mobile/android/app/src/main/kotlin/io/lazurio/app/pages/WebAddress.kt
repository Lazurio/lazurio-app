package io.lazurio.app.pages

/**
 * An http or https address in the form the web view reports it. The web view gives every address
 * already in one canonical form, so whatever is not in that form did not come from a page's load,
 * and nothing here guesses what it could mean: [parse] gives null and the address opens nowhere.
 */
class WebAddress
private constructor(
    val https: Boolean,
    /** In lower case, without the root's dot. */
    val host: String,
    /** Null for the scheme's own port. */
    val port: Int?,
    val path: String,
    val hasCredentials: Boolean,
) {
    /** The address's host as people read it, with the port when it is not the usual one. */
    val shownHost: String
        get() = if (port == null) host else "$host:$port"

    companion object {
        private val WHOLE = Regex("(?i)(https?)://([^/?#]+)(/[^?#]*)?(\\?[^#]*)?(#.*)?")
        private val HOST = Regex("[a-z0-9_-]+(\\.[a-z0-9_-]+)*\\.?")
        private val ADDRESS_6 = Regex("\\[[0-9a-f:.]+]")
        private val DOT_SEGMENT = Regex("(?i)(\\.|%2e){1,2}")

        fun parse(address: String): WebAddress? {
            if (address.any { it <= ' ' || it == '\\' || it == '\u007f' }) return null
            val (scheme, authority, path) = WHOLE.matchEntire(address)?.destructured ?: return null
            val https = scheme.equals("https", ignoreCase = true)
            val at = authority.lastIndexOf('@')
            val place = authority.substring(at + 1).lowercase()
            val colon = if (place.endsWith("]")) -1 else place.lastIndexOf(':')
            val host = if (colon == -1) place else place.substring(0, colon)
            if (!HOST.matches(host) && !ADDRESS_6.matches(host)) return null
            val port =
                if (colon == -1) {
                    null
                } else {
                    val digits = place.substring(colon + 1)
                    if (digits.isEmpty() || digits.any { it !in '0'..'9' }) return null
                    digits.toIntOrNull()?.takeIf { it in 1..65535 } ?: return null
                }
            if (path.split('/').any(DOT_SEGMENT::matches)) return null
            return WebAddress(
                https = https,
                host = host.removeSuffix("."),
                port = port.takeIf { it != if (https) 443 else 80 },
                path = path.ifEmpty { "/" },
                hasCredentials = at != -1,
            )
        }

        /** An https address on the scheme's port and without credentials, or null. */
        fun plainHttps(address: String): WebAddress? =
            parse(address)?.takeIf { it.https && it.port == null && !it.hasCredentials }
    }
}

/** The domain itself or a name below it, never a look-alike such as `evil-lazurio.io`. */
internal fun isUnder(name: String, domain: String): Boolean =
    name == domain || name.endsWith(".$domain")
