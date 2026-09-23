package org.note.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.text.format.DateFormat
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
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
        /** The longest the launch screen is held. See [holdingSplash]. */
        private const val SPLASH_AT_MOST = 15_000L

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
    private var loaded: String? = null
    private var pendingActivation: String? = null
    private var chooser: ValueCallback<Array<Uri>>? = null
    private var unlisten: (() -> Unit)? = null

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
        web = WebView(this).apply {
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

        web.addJavascriptInterface(ThemeBridge(), "NoteAndroid")
        web.webViewClient = Client()
        web.webChromeClient = Chrome()
        web.setDownloadListener { url, userAgent, disposition, mime, _ -> download(url, userAgent, disposition, mime) }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // The shell first (ADR 0214): a dialog, one of the phone's screens, a tab it opened.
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

        pendingActivation = intent?.getStringExtra(Notifier.EXTRA_ID)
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
        intent.getStringExtra(Notifier.EXTRA_ID)?.let { activate(it) }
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
            "ready" -> show(message.getString("url"), message.getInt("port"))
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

    private fun bridgeScript(): String {
        val clock = JSONObject()
            .put("locale", Locale.getDefault().toLanguageTag())
            .put("hourCycle", if (DateFormat.is24HourFormat(this)) "h23" else "h12")
        return assets.open("bridge.js").bufferedReader().readText().replace("__NOTE_CLOCK__", clock.toString())
    }

    /** A tapped notification, handed to the shell once it is there to receive it. */
    private fun activate(id: String) {
        if (web.visibility == View.VISIBLE && web.progress >= 100) {
            NodeHost.send(JSONObject().put("type", "notification-activated").put("id", id))
        } else {
            pendingActivation = id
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
        val name = URLUtil.guessFileName(url, disposition, mime)
        val request = DownloadManager.Request(uri)
            .setMimeType(mime)
            .addRequestHeader("User-Agent", userAgent)
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        // The origin wants its launch secret, which the WebView carries as a cookie and the download
        // manager does not.
        if (uri.host == "127.0.0.1") {
            NodeHost.ready?.let { request.addRequestHeader("x-note-desktop", it.secret) }
        }
        getSystemService(DownloadManager::class.java).enqueue(request)
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            if (uri.host == "127.0.0.1") {
                return false
            }
            // Anywhere else is somewhere else's business, as on the desktop.
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
            return true
        }

        override fun onPageFinished(view: WebView, url: String) {
            holdingSplash = false
            web.visibility = View.VISIBLE
            status.visibility = View.GONE
            pendingActivation?.let { id ->
                pendingActivation = null
                // The shell subscribes to the bridge while it boots, a moment after the page loads.
                web.postDelayed({ NodeHost.send(JSONObject().put("type", "notification-activated").put("id", id)) }, 1500)
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            // The page's process died (usually memory). Start the window again rather than the app.
            recreate()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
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

    /** `note.setTheme`, which the shell calls whenever its theme changes: the bars follow it. */
    private inner class ThemeBridge {
        @JavascriptInterface
        fun setTheme(dark: Boolean) {
            runOnUiThread {
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                controller.isAppearanceLightStatusBars = !dark
                controller.isAppearanceLightNavigationBars = !dark
                window.decorView.setBackgroundColor(if (dark) Color.parseColor("#09090b") else Color.WHITE)
            }
        }
    }
}
