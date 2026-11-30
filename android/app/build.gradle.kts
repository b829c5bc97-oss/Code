plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.linkdesk.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.linkdesk.app"
        minSdk = 26
        targetSdk = 34
        val run = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionCode = run
        versionName = "1.0.$run"
    }
    // Signing key comes from the build machine (CI keeps it privately), so new builds
    // install as updates over old ones. Falls back to the normal debug key.
    val ksPath = System.getenv("LINKDESK_KEYSTORE")
    val ksPass = System.getenv("LINKDESK_KEYSTORE_PASS")
    signingConfigs {
        if (ksPath != null && ksPass != null && file(ksPath).exists()) {
            create("linkdesk") {
                storeFile = file(ksPath)
                storePassword = ksPass
                keyAlias = "linkdesk"
                keyPassword = ksPass
            }
        }
    }
    buildTypes {
        getByName("debug") {
            signingConfigs.findByName("linkdesk")?.let { signingConfig = it }
        }
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("linkdesk") ?: signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { aidl = true }
}

dependencies {
    implementation("io.getstream:stream-webrtc-android:1.3.8")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Pro mode: runs a small helper with "developer" (shell) rights through the Shizuku app
    implementation("dev.rikka.shizuku:api:13.1.5")
    implementation("dev.rikka.shizuku:provider:13.1.5")
    // QR scanner from Google Play services (no camera permission needed)
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
}
