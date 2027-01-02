package io.lazurio.app.shell

import io.lazurio.app.tailnet.Device
import io.lazurio.app.tailnet.NodeFailure
import io.lazurio.app.tailnet.NodeStatus
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenTest {
    private val signIn = NodeStatus.NeedsSignIn
    private val stopped = NodeStatus.Failed(NodeFailure.Stopped)
    private val unreachable =
        PageState.Failed("t3code.example", PageFailure.Unreachable, inNetwork = true)

    private fun check(
        expected: Screen,
        page: PageState,
        node: NodeStatus,
        device: Device = Device(),
        online: Boolean = true,
        firstRun: Boolean = false,
    ) = assertEquals("$page $node", expected, screenOf(page, node, device, online, firstRun))

    @Test
    fun `the first run leads from connecting to the sign-in and to the page`() {
        check(Screen.Connecting, PageState.Loading, NodeStatus.Starting, firstRun = true)
        check(Screen.Connecting, PageState.Shown, NodeStatus.Starting, firstRun = true)
        check(Screen.Offline, PageState.Loading, NodeStatus.Starting, online = false, firstRun = true)
        check(Screen.SignIn, PageState.Shown, signIn, Device(step = Device.Step.SignIn), firstRun = true)
        check(Screen.None, PageState.Shown, NodeStatus.Running, firstRun = true)
    }

    @Test
    fun `a shown page stays when the phone goes offline or the node starts again`() {
        check(Screen.None, PageState.Shown, NodeStatus.Running, online = false)
        check(Screen.None, PageState.Shown, NodeStatus.Starting)
        check(Screen.None, PageState.Shown, stopped)
    }

    @Test
    fun `a page that needs a sign-in waits for the person`() {
        check(Screen.SignIn, PageState.SignIn, NodeStatus.Running)
        check(Screen.SignIn, PageState.SignIn, NodeStatus.Starting)
        check(Screen.Connecting, PageState.SignIn, NodeStatus.Starting, firstRun = true)
        check(Screen.Offline, PageState.SignIn, NodeStatus.Running, online = false)
        // Nobody could sign in without the library.
        check(Screen.NetworkFailed(NodeFailure.Stopped), PageState.SignIn, stopped)
    }

    @Test
    fun `an Environment that fails says what it waits for`() {
        check(Screen.Offline, unreachable, NodeStatus.Running, online = false)
        check(Screen.Connecting, unreachable, NodeStatus.Starting)
        check(Screen.WaitingForEnvironment(Device()), unreachable, NodeStatus.Running)
        check(
            Screen.WaitingForEnvironment(Device()),
            unreachable.copy(reason = PageFailure.Timeout),
            NodeStatus.Running,
        )
        check(Screen.NetworkFailed(NodeFailure.Stopped), unreachable, stopped)
        check(
            Screen.PageFailed("t3code.example", PageFailure.Certificate),
            unreachable.copy(reason = PageFailure.Certificate),
            NodeStatus.Running,
        )
    }

    @Test
    fun `a page of the internet fails for its own reason`() =
        check(
            Screen.PageFailed("dashboard.example", PageFailure.Timeout),
            PageState.Failed("dashboard.example", PageFailure.Timeout, inNetwork = false),
            NodeStatus.Starting,
        )

    @Test
    fun `a library that never started is no endless loading`() {
        check(Screen.Loading, PageState.Loading, NodeStatus.Running)
        check(Screen.NetworkFailed(NodeFailure.Key), PageState.Loading, NodeStatus.Failed(NodeFailure.Key))
    }

    /** The screens both phones show alike (packages/shared/registration/phone-cases.json). */
    @Test
    fun `the shared cases of a registration`() {
        val file = checkNotNull(javaClass.getResource("/phone-cases.json")) { "the shared cases" }
        val cases = JSONObject(file.readText()).getJSONArray("screens")
        assertTrue(cases.length() > 0)
        for (index in 0 until cases.length()) {
            val case = cases.getJSONObject(index)
            val device = Device.parse(case.optJSONObject("device") ?: JSONObject())
            val problem = Device.Problem.entries.find { it.word == case.optString("problem") }
            val page =
                when (val name = case.getString("page")) {
                    "loading" -> PageState.Loading
                    "shown" -> PageState.Shown
                    "signIn" -> PageState.SignIn
                    "unreachable" -> unreachable
                    "timeout" -> unreachable.copy(reason = PageFailure.Timeout)
                    else -> error("unknown page $name")
                }
            val node =
                when (val name = case.getString("node")) {
                    "needsSignIn" -> NodeStatus.NeedsSignIn
                    "running" -> NodeStatus.Running
                    else -> error("unknown node $name")
                }
            val screen =
                when (val name = case.getString("screen")) {
                    "none" -> Screen.None
                    "connecting" -> Screen.Connecting
                    "signIn" -> Screen.SignIn
                    "offline" -> Screen.Offline
                    "connect" -> Screen.Connect(problem)
                    "waiting" -> Screen.WaitingForEnvironment(device)
                    else -> error("unknown screen $name")
                }
            val online = case.optBoolean("online", true)
            assertEquals(case.getString("name"), screen, screenOf(page, node, device, online, false))
        }
    }

    @Test
    fun `a refused sign-in keeps its own screen`() =
        check(Screen.SignInAtProvider("accounts.example"), PageState.SignInAtProvider("accounts.example"), signIn)
}
