package io.lazurio.app.shell

import io.lazurio.app.tailnet.Device
import io.lazurio.app.tailnet.NodeFailure
import io.lazurio.app.tailnet.Tailnets
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenTest {
    private val listed =
        Tailnets(signedOut = false, listed = true, problem = null, all = emptyList())
    private val stopped = NodeFailure.Stopped

    private fun check(
        expected: Screen,
        page: PageState,
        library: NodeFailure? = null,
        online: Boolean = true,
    ) = assertEquals("$page $library", expected, screenOf(page, listed, null, library, online))

    /** The screens both phones show alike (packages/shared/networks/phone-cases.json). */
    @Test
    fun `the shared cases of several networks`() {
        val file = checkNotNull(javaClass.getResource("/phone-cases.json")) { "the shared cases" }
        val cases = JSONObject(file.readText()).getJSONArray("screens")
        assertTrue(cases.length() > 0)
        for (index in 0 until cases.length()) {
            val case = cases.getJSONObject(index)
            val tailnets = case.optJSONObject("networks")?.let(Tailnets::parse)
            val of = case.getString("page").substringAfter(" ", "")
            val tailnet = tailnets?.of("https://t3code.bob.$of.lazurio.io/")
            val page =
                when (val name = case.getString("page").substringBefore(" ")) {
                    "loading" -> PageState.Loading
                    "shown" -> PageState.Shown
                    "signIn" -> PageState.SignIn
                    "unreachable" -> PageState.Failed("t3code.example", PageFailure.Unreachable)
                    "timeout" -> PageState.Failed("t3code.example", PageFailure.Timeout)
                    else -> error("unknown page $name")
                }
            val problem = Device.Problem.entries.find { it.word == case.optString("problem") }
            val screen =
                when (val name = case.getString("screen")) {
                    "none" -> Screen.None
                    "loading" -> Screen.Loading
                    "connecting" -> Screen.Connecting
                    "signIn" -> Screen.SignIn
                    "offline" -> Screen.Offline
                    "connect" -> Screen.Connect(problem, tailnet?.name)
                    "waiting" -> Screen.WaitingForEnvironment(tailnet!!.device, tailnet.name)
                    "networkFailed" -> Screen.NetworkFailed(NodeFailure.Key, tailnet!!.name)
                    "pageFailed" ->
                        Screen.PageFailed("t3code.example", PageFailure.Unreachable)
                    else -> error("unknown screen $name")
                }
            val online = case.optBoolean("online", true)
            assertEquals(
                case.getString("name"),
                screen,
                screenOf(page, tailnets, tailnet, null, online),
            )
        }
    }

    @Test
    fun `a shown page stays when the phone goes offline or the library ends`() {
        check(Screen.None, PageState.Shown, online = false)
        check(Screen.None, PageState.Shown, stopped)
    }

    @Test
    fun `a page that needs a sign-in waits for the person`() {
        check(Screen.SignIn, PageState.SignIn)
        check(Screen.Offline, PageState.SignIn, online = false)
        // Nobody could sign in without the library.
        check(Screen.NetworkFailed(stopped, null), PageState.SignIn, stopped)
    }

    @Test
    fun `a page of the internet fails for its own reason`() =
        check(
            Screen.PageFailed("dashboard.example", PageFailure.Timeout),
            PageState.Failed("dashboard.example", PageFailure.Timeout),
        )

    @Test
    fun `a library that never started is no endless loading`() {
        check(Screen.Loading, PageState.Loading)
        check(Screen.NetworkFailed(NodeFailure.Key, null), PageState.Loading, NodeFailure.Key)
        assertEquals(
            Screen.NetworkFailed(NodeFailure.Key, null),
            screenOf(PageState.Loading, null, null, NodeFailure.Key, online = true),
        )
    }

    @Test
    fun `a refused sign-in keeps its own screen`() =
        check(
            Screen.SignInAtProvider("accounts.example"),
            PageState.SignInAtProvider("accounts.example"),
        )
}
