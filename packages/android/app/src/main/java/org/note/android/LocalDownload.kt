package org.note.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.provider.MediaStore
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * A file saved from the app's own origin, copied into Downloads by the app rather than by the system's
 * download manager.
 *
 * The download manager will not start while the phone has no network — it does not know that
 * `127.0.0.1` is this phone — so a file saved offline, sitting complete in the local copy, did nothing
 * and was fetched the next time the phone was online (reported 2026-10-07). Nothing here needs a
 * network: it is a read from the Node in this process's own app, written to `MediaStore.Downloads`
 * (no storage permission from Android 10, which is `minSdk`).
 *
 * The name comes from this request's own `content-disposition` first (`SavedFile`): it is the answer
 * whose bytes are being kept, where the WebView's listener was handed the headers of a request it
 * then cancelled.
 *
 * This is the copy and what is said when it ends; [DownloadService] is what keeps the app alive
 * while it runs.
 */
object LocalDownload {
    const val CHANNEL = "downloads"
    private const val NOTIFICATION = 1

    /** How often a running copy says how far it is, which is as often as its notification is redrawn. */
    private const val REPORT_EVERY_MS = 500L

    /**
     * What the WebView's download listener was handed. Not the launch secret: [copy] takes that from
     * the running origin, and only for a URL on exactly that origin.
     */
    data class Request(
        val url: String,
        val userAgent: String,
        val disposition: String?,
        val mime: String?
    )

    data class Saved(val uri: Uri, val name: String, val type: String)

    /** Thrown out of [copy] when [Transfer.cancel] was called; nothing is left behind in Downloads. */
    class Cancelled : Exception("cancelled")

    /**
     * One copy in flight: how far it is, for the notification, and the handle that stops it.
     *
     * Stopping it closes the connection rather than waiting for the next chunk: the read can be
     * blocked for as long as the origin takes to answer, which for a file the copy does not hold is the
     * server's time, and a cancel that waits for that is not a cancel.
     */
    class Transfer(val onChange: (Transfer) -> Unit = {}) {
        @Volatile
        var name: String? = null
            internal set

        @Volatile
        var done = 0L
            internal set

        /** The length the origin gave, or -1 when it gave none (a compressed answer gives none). */
        @Volatile
        var total = -1L
            internal set

        @Volatile
        var cancelled = false
            private set

        @Volatile
        internal var connection: HttpURLConnection? = null

        fun cancel() {
            cancelled = true
            // Off the calling thread: this is the notification's button, on the main thread.
            connection?.let { open -> thread(name = "note-download-cancel") { runCatching { open.disconnect() } } }
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    fun createChannel(context: Context) {
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, context.getString(R.string.channel_downloads), NotificationManager.IMPORTANCE_LOW)
        )
    }

    /**
     * The copy without the service around it, which is how every download ran before there was one —
     * and is only what happens now when Android refuses the service ([DownloadService.start]). It
     * still cleans up after itself; what it cannot do is outlive the app leaving the screen.
     */
    fun inline(context: Context, request: Request) {
        val app = context.applicationContext
        scope.launch {
            val transfer = Transfer()
            withContext(Dispatchers.IO) { runCatching { copy(app, request, transfer) } }
                .onSuccess { finished(app, it) }
                .onFailure { failed(app, transfer.name) }
        }
    }

