package org.note.android

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import java.io.BufferedWriter
import java.io.File
import java.io.OutputStreamWriter
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet
import java.util.zip.ZipInputStream
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/**
 * The app's Node, and the one door to it (ADR 0211).
 *
 * The Node runs `packages/desktop/src/android/main.ts`: the desktop app's core — the loopback origin,
 * the local copy, the outbox, the peer, the VPN — with this class standing where Electron stood. It is
 * a child process, started from the native library directory (the one place Android lets an app
 * execute a file it shipped), talking one JSON object per line over its stdin and stdout.
 *
 * One per app process, started by whichever needs it first — the window or the background job — and
 * kept for as long as the process lives. Android kills the process, and the Node with it, when it
 * wants the memory; the next launch or job starts both again, and the copy is on disk throughout.
 */
object NodeHost {
    private const val TAG = "NoteNode"

    data class Ready(val url: String, val port: Int, val secret: String)

    @Volatile
    var ready: Ready? = null
        private set

    private var process: Process? = null
    private var stdin: BufferedWriter? = null
    private var readyWaiter = CompletableDeferred<Ready>()
    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(JSONObject) -> Unit>()
    private val passes = mutableMapOf<String, CompletableDeferred<JSONObject>>()
    private var restarts = 0
    private var stopping = false
    /** Between `start` and the process existing: unpacking, the keystore, the exec. */
    private var launching = false
    /** Somebody wanted the Node while it was being stopped: start it again once it has gone. */
    private var startAfterStop = false
    private lateinit var app: Context
    lateinit var network: NetworkWatcher
        private set

    /** Told about every line the Node writes, on the main thread. */
    fun listen(listener: (JSONObject) -> Unit): () -> Unit {
        listeners.add(listener)
        return { listeners.remove(listener) }
    }

    @Synchronized
    fun start(context: Context) {
        if (launching) {
            return
        }
        if (process != null) {
            // A pass that just finished may be stopping it as the window opens (a tap on a
            // notification the push started the process for). Starting nothing then is a window
            // with no Node, for good.
            if (stopping) {
                startAfterStop = true
            }
            return
        }
        app = context.applicationContext
        if (!::network.isInitialized) {
            network = NetworkWatcher(app).also { watcher -> watcher.start { send(JSONObject().put("type", "metered").put("value", it ?: JSONObject.NULL)) } }
        }
        stopping = false
        launching = true
        Thread({
            try {
                launch()
            } finally {
                synchronized(this) { launching = false }
            }
        }, "note-node-launch").start()
    }

    suspend fun awaitReady(timeoutMs: Long = 60_000): Ready? =
        ready ?: withTimeoutOrNull(timeoutMs) { readyWaiter.await() }

    fun send(message: JSONObject) {
        val writer = stdin ?: return
        synchronized(writer) {
            try {
                writer.write(message.toString())
                writer.write("\n")
                writer.flush()
            } catch (error: Exception) {
                Log.w(TAG, "could not write to the Node", error)
            }
        }
    }

    /** One background pass (see `backgroundPass` in `core.ts`). Null when the Node never answered. */
    suspend fun pass(budgetMs: Long): JSONObject? {
        val id = UUID.randomUUID().toString()
        val done = CompletableDeferred<JSONObject>()
        synchronized(passes) { passes[id] = done }
        send(JSONObject().put("type", "pass").put("id", id).put("budgetMs", budgetMs))
        return withTimeoutOrNull(budgetMs + 60_000) { done.await() }.also {
            synchronized(passes) { passes.remove(id) }
        }
    }

    /** Asks the Node to close the copy in order and exit, as a desktop quit would. */
    suspend fun stop() {
        val running = process ?: return
        stopping = true
        // Not ready from here on: a window opening while this one winds down must wait for the next
        // Node rather than be handed the address of one that is about to be gone.
        synchronized(this) {
            if (ready != null) {
                ready = null
                readyWaiter = CompletableDeferred()
            }
        }
        send(JSONObject().put("type", "stop"))
        withContext(Dispatchers.IO) {
            val deadline = System.currentTimeMillis() + 8_000
            while (running.isAlive && System.currentTimeMillis() < deadline) {
                Thread.sleep(100)
            }
            if (running.isAlive) {
                running.destroy()
            }
        }
    }

    // --- the process --------------------------------------------------------------------------

