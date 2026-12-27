import java.util.Properties
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val alookToolchain = Properties().apply {
    rootProject.file("gradle.properties").inputStream().use { load(it) }
}

val generatedWebView = file("src/main/java/ai/alook/android/generated/RustWebView.kt")
val generatedIpc = file("src/main/java/ai/alook/android/generated/Ipc.kt")
val generatedWebViewClient = file("src/main/java/ai/alook/android/generated/RustWebViewClient.kt")
val originalDocumentStartScriptCall =
    """WebViewCompat.addDocumentStartJavaScript(this, script, setOf("*"));"""
val restrictedDocumentStartScriptCall =
    """WebViewCompat.addDocumentStartJavaScript(this, script, AndroidNativeBridge.allowedOriginRules((context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0));"""
val blockedIpcJavascriptInterfaceOverride = "\n\n" + """
    override fun addJavascriptInterface(obj: Any, name: String) {
        if (name == "ipc") return
        super.addJavascriptInterface(obj, name)
    }
""".trim('\n')
val originalIpcInit = """
    init {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, "ipc", setOf("*")) { _, message, sourceOrigin, isMainFrame, _ ->
                // getData throws on ArrayBuffer payloads.
                val body = try { message.data } catch (e: IllegalStateException) { null }
                body?.let { m ->
                    val url = requestUrl(sourceOrigin, isMainFrame)
                    // Keep the UI thread available for handlers that wait on the main pipe.
                    // TODO: call the handler on the UI thread once WebView methods called from IPC handlers no longer wait on it,
                    // as with the event loop on the UI thread in https://github.com/tauri-apps/tao/issues/1402.
                    dispatcher.execute { Rust.ipc(webView.id, url, m) }
                }
            }
        } else {
            // No sender origin is available, so all frames use the tracked main-frame URL.
            // The URL may remain stale or `about:blank` until `onPageStarted` runs.
            webView.addJavascriptInterface(this, "ipc")
        }
    }
""".trim('\n')
val neuteredIpcInit = """
    init {
        // Neutered: main-frame IPC is routed exclusively through MainActivity's
        // origin- and main-frame-verified WebMessageListener for "ipc".
    }
""".trim('\n')
val originalIpcDispatch = """
    @JavascriptInterface
    fun postMessage(message: String?) {
        message?.let {m ->
            // we're not using WebView::getUrl() here because it needs to be executed on the main thread
            // and it would slow down the Ipc
            // so instead we track the current URL on the webview client
            Rust.ipc(webView.id, webViewClient.currentUrl, m)
        }
    }
""".trim('\n')
val neuteredIpcDispatch = """
    @JavascriptInterface
    fun postMessage(@Suppress("UNUSED_PARAMETER") message: String?) {
        // Neutered: main-frame IPC is routed exclusively through MainActivity's
        // origin- and main-frame-verified WebMessageListener for "ipc".
    }
""".trim('\n')
val modernErrorFallback = """
        } else {
            super.onReceivedError(view, request, error)
        }
""".trim('\n')
val modernRecoveryFallback = """
        } else if (
            request.isForMainFrame &&
            WebviewRecovery.handleMainFrameError(
                view,
                error.errorCode,
                request.url.toString(),
            )
        ) {
            return
        } else {
            super.onReceivedError(view, request, error)
        }
""".trim('\n')
val originalPageStartedCallback = """
    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
        // a POST redirected with 307 or 308 skips shouldOverrideUrlLoading and shouldInterceptRequest,
        // so the real server's response would load on the custom protocol host; reload it locally instead
        // interceptedState can't tell: it keeps every URL ever served, so a repeated POST to one would pass
        if (takeServedMainFrameUrl() != url.substringBefore('#') && isCustomProtocolHost(Uri.parse(url))) {
            // reload once the page commits: for a failed load this runs before its error page commits,
            // and a reload started now would add an entry after it
            reloadOnCommitUrl = url
            replacedPageUrl = url
            return
        }
        reloadOnCommitUrl = null
        replacedPageUrl = null
        currentUrl = url
        val webView = view as RustWebView
        if (interceptedState[url] == false && !webView.isDocumentStartScriptEnabled) {
            for (script in webView.initScripts) {
                view.evaluateJavascript(script, null)
            }
        }
        return Rust.onPageLoading(webView.id, url)
    }
""".trim('\n')
val exclusivePageStartedCallback = originalPageStartedCallback.replace(
    "        currentUrl = url",
    "        currentUrl = url\n        WebviewRecovery.recordAllowedUrl(url)",
)
val pageLoadedCall = "        Rust.onPageLoaded((view as RustWebView).id, url)"
val legacyAndSslRecoveryDispatch = "\n\n" + """
    @Suppress("DEPRECATION")
    override fun onReceivedError(
        view: WebView,
        errorCode: Int,
        description: String?,
        failingUrl: String?
    ) {
        if (!WebviewRecovery.handleError(view, errorCode, currentUrl, failingUrl)) {
            super.onReceivedError(view, errorCode, description, failingUrl)
        }
    }

    override fun onReceivedSslError(
        view: WebView,
        handler: SslErrorHandler,
        error: android.net.http.SslError
    ) {
        handler.cancel()
        WebviewRecovery.handleSslError(view, currentUrl, error.url)
    }

    override fun onRenderProcessGone(
        view: WebView,
        detail: android.webkit.RenderProcessGoneDetail
    ): Boolean {
        return WebviewRecovery.handleRenderProcessGone(view, currentUrl, detail.didCrash())
    }
""".trim('\n')

