plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    buildFeatures { buildConfig = true }
    namespace = "io.github.podshelf.car"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.podshelf.car"
        minSdk = 26
        targetSdk = 35
        versionCode = 10
        versionName = "0.3.2"
    }

    signingConfigs {
        create("release") {
            storeFile = file("../podshelf-car.jks")
            // the password is no longer written here (2026-12-28): pass it as PODSHELF_CAR_KEY_PASSWORD when building.
            // This old car app is retired; the native PodShelf app (podshelf-android) replaces it.
            storePassword = System.getenv("PODSHELF_CAR_KEY_PASSWORD") ?: ""
            keyAlias = "podshelf"
            keyPassword = System.getenv("PODSHELF_CAR_KEY_PASSWORD") ?: ""
        }
    }

    buildTypes {
        // the signing key isn't in the repository; without it (e.g. the weekly health check) builds use the default debug key
        val hasKey = file("../podshelf-car.jks").exists()
        release {
            isMinifyEnabled = false
            if (hasKey) signingConfig = signingConfigs.getByName("release")
        }
        debug {
            if (hasKey) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    lint { checkReleaseBuilds = false; abortOnError = false }
}

dependencies {
    implementation("androidx.media3:media3-exoplayer:1.5.1")
    implementation("androidx.media3:media3-session:1.5.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("com.google.android.gms:play-services-auth:21.3.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-guava:1.9.0")
    implementation("com.google.guava:guava:33.3.1-android")
    testImplementation("junit:junit:4.13.2")
    testImplementation("net.sf.kxml:kxml2:2.3.0")
}
