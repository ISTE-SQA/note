package org.note.android

import android.app.Application

class NoteApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifier.createChannel(this)
        Push.initialise(this)
        Sync.ensureScheduled(this)
    }
}
