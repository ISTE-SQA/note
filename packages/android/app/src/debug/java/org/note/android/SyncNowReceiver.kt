package org.note.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager

/**
 * Debug builds only: `adb shell am broadcast -n org.note.android/.SyncNowReceiver` runs one
 * background pass now. The periodic job cannot be forced — WorkManager refuses a periodic run that
 * is not due yet — so this enqueues the same worker once, with no constraints, to test the pass
 * itself.
 */
class SyncNowReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Log.i("NoteSync", "a pass was asked for from adb")
        WorkManager.getInstance(context)
            .enqueueUniqueWork("note-sync-now", ExistingWorkPolicy.REPLACE, OneTimeWorkRequestBuilder<SyncWorker>().build())
    }
}
