package org.note.android

import android.content.Context
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/**
 * Pushed notifications (ADR 0211): the FCM token, and what to do with a push when one arrives.
 *
 * Firebase is set up by hand from the values the build read out of `google-services.json`, and not
 * at all when the build had none — the app then works exactly as it does without pushes, and
 * Settings says so.
 */
object Push {
    private const val PREFS = "note-push"

    val configured: Boolean get() = BuildConfig.FCM_APP_ID.isNotEmpty()

    fun initialise(context: Context) {
        if (!configured) {
            Log.i("NotePush", "no google-services.json in this build: pushed notifications are off")
            return
        }
        if (FirebaseApp.getApps(context).isEmpty()) {
            FirebaseApp.initializeApp(
                context,
                FirebaseOptions.Builder()
                    .setProjectId(BuildConfig.FCM_PROJECT_ID)
                    .setApplicationId(BuildConfig.FCM_APP_ID)
                    .setApiKey(BuildConfig.FCM_API_KEY)
                    .setGcmSenderId(BuildConfig.FCM_SENDER_ID)
                    .build()
            )
        }
        val messaging = FirebaseMessaging.getInstance()
        messaging.isAutoInitEnabled = true
        messaging.token.addOnSuccessListener {
            Log.i("NotePush", "have an FCM token")
            remember(context, it)
        }
            .addOnFailureListener { Log.w("NotePush", "no FCM token", it) }
    }

    fun token(context: Context): String? =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("token", null)

    fun remember(context: Context, token: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("token", token).apply()
        NodeHost.send(JSONObject().put("type", "push-token").put("token", token))
    }

    /**
     * A push, opened and acted on. Nothing here needs the Node, the network or the window: the key
     * is in the keystore and the whole notification is in the envelope, which is the point of
     * sealing it rather than sending an id to fetch (ADR 0211).
     */
    fun received(context: Context, data: Map<String, String>) {
        // What a push that did not show needs looking into: that it came, whether it opened, and
        // what was done with it. Never its contents.
        Log.i("NotePush", "a push arrived (key ${data["k"] ?: "none"})")
        val opened = Keys.openPush(context, data)
        if (opened == null) {
            Log.w("NotePush", "the push did not open with the key this phone has")
            // Sealed with a key this phone does not have — the server made a new one since this
            // device last registered. Better to say that something arrived than to say nothing.
            if (data["v"] != null && !MainActivity.visible) {
                Notifier.show(context, "sealed:${data["n"]}", context.getString(R.string.app_name), "You have a new notification.")
            }
            return
        }
        val message = runCatching { JSONObject(opened) }.getOrNull() ?: return
        // The notification's id, where there is one: the key id is the account's, the same on every push.
        Log.i("NotePush", "opened: ${message.optString("type")} ${message.optString("id")}".trim())
        when (message.optString("type")) {
            "notification" -> {
                // In front of somebody, the shell decides — it knows whether the centre is open, and
                // announces through the same tag if it is not (ADR 0053).
                if (MainActivity.visible) {
                    Log.i("NotePush", "the app is in front; the shell announces it")
                    return
                }
                Notifier.show(
                    context,
                    message.getString("id"),
                    message.optString("title"),
                    message.optString("body").ifBlank { null },
                    // `optString` reads a JSON null as the word "null".
                    if (message.isNull("containerId")) null else message.optString("containerId")
                )
            }
            "read" -> {
                if (message.optBoolean("all")) {
                    Notifier.cancelAll(context)
                } else {
                    val ids = message.optJSONArray("ids")
                    Notifier.cancel(context, (0 until (ids?.length() ?: 0)).map { ids!!.getString(it) })
                }
            }
            "cleared" -> Notifier.cancelAll(context)
        }
    }
}

class PushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        Push.remember(applicationContext, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        Push.received(applicationContext, message.data)
    }
}
