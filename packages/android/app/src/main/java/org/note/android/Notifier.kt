package org.note.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/**
 * The operating system's notifications (ADR 0053, 0211).
 *
 * Keyed by the notification's own id, as the desktop app keys its toasts: the id is the **tag**, so a
 * re-raise replaces its own entry, and the same notification arriving twice — pushed by Google while
 * the app was away, and announced by the shell once it woke — is one entry rather than two.
 */
object Notifier {
    const val CHANNEL = "notifications"
    const val EXTRA_ID = "org.note.android.NOTIFICATION"
    /**
     * What the notification is about, when it is about something. Carried so that a tap can go there
     * directly: without it the shell had to fetch the list to learn where a row it did not hold
     * pointed, which after the app sat in the background was the slowest step of the open (4.4 s of
     * 7.6 s in the first exported trace, 2026-10-15).
     */
    const val EXTRA_CONTAINER = "org.note.android.CONTAINER"

    /** The `notification-activated` message for the Node, from a tap's intent; null when it is not one. */
    fun activation(intent: Intent?): org.json.JSONObject? {
        val id = intent?.getStringExtra(EXTRA_ID) ?: return null
        return org.json.JSONObject()
            .put("type", "notification-activated")
            .put("id", id)
            .apply { intent.getStringExtra(EXTRA_CONTAINER)?.let { put("containerId", it) } }
    }

    fun createChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL,
            context.getString(R.string.channel_notifications),
            NotificationManager.IMPORTANCE_HIGH
        ).apply { description = context.getString(R.string.channel_notifications_description) }
        manager.createNotificationChannel(channel)
    }

    fun show(context: Context, id: String, title: String, body: String?, containerId: String? = null) {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) {
            return
        }
        val open = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_ID, id)
            .apply { if (!containerId.isNullOrEmpty()) putExtra(EXTRA_CONTAINER, containerId) }
        val tap = PendingIntent.getActivity(
            context,
            id.hashCode(),
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title.ifBlank { context.getString(R.string.app_name) })
            .apply {
                if (!body.isNullOrBlank()) {
                    setContentText(body)
                    setStyle(NotificationCompat.BigTextStyle().bigText(body))
                }
            }
            .setAutoCancel(true)
            .setContentIntent(tap)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        try {
            manager.notify(id, 0, notification)
        } catch (_: SecurityException) {
            // The permission was withdrawn between the check and the call.
        }
    }

    fun cancel(context: Context, ids: List<String>) {
        val manager = NotificationManagerCompat.from(context)
        ids.forEach { manager.cancel(it, 0) }
    }

    fun cancelAll(context: Context) {
        NotificationManagerCompat.from(context).cancelAll()
    }
}
