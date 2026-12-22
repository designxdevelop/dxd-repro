plugins {
    id("com.android.application")
}

abstract class CollectLicense : DefaultTask() {
    @get:InputFile abstract val licenseFile: RegularFileProperty
    @get:OutputDirectory abstract val output: DirectoryProperty

    @TaskAction fun collect() {
        licenseFile.get().asFile.copyTo(output.file("LICENSE").get().asFile, overwrite = true)
    }
}

android {
    namespace = "dev.repro.recorder"
    compileSdk {
        version = release(36) { minorApiLevel = 1 }
    }
    defaultConfig {
        applicationId = "dev.repro.recorder"
        minSdk = 30
        targetSdk = 36
        versionCode = 4
        versionName = "0.1.5"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

// Existing debug installs keep their local recordings and can coexist with the signed APK.
androidComponents.onVariants { variant ->
    if (variant.buildType == "release") variant.applicationId.set("com.designxdevelop.repro")
    val licenses = tasks.register<CollectLicense>("collect${variant.name.replaceFirstChar(Char::uppercase)}License") {
        licenseFile.set(rootProject.layout.projectDirectory.file("../LICENSE"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(licenses, CollectLicense::output)
}

dependencies {
    implementation("androidx.activity:activity:1.11.0")
    implementation("androidx.core:core:1.16.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.4")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
