// Every version is exact, stable and was at least seven days old when it was chosen; the checksums
// are in gradle/verification-metadata.xml and gradle/wrapper/gradle-wrapper.properties.
buildscript {
    dependencies {
        // The Kotlin that the Android plugin compiles with; its own default is older.
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
}

plugins {
    id("com.android.application") version "9.5.3" apply false
    id("com.google.protobuf") version "0.10.1" apply false
}
