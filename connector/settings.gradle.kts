// SPDX-License-Identifier: AGPL-3.0-or-later
// CONNECTOR_SHELL1 — the Rebelution connector: a thin Android shell that hands the
// live website (https://rebelution.app) the native radio. Everything is a website;
// this is the only native piece. No product UI.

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

rootProject.name = "connector"
include(":app")
