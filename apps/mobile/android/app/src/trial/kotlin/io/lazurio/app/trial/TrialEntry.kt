package io.lazurio.app.trial

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * One line of the trial's record: a time, numbers and words of this file. There is no place for any
 * other text, so an address, a name or content cannot get in, neither from the app nor from the
 * library, whose lines pass through [ofLibrary].
 */
data class TrialEntry(
    /** Milliseconds since 1970, UTC. */
    val at: Long,
    val kind: Kind,
    val numbers: Map<Number, Long> = emptyMap(),
    val words: Set<Word> = emptySet(),
) {
    enum class Kind {
        /** The process started because the person opened the app. */
        Launched,
        /** How an earlier process ended, as the system tells it. */
        Ended,
        Left,
        Returned,
        NetworkChanged,
        /** The first data from an Environment after something new was sent. */
        Answered,
        /** The node could not reach an Environment. */
        DialFailed,
        /** A connection from before the moment closed. */
        OldClosed,
        /** The library's own attempt after a return reached the Environment. */
        Reached,
        /** The safety net: the attempt failed and the library started the node again. */
        Renewed,
        Node,
        PageFailed,
        PageProcessGone,
    }

    enum class Number {
        /** The moment an entry belongs to, by its time. */
        Mark,
        /** How long after the moment. */
        AfterMillis,
        AwayMillis,
        SleptMillis,
        /** ApplicationExitInfo.REASON_…, or WebViewClient.ERROR_…. */
        Code,
        MemoryKb,
        BatteryPercent,
        ChargeMicroampHours,
    }

    enum class Word {
        Wifi,
        Mobile,
        OtherNetwork,
        NoNetwork,
        Charging,
        OldConnection,
        NewConnection,
        Direct,
        Relay,
        PeerRelay,
        UnknownPath,
        Starting,
        NeedsSignIn,
        Running,
        Failed,
        Crashed,
    }

    val mark: Long?
        get() = numbers[Number.Mark]

    fun toLine(): String =
        JSONObject()
            .put("at", at)
            .put("kind", kind.name)
            .put("numbers", JSONObject(numbers.mapKeys { it.key.name }))
            .put("words", JSONArray(words.map(Word::name)))
            .toString()

    companion object {
        /** A line another version of the app wrote may be unreadable; it is then left out. */
        fun ofLine(line: String): TrialEntry? =
            try {
                val json = JSONObject(line)
                val numbers = json.getJSONObject("numbers")
                val words = json.getJSONArray("words")
                TrialEntry(
                    json.getLong("at"),
                    Kind.valueOf(json.getString("kind")),
                    Number.entries
                        .filter { numbers.has(it.name) }
                        .associateWith { numbers.getLong(it.name) },
                    List(words.length()) { Word.valueOf(words.getString(it)) }.toSet(),
                )
            } catch (_: JSONException) {
                null
            } catch (_: IllegalArgumentException) {
                null
            }

        /** What a line of the library says at the time, or null when it adds nothing to the record. */
        fun ofLibrary(line: JSONObject, at: Long): TrialEntry? {
            val kind =
                when (line.optString("kind")) {
                    "answer" -> Kind.Answered
                    "dial_failed" -> Kind.DialFailed
                    "closed" -> Kind.OldClosed
                    "reached" -> Kind.Reached
                    "renewed" -> Kind.Renewed
                    else -> return null
                }
            val numbers = buildMap {
                val mark = line.optLong("mark")
                if (mark != 0L) {
                    put(Number.Mark, mark)
                    put(Number.AfterMillis, line.optLong("ms"))
                }
            }
            val words =
                if (kind != Kind.Answered) {
                    emptySet()
                } else {
                    setOf(
                        if (line.optBoolean("old")) Word.OldConnection else Word.NewConnection,
                        when (line.optString("path")) {
                            "direct" -> Word.Direct
                            "relay" -> Word.Relay
                            "peer_relay" -> Word.PeerRelay
                            else -> Word.UnknownPath
                        },
                    )
                }
            return TrialEntry(at, kind, numbers, words)
        }
    }
}
