// SPDX-License-Identifier: AGPL-3.0-or-later
/* CONNECTOR_SHELL1 — degraded fallback. When no TWA/Custom-Tabs-capable browser is
   installed we cannot run a Trusted Web Activity (no full-screen origin delegation,
   no shared Chrome sign-in, no post-message channel). We still load the same URL in
   a plain WebView so the site is reachable. This path is explicitly degraded. */
package app.rebelution.connector

import android.annotation.SuppressLint
import android.os.Bundle
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity

class WebFallbackActivity : AppCompatActivity() {

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.webViewClient = WebViewClient()
        setContentView(web)
        web.loadUrl("https://rebelution.app")
    }
}
