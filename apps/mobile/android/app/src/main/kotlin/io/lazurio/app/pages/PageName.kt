package io.lazurio.app.pages

/** The Environment's own services, by the first label of their host. */
enum class Service {
    Apps,
    Chat,
    Automations,
}

/** What the strip above the page says, from the page's address alone and never from the page. */
sealed interface PageName {
    data object Overview : PageName

    /** A page where the person signs in; the strip names the site that asks for the sign-in. */
    data class SignIn(val host: String) : PageName

    /** A service of an Environment. */
    data class OfService(val environment: String, val service: Service) : PageName

    /** A module's application, in an Environment or in production. */
    data class OfModule(val place: String, val module: String) : PageName

    data object Lazurio : PageName
}

private val SERVICES =
    mapOf(
        "launchpad" to Service.Apps,
        "t3code" to Service.Chat,
        "mausbot" to Service.Automations,
    )

private fun capitalised(label: String): String {
    val words = label.replace('-', ' ').trim()
    return if (words.isEmpty()) label else words.replaceFirstChar(Char::uppercaseChar)
}

/**
 * An Environment's name without the leading part its Organization's name starts with:
 * `lazurio-bob` of `lazurioexampleorganization` is Bob (apps/desktop/src/shared/environmentName.ts).
 */
internal fun environmentName(environment: String, organization: String): String {
    val parts = environment.split('-')
    val cut =
        (parts.size - 1 downTo 1).firstOrNull {
            organization.startsWith(parts.take(it).joinToString(""))
        } ?: 0
    return capitalised(parts.drop(cut).joinToString("-"))
}

fun pageNameOf(address: String): PageName {
    val parsed = WebAddress.parse(address)?.takeIf { it.https } ?: return PageName.Lazurio
    val name = parsed.host
    if (name == LAZURIO_AUTH_HOST || name == GITHUB_HOST) return PageName.SignIn(parsed.shownHost)
    if (name == OVERVIEW_HOST) return PageName.Overview
    val labels = name.split('.')
    if (name.endsWith(".lazurio.app") && labels.size == 4) {
        return PageName.OfModule(capitalised(labels[1]), capitalised(labels[0]))
    }
    if (!name.endsWith(".lazurio.io")) return PageName.Lazurio
    // <environment>.<organization>.lazurio.io is the Environment's own sign-in.
    if (labels.size == 4) return PageName.SignIn(parsed.shownHost)
    if (labels.size != 5) return PageName.Lazurio
    val environment = environmentName(labels[1], labels[2])
    val service = SERVICES[labels[0]]
    return if (service == null) {
        PageName.OfModule(environment, capitalised(labels[0]))
    } else {
        PageName.OfService(environment, service)
    }
}
