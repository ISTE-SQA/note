import groovy.json.JsonSlurper
import java.util.Properties

plugins {
    id("com.android.application")
}

/*
 * Firebase, without the google-services plugin (ADR 0211).
 *
 * The plugin refuses to build at all without `google-services.json`, and this app has to build — and
 * work, minus pushes — for anyone who has not made a Firebase project. So the four values the
 * messaging client needs are read here when the file is present and compiled in as BuildConfig
 * fields, and `NoteApp` initialises Firebase from them by hand. Absent, they are empty and the app
 * never asks Google for a token.
 */
@Suppress("UNCHECKED_CAST")
val firebase: Map<String, String> = run {
    val file = project.file("google-services.json")
    if (!file.exists()) {
        return@run emptyMap()
    }
    val json = JsonSlurper().parse(file) as Map<String, Any?>
    val info = json["project_info"] as Map<String, Any?>
    val clients = json["client"] as List<Map<String, Any?>>
    val client = clients.firstOrNull {
        val android = (it["client_info"] as Map<String, Any?>)["android_client_info"] as Map<String, Any?>
        android["package_name"] == "org.note.android"
    } ?: error("google-services.json has no client for org.note.android")
    val keys = client["api_key"] as List<Map<String, Any?>>
    mapOf(
        "projectId" to info["project_id"].toString(),
        "senderId" to info["project_number"].toString(),
        "appId" to (client["client_info"] as Map<String, Any?>)["mobilesdk_app_id"].toString(),
        "apiKey" to keys.first()["current_key"].toString()
    )
}

android {
    namespace = "org.note.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "org.note.android"
        minSdk = 29
        targetSdk = 35
        versionCode = 19
        versionName = "1.0.18"
        buildConfigField("String", "FCM_PROJECT_ID", "\"${firebase["projectId"] ?: ""}\"")
        buildConfigField("String", "FCM_SENDER_ID", "\"${firebase["senderId"] ?: ""}\"")
        buildConfigField("String", "FCM_APP_ID", "\"${firebase["appId"] ?: ""}\"")
        buildConfigField("String", "FCM_API_KEY", "\"${firebase["apiKey"] ?: ""}\"")
        ndk {
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Signed by whoever releases it; `signing.properties` beside this file, when present.
            val signing = project.file("signing.properties")
            if (signing.exists()) {
                val props = Properties().apply { signing.inputStream().use { stream -> load(stream) } }
                signingConfig = signingConfigs.create("release") {
                    storeFile = project.file(props.getProperty("storeFile"))
                    storePassword = props.getProperty("storePassword")
                    keyAlias = props.getProperty("keyAlias")
                    keyPassword = props.getProperty("keyPassword")
                }
            } else {
                signingConfig = signingConfigs.getByName("debug")
            }
        }
    }

    packaging {
        // The Node is an executable named lib*.so, and an executable must be a real file on disk:
        // Android runs nothing straight out of an APK. Legacy packaging extracts it (and the libraries
        // it needs) into the app's native library directory, which is the one place it may exec from.
        jniLibs.useLegacyPackaging = true
    }

    androidResources {
        // The payload is already compressed; compressing the zip again costs time for nothing.
        noCompress += listOf("zip")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    // 1.18, not 1.19: core 1.19 refuses to build against anything below compileSdk 37 (its AAR
    // metadata says so), and moving compileSdk is a change of its own rather than a library bump.
    implementation("androidx.core:core-ktx:1.18.0")
    // The launch screen (`Theme.Note.Starting`): the same system splash on Android 10 and 11 as on 12
    // and newer, and a way to keep it up until the shell has loaded rather than for one frame.
    implementation("androidx.core:core-splashscreen:1.2.0")
    implementation("androidx.activity:activity-ktx:1.13.0")
    // Declared rather than inherited: `registerForActivityResult` needs Fragment 1.3.0 or newer, and
    // what arrived transitively was older — which release lint refuses (InvalidFragmentVersionForActivityResult)
    // because an old Fragment can drop the result. Debug builds skip that lint, so only the first release
    // build found it.
    implementation("androidx.fragment:fragment-ktx:1.9.1")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.work:work-runtime-ktx:2.12.0")
    implementation("com.google.firebase:firebase-messaging:26.0.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
}
