package io.lazurio.app.pages

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The cases both apps decide alike (packages/shared/navigation/cases.json). */
class NavigationCasesTest {
    private val cases =
        JSONObject(
            checkNotNull(javaClass.getResource("/cases.json")) { "the shared cases" }.readText()
        )

    private fun each(name: String, check: (JSONObject) -> Unit) {
        val entries: JSONArray = cases.getJSONArray(name)
        assertTrue("$name has cases", entries.length() > 0)
        for (index in 0 until entries.length()) check(entries.getJSONObject(index))
    }

    private fun frameOf(entry: JSONObject): Frame =
        when (val frame = entry.getString("frame")) {
            "main" -> Frame.Main
            "sub" -> Frame.Sub
            else -> error("unknown frame $frame")
        }

    @Test
    fun destinations() =
        each("destinations") {
            val address = it.getString("address")
            assertEquals(address, it.getString("opens"), destinationOf(address).name)
        }

    @Test
    fun frames() =
        each("frames") {
            assertEquals(
                it.toString(),
                it.getBoolean("allowed"),
                mayLoad(it.getBoolean("signingIn"), it.getString("address"), frameOf(it)),
            )
        }

    @Test
    fun windows() =
        each("windows") {
            assertEquals(
                it.toString(),
                it.getString("opens"),
                windowOpenOf(it.getBoolean("signingIn"), it.getString("address")).name,
            )
        }

    @Test
    fun navigations() =
        each("navigations") { case ->
            var tracked = Tracked()
            val steps = case.getJSONArray("steps")
            for (index in 0 until steps.length()) {
                val entry = steps.getJSONObject(index)
                val address = entry.getString("address")
                val outcome =
                    step(
                        tracked,
                        when (val name = entry.getString("step")) {
                            "Start" -> NavigationStep.Start(address, frameOf(entry))
                            "Navigate" -> NavigationStep.Navigate(address, frameOf(entry))
                            "Redirect" -> NavigationStep.Redirect(address, frameOf(entry))
                            "Show" -> NavigationStep.Show(address)
                            "ShowError" -> NavigationStep.ShowError(address)
                            else -> error("unknown step $name")
                        },
                    )
                tracked = outcome.tracked
                val refusal =
                    if (entry.isNull("signInRefusal")) null else entry.getString("signInRefusal")
                val where = "${case.getString("name")}, step $index: $entry"
                assertEquals(where, entry.getBoolean("allowed"), outcome.allowed)
                assertEquals(where, entry.getBoolean("signingIn"), tracked.signingIn)
                assertEquals(where, entry.getBoolean("signInEnded"), outcome.signInEnded)
                assertEquals(where, refusal, outcome.signInRefusal?.name?.lowercase())
            }
        }
}
