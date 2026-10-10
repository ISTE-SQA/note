package org.note.android

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.text.format.Formatter
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * Saving a file, for as long as it takes, whether or not the app is on the screen.
 *
 * A download is a read from this app's own Node ([LocalDownload]), and leaving the screen used to end
 * it: Android caches an app a few seconds after it goes to the background, cuts it off the network
 * and then freezes it — the Node with it, being a child of this process — and the copy stopped half
 * way, with whatever it had written left in Downloads (reported 2026-10-10). A foreground service is
 * how Android lets an app say "somebody is waiting for this": the process is neither cached nor
 * frozen nor cut off while it runs, and the price is a notification saying so, which is exactly the
 * progress somebody saving a file wants to see anyway.
 *
 * - **One notification per file**, with its name, a bar from the length the origin gave (or one that
 *   only says it is busy, when it gave none) and a Cancel. The service's own notification is the
 *   oldest running one's, handed to the next when it finishes. When a copy ends its notification is
 *   replaced by [LocalDownload.finished]'s, which opens the file, or by a failure.
 * - **The Node is told** (`downloading`), because it has a rule of its own for an app off the
 *   screen: the VPN goes down after five minutes, or at once on mobile data, and a file the copy does
 *   not hold is read from the server through it (`away.ts`). The background job, which stops the Node
 *   when no window is open, leaves it alone while this runs ([active]).
 * - **Without the notifications permission** it runs all the same — a foreground service does not
 *   need it, Android just does not draw the notification — and the toasts say what they always said.
 *
 * `dataSync`, which Android 14 wants named, is the type for moving data to or from the device at the
 * person's request. Android 15 gives it six hours a day and then calls [onTimeout].
 */
class DownloadService : Service() {
    companion object {
        private const val TAG = "NoteDownload"
        private const val ACTION_START = "org.note.android.download.START"
        private const val ACTION_CANCEL = "org.note.android.download.CANCEL"
        private const val EXTRA_URL = "url"
        private const val EXTRA_USER_AGENT = "userAgent"
        private const val EXTRA_DISPOSITION = "disposition"
        private const val EXTRA_MIME = "mime"
        private const val EXTRA_SECRET = "secret"
        private const val EXTRA_ID = "id"

        /**
         * The first id of a running copy's notification. Untagged, because the one a foreground service
         * shows cannot carry a tag, and well above anything else this app posts untagged (nothing).
         */
        private const val FIRST_ID = 0x4e_d000

        /** Whether a copy is running, for the Node's `ready` and for the background job. */
        @Volatile
        var active = false
            private set

        private var nextId = FIRST_ID

        /** Starts a copy. Called from the window, which is on the screen, so Android allows it. */
        fun start(context: Context, request: LocalDownload.Request) {
            val intent = Intent(context, DownloadService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_URL, request.url)
                .putExtra(EXTRA_USER_AGENT, request.userAgent)
                .putExtra(EXTRA_DISPOSITION, request.disposition)
                .putExtra(EXTRA_MIME, request.mime)
                .putExtra(EXTRA_SECRET, request.secret)
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (refused: IllegalStateException) {
                // `ForegroundServiceStartNotAllowedException` is one: the window was not in front
                // after all. The copy still runs, as it did before there was a service.
                Log.w(TAG, "a foreground service was refused; copying without one", refused)
                LocalDownload.inline(context, request)
            }
        }

        /**
         * At the start of a process: what one before it left behind. Its items in Downloads
         * ([PendingDownloads.sweep]) and its progress notifications — the service's own goes with
         * the process, the others stay drawn, "Downloading" for ever, with a Cancel that cancels
         * nothing.
         */
        fun sweep(context: Context) {
            PendingDownloads.sweep(context)
            val manager = context.getSystemService(NotificationManager::class.java)
            runCatching {
                manager.activeNotifications
                    .filter { it.tag == null && it.id >= FIRST_ID }
                    .forEach { manager.cancel(it.id) }
            }
        }
    }

    /** One copy: its notification's id, its request, and the transfer that says how far it is. */
    private class Download(val id: Int, val request: LocalDownload.Request) {
        lateinit var transfer: LocalDownload.Transfer
    }

