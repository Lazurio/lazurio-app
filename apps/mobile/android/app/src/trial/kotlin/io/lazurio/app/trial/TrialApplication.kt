package io.lazurio.app.trial

import android.app.ActivityManager
import android.content.Intent
import android.os.BatteryManager
import android.os.Debug
import android.os.ParcelFileDescriptor
import io.lazurio.app.R
import io.lazurio.app.shell.AppEvents
import io.lazurio.app.shell.Away
import io.lazurio.app.shell.LazurioApplication
import io.lazurio.app.shell.StripAction
import io.lazurio.app.tailnet.NetworkKind
import io.lazurio.app.tailnet.NodeStatus
import io.lazurio.app.trial.TrialEntry.Kind
import io.lazurio.app.trial.TrialEntry.Number
import io.lazurio.app.trial.TrialEntry.Word
import java.io.File
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import org.json.JSONException
import org.json.JSONObject

/** The app with the trial's measurement around it. Everything of the trial is in this source set. */
class TrialApplication : LazurioApplication() {
    lateinit var record: TrialRecord
        private set

    // One thread, so that the entries keep their order and the app never waits for the record.
    private val writer = Executors.newSingleThreadExecutor { Thread(it, "trial") }
    private lateinit var battery: BatteryManager
    private var launched = false

    override val events: AppEvents = Events()

    override val stripAction: StripAction
        get() =
            StripAction(
                R.drawable.trial_chart,
                R.string.trial_title,
                Intent(this, TrialActivity::class.java),
            )

    override fun onCreate() {
        super.onCreate()
        record = TrialRecord(File(noBackupFilesDir, "trial"))
        battery = getSystemService(BatteryManager::class.java)
        observeLibrary()
    }

    override fun join() {
        val now = System.currentTimeMillis()
        if (!launched) TrialLibrary.mark(now)
        // The app learns its network here, so the entry comes after it and the mark before it.
        super.join()
        if (!launched) {
            launched = true
            val network = network
            writer.execute {
                val before = record.entries()
                noteEnds(before.lastOrNull { it.kind == Kind.Ended }?.at ?: 0)
                val left = before.lastOrNull { it.kind == Kind.Left }?.at
                val away = left?.let { mapOf(Number.AwayMillis to now - it) }.orEmpty()
                record.add(TrialEntry(now, Kind.Launched, away + (Number.Mark to now) + state(), words(network.kind)))
            }
        }
    }

    /** Why earlier processes of the app ended. The system's own description could name anything. */
    private fun noteEnds(known: Long) {
        getSystemService(ActivityManager::class.java)
            .getHistoricalProcessExitReasons(null, 0, 0)
            .filter { it.timestamp > known && it.processName == packageName }
            .sortedBy { it.timestamp }
            .forEach {
                val numbers = mapOf(Number.Code to it.reason.toLong(), Number.MemoryKb to it.pss)
                record.add(TrialEntry(it.timestamp, Kind.Ended, numbers))
            }
    }

    private fun observeLibrary() {
        val (reading, writing) = ParcelFileDescriptor.createPipe()
        TrialLibrary.observe(writing.detachFd())
        thread(name = "trial-reader", isDaemon = true) {
            ParcelFileDescriptor.AutoCloseInputStream(reading).bufferedReader().forEachLine { line ->
                val at = System.currentTimeMillis()
                val json =
                    try {
                        JSONObject(line)
                    } catch (_: JSONException) {
                        return@forEachLine
                    }
                if (json.optString("kind") == "last_byte") {
                    record.keepLastByte(json.optLong("at"))
                } else {
                    TrialEntry.ofLibrary(json, at)?.let(record::add)
                }
            }
        }
    }

    /** The app's memory without the page's own process, and the battery. */
    private fun state(): Map<Number, Long> =
        mapOf(
            Number.MemoryKb to Debug.getPss(),
            Number.BatteryPercent to
                battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).toLong(),
            Number.ChargeMicroampHours to
                battery.getLongProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER),
        )

    private fun words(kind: NetworkKind): Set<Word> =
        setOfNotNull(
            when (kind) {
                NetworkKind.None -> Word.NoNetwork
                NetworkKind.Wifi -> Word.Wifi
                NetworkKind.Mobile -> Word.Mobile
                NetworkKind.Other -> Word.OtherNetwork
            },
            Word.Charging.takeIf { battery.isCharging },
        )

    private fun note(kind: Kind, numbers: Map<Number, Long> = emptyMap(), words: Set<Word> = emptySet()) {
        val entry = TrialEntry(System.currentTimeMillis(), kind, numbers, words)
        writer.execute { record.add(entry) }
    }

    private inner class Events : AppEvents {
        override fun leftFront() {
            val now = System.currentTimeMillis()
            val network = network.kind
            writer.execute { record.add(TrialEntry(now, Kind.Left, state(), words(network))) }
        }

        override fun returnedToFront(away: Away) {
            val now = System.currentTimeMillis()
            // First of all: the measurement starts at the return, not after the app's own work.
            TrialLibrary.mark(now)
            val network = network.kind
            val times =
                mapOf(
                    Number.Mark to now,
                    Number.AwayMillis to away.millis,
                    Number.SleptMillis to away.sleptMillis,
                )
            writer.execute {
                record.add(TrialEntry(now, Kind.Returned, times + state(), words(network)))
            }
        }

        override fun networkChanged(kind: NetworkKind, inFront: Boolean) {
            val now = System.currentTimeMillis()
            if (inFront && kind != NetworkKind.None) {
                TrialLibrary.mark(now)
                note(Kind.NetworkChanged, mapOf(Number.Mark to now), words(kind))
            } else {
                note(Kind.NetworkChanged, words = words(kind))
            }
        }

        override fun nodeChanged(status: NodeStatus) =
            note(
                Kind.Node,
                words =
                    setOf(
                        when (status) {
                            NodeStatus.Starting -> Word.Starting
                            is NodeStatus.NeedsSignIn -> Word.NeedsSignIn
                            NodeStatus.Running -> Word.Running
                            is NodeStatus.Failed -> Word.Failed
                        }
                    ),
            )

        override fun pageFailed(code: Int) =
            note(Kind.PageFailed, mapOf(Number.Code to code.toLong()))

        override fun pageProcessGone(crashed: Boolean) =
            note(Kind.PageProcessGone, words = setOfNotNull(Word.Crashed.takeIf { crashed }))
    }
}
