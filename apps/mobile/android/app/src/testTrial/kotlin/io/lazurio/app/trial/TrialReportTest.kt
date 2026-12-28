package io.lazurio.app.trial

import io.lazurio.app.trial.TrialEntry.Kind
import io.lazurio.app.trial.TrialEntry.Number
import io.lazurio.app.trial.TrialEntry.Word
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TrialReportTest {
    private val device = TrialDevice("Maker Model 1", "16 (API 36)", "143.0.1", "0.1.0-trial.7")

    // 2026-12-27 10:00:00 UTC
    private val ten = 1_798_365_600_000L

    private fun answered(mark: Long, after: Long, vararg words: Word) =
        TrialEntry(
            mark + after,
            Kind.Answered,
            mapOf(Number.Mark to mark, Number.AfterMillis to after),
            words.toSet(),
        )

    @Test
    fun `a return says how long the app was away and when the first data came`() {
        val mark = ten + 900_000
        val text =
            TrialReport(
                    device,
                    listOf(
                        TrialEntry(
                            ten,
                            Kind.Left,
                            mapOf(
                                Number.MemoryKb to 204_800,
                                Number.BatteryPercent to 80,
                                Number.ChargeMicroampHours to 4_000_000,
                            ),
                            setOf(Word.Wifi),
                        ),
                        TrialEntry(
                            mark,
                            Kind.Returned,
                            mapOf(
                                Number.Mark to mark,
                                Number.AwayMillis to 900_000,
                                Number.SleptMillis to 840_000,
                                Number.MemoryKb to 102_400,
                                Number.BatteryPercent to 79,
                                Number.ChargeMicroampHours to 3_960_000,
                            ),
                            setOf(Word.Mobile),
                        ),
                        answered(mark, 2_400, Word.OldConnection, Word.Relay),
                        answered(mark, 840, Word.NewConnection, Word.Direct),
                        TrialEntry(mark + 9, Kind.DialFailed, mapOf(Number.Mark to mark)),
                        TrialEntry(mark + 10, Kind.OldClosed, mapOf(Number.Mark to mark)),
                    ),
                    lastByte = mark + 2_400,
                )
                .text()
        assertTrue(
            text,
            "27. 12. 10:15:00, pryč 15 min 0 s, z toho spánek telefonu 14 min 0 s, mobilní data: " +
                "první data za 0,8 s (nové spojení, přímo), 2,4 s (staré spojení, přes přeposílání); " +
                "nepodařená spojení: 1; zavřená stará spojení: 1" in text,
        )
        assertTrue(text, "1×, medián 0,8 s, nejdéle 0,8 s" in text)
        assertTrue(text, "Poslední přijatý bajt z Prostředí: 2026-12-27 10:15:02.400" in text)
        assertTrue(text, "paměť 200 MB → 100 MB, baterie 80 % → 79 %, spotřeba 40 mAh" in text)
    }

    @Test
    fun `a return without new data says so`() {
        val text =
            TrialReport(
                    device,
                    listOf(TrialEntry(ten, Kind.Returned, mapOf(Number.Mark to ten))),
                    lastByte = null,
                )
                .text()
        assertTrue(text, "bez sítě: bez nových dat" in text)
        assertTrue(text, "zatím nic nenaměřeno" in text)
        assertTrue(text, "Prostředí: zatím žádný" in text)
    }

    @Test
    fun `a return says what the app's own attempt found and when the safety net acted`() {
        fun library(kind: String, after: Long) =
            JSONObject().put("kind", kind).put("mark", ten).put("ms", after).let {
                TrialEntry.ofLibrary(it, ten + after)
            }
        fun report(vararg found: TrialEntry?) =
            TrialReport(
                    device,
                    listOf(TrialEntry(ten, Kind.Returned, mapOf(Number.Mark to ten))) +
                        found.filterNotNull(),
                    lastByte = null,
                )
                .text()
        report(library("reached", 640)).let {
            assertTrue(it, "bez nových dat; vlastní pokus App: spojení za 0,6 s" in it)
            assertTrue(it, "Pojistka zasáhla: 0×" in it)
        }
        report(library("renewed", 10_050), library("reached", 14_400)).let {
            assertTrue(it, "; POJISTKA: uzel spuštěn znovu za 10,1 s, spojení za 14,4 s" in it)
            assertTrue(it, "Pojistka zasáhla: 1×" in it)
        }
        report(library("renewed", 10_050)).let {
            assertTrue(it, "; POJISTKA: uzel spuštěn znovu za 10,1 s, spojení ani potom" in it)
        }
    }

    @Test
    fun `an entry survives its line`() {
        val entry =
            TrialEntry(ten, Kind.Left, mapOf(Number.BatteryPercent to 5), setOf(Word.Wifi, Word.Charging))
        assertEquals(entry, TrialEntry.ofLine(entry.toLine()))
        assertNull(TrialEntry.ofLine(entry.toLine().dropLast(5)))
        assertNull(TrialEntry.ofLine(entry.toLine().replace("Wifi", "attacker.example")))
    }

    /** The library's lines and the record's file cannot carry any text into the shared report. */
    @Test
    fun `no address, name or link gets into the report`() {
        val secrets =
            listOf(
                "t3code.bob.exampleorganization.lazurio.io",
                "https://headscale.exampleorganization.lazurio.io/register/abc123",
                "100.64.0.7",
                "fd7a:115c:a1e0::1",
                "someone@attacker.example",
            )
        val entries =
            secrets.flatMap { secret ->
                listOfNotNull(
                    TrialEntry.ofLibrary(
                        JSONObject()
                            .put("kind", "answer")
                            .put("mark", ten)
                            .put("ms", 12)
                            .put("path", secret)
                            .put("address", secret),
                        ten,
                    ),
                    TrialEntry.ofLibrary(JSONObject().put("kind", secret), ten),
                    TrialEntry.ofLibrary(
                        JSONObject().put("kind", "dial_failed").put("error", secret).put("ms", secret),
                        ten,
                    ),
                )
            } + TrialEntry(ten, Kind.Returned, mapOf(Number.Mark to ten))
        // Even a model that is a link loses what makes it one.
        val named = secrets.map { device.copy(model = it, webView = it) } + device
        for (candidate in named) {
            val text = TrialReport(candidate, entries.mapNotNull { TrialEntry.ofLine(it.toLine()) }, ten).text()
            assertFalse(text, "://" in text)
            assertFalse(text, "@" in text)
            assertFalse(text, "::" in text)
            if (candidate == device) {
                for (secret in secrets) assertFalse("$secret in $text", secret in text)
                assertFalse(text, "lazurio.io" in text)
                assertFalse(text, Regex("\\d+\\.\\d+\\.\\d+\\.\\d+").containsMatchIn(text))
            }
        }
    }
}