    /** Touched on the main thread only, like everything else here outside the copies themselves. */
    private val downloads = LinkedHashMap<Int, Download>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    /** Whose notification is the service's own, or 0 before there is one. */
    private var foregroundId = 0
    /** The newest start, so that stopping never swallows a start that has not been handled yet. */
    private var lastStartId = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        when (intent?.action) {
            ACTION_START -> {
                val url = intent.getStringExtra(EXTRA_URL)
                if (url == null) {
                    finishIfIdle()
                } else {
                    begin(
                        LocalDownload.Request(
                            url,
                            intent.getStringExtra(EXTRA_USER_AGENT).orEmpty(),
                            intent.getStringExtra(EXTRA_DISPOSITION),
                            intent.getStringExtra(EXTRA_MIME),
                            intent.getStringExtra(EXTRA_SECRET)
                        )
                    )
                }
            }
            ACTION_CANCEL -> {
                downloads[intent.getIntExtra(EXTRA_ID, 0)]?.transfer?.cancel()
                finishIfIdle()
            }
            else -> finishIfIdle()
        }
        // Not restarted after the process dies: the copy died with it, and the next start of the
        // app deletes what it left ([sweep]).
        return START_NOT_STICKY
    }

    private fun begin(request: LocalDownload.Request) {
        val download = Download(nextId++, request)
        download.transfer = LocalDownload.Transfer { scope.launch { redraw(download) } }
        downloads[download.id] = download
        // Every start is answered with `startForeground`, the first one by promising this copy's
        // notification as the service's own, the rest by repeating the promise already made.
        promote(force = true)
        if (download.id != foregroundId) {
            redraw(download)
        }
        tellNode()
        val app = applicationContext
        scope.launch {
            val outcome = withContext(Dispatchers.IO) {
                runCatching { LocalDownload.copy(app, request, download.transfer) }
            }
            retire(download)
            outcome
                .onSuccess { LocalDownload.finished(app, it) }
                .onFailure { failure ->
                    if (download.transfer.cancelled) {
                        Log.i(TAG, "a download was cancelled")
                    } else {
                        Log.w(TAG, "a download failed", failure)
                        LocalDownload.failed(app, download.transfer.name, download.id)
                    }
                }
            finishIfIdle()
        }
    }

    /** Makes the oldest running copy's notification the service's own, if it is not already. */
    private fun promote(force: Boolean = false) {
        val first = downloads.values.firstOrNull() ?: return
        val keep = downloads[foregroundId] ?: first
        if (!force && keep.id == foregroundId) {
            return
        }
        try {
            ServiceCompat.startForeground(this, keep.id, notification(keep), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            foregroundId = keep.id
        } catch (refused: Exception) {
            // Refused after the start was allowed: the copy runs without the guarantee, as it used to.
            Log.w(TAG, "could not become a foreground service", refused)
        }
    }

    /** Takes a finished copy's progress away, handing the service's notification on if it was this one. */
    private fun retire(download: Download) {
        downloads.remove(download.id)
        val manager = getSystemService(NotificationManager::class.java)
        if (download.id == foregroundId) {
            if (downloads.isEmpty()) {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                foregroundId = 0
            } else {
                foregroundId = 0
                promote()
                // Promoting another leaves this one drawn as an ordinary notification.
                manager.cancel(download.id)
            }
        } else {
            manager.cancel(download.id)
        }
        tellNode()
    }

    private fun finishIfIdle() {
        if (downloads.isEmpty()) {
            // Only if no start has arrived since: one that has is a copy about to begin.
            stopSelfResult(lastStartId)
        }
    }

    private fun redraw(download: Download) {
        if (download.id !in downloads) {
            return
        }
        try {
            getSystemService(NotificationManager::class.java).notify(download.id, notification(download))
        } catch (_: SecurityException) {
            // The permission was withdrawn; the service runs on without a notification to show.
        }
    }

    private fun notification(download: Download): Notification {
        val transfer = download.transfer
        val total = transfer.total
        val done = transfer.done
        val cancel = PendingIntent.getService(
            this,
            download.id,
            Intent(this, DownloadService::class.java).setAction(ACTION_CANCEL).putExtra(EXTRA_ID, download.id),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE
        )
        val text = when {
            total > 0 -> getString(
                R.string.download_progress,
                Formatter.formatShortFileSize(this, done),
                Formatter.formatShortFileSize(this, total)
            )
            done > 0 -> Formatter.formatShortFileSize(this, done)
            else -> null
        }
        return NotificationCompat.Builder(this, LocalDownload.CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(transfer.name ?: getString(R.string.download_started))
            .setContentText(text)
            .apply {
                if (total > 0) {
                    setProgress(1000, ((done * 1000) / total).toInt().coerceIn(0, 1000), false)
                } else {
                    setProgress(0, 0, true)
                }
            }
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setContentIntent(open)
            .addAction(0, getString(R.string.cancel), cancel)
            // Android 12 holds a service's notification back for ten seconds; a download wants its
            // bar at once, as the system's own downloads do.
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    private fun tellNode() {
        active = downloads.isNotEmpty()
        NodeHost.send(JSONObject().put("type", "downloading").put("value", active))
    }

    /**
     * Android 15's six hours of `dataSync` are up. The service has to stop within seconds or the app
     * is stopped for it, so every copy is cancelled — each deleting its own item — and the service
     * goes now rather than when they have finished unwinding.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "the foreground service ran out of time; cancelling the downloads")
        downloads.values.forEach { LocalDownload.failed(applicationContext, it.transfer.name, it.id) }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        foregroundId = 0
        stopSelf()
    }

    override fun onDestroy() {
        // Anything still running is cancelled, so its item is deleted rather than left pending, and
        // its notification goes with it: nothing is left here to retire it.
        val manager = getSystemService(NotificationManager::class.java)
        downloads.values.forEach {
            it.transfer.cancel()
            manager.cancel(it.id)
        }
        downloads.clear()
        scope.cancel()
        active = false
        NodeHost.send(JSONObject().put("type", "downloading").put("value", false))
        super.onDestroy()
    }
}
