package io.lazurio.app.pages

/** What a page is to the app, from its address alone and never from the page. */
sealed interface PageName {
    data object Overview : PageName

    /** A page where the person signs in; the strip above it names the site that asks for it. */
    data class SignIn(val host: String) : PageName

    data object Lazurio : PageName
}

fun pageNameOf(address: String): PageName {
    val parsed = WebAddress.parse(address)?.takeIf { it.https } ?: return PageName.Lazurio
    val name = parsed.host
    return when {
        name == OVERVIEW_HOST -> PageName.Overview
        name == LAZURIO_AUTH_HOST || name == GITHUB_HOST -> PageName.SignIn(parsed.shownHost)
        // <environment>.<organization>.lazurio.io is the Environment's own sign-in.
        name.endsWith(".lazurio.io") && name.count { it == '.' } == 3 ->
            PageName.SignIn(parsed.shownHost)
        else -> PageName.Lazurio
    }
}
