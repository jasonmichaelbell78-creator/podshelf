package io.github.podshelf.car

import android.app.PendingIntent
import android.content.Context
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import kotlinx.coroutines.tasks.await
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** Signs in to Google for the hidden Podshelf folder in Drive (the same file the web app uses). */
object Auth {
    private const val DRIVE_APPDATA = "https://www.googleapis.com/auth/drive.appdata"
    sealed class Result {
        data class Token(val value: String) : Result()
        data class NeedsConsent(val intent: PendingIntent) : Result()
        data class Failed(val message: String) : Result()
    }
    suspend fun token(ctx: Context): Result = try {
        val req = AuthorizationRequest.builder().setRequestedScopes(listOf(Scope(DRIVE_APPDATA))).build()
        val r = Identity.getAuthorizationClient(ctx).authorize(req).await()
        when {
            r.hasResolution() && r.pendingIntent != null -> Result.NeedsConsent(r.pendingIntent!!)
            r.accessToken != null -> Result.Token(r.accessToken!!)
            else -> Result.Failed("Google didn't return access.")
        }
    } catch (e: Exception) {
        Result.Failed(e.message ?: e.toString())
    }
}

object Drive {
    private const val FILE = "podshelf-state.json"

    private fun req(token: String, url: String, method: String = "GET", body: String? = null, type: String = "application/json"): String {
        val c = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = if (method == "PATCH") "POST" else method
            if (method == "PATCH") setRequestProperty("X-HTTP-Method-Override", "PATCH")
            setRequestProperty("Authorization", "Bearer $token")
            connectTimeout = 15000; readTimeout = 30000
            if (body != null) { doOutput = true; setRequestProperty("Content-Type", type) }
        }
        try {
            if (body != null) c.outputStream.use { it.write(body.toByteArray()) }
            val code = c.responseCode
            val text = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) throw IllegalStateException("Drive $code: ${text.take(200)}")
            return text
        } finally { c.disconnect() }
    }

    private fun fileId(token: String): String? {
        val q = URLEncoder.encode("name='$FILE'", "UTF-8")
        val j = JSONObject(req(token, "https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=$q&fields=files(id,modifiedTime)&orderBy=modifiedTime%20desc"))
        val files = j.optJSONArray("files") ?: return null
        return if (files.length() > 0) files.getJSONObject(0).getString("id") else null
    }

    fun read(token: String): JSONObject? {
        val id = fileId(token) ?: return null
        return JSONObject(req(token, "https://www.googleapis.com/drive/v3/files/$id?alt=media"))
    }

    /** Read the newest copy, apply our changes to it, and write it back (so nothing from other devices is lost). */
    fun update(token: String, change: (JSONObject) -> Unit) {
        val id = fileId(token) ?: return // the web app creates the file; nothing to update yet
        val cur = JSONObject(req(token, "https://www.googleapis.com/drive/v3/files/$id?alt=media"))
        change(cur)
        cur.put("at", System.currentTimeMillis())
        req(token, "https://www.googleapis.com/upload/drive/v3/files/$id?uploadType=media", "PATCH", cur.toString())
    }
}

/**
 * Changes made in the car (favorite, played, where you stopped) are kept here until they reach Drive.
 * Each carries its own time, and the newest change wins, the same rule the web app uses.
 */
class Pending(ctx: Context) {
    private val f = File(ctx.filesDir, "pending.json")
    var data: JSONObject = try { JSONObject(f.readText()) } catch (_: Exception) { JSONObject() }
        private set
    @Synchronized fun put(section: String, id: String, value: Any) {
        val s = data.optJSONObject(section) ?: JSONObject().also { data.put(section, it) }
        s.put(id, value); save()
    }
    @Synchronized fun take(): JSONObject { val d = data; data = JSONObject(); save(); return d }
    @Synchronized fun restore(d: JSONObject) { // put back anything that failed to upload (newer local values win)
        for (sec in d.keys()) {
            val src = d.getJSONObject(sec); val dst = data.optJSONObject(sec) ?: JSONObject().also { data.put(sec, it) }
            for (k in src.keys()) if (!dst.has(k)) dst.put(k, src.get(k))
        }
        save()
    }
    fun isEmpty() = data.length() == 0
    private fun save() { f.writeText(data.toString()) }

    companion object {
        /** Apply pending changes onto the shared state, matching the web app's merge rules. */
        fun applyTo(st: JSONObject, p: JSONObject) {
            fun obj(k: String) = st.optJSONObject(k) ?: JSONObject().also { st.put(k, it) }
            p.optJSONObject("fav")?.let { favs ->
                for (id in favs.keys()) {
                    val v = favs.getJSONObject(id); val at = v.getLong("at")
                    if (v.getBoolean("on")) {
                        if (obj("unfav").optLong(id, 0) < at) { obj("fav").put(id, at); obj("unfav").remove(id); v.optJSONObject("meta")?.let { obj("favMeta").put(id, it) } }
                    } else if (obj("fav").optLong(id, 0) < at) { obj("unfav").put(id, at); obj("fav").remove(id); obj("favMeta").remove(id) }
                }
            }
            p.optJSONObject("watched")?.let { w ->
                for (id in w.keys()) { val at = w.getLong(id); if (obj("unwatched").optLong(id, 0) < at && !obj("watched").has(id)) { obj("watched").put(id, at); obj("unwatched").remove(id) } }
            }
            p.optJSONObject("progress")?.let { pr ->
                for (id in pr.keys()) { val v = pr.getJSONObject(id); val cur = obj("progress").optJSONObject(id); if (cur == null || cur.optLong("at") < v.getLong("at")) obj("progress").put(id, v) }
            }
        }
    }
}
