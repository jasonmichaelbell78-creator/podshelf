package io.github.podshelf.car

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/** The phone screen: sign in, sync, and see what the car will show. Everything else lives in Podshelf on the web. */
class MainActivity : ComponentActivity() {
    private lateinit var status: TextView
    private lateinit var counts: TextView
    private lateinit var health: TextView
    private lateinit var signIn: Button
    private val lib by lazy { Library.get(this) }

    private val consent = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { refresh() }
    private val notifPerm = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val dark = 0xFF121418.toInt(); val text = 0xFFE9E7E2.toInt(); val muted = 0xFF9A9EA8.toInt(); val accent = 0xFFF07A45.toInt()
        val pad = (16 * resources.displayMetrics.density).toInt()
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad * 2, pad, pad); setBackgroundColor(dark) }
        fun label(s: String, size: Float, color: Int) = TextView(this).apply { this.text = s; textSize = size; setTextColor(color); setPadding(0, pad / 2, 0, pad / 2) }
        col.addView(label("Podshelf Car", 26f, text))
        col.addView(label("Your podcasts in Android Auto. Favorites, played status and where you stopped sync with Podshelf on your other devices. Settings and adding shows happen in Podshelf on the web.", 15f, muted))
        status = label("", 15f, text); col.addView(status)
        counts = label("", 14f, muted); col.addView(counts)
        col.addView(label("Health", 18f, text))
        health = label("", 14f, muted); col.addView(health)
        signIn = Button(this).apply { this.text = "Sign in to Google"; setOnClickListener { refresh(interactive = true) } }
        col.addView(signIn)
        col.addView(Button(this).apply { this.text = "Sync now"; setOnClickListener { refresh() } })
        col.addView(Button(this).apply { this.text = "Open Podshelf"; setOnClickListener { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://jasonmichaelbell78-creator.github.io/podshelf/"))) } })
        col.addView(label("In the car: open Podshelf Car from the Android Auto app list. Tabs: Up Next, In Progress, Favorites, Shows.", 14f, muted))
        setContentView(ScrollView(this).apply { setBackgroundColor(dark); addView(col) })
        if (Build.VERSION.SDK_INT >= 33) notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS)
        lib.onChanged = { runOnUiThread { show() } }
        show()
    }

    // sync each time you open the app
    override fun onResume() { super.onResume(); refresh() }

    private fun refresh(interactive: Boolean = false) {
        status.text = "Syncing…"
        lifecycleScope.launch {
            when (val r = Auth.token(this@MainActivity)) {
                is Auth.Result.NeedsConsent -> {
                    status.text = "Tap Sign in to Google to connect your Podshelf sync."
                    signIn.visibility = android.view.View.VISIBLE
                    if (interactive) consent.launch(IntentSenderRequest.Builder(r.intent.intentSender).build())
                }
                is Auth.Result.Failed -> { status.text = "Couldn't sign in: ${r.message}"; signIn.visibility = android.view.View.VISIBLE }
                is Auth.Result.Token -> { signIn.visibility = android.view.View.GONE; lib.refresh(); show() }
            }
        }
    }

    private fun show() {
        status.text = lib.status + if (lib.lastRefresh > 0) " · " + DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(lib.lastRefresh)) else ""
        health.text = try { lib.healthLines().joinToString("\n\n") } catch (e: Exception) { "Health check unavailable: ${e.message}" }
        val (favN, favFound) = lib.favShowReport()
        counts.text = "${lib.showList().size} shows · ${lib.upNext().size} in Up Next · ${lib.inProgress().size} in progress · ${lib.favorites().size} favorites" +
            "\n\nFavorite shows in Podshelf: $favN. Found in the car (${favFound.size}): " + favFound.joinToString(", ").ifEmpty { "none" }
    }
}
