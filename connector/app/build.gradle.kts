// SPDX-License-Identifier: AGPL-3.0-or-later
// CONNECTOR_SHELL1 — the :app module. A Trusted Web Activity shell for
// https://rebelution.app with a PostMessage channel to the page, plus a plain
// WebView fallback when no TWA-capable browser is installed.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.rebelution.connector"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.rebelution.connector"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // androidx.browser >= 1.6.0 ships PostMessageService + TWA post-message support.
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
}
