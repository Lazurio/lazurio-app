package io.lazurio.app.trial

import android.app.ApplicationExitInfo
import io.lazurio.app.trial.TrialEntry.Kind
import io.lazurio.app.trial.TrialEntry.Number
import io.lazurio.app.trial.TrialEntry.Word
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/** The phone and the versions the trial ran on. */
data class TrialDevice(
    val model: String,
    val android: String,
    val webView: String,
    val app: String,
)

/** The trial's result as a text a person reads and shares. All times are UTC. */
class TrialReport(
    private val device: TrialDevice,
    private val entries: List<TrialEntry>,
    private val lastByte: Long?,
) {
    fun text(): String =
        listOfNotNull(
                head(),
                summary(),
                section("Návraty do App", moments(Kind.Returned).map(::returned)),
                section("Spuštění App", moments(Kind.Launched).map(::launched)),
                section("Změny sítě", entries.filter { it.kind == Kind.NetworkChanged }.map(::network)),
                section("Ukončení App systémem nebo člověkem", entries.filter { it.kind == Kind.Ended }.map(::ended)),
                section("Paměť a baterie při odchodu a návratu", rests()),
                section("Uzel v síti", entries.filter { it.kind == Kind.Node }.map(::node)),
                failures(),
            )
            .joinToString("\n\n")

    private fun head(): String =
        listOf(
                "Výsledek zkoušky Lazurio App",
                "Telefon: ${plain(device.model)}",
                "Android: ${plain(device.android)}",
                "WebView: ${plain(device.webView)}",
                "App: ${plain(device.app)}",
                "Všechny časy jsou v UTC.",
            )
            .joinToString("\n")

    private fun summary(): String {
        val times = moments(Kind.Returned).mapNotNull { first(it)?.numbers?.get(Number.AfterMillis) }
        val measured =
            if (times.isEmpty()) {
                "První data po návratu: zatím nic nenaměřeno"
            } else {
                val sorted = times.sorted()
                "První data po návratu: ${times.size}×, medián ${seconds(sorted[sorted.size / 2])}, " +
                    "nejdéle ${seconds(sorted.last())}"
            }
        val byte = lastByte?.let { STAMP_MILLIS.format(Instant.ofEpochMilli(it)) } ?: "zatím žádný"
        val renewed = entries.count { it.kind == Kind.Renewed }
        return "$measured\nPojistka zasáhla: $renewed×\nPoslední přijatý bajt z Prostředí: $byte"
    }

    private fun section(title: String, lines: List<String>): String? {
        if (lines.isEmpty()) return null
        val left = lines.size - MOST_LINES
        val note = if (left > 0) listOf("(starších záznamů: $left)") else emptyList()
        return (listOf(title) + note + lines.takeLast(MOST_LINES).map { "• $it" }).joinToString("\n")
    }

    private fun moments(kind: Kind) = entries.filter { it.kind == kind && it.mark != null }

    private fun of(moment: TrialEntry, kind: Kind) =
        entries.filter { it.kind == kind && it.mark == moment.mark }

    private fun first(moment: TrialEntry): TrialEntry? =
        of(moment, Kind.Answered).minByOrNull { it.numbers[Number.AfterMillis] ?: Long.MAX_VALUE }

    /** When the first data came after the moment, on which connection and which way. */
    private fun answers(moment: TrialEntry): String {
        val answers = of(moment, Kind.Answered).sortedBy { it.numbers[Number.AfterMillis] }
        val parts =
            answers.map {
                val after = seconds(it.numbers[Number.AfterMillis] ?: 0)
                val connection =
                    if (Word.OldConnection in it.words) "staré spojení" else "nové spojení"
                "$after ($connection, ${path(it)})"
            }
        val failed = of(moment, Kind.DialFailed).size
        val closed = of(moment, Kind.OldClosed).size
        return listOfNotNull(
                if (parts.isEmpty()) "bez nových dat" else "první data za " + parts.joinToString(", "),
                "nepodařená spojení: $failed".takeIf { failed > 0 },
                "zavřená stará spojení: $closed".takeIf { closed > 0 },
            )
            .joinToString("; ")
    }

    private fun path(entry: TrialEntry): String =
        when {
            Word.Direct in entry.words -> "přímo"
            Word.Relay in entry.words || Word.PeerRelay in entry.words -> "přes přeposílání"
            else -> "cesta neznámá"
        }

    private fun returned(entry: TrialEntry): String {
        val away = duration(entry.numbers[Number.AwayMillis] ?: 0)
        val slept = duration(entry.numbers[Number.SleptMillis] ?: 0)
        return "${stamp(entry)}, pryč $away, z toho spánek telefonu $slept, ${networkOf(entry)}: " +
            answers(entry) + safetyNet(entry)
    }

    /** What the app's own attempt after the return found. */
    private fun safetyNet(moment: TrialEntry): String {
        fun after(kind: Kind) =
            of(moment, kind).firstOrNull()?.let { seconds(it.numbers[Number.AfterMillis] ?: 0) }
        val reached = after(Kind.Reached)
        val renewed = after(Kind.Renewed)
        return when {
            renewed != null ->
                "; POJISTKA: uzel spuštěn znovu za $renewed, " +
                    if (reached != null) "spojení za $reached" else "spojení ani potom"
            reached != null -> "; vlastní pokus App: spojení za $reached"
            else -> ""
        }
    }

    private fun launched(entry: TrialEntry): String {
        val away = entry.numbers[Number.AwayMillis]?.let { ", od odchodu ${duration(it)}" }.orEmpty()
        return "${stamp(entry)}$away, ${networkOf(entry)}: ${answers(entry)}"
    }

    private fun network(entry: TrialEntry): String {
        val answer = if (entry.mark == null) "" else ": ${answers(entry)}"
        return "${stamp(entry)}, ${networkOf(entry)}$answer"
    }

    private fun networkOf(entry: TrialEntry): String =
        when {
            Word.Wifi in entry.words -> "Wi-Fi"
            Word.Mobile in entry.words -> "mobilní data"
            Word.OtherNetwork in entry.words -> "jiná síť"
            else -> "bez sítě"
        }

    private fun ended(entry: TrialEntry): String {
        val code = entry.numbers[Number.Code] ?: 0
        val reason =
            when (code.toInt()) {
                ApplicationExitInfo.REASON_EXIT_SELF -> "App skončila sama"
                ApplicationExitInfo.REASON_SIGNALED -> "ukončena signálem"
                ApplicationExitInfo.REASON_LOW_MEMORY -> "telefonu došla paměť"
                ApplicationExitInfo.REASON_CRASH -> "pád App"
                ApplicationExitInfo.REASON_CRASH_NATIVE -> "pád síťové části"
                ApplicationExitInfo.REASON_ANR -> "App neodpovídala"
                ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "příliš velká spotřeba"
                ApplicationExitInfo.REASON_USER_REQUESTED -> "ukončil ji člověk"
                ApplicationExitInfo.REASON_FREEZER -> "ukončena ve zmrazení"
                ApplicationExitInfo.REASON_PACKAGE_UPDATED -> "aktualizace App"
                else -> "jiný důvod"
            }
        return "${stamp(entry)}, $reason (kód $code)"
    }

    /** Each departure with the return or the launch that followed. */
    private fun rests(): List<String> {
        val lines = mutableListOf<String>()
        var left: TrialEntry? = null
        for (entry in entries) {
            when (entry.kind) {
                Kind.Left -> left = entry
                Kind.Returned,
                Kind.Launched -> {
                    left?.let { lines += "${stamp(it)}: ${rest(it, entry)}" }
                    left = null
                }
                else -> Unit
            }
        }
        return lines
    }

    private fun rest(left: TrialEntry, back: TrialEntry): String {
        fun of(entry: TrialEntry, number: Number) = entry.numbers[number]
        val memory = "paměť ${megabytes(left)} → ${megabytes(back)}"
        val percent =
            "baterie ${of(left, Number.BatteryPercent)} % → ${of(back, Number.BatteryPercent)} %"
        val before = of(left, Number.ChargeMicroampHours) ?: 0
        val after = of(back, Number.ChargeMicroampHours) ?: 0
        // A phone without the counter reports nothing or the smallest number there is.
        val used = if (before > 0 && after > 0) ", spotřeba ${(before - after) / 1000} mAh" else ""
        val charging =
            if (Word.Charging in left.words || Word.Charging in back.words) ", nabíjení" else ""
        return "$memory, $percent$used$charging"
    }

    private fun megabytes(entry: TrialEntry) = "${(entry.numbers[Number.MemoryKb] ?: 0) / 1024} MB"

    private fun node(entry: TrialEntry): String {
        val state =
            when {
                Word.Running in entry.words -> "připojený"
                Word.NeedsSignIn in entry.words -> "čeká na přihlášení"
                Word.Failed in entry.words -> "selhal"
                else -> "startuje"
            }
        return "${stamp(entry)}, $state"
    }

    private fun failures(): String {
        val pages = entries.filter { it.kind == Kind.PageFailed }
        val codes =
            pages.groupingBy { it.numbers[Number.Code] ?: 0 }.eachCount().entries.joinToString(", ") {
                "kód ${it.key}: ${it.value}×"
            }
        return listOf(
                "Selhání",
                "• nepodařená spojení s Prostředím: ${entries.count { it.kind == Kind.DialFailed }}",
                "• nenačtené stránky: ${pages.size}" + if (pages.isEmpty()) "" else " ($codes)",
                "• konce procesu stránky: ${entries.count { it.kind == Kind.PageProcessGone }}",
            )
            .joinToString("\n")
    }

    companion object {
        private const val MOST_LINES = 40
        private val STAMP = DateTimeFormatter.ofPattern("d. M. HH:mm:ss").withZone(ZoneOffset.UTC)
        private val STAMP_MILLIS =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss.SSS").withZone(ZoneOffset.UTC)

        private fun stamp(entry: TrialEntry) = STAMP.format(Instant.ofEpochMilli(entry.at))

        /** A maker may write anything into its model's name; only letters of a name pass. */
        private fun plain(text: String) =
            text.replace(Regex("[^\\p{L}\\p{N} ._()+-]"), "").take(60)

        fun seconds(millis: Long): String = String.format(Locale.forLanguageTag("cs"), "%.1f s", millis / 1000.0)

        fun duration(millis: Long): String {
            val all = millis / 1000
            val (hours, minutes, seconds) = Triple(all / 3600, all / 60 % 60, all % 60)
            return when {
                hours > 0 -> "$hours h $minutes min"
                minutes > 0 -> "$minutes min $seconds s"
                else -> "$seconds s"
            }
        }
    }
}