    /**
     * Reads the file from the origin into a pending item in Downloads, and publishes the item only
     * once every byte is in it.
     *
     * **A half-written file is never left behind.** The item is `IS_PENDING` while it is written, so
     * nothing else on the phone sees it, and it is deleted on any failure: the origin stopping, a
     * length that does not match what was promised, a cancel. A process that dies mid-copy cannot
     * delete anything, so the item is written down in [PendingDownloads] first, and the next start
     * of the app deletes it ([PendingDownloads.sweep]).
     */
    fun copy(context: Context, request: Request, transfer: Transfer): Saved {
        val (target, secret) = toOrigin(request.url)
        val connection = target.openConnection() as HttpURLConnection
        transfer.connection = connection
        try {
            // A copy that stalls must end, or its service would hold the app awake for ever.
            connection.connectTimeout = 30_000
            connection.readTimeout = 120_000
            // A redirect would carry the secret below to wherever it pointed. The origin answers a
            // file itself and the server sends none, so one is a failure, not a hop.
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("User-Agent", request.userAgent)
            // The origin wants its launch secret, which the WebView carries as a cookie.
            connection.setRequestProperty("x-note-desktop", secret)
            if (transfer.cancelled) {
                throw Cancelled()
            }
            if (connection.responseCode != HttpURLConnection.HTTP_OK) {
                error("the origin answered ${connection.responseCode}")
            }
            val given = connection.contentType ?: request.mime
            val name = SavedFile.name(request.url, connection.getHeaderField("Content-Disposition") ?: request.disposition, given)
            val type = SavedFile.type(name, given)
            val length = connection.contentLengthLong
            transfer.name = name
            transfer.total = length
            transfer.onChange(transfer)

            val resolver = context.contentResolver
            val item = resolver.insert(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, name)
                    put(MediaStore.Downloads.MIME_TYPE, type)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
            ) ?: error("Downloads refused the file")
            PendingDownloads.add(context, item)
            try {
                var written = 0L
                resolver.openOutputStream(item).use { stream ->
                    val out = stream ?: error("Downloads gave no stream")
                    connection.inputStream.use { input ->
                        val buffer = ByteArray(64 * 1024)
                        var reported = SystemClock.elapsedRealtime()
                        while (true) {
                            if (transfer.cancelled) {
                                throw Cancelled()
                            }
                            val read = input.read(buffer)
                            if (read < 0) {
                                break
                            }
                            out.write(buffer, 0, read)
                            written += read
                            val now = SystemClock.elapsedRealtime()
                            if (now - reported >= REPORT_EVERY_MS) {
                                reported = now
                                transfer.done = written
                                transfer.onChange(transfer)
                            }
                        }
                    }
                }
                if (transfer.cancelled) {
                    throw Cancelled()
                }
                // An origin that stops early without saying so is a short file that looks whole.
                if (length >= 0 && written != length) {
                    error("the origin sent $written of $length bytes")
                }
                // Forgotten before it is published, not after: a process dying between the two then
                // leaves a pending item MediaStore expires on its own, rather than a whole file the
                // next start would delete.
                PendingDownloads.remove(context, item)
                resolver.update(item, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
            } catch (failure: Exception) {
                runCatching { resolver.delete(item, null, null) }
                PendingDownloads.remove(context, item)
                throw if (transfer.cancelled) Cancelled() else failure
            }
            // What MediaStore called it, which differs from the asked-for name when that was taken.
            val stored = resolver.query(item, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
            return Saved(item, stored ?: name, type)
        } catch (failure: Exception) {
            // A cancel that closed the connection surfaces as whatever the read threw.
            throw if (transfer.cancelled && failure !is Cancelled) Cancelled() else failure
        } finally {
            transfer.connection = null
            connection.disconnect()
        }
    }

    /**
     * [url] parsed, with the launch secret of the origin it is on — and a failure, before anything is
     * sent, for any URL that is not exactly the running origin: `http`, `127.0.0.1`, its port, no user
     * name (audit 2026-12-14, H2). Another port on loopback is another app's server, and this header
     * is the whole of the app's local copy to whoever reads it. Checked on the very URL that is then
     * opened, so no difference between two parsers can let one through.
     */
    private fun toOrigin(url: String): Pair<URL, String> {
        val ready = NodeHost.ready ?: error("the app's origin is not running")
        val target = URL(url)
        if (target.protocol != "http" || target.host != "127.0.0.1" || target.port != ready.port || target.userInfo != null) {
            error("not the app's own origin; refused")
        }
        return target to ready.secret
    }

    /** Said the way the download manager said it: a notification that opens the file. */
    fun finished(context: Context, saved: Saved) {
        val manager = NotificationManagerCompat.from(context)
        if (manager.areNotificationsEnabled()) {
            createChannel(context)
            val open = Intent(Intent.ACTION_VIEW)
                .setDataAndType(saved.uri, saved.type)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            val tap = PendingIntent.getActivity(
                context,
                saved.uri.hashCode(),
                open,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            val notification = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(saved.name)
                .setContentText(context.getString(R.string.download_complete))
                .setAutoCancel(true)
                .setContentIntent(tap)
                .build()
            try {
                manager.notify(saved.uri.toString(), NOTIFICATION, notification)
            } catch (_: SecurityException) {
                // The permission was withdrawn between the check and the call.
            }
        }
        Toast.makeText(context, context.getString(R.string.download_done, saved.name), Toast.LENGTH_SHORT).show()
    }

    /**
     * A copy that did not finish, said where its progress was: the notification, when there is one,
     * and the toast either way, which is all there was before. Tapping it opens the app, which is
     * where the file can be saved again.
     */
    fun failed(context: Context, name: String?, id: Int = 0) {
        val manager = NotificationManagerCompat.from(context)
        if (manager.areNotificationsEnabled()) {
            createChannel(context)
            val open = Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            val tap = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE)
            val notification = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_error)
                .setContentTitle(name ?: context.getString(R.string.download_unnamed))
                .setContentText(context.getString(R.string.download_failed))
                .setAutoCancel(true)
                .setContentIntent(tap)
                .build()
            try {
                manager.notify("download-failed", id, notification)
            } catch (_: SecurityException) {
                // The permission was withdrawn between the check and the call.
            }
        }
        Toast.makeText(context, context.getString(R.string.download_failed), Toast.LENGTH_LONG).show()
    }
}

/**
 * The Downloads items being written right now, kept on disk so that a process that died writing one
 * can be cleaned up after.
 *
 * MediaStore does expire a pending item on its own, but only after a week, and until then it holds
 * the name — the next save of the same file would come out as `Deck (1).pptx`.
 */
object PendingDownloads {
    private const val PREFS = "note-downloads"
    private const val KEY = "pending"

    @Synchronized
    fun add(context: Context, item: Uri) = edit(context) { it + item.toString() }

    @Synchronized
    fun remove(context: Context, item: Uri) = edit(context) { it - item.toString() }

    /**
     * At the start of a process, every item one before it left pending: no copy can be running yet,
     * so each of them belongs to a process that is gone. Read and forgotten here, before anything can
     * start a new copy, and deleted off the main thread.
     */
    fun sweep(context: Context) {
        val app = context.applicationContext
        val left = synchronized(this) {
            val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val items = prefs.getStringSet(KEY, emptySet()).orEmpty().toSet()
            if (items.isNotEmpty()) {
                prefs.edit().remove(KEY).apply()
            }
            items
        }
        if (left.isEmpty()) {
            return
        }
        thread(name = "note-download-sweep") {
            left.forEach { item -> runCatching { app.contentResolver.delete(Uri.parse(item), null, null) } }
        }
    }

    private fun edit(context: Context, change: (Set<String>) -> Set<String>) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        // A copy of the set: the one SharedPreferences hands out must not be changed in place.
        val next = change(prefs.getStringSet(KEY, emptySet()).orEmpty().toSet())
        // `commit`, on the copy's own thread: the record has to be on disk before the bytes are.
        prefs.edit().putStringSet(KEY, next).commit()
    }
}