    private fun launch() {
        val payload = try {
            unpack()
        } catch (error: Exception) {
            Log.e(TAG, "could not unpack the app", error)
            emit(JSONObject().put("type", "failed").put("message", "The app could not be unpacked: ${error.message}"))
            return
        }
        val native = File(app.applicationInfo.nativeLibraryDir)
        val node = File(native, "libnode.so")
        val tunnel = File(native, "libnotetunnel.so")
        val builder = ProcessBuilder(
            node.absolutePath,
            "--disable-warning=ExperimentalWarning",
            File(payload, "app/dist/android/main.js").absolutePath
        ).directory(File(payload, "app"))
        builder.environment().apply {
            put("LD_LIBRARY_PATH", native.absolutePath)
            put("HOME", app.filesDir.absolutePath)
            put("TMPDIR", app.cacheDir.absolutePath)
            put("NODE_ENV", "production")
            // For the VPN helper, which cannot ask Android's resolver (tunnel/resolvers.go).
            put("NOTE_TUNNEL_DNS", network.dns.joinToString(","))
        }
        val started = try {
            builder.start()
        } catch (error: Exception) {
            Log.e(TAG, "could not start the Node", error)
            emit(JSONObject().put("type", "failed").put("message", "The app could not start: ${error.message}"))
            return
        }
        val launchLine = JSONObject()
            .put("userData", app.filesDir.absolutePath + "/note")
            .put("bundledShell", File(payload, "shell").absolutePath)
            .put("key", Base64.encodeToString(Keys.dataKey(app), Base64.NO_WRAP))
            .put("isPackaged", !BuildConfig.DEBUG)
            .put("version", BuildConfig.VERSION_NAME)
            .put("device", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        if (tunnel.exists()) {
            launchLine.put("tunnelBinary", tunnel.absolutePath)
        }
        // **The launch goes first, before anybody else can write.** The writer used to be published
        // and then the launch sent, and the keystore unwrap in between is slow enough for the
        // activity's `foreground` to get in first — which the Node read as its launch, and died on
        // (host test 8, a tap on a push while a pass was ending).
        val writer = BufferedWriter(OutputStreamWriter(started.outputStream, Charsets.UTF_8))
        try {
            writer.write(launchLine.toString())
            writer.write("\n")
            writer.flush()
        } catch (error: Exception) {
            Log.w(TAG, "could not write the launch to the Node", error)
        }
        synchronized(this) {
            process = started
            stdin = writer
            launching = false
        }

        Thread({
            started.errorStream.bufferedReader().forEachLine { Log.w(TAG, it) }
        }, "note-node-stderr").start()

        started.inputStream.bufferedReader().forEachLine { line ->
            val message = runCatching { JSONObject(line) }.getOrNull() ?: return@forEachLine
            handle(message)
        }

        val code = runCatching { started.waitFor() }.getOrDefault(-1)
        Log.i(TAG, "the Node exited with $code")
        synchronized(this) {
            process = null
            stdin = null
            ready = null
            readyWaiter = CompletableDeferred()
        }
        emit(JSONObject().put("type", "exited").put("code", code))
        val again = synchronized(this) { startAfterStop.also { startAfterStop = false } }
        if (again) {
            main.post { start(app) }
        } else if (!stopping && restarts < 5) {
            // Something in it failed rather than being asked to stop. Once more, a little later.
            restarts += 1
            main.postDelayed({ start(app) }, 2_000L * restarts)
        }
    }

    private fun handle(message: JSONObject) {
        when (message.optString("type")) {
            "ready" -> {
                val url = message.getString("url")
                val secret = android.net.Uri.parse(url).getQueryParameter("__note_desktop") ?: ""
                val value = Ready(url, message.getInt("port"), secret)
                ready = value
                restarts = 0
                readyWaiter.complete(value)
                // What the app already knows, which a Node that just started does not.
                network.metered?.let { send(JSONObject().put("type", "metered").put("value", it)) }
                Push.token(app)?.let { send(JSONObject().put("type", "push-token").put("token", it)) }
                send(JSONObject().put("type", "foreground").put("value", MainActivity.visible))
                send(JSONObject().put("type", "downloading").put("value", DownloadService.active))
            }
            "notify" -> {
                val notification = message.getJSONObject("notification")
                Notifier.show(
                    app,
                    notification.optString("id"),
                    notification.optString("title"),
                    notification.optString("body").ifBlank { null }
                )
            }
            // Read or dismissed, here or elsewhere (ADR 0210): the push says so too, when there is one.
            "notify-close" -> {
                val ids = message.optJSONArray("ids")
                if (ids == null) {
                    Notifier.cancelAll(app)
                } else {
                    Notifier.cancel(app, (0 until ids.length()).map { ids.getString(it) })
                }
            }
            "push-key" -> {
                val key = message.getJSONObject("key")
                Keys.savePushKey(
                    app,
                    Keys.PushKey(
                        message.getString("userId"),
                        key.getString("id"),
                        Base64.decode(key.getString("secret"), Base64.DEFAULT)
                    )
                )
            }
            "settings" -> Sync.schedule(app, message.optBoolean("meteredSync", false))
            "pass-done" -> synchronized(passes) { passes[message.optString("id")]?.complete(message) }
        }
        emit(message)
    }

    private fun emit(message: JSONObject) {
        main.post { listeners.forEach { it(message) } }
    }

    /**
     * The payload — the core's JavaScript, the packages it imports, the shell — out of the APK and
     * onto disk, once per build of it. Keyed by the hash `prepare.mjs` wrote beside it, so an update
     * that changed nothing in it unpacks nothing, and one that did replaces it whole.
     */
    private fun unpack(): File {
        val sha = app.assets.open("payload.sha").bufferedReader().readText().trim()
        val root = File(app.filesDir, "payload")
        val target = File(root, sha)
        if (File(target, ".complete").exists()) {
            return target
        }
        val scratch = File(root, "$sha.partial")
        scratch.deleteRecursively()
        scratch.mkdirs()
        ZipInputStream(app.assets.open("payload.zip").buffered()).use { zip ->
            generateSequence { zip.nextEntry }.forEach { entry ->
                val file = File(scratch, entry.name)
                if (!file.canonicalPath.startsWith(scratch.canonicalPath)) {
                    error("an entry outside the payload: ${entry.name}")
                }
                if (entry.isDirectory) {
                    file.mkdirs()
                } else {
                    file.parentFile?.mkdirs()
                    file.outputStream().use { zip.copyTo(it) }
                }
            }
        }
        File(scratch, ".complete").writeText(sha)
        target.deleteRecursively()
        if (!scratch.renameTo(target)) {
            error("could not move the payload into place")
        }
        root.listFiles()?.filter { it.name != sha }?.forEach { it.deleteRecursively() }
        return target
    }
}
