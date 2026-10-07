package org.note.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.net.HttpURLConnection
import java.net.URL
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
 */
object LocalDownload {
    private const val CHANNEL = "downloads"
    private const val NOTIFICATION = 1

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    fun start(context: Context, url: String, userAgent: String, disposition: String?, mime: String?, secret: String?) {
        val app = context.applicationContext
        scope.launch {
            val saved = withContext(Dispatchers.IO) {
                runCatching { copy(app, url, userAgent, disposition, mime, secret) }
            }
            saved.onSuccess { (uri, name, type) -> finished(app, uri, name, type) }.onFailure {
                Toast.makeText(app, app.getString(R.string.download_failed), Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun copy(
        context: Context,
        url: String,
        userAgent: String,
        disposition: String?,
        mime: String?,
        secret: String?
    ): Triple<Uri, String, String> {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.setRequestProperty("User-Agent", userAgent)
            // The origin wants its launch secret, which the WebView carries as a cookie.
            secret?.let { connection.setRequestProperty("x-note-desktop", it) }
            if (connection.responseCode != HttpURLConnection.HTTP_OK) {
                error("the origin answered ${connection.responseCode}")
            }
            val given = connection.contentType ?: mime
            val name = SavedFile.name(url, connection.getHeaderField("Content-Disposition") ?: disposition, given)
            val type = SavedFile.type(name, given)

            val resolver = context.contentResolver
            val item = resolver.insert(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, name)
                    put(MediaStore.Downloads.MIME_TYPE, type)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
            ) ?: error("Downloads refused the file")
            try {
                resolver.openOutputStream(item).use { out ->
                    connection.inputStream.use { it.copyTo(out ?: error("Downloads gave no stream")) }
                }
                resolver.update(item, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
            } catch (failure: Exception) {
                runCatching { resolver.delete(item, null, null) }
                throw failure
            }
            // What MediaStore called it, which differs from the asked-for name when that was taken.
            val stored = resolver.query(item, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
            return Triple(item, stored ?: name, type)
        } finally {
            connection.disconnect()
        }
    }

    /** Said the way the download manager said it: a notification that opens the file. */
    private fun finished(context: Context, uri: Uri, name: String, type: String) {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) {
            Toast.makeText(context, context.getString(R.string.download_done, name), Toast.LENGTH_SHORT).show()
            return
        }
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, context.getString(R.string.channel_downloads), NotificationManager.IMPORTANCE_LOW)
        )
        val open = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, type)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        val tap = PendingIntent.getActivity(
            context,
            uri.hashCode(),
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(name)
            .setContentText(context.getString(R.string.download_complete))
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build()
        try {
            manager.notify(uri.toString(), NOTIFICATION, notification)
        } catch (_: SecurityException) {
            // The permission was withdrawn between the check and the call.
        }
        Toast.makeText(context, context.getString(R.string.download_done, name), Toast.LENGTH_SHORT).show()
    }
}
