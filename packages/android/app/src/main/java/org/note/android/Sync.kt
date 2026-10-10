package org.note.android

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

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
    private const val AWAY = "note-sync-away"
    private const val VPN_IDLE = "note-vpn-idle"
    private const val PREFS = "note-sync"

    private fun constraints(meteredAllowed: Boolean) = Constraints.Builder()
        .setRequiredNetworkType(if (meteredAllowed) NetworkType.CONNECTED else NetworkType.UNMETERED)
        .setRequiresBatteryNotLow(true)
        .build()

    private fun meteredAllowed(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("metered", false)

    /**
     * The app left the screen. From here the Node has no network of its own — Android cuts a cached
     * app off within seconds and freezes it within minutes — so what it still has to do is done by
     * jobs, which are what Android lets use the network (ADR 0211):
     *
     * - **One pass a minute later**, under the same network rule as the periodic one. On a metered
     *   connection it waits, and runs as soon as there is an unmetered one: the case of somebody
     *   walking back into their Wi-Fi with the app closed. What was written just before leaving goes
     *   with it.
     * - **The VPN's five minutes**, which the Node's own timer cannot keep through a freeze.
     *
     * Coming back cancels both; the window is online again and the VPN was never idle.
     */
    fun left(context: Context) {
        val work = WorkManager.getInstance(context)
        work.enqueueUniqueWork(
            AWAY,
            ExistingWorkPolicy.REPLACE,
            OneTimeWorkRequestBuilder<SyncWorker>()
                .setInitialDelay(1, TimeUnit.MINUTES)
                .setConstraints(constraints(meteredAllowed(context)))
                .build()
        )
        work.enqueueUniqueWork(
            VPN_IDLE,
            ExistingWorkPolicy.REPLACE,
            OneTimeWorkRequestBuilder<VpnIdleWorker>().setInitialDelay(5, TimeUnit.MINUTES).build()
        )
    }

    fun returned(context: Context) {
        val work = WorkManager.getInstance(context)
        work.cancelUniqueWork(AWAY)
        work.cancelUniqueWork(VPN_IDLE)
    }

    fun schedule(context: Context, meteredAllowed: Boolean) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val known = prefs.contains("metered")
        if (known && prefs.getBoolean("metered", false) == meteredAllowed) {
            return
        }
        prefs.edit().putBoolean("metered", meteredAllowed).apply()
        val request = PeriodicWorkRequestBuilder<SyncWorker>(30, TimeUnit.MINUTES)
            .setConstraints(constraints(meteredAllowed))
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
    companion object {
        /** One pass at a time: the periodic job and the away job can come due together. */
        private val one = Mutex()
    }

    override suspend fun doWork(): Result {
        if (!one.tryLock()) {
            // Another pass is running, and it is doing exactly this.
            Log.i("NoteSync", "a pass is already running; letting it cover this one")
            one.withLock {}
            return Result.success()
        }
        try {
            return pass()
        } finally {
            one.unlock()
        }
    }

    private suspend fun pass(): Result {
        val began = System.currentTimeMillis()
        NodeHost.start(applicationContext)
        if (NodeHost.awaitReady() == null) {
            return Result.retry()
        }
        // Run straight in the process by WorkManager, this can start before Android has let the app
        // back on the network, which it does only once the job itself is running. Dialling into that
        // is six failures that look like the server's (host test 12).
        if (NodeHost.network.isBlocked) {
            Log.i("NoteSync", "the network is blocked for this app; waiting for the job")
            if (!NodeHost.network.awaitUnblocked(5 * 60_000L)) {
                Log.i("NoteSync", "the network stayed blocked; trying again later")
                return Result.retry()
            }
            Log.i("NoteSync", "the network is unblocked")
        }
        // WorkManager gives a job ten minutes, and the wait above came out of them; the pass takes
        // what is left, eight minutes at most, and then says what it did.
        val budget = (9 * 60_000L - (System.currentTimeMillis() - began)).coerceIn(60_000L, 8 * 60_000L)
        val result = NodeHost.pass(budget)
        val outcome = result?.optString("outcome") ?: "no answer"
        Log.i("NoteSync", "background pass: $outcome")
        if (!MainActivity.alive && !DownloadService.active) {
            // Nobody is using the app, so nothing needs the Node until the next job or launch — unless
            // a file is still being saved out of it, which reads through the Node to the last byte.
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

/** The VPN's five minutes with the app closed (ADR 0211). A Node that is not running has no tunnel. */
class VpnIdleWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        if (NodeHost.ready != null && !MainActivity.visible) {
            Log.i("NoteSync", "five minutes away: the VPN goes down")
            NodeHost.send(org.json.JSONObject().put("type", "vpn-idle"))
        }
        return Result.success()
    }
}
