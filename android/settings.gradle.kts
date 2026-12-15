pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "PhoneBridge"

include(
    ":app",
    ":feature:link",
    ":service",
    ":transport",
    ":core:runtime",
    ":core:storage",
    ":core:protocol",
)
