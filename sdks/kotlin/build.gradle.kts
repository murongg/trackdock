plugins {
    kotlin("jvm") version "2.1.20"
}

group = "io.trackdock"
version = "0.5.1"

repositories { mavenCentral() }

kotlin { jvmToolchain(17) }

dependencies {
    implementation("com.google.code.gson:gson:2.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.1")
    testImplementation("junit:junit:4.13.2")
}
