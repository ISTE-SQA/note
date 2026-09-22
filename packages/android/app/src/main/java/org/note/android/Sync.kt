package org.note.android

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * The copy kept current while nobody is looking (ADR 0211): a periodic job that wakes the Node,
 * lets it run one bounded pass, and lets it go again.
 *
 * **Unmetered only, unless the person said otherwise.** The constraint is Android's, so the job is
 * not even started on mobile data — and inside the pass the Node holds back the same work on its own
 * reading of the network, which is what covers a connection that became metered while it ran.
 */
object Sync {
    private const val NAME = "note-sync"
    private const val PREFS = "note-sync"

    fun schedule(context: Context, meteredAllowed: Boolean) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val known = prefs.contains("metered")
        if (known && prefs.getBoolean("metered", false) == meteredAllowed) {
            return
        }
        prefs.edit().putBoolean("metered", meteredAllowed).apply()
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(if (meteredAllowed) NetworkType.CONNECTED else NetworkType.UNMETERED)
            .setRequiresBatteryNotLow(true)
            .build()
        val request = PeriodicWorkRequestBuilder<SyncWorker>(30, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .build()
        WorkManager.getInstance(context)
            .enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    /** At first launch, before the Node has said what the setting is: the default, which is no. */
    fun ensureScheduled(context: Context) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (!prefs.contains("metered")) {
            schedule(context, false)
        }
    }
}

class SyncWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        NodeHost.start(applicationContext)
        if (NodeHost.awaitReady() == null) {
            return Result.retry()
        }
        // WorkManager gives a job ten minutes; the pass takes eight at most and then says what it did.
        val result = NodeHost.pass(8 * 60_000L)
        val outcome = result?.optString("outcome") ?: "no answer"
        Log.i("NoteSync", "background pass: $outcome")
        if (!MainActivity.alive) {
            // Nobody is using the app, so nothing needs the Node until the next job or launch.
            NodeHost.stop()
        }
        // A server that could not be reached is tried again with WorkManager's backoff; signed out
        // or no copy waits for somebody to open the app, which retrying would not change.
        return when (outcome) {
            "done", "no-copy", "signed-out", "metered" -> Result.success()
            else -> Result.retry()
        }
    }
}
