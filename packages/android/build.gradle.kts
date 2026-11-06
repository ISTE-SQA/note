plugins {
    id("com.android.application") version "9.5.0" apply false
    // AGP 9 compiles Kotlin itself (built-in Kotlin), so the app module no longer applies this plugin.
    // It stays declared here, unapplied, to put this Kotlin Gradle Plugin on the build classpath in
    // place of the older one AGP depends on.
    id("org.jetbrains.kotlin.android") version "2.4.21" apply false
}
