<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
# Rebelution Connector (CONNECTOR_SHELL1)

A thin Android shell. Everything in the Rebelution is a website; this is the only
native piece. It opens **https://rebelution.app** as a **Trusted Web Activity**
(Chrome renders the site full-screen, signed in as the Chrome user, no browser bar)
and opens a **PostMessage channel** to the page so later passes can hand the page the
native radio.

## What it is / is not
- **Is:** a TWA launcher + a Custom Tabs PostMessage channel to the page. A splash,
  the TWA, and (when no TWA-capable browser exists) a degraded plain-WebView fallback.
- **Is not:** any product UI, any Bluetooth, any foreground service, any storage.
  Nothing is persisted. The radio (BLE) is a later pass; this shell only proves the
  website↔shell channel.

## Build
```
cd connector
./gradlew assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```
> The binary `gradle/wrapper/gradle-wrapper.jar` is **not** checked in (it cannot be
> authored as text). Provision it once, either by opening `connector/` in Android
> Studio (it offers to generate the wrapper) or with a local Gradle:
> `gradle wrapper --gradle-version 8.9`. Toolchain: JDK 17, Android SDK (compileSdk 35),
> AGP 8.6.1, Kotlin 1.9.24, Gradle 8.9, `androidx.browser:browser:1.8.0`.

## Install
```
adb install -r app/build/outputs/apk/debug/app-debug.apk
```
Launch the "Rebelution" icon. With Chrome (or any TWA-capable browser) installed it
opens rebelution.app full-screen with no browser chrome. `adb logcat -s Connector`
shows `onRelationshipValidationResult`, `requestPostMessageChannel`,
`onMessageChannelReady`, and the `hello` send. A page **reply is not expected yet** —
no page code listens on the channel under CONNECTOR_SHELL1.

## Digital Asset Links
For the full-screen TWA (and the `use_as_origin` PostMessage origin) to verify, the
**web side** must publish `https://rebelution.app/.well-known/assetlinks.json` listing
this app's package and the signing-cert SHA-256. That publish is a separate pass
(**ASSETLINKS1**, same monorepo). The content template is in
`digital-asset-links/assetlinks.template.json`; replace `REPLACE_WITH_DEBUG_CERT_SHA256`
with the debug cert fingerprint from:
```
keytool -list -v -alias androiddebugkey \
  -keystore "$HOME/.android/debug.keystore" \
  -storepass android -keypass android
```
(The debug keystore is created on the first Gradle build. For a release build, use the
release keystore's SHA-256 instead.)

## 2027 developer verification
Google's new Play / sideload developer-verification requirement phases in through 2027;
shipping this connector outside Play (direct APK) will require a verified developer
identity for `app.rebelution.connector`. Track before public distribution.

## License
AGPL-3.0-or-later, matching the waggles repository (`../LICENSE`).
