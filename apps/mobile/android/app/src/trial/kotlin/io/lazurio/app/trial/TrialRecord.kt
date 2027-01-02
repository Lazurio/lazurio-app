package io.lazurio.app.trial

import java.io.File

/** The trial's record in the app's own storage. It outlives the process and never leaves by itself. */
class TrialRecord(directory: File) {
    private val file = File(directory, "record.jsonl")
    private val lastByteFile = File(directory, "last-byte")

    init {
        directory.mkdirs()
    }

    @Synchronized
    fun add(entry: TrialEntry) {
        file.appendText(entry.toLine() + "\n")
    }

    @Synchronized
    fun entries(): List<TrialEntry> {
        if (!file.exists()) return emptyList()
        val lines = file.readLines()
        // A night of trials writes a few hundred lines; an old record gives way to the new one.
        if (lines.size > MOST_LINES) {
            file.writeText(lines.takeLast(MOST_LINES / 2).joinToString("") { it + "\n" })
        }
        return lines.mapNotNull(TrialEntry::ofLine)
    }

    /** When the last byte came from an Environment, for the trial of a removed access. */
    @Synchronized fun lastByte(): Long? = lastByteFile.takeIf(File::exists)?.readText()?.toLongOrNull()

    @Synchronized fun keepLastByte(at: Long) = lastByteFile.writeText(at.toString())

    private companion object {
        const val MOST_LINES = 4000
    }
}
