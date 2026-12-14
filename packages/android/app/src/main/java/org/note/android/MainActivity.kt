package org.note.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.text.format.DateFormat
import android.graphics.Rect
import android.view.ActionMode
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.Locale
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * The window (ADR 0211): a WebView on the app's own loopback origin, which is the shell exactly as
 * the desktop app serves it — the same bytes, the same CSP, the same local copy behind it.
 *
 * What this adds is what a page cannot do for itself: the bridge (`assets/bridge.js`, injected before
 * the shell's first script), the system bars and the keyboard, links that leave the app, files in and
 * out, the back gesture, and a notification tapped from outside.
 */
class MainActivity : ComponentActivity() {
    companion object {
        /** The first menu id of the formatting entries in the selection toolbar ([FormatActions]). */
        private const val FORMAT_ITEM = 0x4e0100

        /** What the editor's format bar offers, by the name `__noteFormat` takes (`format-bar.ts`). */
        private val FORMATS = listOf(
            "strong" to "Bold",
            "emphasis" to "Italic",
            "strikethrough" to "Strikethrough",
            "code" to "Code",
            "link" to "Link"
        )

        /** The longest the launch screen is held. See [holdingSplash]. */
        private const val SPLASH_AT_MOST = 15_000L

        /**
         * Whether [uri] is on the app's own origin as [ready] names it: `http`, host `127.0.0.1`, exactly
         * its port, and no user name. False while there is no origin.
         *
         * **The port is the whole point** (audit 2026-12-14, H2). The launch secret is a cookie on host
         * `127.0.0.1`, and a cookie is not scoped by port — so a page on any other loopback port, which
         * any app on the phone may listen on, would be handed it with the navigation, and the download
         * path would send it as a header.
         */
        private fun isOwnOrigin(uri: Uri, ready: NodeHost.Ready?): Boolean =
            ready != null &&
                uri.scheme == "http" &&
                uri.host == "127.0.0.1" &&
                uri.port == ready.port &&
                uri.userInfo == null

        /**
         * The schemes a link may leave the app by, as on the desktop (`openable` in
         * `packages/desktop/src/window.ts`). Every installed app registers schemes of its own, and a
         * link in a mail is HTML somebody else wrote (audit 2026-12-14, L42).
         */
        private val OPENABLE = setOf("http", "https", "mailto", "tel")

        /** The most files one share copies ([receiveShare], audit 2026-12-14 L40). */
        private const val SHARE_MOST_FILES = 32

        /**
         * The largest file one share copies: the server's default upload limit (`MAX_UPLOAD_BYTES`),
         * past which the upload the share is for is refused anyway.
         */
        private const val SHARE_MOST_FILE_BYTES = 256L * 1024 * 1024

        /** The most one share copies in all, into the cache, before anybody has chosen where it goes. */
        private const val SHARE_MOST_BYTES = 1024L * 1024 * 1024

        /** Whether [uri] names this phone itself, where only the app's own origin is ever reached. */
        private fun isLoopback(uri: Uri): Boolean {
            val host = uri.host?.lowercase() ?: return false
            return host == "localhost" || host.startsWith("127.") || host == "[::1]" || host == "::1"
        }

        /**
         * The shape of the video in full screen, for [turnForVideo]: `landscape`, `portrait`, `pending`
         * while the page has not caught up, `none` for anything else in full screen, and `old-shell` for a
         * shell that does not keep its layout through a rotation — one from before that rule, or any
         * shell on a tablet, which has its room in either orientation and is not turned.
         */
        private val VIDEO_SHAPE = """
            (() => {
                if (!document.documentElement.hasAttribute("data-phone-screen")) return "old-shell";
                let element = document.fullscreenElement;
                while (element && element.shadowRoot && element.shadowRoot.fullscreenElement) {
                    element = element.shadowRoot.fullscreenElement;
                }
                if (!element) return "pending";
                const video = element instanceof HTMLVideoElement ? element : element.querySelector("video");
                if (!video) return "none";
                if (!video.videoWidth || !video.videoHeight) return "pending";
                return video.videoWidth > video.videoHeight ? "landscape" : "portrait";
            })()
        """.trimIndent()

        /** Whether a window exists at all; the background job leaves the Node running while one does. */
        @Volatile
        var alive = false
            private set

        /** Whether it is in front of somebody, which decides whether a push is drawn or left to the shell. */
        @Volatile
        var visible = false
            private set
    }

    private lateinit var web: WebView
    /**
     * Whether the launch screen stays up: until the first page has loaded, the Node has said it
     * failed, or [SPLASH_AT_MOST] has passed — after which the "Starting…" under it is the honest thing
     * to show, rather than a logo that never goes away.
     */
    @Volatile
    private var holdingSplash = true
    private lateinit var status: TextView
    private var bridge: ScriptHandler? = null
    private var bridgeOrigin: String? = null
    /**
     * What every call into [NativeBridge] must carry. `NoteAndroid` is in every frame of every origin
     * the WebView loads — `addJavascriptInterface` cannot be narrowed — but the script that holds this
     * is injected for the app's own origin only ([bridgeScript]), so the office sandbox or a page on
     * another port sees the interface and cannot use it (audit 2026-12-14, L41).
     */
    private val bridgeToken = java.util.UUID.randomUUID().toString()
    private var loaded: String? = null
    private var pendingActivation: JSONObject? = null
    private var chooser: ValueCallback<Array<Uri>>? = null
    private var unlisten: (() -> Unit)? = null
    /** A video the page put in full screen ([Chrome.onShowCustomView]), and how to hand it back. */
    private var fullscreen: View? = null
    private var fullscreenDone: WebChromeClient.CustomViewCallback? = null
    /** What the window's orientation was before a video in full screen turned it ([turnForVideo]). */
    private var orientationBefore: Int? = null

    private val pickFiles = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        chooser?.onReceiveValue(uris.toTypedArray())
        chooser = null
    }

    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        // Before `super`, as the library requires: it swaps `Theme.Note.Starting` for `Theme.Note`.
        installSplashScreen().setKeepOnScreenCondition { holdingSplash }
        super.onCreate(savedInstanceState)
        alive = true
        WindowCompat.setDecorFitsSystemWindows(window, false)

        val root = FrameLayout(this)
        web = NoteWebView(this).apply {
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.background))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.setSupportMultipleWindows(false)
            settings.userAgentString = "${settings.userAgentString} NoteAndroid/${BuildConfig.VERSION_NAME}"
            visibility = View.INVISIBLE
        }
        status = TextView(this).apply {
            text = getString(R.string.starting)
            setTextColor(ContextCompat.getColor(this@MainActivity, R.color.muted))
            gravity = Gravity.CENTER
            textSize = 15f
        }
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(status, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)

        // Edge to edge is what Android 15 draws regardless, so the shell is kept out from under the
        // status bar, the gesture bar and — the one that matters most — the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        window.decorView.postDelayed({ holdingSplash = false }, SPLASH_AT_MOST)

        web.addJavascriptInterface(NativeBridge(), "NoteAndroid")
        web.webViewClient = Client()
        web.webChromeClient = Chrome()
        web.setDownloadListener { url, userAgent, disposition, mime, _ -> download(url, userAgent, disposition, mime) }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // A video in full screen is left first, as it is everywhere else on the phone.
                if (fullscreen != null) {
                    leaveFullscreen()
                    return
                }
                // The shell first (ADR 0210): a dialog, one of the phone's screens, a tab it opened.
                // A shell too old to answer, or not loaded yet, says nothing and is treated as "no".
                if (web.visibility != View.VISIBLE) {
                    leave()
                    return
                }
                web.evaluateJavascript("typeof window.__noteBack === 'function' && window.__noteBack()") { taken ->
                    if (taken != "true") {
                        leave()
                    }
                }
            }

            private fun leave() {
                if (web.canGoBack()) {
                    web.goBack()
                } else {
                    // Kept, not finished: the window and its shell are what the next launch returns to.
                    moveTaskToBack(true)
                }
            }
        })

        pendingActivation = Notifier.activation(intent)
        intent?.let { receiveShare(it) }
        unlisten = NodeHost.listen(::fromNode)
        NodeHost.start(this)
        lifecycleScope.launch {
            val ready = NodeHost.awaitReady(120_000)
            if (ready == null) {
                status.text = getString(R.string.failed)
            } else {
                show(ready.url, ready.port)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        Notifier.activation(intent)?.let { activate(it) }
        receiveShare(intent)
    }

    /**
     * Something another app shared with this one — text, a link, pictures, files.
     *
     * A `content://` stream is readable by this activity for as long as it has the intent and by
     * nothing else, so each one is copied into the cache now, one directory per share, and the Node is
     * told what was copied. It holds the share until the shell has placed it, serves the files to the
     * page, and deletes the directory after (`packages/desktop/src/android/share.ts`). The copying is
     * off the main thread; a share of a few large videos is the case that would otherwise freeze the
     * window it is arriving in.
     *
     * Only another app's `content:` streams are read ([shareable]), at most [SHARE_MOST_FILES] of
     * them, none over [SHARE_MOST_FILE_BYTES] and [SHARE_MOST_BYTES] in all; the rest is left out.
     */
    private fun receiveShare(intent: Intent) {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) {
            return
        }
        // Consumed: a configuration change re-delivers the same intent to `onCreate`.
        setIntent(Intent(intent).setAction(Intent.ACTION_MAIN))
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
        val uris = mutableListOf<Uri>()
        intent.clipData?.let { clip -> for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(uris::add) }
        if (uris.isEmpty()) {
            if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
                @Suppress("DEPRECATION")
                intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.let(uris::addAll)
            } else {
                @Suppress("DEPRECATION")
                (intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri)?.let(uris::add)
            }
        }
        val id = java.util.UUID.randomUUID().toString()
        lifecycleScope.launch(kotlinx.coroutines.Dispatchers.IO) {
            val folder = java.io.File(cacheDir, "shared/$id").apply { mkdirs() }
            val files = org.json.JSONArray()
            val taken = uris.distinct().filter { shareable(it) }
            if (taken.size < uris.distinct().size) {
                android.util.Log.w("Note", "a share named ${uris.distinct().size - taken.size} streams this app does not read")
            }
            var budget = SHARE_MOST_BYTES
            taken.take(SHARE_MOST_FILES).forEachIndexed { index, uri ->
                runCatching {
                    val (name, size) = describe(uri)
                    val limit = minOf(SHARE_MOST_FILE_BYTES, budget)
                    if (size > limit) {
                        android.util.Log.w("Note", "a shared file of $size bytes is over the share's limit")
                        return@runCatching
                    }
                    val type = contentResolver.getType(uri) ?: "application/octet-stream"
                    val target = java.io.File(folder, "$index-${name.replace(Regex("[/\\\u0000]"), "_")}")
                    val written = contentResolver.openInputStream(uri)?.use { input -> copyAtMost(input, target, limit) }
                        ?: return@runCatching
                    if (written < 0) {
                        android.util.Log.w("Note", "a shared file went over the share's limit while it was copied")
                        return@runCatching
                    }
                    budget -= written
                    files.put(
                        JSONObject()
                            .put("path", target.absolutePath)
                            .put("name", name)
                            .put("type", type)
                            .put("size", written)
                    )
                }
            }
            val share = JSONObject().put("id", id).put("files", files)
            text?.let { share.put("text", it) }
            subject?.let { share.put("subject", it) }
            // A share is often what started the app, and `send` before the Node is up goes nowhere.
            NodeHost.awaitReady(120_000) ?: return@launch
            NodeHost.send(JSONObject().put("type", "share").put("share", share))
        }
    }

    /**
     * Whether a shared stream is one this app reads: a `content:` URI of another app's provider
     * (audit 2026-12-14, L40). A `file:` URI is read with this app's own rights, which reach its
     * local copy, its keys and the Node's payload; so is a provider of this app's own. Another app
     * may put either in a share, and one tap then uploads it.
     */
    private fun shareable(uri: Uri): Boolean {
        if (uri.scheme?.lowercase() != android.content.ContentResolver.SCHEME_CONTENT) {
            return false
        }
        val authority = uri.authority ?: return false
        if (authority == packageName || authority.startsWith("$packageName.")) {
            return false
        }
        @Suppress("DEPRECATION")
        val owner = runCatching { packageManager.resolveContentProvider(authority, 0)?.packageName }.getOrNull()
        return owner != packageName
    }

    /**
     * Copies [input] into [target], at most [limit] bytes. The bytes written, or -1 — with [target]
     * deleted — for a stream longer than that: a provider's stated size is only what it says.
     */
    private fun copyAtMost(input: java.io.InputStream, target: java.io.File, limit: Long): Long {
        var written = 0L
        target.outputStream().use { output ->
            val buffer = ByteArray(64 * 1024)
            var read = input.read(buffer)
            while (read >= 0 && written + read <= limit) {
                output.write(buffer, 0, read)
                written += read
                read = input.read(buffer)
            }
            // Stopped with bytes still coming: over the limit.
            if (read >= 0) {
                written = -1
            }
        }
        if (written < 0) {
            target.delete()
        }
        return written
    }

    /** The name and size a content provider gives a stream, where it gives them. */
    private fun describe(uri: Uri): Pair<String, Long> {
        var name = uri.lastPathSegment?.substringAfterLast('/') ?: "shared file"
        var size = -1L
        runCatching {
            contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        cursor.getString(0)?.let { name = it }
                        if (!cursor.isNull(1)) {
                            size = cursor.getLong(1)
                        }
                    }
                }
        }
        return name to size
    }

    override fun onStart() {
        super.onStart()
        visible = true
        NodeHost.send(JSONObject().put("type", "foreground").put("value", true))
        Sync.returned(this)
    }

    override fun onStop() {
        visible = false
        NodeHost.send(JSONObject().put("type", "foreground").put("value", false))
        Sync.left(this)
        super.onStop()
    }

    override fun onDestroy() {
        alive = false
        unlisten?.invoke()
        web.destroy()
        super.onDestroy()
    }

    private fun fromNode(message: JSONObject) {
        when (message.optString("type")) {
            "load" -> NodeHost.ready?.let { show(message.getString("url"), it.port, force = true) }
            "confirm-server" -> confirmServer(message)
            "failed" -> {
                holdingSplash = false
                status.visibility = View.VISIBLE
                status.text = message.optString("message", getString(R.string.failed))
            }
            // A Node that started again — after a crash, or Android stopping it while the phone slept —
            // has a launch secret of its own, and the page still holds the old one: every request it
            // made from then on was refused, which drew as plugins that were not there and a chat that
            // loaded for ever. A new address is a new page; the same one is left alone.
            "ready" -> {
                val url = message.getString("url")
                show(url, message.getInt("port"), force = loaded != null && loaded != url)
            }
        }
    }

    /** Points the WebView at the origin, with the bridge registered for exactly that origin first. */
    private fun show(url: String, port: Int, force: Boolean = false) {
        val origin = "http://127.0.0.1:$port"
        if (bridgeOrigin != origin && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            bridge?.remove()
            bridge = WebViewCompat.addDocumentStartJavaScript(web, bridgeScript(), setOf(origin))
            bridgeOrigin = origin
        }
        if (!force && loaded != null) {
            return
        }
        loaded = url
        web.loadUrl(url)
        maybeAskForNotifications()
    }

    /**
     * `bridge.js`, with this phone's clock, inside a scope that holds [bridgeToken] and hands it to
     * [NativeBridge] on every call. The bridge's `window.NoteAndroid` is read as that scope's bound
     * copy: the token never sits on `window`, where every script on the page could read it, and a
     * bridge that stopped naming `window.NoteAndroid` would reach the raw interface and be refused
     * rather than let through.
     */
    private fun bridgeScript(): String {
        val clock = JSONObject()
            .put("locale", Locale.getDefault().toLanguageTag())
            .put("hourCycle", if (DateFormat.is24HourFormat(this)) "h23" else "h12")
        val bridge = assets.open("bridge.js").bufferedReader().readText()
            .replace("__NOTE_CLOCK__", clock.toString())
            .replace("window.NoteAndroid", "boundNoteAndroid")
        return "(() => {\n" +
            "const nativeNoteAndroid = window.NoteAndroid;\n" +
            "const bridgeToken = ${JSONObject.quote(bridgeToken)};\n" +
            "const boundNoteAndroid = nativeNoteAndroid && Object.freeze({\n" +
            "    setFormattable: (value) => nativeNoteAndroid.setFormattable(bridgeToken, Boolean(value)),\n" +
            "    saveFile: (name, mime, text) => nativeNoteAndroid.saveFile(bridgeToken, String(name), String(mime), String(text)),\n" +
            "    setTheme: (dark) => nativeNoteAndroid.setTheme(bridgeToken, Boolean(dark))\n" +
            "});\n" +
            bridge +
            "\n})();\n"
    }

    /** A tapped notification, handed to the shell once it is there to receive it. */
    private fun activate(activation: JSONObject) {
        if (web.visibility == View.VISIBLE && web.progress >= 100) {
            NodeHost.send(activation)
        } else {
            pendingActivation = activation
        }
    }

    private fun maybeAskForNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            val prefs = getSharedPreferences("note-ui", MODE_PRIVATE)
            if (!prefs.getBoolean("asked-notifications", false)) {
                prefs.edit().putBoolean("asked-notifications", true).apply()
                askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    /** The one question the core asks outside the page (audit H1), asked in a dialog the page cannot draw. */
    private fun confirmServer(message: JSONObject) {
        val id = message.getString("id")
        val answer = { value: Boolean -> NodeHost.send(JSONObject().put("type", "answer").put("id", id).put("value", value)) }
        AlertDialog.Builder(this)
            .setTitle(R.string.confirm_server_title)
            .setMessage(
                "Connect this app to ${message.optString("to")}? It is connected to ${message.optString("from")}, " +
                    "and connecting deletes everything this phone keeps of it."
            )
            .setNegativeButton(R.string.cancel) { _, _ -> answer(false) }
            .setPositiveButton(R.string.confirm_server_connect) { _, _ -> answer(true) }
            .setOnCancelListener { answer(false) }
            .show()
    }

    private fun download(url: String, userAgent: String, disposition: String?, mime: String?) {
        val uri = Uri.parse(url)
        if (uri.scheme != "http" && uri.scheme != "https") {
            return
        }
        // The app's own origin is copied by the app: the download manager waits for a network that a
        // file from the local copy does not need (`LocalDownload`). In a service of its own, so that it
        // finishes when the app leaves the screen (`DownloadService`).
        if (isOwnOrigin(uri, NodeHost.ready)) {
            Toast.makeText(this, getString(R.string.download_started), Toast.LENGTH_SHORT).show()
            DownloadService.start(this, LocalDownload.Request(url, userAgent, disposition, mime))
            return
        }
        // Anything else on this phone is another app's server, or an origin of ours that has gone:
        // nothing is fetched from it, by this app or by the download manager on its behalf (H2).
        if (isLoopback(uri)) {
            return
        }
        // Not `URLUtil.guessFileName` on its own: it saved every file as `content.bin` (`SavedFile`).
        val name = SavedFile.name(url, disposition, mime)
        val request = DownloadManager.Request(uri)
            .setMimeType(SavedFile.type(name, mime))
            .addRequestHeader("User-Agent", userAgent)
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        getSystemService(DownloadManager::class.java).enqueue(request)
    }

    private inner class Client : WebViewClient() {
        /**
         * Only the app's own origin loads in the window ([isOwnOrigin]); before the Node is ready
         * there is none, and nothing loads. Another port on loopback is refused outright — it is
         * another app's server, and handing it to a browser would serve no one.
         *
         * Anywhere else is somewhere else's business, as on the desktop — but only a link somebody
         * tapped, in the top frame, by a scheme on [OPENABLE] leaves the app (L42). A frame that
         * navigates itself, or a page that navigates on a timer, opens nothing.
         */
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            if (isOwnOrigin(uri, NodeHost.ready)) {
                return false
            }
            if (isLoopback(uri)) {
                return true
            }
            val scheme = uri.scheme?.lowercase() ?: return true
            if (request.isForMainFrame && request.hasGesture() && scheme in OPENABLE) {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
            }
            return true
        }

        override fun onPageFinished(view: WebView, url: String) {
            holdingSplash = false
            web.visibility = View.VISIBLE
            status.visibility = View.GONE
            pendingActivation?.let { activation ->
                pendingActivation = null
                // The shell subscribes to the bridge while it boots, a moment after the page loads.
                web.postDelayed({ NodeHost.send(activation) }, 1500)
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            // The page's process died (usually memory). Start the window again rather than the app.
            recreate()
            return true
        }
    }

    /** Puts the page's video back where it was, the bars back on screen, and the screen back the way it was held. */
    private fun leaveFullscreen() {
        val view = fullscreen ?: return
        val done = fullscreenDone
        // Cleared before the callback: the WebView answers it by calling `onHideCustomView`, which
        // lands back here and must find nothing left to do.
        fullscreen = null
        fullscreenDone = null
        (window.decorView as ViewGroup).removeView(view)
        WindowCompat.getInsetsController(window, window.decorView).show(WindowInsetsCompat.Type.systemBars())
        orientationBefore?.let { requestedOrientation = it }
        orientationBefore = null
        done?.onCustomViewHidden()
    }

    /** Over the whole window, bars hidden until a swipe brings them back for a moment. */
    private fun hideBars() {
        WindowCompat.getInsetsController(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    /**
     * Turned while a video is in full screen: the bars stay hidden. The activity is not recreated by a
     * rotation (`configChanges` in the manifest), and the hidden bars are the window's state rather
     * than the activity's, but some phones bring them back as part of the turn.
     */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (fullscreen != null) {
            hideBars()
        }
    }

    /**
     * **A video wider than it is tall turns the screen** when it goes full screen, as a phone's own
     * video players do, and the screen is given back when it leaves. `SENSOR_LANDSCAPE` rather than
     * a fixed landscape, so the phone can still be turned the other way up.
     *
     * The page is asked what it is showing: the video that is in full screen, followed down through the
     * plugins' shadow roots, and its own size. Asked again for a moment if the page has not caught up
     * yet — `onShowCustomView` can come before the document says which element is in full screen, and
     * before the player has read the file's header.
     *
     * **Only for a shell that keeps its layout through the turn** (`data-phone-screen`,
     * `state/compact.ts` in the client). An older one swaps the phone's layout for the desktop's when
     * the window is wider than 768 pixels, which takes the video out of the page and so out of full
     * screen — turning the screen for it would end it at once, every time.
     */
    private fun turnForVideo(tries: Int = 0) {
        web.evaluateJavascript(VIDEO_SHAPE) { answer ->
            if (fullscreen == null || orientationBefore != null) {
                return@evaluateJavascript
            }
            when (answer) {
                "\"landscape\"" -> {
                    orientationBefore = requestedOrientation
                    requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                }
                "\"pending\"" -> if (tries < 10) {
                    web.postDelayed({ turnForVideo(tries + 1) }, 150)
                }
            }
        }
    }

    private inner class Chrome : WebChromeClient() {
        /**
         * The full-screen button on a `<video>`'s controls. A WebView draws nothing for it unless the
         * app does: the player hands over a view and the app is expected to put it on top of
         * everything, which is all this is — over the whole window, bars hidden until a swipe.
         */
        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            if (fullscreen != null) {
                callback.onCustomViewHidden()
                return
            }
            fullscreen = view
            fullscreenDone = callback
            view.setBackgroundColor(Color.BLACK)
            (window.decorView as ViewGroup).addView(
                view,
                FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            )
            hideBars()
            turnForVideo()
        }

        override fun onHideCustomView() {
            leaveFullscreen()
        }

        /**
         * What a `<video>` shows before it has a frame. The WebView's own is a grey play button
         * drawn over the page; a transparent pixel lets the still the file plugin sets (`poster`), or
         * the video's own first frame, be what is seen instead.
         */
        override fun getDefaultVideoPoster(): Bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)

        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams
        ): Boolean {
            chooser?.onReceiveValue(null)
            chooser = callback
            val types = params.acceptTypes.filter { it.isNotBlank() }.ifEmpty { listOf("*/*") }
            runCatching { pickFiles.launch(types.toTypedArray()) }.onFailure {
                chooser?.onReceiveValue(null)
                chooser = null
            }
            return true
        }
    }

    /**
     * The selection toolbar Android draws over a selection in the page — Cut, Copy, Paste, Select all,
     * Share — with the editor's formatting added while a document's selection has the focus. The
     * editor draws no bar of its own for a finger's selection (`format-bar.ts`), so this is where Bold
     * lives on a phone, next to Copy, where a person looks for it.
     */
    private inner class NoteWebView(context: android.content.Context) : WebView(context) {
        override fun startActionMode(callback: ActionMode.Callback, type: Int): ActionMode? =
            super.startActionMode(FormatActions(callback), type)
    }

    /** Whether the page's focused selection can be formatted, as the editor last said (`setFormattable`). */
    @Volatile
    private var formattable = false
    private var selectionMode: ActionMode? = null

    private inner class FormatActions(private val inner: ActionMode.Callback) : ActionMode.Callback2() {
        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
            selectionMode = mode
            return inner.onCreateActionMode(mode, menu)
        }

        override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
            inner.onPrepareActionMode(mode, menu)
            FORMATS.forEachIndexed { index, _ -> menu.removeItem(FORMAT_ITEM + index) }
            if (formattable) {
                FORMATS.forEachIndexed { index, (_, label) ->
                    // After the system's own entries: Cut and Copy stay where a thumb expects them.
                    menu.add(Menu.NONE, FORMAT_ITEM + index, 100 + index, label)
                        .setShowAsAction(MenuItem.SHOW_AS_ACTION_IF_ROOM)
                }
            }
            return true
        }

        override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
            val index = item.itemId - FORMAT_ITEM
            if (index in FORMATS.indices) {
                web.evaluateJavascript("window.__noteFormat && window.__noteFormat(${JSONObject.quote(FORMATS[index].first)})", null)
                // A link moves the caret into the target, so the selection it was about is gone.
                if (FORMATS[index].first == "link") {
                    mode.finish()
                }
                return true
            }
            return inner.onActionItemClicked(mode, item)
        }

        override fun onDestroyActionMode(mode: ActionMode) {
            if (selectionMode === mode) {
                selectionMode = null
            }
            inner.onDestroyActionMode(mode)
        }

        override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
            if (inner is ActionMode.Callback2) {
                inner.onGetContentRect(mode, view, outRect)
            } else {
                super.onGetContentRect(mode, view, outRect)
            }
        }
    }

    /**
     * `NoteAndroid`: what the shell's bridge asks of the app that a request to the origin cannot do —
     * the toolbar's formatting, a file into Downloads, the bars' colours.
     *
     * Every method takes [bridgeToken] first and does nothing without it (audit 2026-12-14, L41). The
     * interface itself is in every frame of every origin; only the app's own origin is handed the
     * token ([bridgeScript]). Not `WebViewCompat.addWebMessageListener`, which can be narrowed to an
     * origin and the main frame: its messages are asynchronous, and `note.saveFile` answers at once
     * with the stored name.
     */
    private inner class NativeBridge {
        /** Whether a call carried [bridgeToken], compared in time that does not depend on the guess. */
        private fun admitted(token: String?): Boolean =
            token != null &&
                java.security.MessageDigest.isEqual(token.toByteArray(Charsets.UTF_8), bridgeToken.toByteArray(Charsets.UTF_8))

        /** `note.selectionFormats`: the toolbar gains or loses the formatting entries while it is up. */
        @JavascriptInterface
        fun setFormattable(token: String?, value: Boolean) {
            if (!admitted(token) || formattable == value) {
                return
            }
            formattable = value
            runOnUiThread { selectionMode?.invalidate() }
        }

        /** `note.saveFile`: text the shell built, into Downloads (`TextDownload`). The stored name, or null. */
        @JavascriptInterface
        fun saveFile(token: String?, name: String, mime: String, text: String): String? {
            if (!admitted(token)) {
                return null
            }
            return runCatching { TextDownload.save(this@MainActivity, name, mime, text) }
                .onFailure { android.util.Log.w("Note", "could not save $name", it) }
                .getOrNull()
        }

        /** `note.setTheme`, which the shell calls whenever its theme changes: the bars follow it. */
        @JavascriptInterface
        fun setTheme(token: String?, dark: Boolean) {
            if (!admitted(token)) {
                return
            }
            runOnUiThread {
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                controller.isAppearanceLightStatusBars = !dark
                controller.isAppearanceLightNavigationBars = !dark
                window.decorView.setBackgroundColor(if (dark) Color.parseColor("#09090b") else Color.WHITE)
            }
        }
    }
}
