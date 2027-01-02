import javax.inject.Inject
import org.gradle.process.ExecOperations

plugins {
    id("com.android.application")
    id("com.google.protobuf")
}

val repository = rootDir.resolve("../../..")
val tailnetHelper = repository.resolve("helpers/tailnet")

// The number of the trial's build, from the workflow's run. A later build replaces an earlier one
// on the phone only when its number is higher.
val trialBuild = providers.gradleProperty("trialBuild").map(String::toInt).orElse(1)

android {
    namespace = "io.lazurio.app"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    ndkVersion = "29.0.14206865"

    defaultConfig {
        // Android 11 is the first system that tells an app why its process ended
        // (ApplicationExitInfo), which the trial needs, and the first with insets for the keyboard.
        minSdk = 30
        targetSdk = 36
        versionCode = trialBuild.get()
        versionName = "0.1.0"
    }

    // Only the languages of the app's own words, not every one its libraries come with.
    androidResources { localeFilters += listOf("en", "cs") }

    // The trial is a flavor of its own, so that src/trial and these lines are all there is to
    // remove when the app itself is built from the rest.
    flavorDimensions += "purpose"
    productFlavors {
        create("trial") {
            dimension = "purpose"
            applicationId = "io.lazurio.app.trial"
            versionNameSuffix = "-trial.${trialBuild.get()}"
        }
    }

    buildTypes {
        debug {
            // Only for the emulator, against the test tailnet (../testnet), and signed there.
            signingConfig = null
            ndk { abiFilters += "x86_64" }
        }
        release {
            // Left unsigned on purpose: sign-trial.sh signs it with the key of the computer that
            // installs it, so the repository holds neither a key nor an app ready to install.
            signingConfig = null
            isMinifyEnabled = false
            ndk { abiFilters += "arm64-v8a" }
        }
    }

    buildFeatures { buildConfig = true }

    sourceSets {
        // The networks the app knows. The emulator's build takes the test network's list instead.
        getByName("release") { assets.directories += "$repository/apps/desktop/tailnets" }
        getByName("debug") {
            assets.directories +=
                providers.gradleProperty("testTailnet").getOrElse("$repository/apps/desktop/tailnets")
        }
        getByName("test") {
            resources.directories += "$repository/packages/shared/navigation"
            resources.directories += "$repository/packages/shared/registration"
            resources.directories += "$repository/packages/shared/integrations"
        }
    }

    // Libraries stay uncompressed and aligned, so the system maps them straight from the APK.
    packaging { jniLibs { useLegacyPackaging = false } }

    lint {
        warningsAsErrors = true
        // A newer version of a library waits for its seven days (AGENTS.md).
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion")
        // The system the trial is tested with, and only for phones.
        disable += setOf("OldTargetApi", "ChromeOsAbiSupport")
        // Its advice is a library the app does not have.
        disable += "UseKtx"
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
        allWarningsAsErrors = true
    }
}

java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }

android.compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

// The same protocol as the desktop app's, from the same files.
android.sourceSets.getByName("main") {
    (this as ExtensionAware).extensions.configure<SourceDirectorySet>("proto") {
        srcDir(repository.resolve("proto"))
    }
}

protobuf {
    protoc { artifact = "com.google.protobuf:protoc:4.37.0" }
    generateProtoTasks { all().configureEach { builtins { create("java") { option("lite") } } } }
}

dependencies {
    implementation("androidx.activity:activity:1.13.0")
    implementation("androidx.browser:browser:1.10.0")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("com.google.protobuf:protobuf-javalite:4.37.0")
    implementation("com.squareup.okhttp3:okhttp:5.4.0")
    testImplementation("junit:junit:4.13.2")
    // android.jar holds only stubs of org.json for unit tests.
    testImplementation("org.json:json:20260814")
}

/** Builds the tailnet helper as a library (helpers/tailnet/mobile.go) for one processor. */
abstract class TailnetLibrary @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sources: ConfigurableFileCollection

    @get:Internal abstract val module: DirectoryProperty

    @get:Internal abstract val ndk: DirectoryProperty

    @get:Input abstract val ndkVersion: Property<String>

    @get:Input abstract val abis: SetProperty<String>

    @get:Input abstract val tags: ListProperty<String>

    @get:Input abstract val libraryVersion: Property<String>

    @get:Input abstract val minSdk: Property<Int>

    @get:OutputDirectory abstract val output: DirectoryProperty

    @TaskAction
    fun build() {
        val host = if (System.getProperty("os.name").startsWith("Mac")) "darwin-x86_64" else "linux-x86_64"
        val compilers = ndk.get().asFile.resolve("toolchains/llvm/prebuilt/$host/bin")
        for (abi in abis.get()) {
            val (goArch, triple) =
                when (abi) {
                    "arm64-v8a" -> "arm64" to "aarch64-linux-android"
                    "x86_64" -> "amd64" to "x86_64-linux-android"
                    else -> error("no build for $abi")
                }
            exec.exec {
                workingDir = module.get().asFile
                environment("GOOS", "android")
                environment("GOARCH", goArch)
                environment("CGO_ENABLED", "1")
                environment("CC", compilers.resolve("$triple${minSdk.get()}-clang").path)
                commandLine(
                    "go",
                    "build",
                    "-buildmode=c-shared",
                    "-trimpath",
                    "-buildvcs=false",
                    "-tags",
                    tags.get().joinToString(","),
                    "-ldflags",
                    // 16 KB pages, which phones with Android 15 and newer may use.
                    "-s -w -X main.version=${libraryVersion.get()} " +
                        "-extldflags=-Wl,-z,max-page-size=16384,-soname,liblazurio_tailnet.so",
                    "-o",
                    output.get().file("$abi/liblazurio_tailnet.so").asFile.path,
                    ".",
                )
            }
            // Go writes a C header beside the library, which nothing here reads.
            output.get().file("$abi/liblazurio_tailnet.h").asFile.delete()
        }
    }
}

// The tags without which the library refuses to run (helpers/tailnet/harden.go), from the one place
// that names them.
val hardeningTags: Provider<String> =
    providers
        .fileContents(layout.projectDirectory.file("../../../../scripts/lib/helper-build.ts"))
        .asText
        .map { Regex("const TAILNET_TAGS = \"([a-z0-9_,]+)\";").find(it)!!.groupValues[1] }

androidComponents {
    onVariants { variant ->
        val debug = variant.buildType == "debug"
        val library =
            tasks.register<TailnetLibrary>("build${variant.name.replaceFirstChar(Char::uppercase)}TailnetLibrary") {
                module = tailnetHelper
                sources.from(
                    fileTree(tailnetHelper) { include("**/*.go", "go.mod", "go.sum") },
                )
                ndk = sdkComponents.ndkDirectory
                ndkVersion = android.ndkVersion
                abis = if (debug) setOf("x86_64") else setOf("arm64-v8a")
                tags.add(hardeningTags)
                tags.addAll("lazurio_mobile", "lazurio_trial")
                // Only the emulator's build trusts the test tailnet's certificate authority.
                if (debug) tags.add("lazurio_testca")
                libraryVersion = "0.1.0-trial.${trialBuild.get()}"
                minSdk = 30
            }
        variant.sources.jniLibs?.addGeneratedSourceDirectory(library, TailnetLibrary::output)
    }
}