fun String.occurrencesOf(value: String): Int = windowed(value.length).count { it == value }

fun wireGeneratedWebViewRecovery(sourceFile: File) {
    var source = sourceFile.readText()
    if (listOf("handlePageCommitVisible", "handlePageStarted", "handlePageFinished").any(source::contains)) {
        throw GradleException("Stale Wry page-ready callback; regenerate RustWebViewClient")
    }
    if (source.occurrencesOf(originalPageStartedCallback) + source.occurrencesOf(exclusivePageStartedCallback) != 1) {
        throw GradleException("Wry RustWebViewClient initialization callback changed")
    }
    source = source.replace(originalPageStartedCallback, exclusivePageStartedCallback)
    if (!source.contains(modernRecoveryFallback)) {
        if (source.occurrencesOf(modernErrorFallback) != 1) {
            throw GradleException("Wry RustWebViewClient modern error callback changed")
        }
        source = source.replace(modernErrorFallback, modernRecoveryFallback)
    }
    if (!source.contains("WebviewRecovery.handleError(view, errorCode, currentUrl, failingUrl)")) {
        val guardIndex = source.indexOf("\nprivate object CustomProtocolHostGuard")
        val classEnd = if (guardIndex >= 0) source.lastIndexOf("\n}", guardIndex) else source.lastIndexOf("\n}")
        if (classEnd < 0) {
            throw GradleException("Wry RustWebViewClient class boundary is missing")
        }
        source = source.substring(0, classEnd) + legacyAndSslRecoveryDispatch + source.substring(classEnd)
    }
    sourceFile.writeText(source)
}

fun wireGeneratedWebViewSecurity(webViewFile: File, ipcFile: File) {
    var webViewSource = webViewFile.readText()
    val originalCount = webViewSource.occurrencesOf(originalDocumentStartScriptCall)
    val restrictedCount = webViewSource.occurrencesOf(restrictedDocumentStartScriptCall)
    if (originalCount + restrictedCount != 1) {
        throw GradleException("Wry RustWebView document-start script injection changed")
    }
    webViewSource = webViewSource.replace(originalDocumentStartScriptCall, restrictedDocumentStartScriptCall)
    if (!webViewSource.contains("if (name == \"ipc\") return")) {
        val classEnd = webViewSource.lastIndexOf("\n}")
        if (classEnd < 0) {
            throw GradleException("Wry RustWebView class boundary is missing")
        }
        webViewSource = webViewSource.substring(0, classEnd) + blockedIpcJavascriptInterfaceOverride + webViewSource.substring(classEnd)
    }
    webViewFile.writeText(webViewSource)

    var ipcSource = ipcFile.readText()
    val originalIpcInitCount = ipcSource.occurrencesOf(originalIpcInit)
    val neuteredIpcInitCount = ipcSource.occurrencesOf(neuteredIpcInit)
    if (originalIpcInitCount + neuteredIpcInitCount != 1) {
        throw GradleException("Wry Ipc.kt init block changed")
    }
    ipcSource = ipcSource.replace(originalIpcInit, neuteredIpcInit)

    val originalIpcCount = ipcSource.occurrencesOf(originalIpcDispatch)
    val neuteredIpcCount = ipcSource.occurrencesOf(neuteredIpcDispatch)
    if (originalIpcCount + neuteredIpcCount != 1) {
        throw GradleException("Wry Ipc.kt postMessage dispatch changed")
    }
    ipcSource = ipcSource.replace(originalIpcDispatch, neuteredIpcDispatch)
    ipcFile.writeText(ipcSource)
}

fun verifyGeneratedWebViewSecurity(webViewFile: File, ipcFile: File) {
    val webViewSource = webViewFile.readText()
    if (webViewSource.occurrencesOf(originalDocumentStartScriptCall) != 0) {
        throw GradleException("Generated RustWebView still exposes wildcard document-start scripts")
    }
    if (webViewSource.occurrencesOf(restrictedDocumentStartScriptCall) != 1) {
        throw GradleException("Generated RustWebView missing origin-restricted document-start scripts")
    }
    if (webViewSource.occurrencesOf(blockedIpcJavascriptInterfaceOverride.trim()) != 1) {
        throw GradleException("Generated RustWebView missing addJavascriptInterface(\"ipc\") block")
    }
    val ipcSource = ipcFile.readText()
    if (ipcSource.occurrencesOf("class Ipc(val webView: RustWebView, val webViewClient: RustWebViewClient)") != 1) {
        throw GradleException("Generated Ipc.kt lost required JNI constructor signature")
    }
    if (ipcSource.contains("Rust.ipc(")) {
        throw GradleException("Generated Ipc.kt still dispatches frame-blind Rust.ipc()")
    }
    if (ipcSource.contains("addWebMessageListener(")) {
        throw GradleException("Generated Ipc.kt still registers a WebMessageListener")
    }
    if (ipcSource.contains("addJavascriptInterface(")) {
        throw GradleException("Generated Ipc.kt still registers a JavascriptInterface")
    }
    if (ipcSource.contains("setOf(\"*\")")) {
        throw GradleException("Generated Ipc.kt still exposes wildcard origin rules")
    }
    if (ipcSource.occurrencesOf(neuteredIpcInit) != 1) {
        throw GradleException("Generated Ipc.kt missing neutered init block")
    }
    if (ipcSource.occurrencesOf(neuteredIpcDispatch) != 1) {
        throw GradleException("Generated Ipc.kt missing neutered postMessage stub")
    }
}

