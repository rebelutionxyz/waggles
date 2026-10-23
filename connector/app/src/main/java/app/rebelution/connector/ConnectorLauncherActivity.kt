// SPDX-License-Identifier: AGPL-3.0-or-later
/* ============================================================
   CONNECTOR_SHELL1 — the whole native app.

   It opens https://rebelution.app as a Trusted Web Activity (Chrome renders the
   site full-screen, signed in as the Chrome user, no browser chrome) and then
   opens a PostMessage channel to the page so later passes can hand the page the
   radio. There is NO product UI: a splash, the TWA, nothing else, nothing stored.

   Flow (per developer.chrome.com/docs/android/post-message-twa):
     1. find a TWA/Custom-Tabs-capable browser; none -> WebView fallback
     2. bind the Custom Tabs service, warmup, newSession(callback)
     3. validateRelationship(RELATION_USE_AS_ORIGIN, rebelution.app)
     4. launch the TWA
     5. on NAVIGATION_FINISHED -> requestPostMessageChannel(rebelution.app)
     6. onMessageChannelReady -> postMessage {"type":"hello","connector":"1.0.0"}
     7. onPostMessage -> log the page's reply (none expected yet; no page listener)
   ============================================================ */
package app.rebelution.connector

import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsCallback
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsService
import androidx.browser.customtabs.CustomTabsServiceConnection
import androidx.browser.customtabs.CustomTabsSession
import androidx.browser.trusted.TrustedWebActivityIntentBuilder

class ConnectorLauncherActivity : AppCompatActivity() {

    private companion object {
        const val TAG = "Connector"
        const val VERSION = "1.0.0"
        val APP_URL: Uri = Uri.parse("https://rebelution.app")
        // The app claims rebelution.app as its own origin for messaging; the web-side
        // assetlinks.json (ASSETLINKS1) grants use_as_origin to this package.
        val POST_MESSAGE_ORIGIN: Uri = Uri.parse("https://rebelution.app")
    }

    private var client: CustomTabsClient? = null
    private var session: CustomTabsSession? = null
    private var serviceConnection: CustomTabsServiceConnection? = null
    private var twaLaunched = false
    private var channelRequested = false

    private val callback = object : CustomTabsCallback() {
        override fun onRelationshipValidationResult(
            relation: Int,
            requestedOrigin: Uri,
            result: Boolean,
            extras: Bundle?,
        ) {
            Log.i(TAG, "onRelationshipValidationResult relation=$relation origin=$requestedOrigin ok=$result")
        }

        override fun onNavigationEvent(navigationEvent: Int, extras: Bundle?) {
            Log.d(TAG, "onNavigationEvent=$navigationEvent")
            if (navigationEvent == NAVIGATION_FINISHED && !channelRequested) {
                channelRequested = true
                val requested = session?.requestPostMessageChannel(POST_MESSAGE_ORIGIN) ?: false
                Log.i(TAG, "requestPostMessageChannel requested=$requested")
            }
        }

        override fun onMessageChannelReady(extras: Bundle?) {
            val hello = """{"type":"hello","connector":"$VERSION"}"""
            val result = session?.postMessage(hello, null)
            Log.i(TAG, "onMessageChannelReady -> sent hello, postMessage result=$result")
        }

        override fun onPostMessage(message: String, extras: Bundle?) {
            // No page listener exists yet, so a reply is NOT expected under CONNECTOR_SHELL1.
            Log.i(TAG, "onPostMessage (page reply) = $message")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val providerPackage = CustomTabsClient.getPackageName(this, null)
        if (providerPackage == null) {
            Log.w(TAG, "No TWA/Custom-Tabs-capable browser installed; falling back to WebView.")
            startActivity(Intent(this, WebFallbackActivity::class.java))
            finish()
            return
        }
        Log.i(TAG, "Using Custom Tabs provider: $providerPackage")

        serviceConnection = object : CustomTabsServiceConnection() {
            override fun onCustomTabsServiceConnected(name: ComponentName, c: CustomTabsClient) {
                client = c
                c.warmup(0L)
                val s = c.newSession(callback)
                session = s
                if (s == null) {
                    Log.w(TAG, "newSession returned null; falling back to WebView.")
                    startActivity(Intent(this@ConnectorLauncherActivity, WebFallbackActivity::class.java))
                    finish()
                    return
                }
                // Claim rebelution.app as our messaging origin (web side authorizes via use_as_origin).
                s.validateRelationship(CustomTabsService.RELATION_USE_AS_ORIGIN, POST_MESSAGE_ORIGIN, null)
                launchTwa(s)
            }

            override fun onServiceDisconnected(name: ComponentName) {
                client = null
                session = null
            }
        }

        val bound = CustomTabsClient.bindCustomTabsService(this, providerPackage, serviceConnection!!)
        if (!bound) {
            Log.w(TAG, "bindCustomTabsService failed; falling back to WebView.")
            startActivity(Intent(this, WebFallbackActivity::class.java))
            finish()
        }
    }

    private fun launchTwa(s: CustomTabsSession) {
        if (twaLaunched) return
        twaLaunched = true
        val intent = TrustedWebActivityIntentBuilder(APP_URL).build(s)
        intent.launchUrl(this, APP_URL)
        Log.i(TAG, "TWA launched for $APP_URL")
    }

    override fun onDestroy() {
        serviceConnection?.let {
            runCatching { unbindService(it) }
        }
        serviceConnection = null
        super.onDestroy()
    }
}