fun verifyGeneratedWebViewRecovery(sourceFile: File) {
    val source = sourceFile.readText()
    val required = listOf(
        "exclusive remote initialization callback" to exclusivePageStartedCallback,
        "modern main-frame recovery fallback" to modernRecoveryFallback,
        "legacy recovery dispatch" to
            "WebviewRecovery.handleError(view, errorCode, currentUrl, failingUrl)",
        "SSL recovery dispatch" to
            "WebviewRecovery.handleSslError(view, currentUrl, error.url)",
        "render process crash recovery dispatch" to
            "WebviewRecovery.handleRenderProcessGone(view, currentUrl, detail.didCrash())",
        "Wry fallback" to "super.onReceivedError(view, request, error)",
    )
    val missing = required.filterNot { source.occurrencesOf(it.second) == 1 }.map { it.first }
    if (missing.isNotEmpty()) {
        throw GradleException("Generated RustWebViewClient recovery gate failed: ${missing.joinToString()}")
    }
    val originalCalls = listOf(
        "currentUrl = url",
        "for (script in webView.initScripts)",
        "return Rust.onPageLoading(webView.id, url)",
        pageLoadedCall,
        modernRecoveryFallback,
    )
    if (originalCalls.any { source.occurrencesOf(it) != 1 } || listOf("handlePageCommitVisible", "handlePageStarted", "handlePageFinished").any(source::contains)) {
        throw GradleException("Generated RustWebViewClient lost Wry startup behavior")
    }
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

android {
    compileSdk = alookToolchain.getProperty("alook.compileSdk").toInt()
    buildToolsVersion = alookToolchain.getProperty("alook.buildTools")
    ndkVersion = alookToolchain.getProperty("alook.ndk")
    namespace = "ai.alook.android"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "ai.alook.android"
        minSdk = 24
        targetSdk = alookToolchain.getProperty("alook.compileSdk").toInt()
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        create("release") {
            val keystorePropsFile = file("keystore.properties")
            if (keystorePropsFile.exists()) {
                val keystoreProps = Properties().apply {
                    keystorePropsFile.inputStream().use { load(it) }
                }
                storeFile = file(keystoreProps.getProperty("storeFile").trim())
                storePassword = keystoreProps.getProperty("storePassword").trim()
                keyAlias = keystoreProps.getProperty("keyAlias").trim()
                keyPassword = keystoreProps.getProperty("keyPassword").trim()
            } else {
                storeFile = System.getenv("SIGNING_STORE_FILE")?.let { file(it) }
                storePassword = System.getenv("SIGNING_STORE_PASSWORD")
                keyAlias = System.getenv("SIGNING_KEY_ALIAS")
                keyPassword = System.getenv("SIGNING_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    kotlinOptions {
        jvmTarget = "11"
    }
    buildFeatures {
        buildConfig = true
    }
}

rust {
    rootDirRel = "../../../"
}

repositories {
    google()
    mavenCentral()
}

dependencies {
    implementation("androidx.browser:browser:1.10.0")
    implementation("androidx.webkit:webkit:1.16.0")
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.14.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    implementation("androidx.core:core-splashscreen:1.2.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))

listOf(
    "UniversalDebug",
    "UniversalRelease",
    "Arm64Debug",
    "Arm64Release",
    "ArmDebug",
    "ArmRelease",
    "X86Debug",
    "X86Release",
    "X86_64Debug",
    "X86_64Release",
).forEach { variant ->
    tasks.matching { it.name == "rustBuild$variant" }.configureEach {
        doLast {
            synchronized(project) {
                wireGeneratedWebViewRecovery(generatedWebViewClient)
                wireGeneratedWebViewSecurity(generatedWebView, generatedIpc)
            }
        }
    }
    val verify = tasks.register("verify${variant}WebviewRecovery") {
        mustRunAfter("rustBuild$variant")
        doLast {
            verifyGeneratedWebViewRecovery(generatedWebViewClient)
            verifyGeneratedWebViewSecurity(generatedWebView, generatedIpc)
        }
    }
    tasks.matching { it.name == "compile${variant}Kotlin" }.configureEach {
        dependsOn(verify)
    }
}

if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}
