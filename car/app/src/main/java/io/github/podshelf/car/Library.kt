package io.github.podshelf.car

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Everything the car shows: your podcast feeds from Podshelf (plus audio versions of YouTube shows the web app
 * found), and your favorites, played status and resume spots from the shared Drive file.
 */
class Library private constructor(private val ctx: Context) {
    companion object {
        @Volatile private var inst: Library? = null
        fun get(ctx: Context) = inst ?: synchronized(this) { inst ?: Library(ctx.applicationContext).also { inst = it } }
    }

    private val cacheFile = File(ctx.filesDir, "library.json")
    val pending = Pending(ctx)
    @Volatile var state: JSONObject = JSONObject(); private set
    @Volatile var shows: List<Show> = emptyList(); private set
    @Volatile var lastRefresh = 0L; private set
    @Volatile var status = "Not synced yet"; private set
    /** Why the car isn't up to date, shown at the top of Up Next in the car. Null when all is well. */
    @Volatile var syncProblem: String? = null; private set
    /** True while a sync is running, so the car can say "Checking for new episodes" instead of looking stale. */
    @Volatile var syncingNow = false; private set
    var onChanged: (() -> Unit)? = null

    init { loadCache() }

    // ---------- views ----------
    private fun obj(k: String) = state.optJSONObject(k) ?: JSONObject()
    fun isWatched(id: String): Boolean {
        val w = obj("watched").optLong(id, 0); val u = obj("unwatched").optLong(id, 0)
        val pw = pending.data.optJSONObject("watched")?.optLong(id, 0) ?: 0
        return maxOf(w, pw) > u
    }
    fun isFav(id: String): Boolean {
        if (rawFav(id)) return true
        val yt = ytAlias()[id] ?: return false
        return rawFav(yt)
    }
    private fun rawFav(id: String): Boolean {
        pending.data.optJSONObject("fav")?.optJSONObject(id)?.let { return it.getBoolean("on") }
        return obj("fav").has(id)
    }

    /** Starred YouTube videos -> the same episode in that show's podcast feed (audio episode id -> YouTube id). */
    @Volatile private var aliasCache: Pair<Any, Map<String, String>>? = null
    private fun ytAlias(): Map<String, String> {
        val key = Pair(state, shows)
        aliasCache?.let { if (it.first == key) return it.second }
        val out = aliasFrom(obj("fav").keys().asSequence().toList(), obj("favMeta"))
        aliasCache = key to out
        return out
    }

    /**
     * YouTube videos you started in the web app -> the same episode in that show's podcast feed
     * (audio episode id -> YouTube id), so In Progress in the car shows them and resumes at your spot.
     * The web app sends their details as "progressMeta".
     */
    @Volatile private var progAliasCache: Pair<Any, Map<String, String>>? = null
    private fun progAlias(): Map<String, String> {
        val key = Pair(state, shows)
        progAliasCache?.let { if (it.first == key) return it.second }
        val meta = obj("progressMeta"); val prog = obj("progress")
        val ids = meta.keys().asSequence().filter { (prog.optJSONObject(it)?.optDouble("t", 0.0) ?: 0.0) > 30 }.toList()
        val out = aliasFrom(ids, meta)
        progAliasCache = key to out
        return out
    }

    private fun aliasFrom(ids: List<String>, meta: JSONObject): Map<String, String> {
        val out = HashMap<String, String>()
        for (id in ids) {
            val m = meta.optJSONObject(id) ?: continue
            if (m.optString("src") == "rss") continue
            val ch = m.optString("ch"); if (ch.isEmpty()) continue
            val urls = twinsAll().filter { (_, chs) -> chs.any { it.substringBefore("~") == ch } }.keys
            if (urls.isEmpty()) continue
            val eps = shows.filter { it.url in urls }.flatMap { it.episodes }
            match(m.optString("title"), m.optLong("at"), m.optInt("dur"), eps)?.let { out[it.id] = id }
        }
        return out
    }
    private fun words(t: String) = t.lowercase().replace(Regex("[^a-z0-9 ]"), " ").split(" ").filter { it.length > 2 }.toSet()
    private fun match(title: String, at: Long, dur: Int, eps: List<Episode>): Episode? {
        val w = words(title)
        val scored = eps.mapNotNull { e ->
            val days = Math.abs(e.at - at) / 86400000.0
            if (days > 30) return@mapNotNull null
            val ew = words(e.title)
            val sim = if (w.isEmpty() || ew.isEmpty()) 0.0 else w.intersect(ew).size.toDouble() / minOf(w.size, ew.size)
            val lenOk = dur > 0 && e.durSec > 0 && Math.abs(e.durSec - dur) <= maxOf(120.0, dur * 0.12)
            val ok = sim >= 0.6 || (days < 1.5 && lenOk)
            if (ok) Triple(e, sim + (if (lenOk) 0.3 else 0.0), days) else null
        }
        return scored.sortedWith(compareByDescending<Triple<Episode, Double, Double>> { it.second }.thenBy { it.third }).firstOrNull()?.first
    }
    fun progress(id: String): Pair<Long, Long>? { // seconds: position, duration
        val p = progressObj(id) ?: return null
        return p.optDouble("t", 0.0).toLong() to p.optDouble("d", 0.0).toLong()
    }
    /** Where you stopped: the car's own spot, or the YouTube copy's spot from the web app, whichever is newer. */
    private fun progressObj(id: String): JSONObject? {
        pending.data.optJSONObject("progress")?.optJSONObject(id)?.let { return it }
        val own = obj("progress").optJSONObject(id)
        val yt = progAlias()[id]?.let { obj("progress").optJSONObject(it) }
        return listOfNotNull(own, yt).maxByOrNull { it.optLong("at") }
    }
    private fun showOn(url: String): Boolean {
        val prefs = obj("showPrefs")
        prefs.optJSONObject(Ids.feedChannel(url))?.let { if (!it.optBoolean("on", true)) return false }
        // a feed you follow directly is governed by its own switch only
        if (obj("feeds").optJSONObject(url)?.optBoolean("on") == true) return true
        // the audio version of a YouTube show follows that show's switch in Podshelf
        val chs = twinsAll()[url] ?: return true
        return chs.any { prefs.optJSONObject(it.substringBefore("~"))?.optBoolean("on", true) ?: true }
    }
    private fun visibleShows() = shows.filter { showOn(it.url) }
    fun all(): List<Episode> = visibleShows().flatMap { it.episodes }
    fun byId(id: String): Episode? = shows.firstNotNullOfOrNull { s -> s.episodes.firstOrNull { it.id == id } } ?: favMetaEpisode(id)

    fun upNext() = all().filter { !isWatched(it.id) && (System.currentTimeMillis() - it.at) < 45L * 86400000 }.sortedByDescending { it.at }.take(100)
    fun inProgress() = all().filter { e -> !isWatched(e.id) && (progress(e.id)?.first ?: 0) > 30 }
        .sortedByDescending { progressObj(it.id)?.optLong("at") ?: 0 }.take(50)
    fun favorites(): List<Episode> {
        val starred = all().filter { isFav(it.id) }.toMutableList() // includes audio copies of starred YouTube videos
        // starred podcast episodes from shows you don't follow (saved with their details)
        val have = starred.map { it.id }.toSet()
        for (id in obj("fav").keys()) if (id !in have) favMetaEpisode(id)?.let { if (isFav(id)) starred.add(it) }
        // newest unplayed from favorite shows (podcast feeds, or the audio version of a favorite YouTube show)
        val favUrls = favShowUrls()
        val fromShows = all().filter { it.feedUrl in favUrls && !isWatched(it.id) }.sortedByDescending { it.at }.take(120)
        return (starred + fromShows).distinctBy { it.id }.sortedByDescending { it.at }.take(150)
    }
    /** For the Health section on the phone screen. */
    fun healthLines(): List<String> {
        val out = ArrayList<String>()
        val now = System.currentTimeMillis()
        fun ago(t: Long): String { val m = (now - t) / 60000; return when { t <= 0 -> "never"; m < 2 -> "just now"; m < 120 -> "$m min ago"; m < 2880 -> "${m / 60} hours ago"; else -> "${m / 1440} days ago" } }
        out += "Version ${BuildConfig.VERSION_NAME}. Podshelf settings read ${ago(lastStateRead)}; episodes checked ${ago(lastRefresh)}."
        val titleOf = HashMap<String, String>(); for (s in shows) titleOf[s.url] = s.title
        val tw = state.optJSONObject("audioTwins"); if (tw != null) for (k in tw.keys()) tw.optJSONObject(k)?.let { titleOf.putIfAbsent(it.optString("url"), it.optString("title")) }
        val ff = feedFailures
        out += if (ff.isEmpty()) "✓ Every podcast feed loaded." else "! ${ff.size} feed(s) didn't load: " + ff.entries.joinToString("; ") { (u, m) -> "${titleOf[u] ?: u.substringAfter("//").take(40)} ($m)" }
        val (favN, found) = favShowReport()
        val ytOnly = favN - found.size
        out += "★ ${found.size} of $favN favorite shows are in the car" + (if (ytOnly > 0) " ($ytOnly have no podcast version, so they can't play here)." else ".")
        val recent = synchronized(errors) { errors.filter { now - it.optLong("at") < 7 * 86400000L } }
        out += if (recent.isEmpty()) "✓ No errors in the last week." else "! ${recent.size} error(s) this week. Latest: " + recent.takeLast(3).reversed().joinToString("; ") { "${ago(it.optLong("at"))}, ${it.optString("where")}: ${it.optString("msg")}" }
        return out
    }

    /** For the phone screen: how many favorite shows Podshelf has, and which ones the car found. */
    fun favShowReport(): Pair<Int, List<String>> {
        val fs = obj("favShows"); var n = 0
        for (k in fs.keys()) if (fs.optJSONObject(k)?.optBoolean("on") == true) n++
        val urls = favShowUrls()
        return n to visibleShows().filter { it.url in urls }.map { it.title }.sorted()
    }
    private fun favShowUrls(): Set<String> {
        val favShows = obj("favShows")
        return visibleShows().map { it.url }.filter { u ->
            favShows.optJSONObject(Ids.feedChannel(u))?.optBoolean("on") == true ||
                (twinsAll()[u] ?: emptyList()).any { ch -> favShows.optJSONObject(ch.substringBefore("~"))?.optBoolean("on") == true }
        }.toSet()
    }
    fun showList() = visibleShows().filter { it.episodes.isNotEmpty() }.sortedBy { it.title.lowercase() }
    fun show(url: String) = shows.firstOrNull { it.url == url }
    fun search(q: String): List<Episode> {
        val t = q.lowercase().trim(); if (t.isEmpty()) return upNext()
        val showHit = showList().filter { it.title.lowercase().contains(t) || t.contains(it.title.lowercase()) }
        if (showHit.isNotEmpty()) return showHit.flatMap { s -> s.episodes.filter { !isWatched(it.id) }.ifEmpty { s.episodes } }.take(50)
        val words = t.split(" ").filter { it.length > 2 }
        return all().filter { e -> words.any { e.title.lowercase().contains(it) || e.showTitle.lowercase().contains(it) } }.sortedByDescending { it.at }.take(50)
    }
    private fun favMetaEpisode(id: String): Episode? {
        val m = obj("favMeta").optJSONObject(id) ?: obj("savedMeta").optJSONObject(id) ?: return null
        if (m.optString("src") != "rss" || m.optString("media").isEmpty()) return null
        return Episode(id, "", m.optString("chTitle"), m.optString("title"), m.optLong("at"), m.optInt("dur"), m.optString("media"), m.optString("img"))
    }
    /** Audio feeds the web app found for YouTube shows: feed url -> YouTube channel id. */
    /** Same, but every YouTube show that shares a feed (a channel and a playlist from it can both point at one feed). */
    private fun twinsAll(): Map<String, List<String>> {
        val t = state.optJSONObject("audioTwins") ?: return emptyMap()
        val out = HashMap<String, MutableList<String>>()
        for (ch in t.keys()) { val v = t.optJSONObject(ch) ?: continue; if (v.optBoolean("on", true)) out.getOrPut(v.getString("url")) { mutableListOf() }.add(ch) }
        return out
    }
    private fun twins(): Map<String, String> {
        val t = state.optJSONObject("audioTwins") ?: return emptyMap()
        val out = HashMap<String, String>()
        for (ch in t.keys()) { val v = t.optJSONObject(ch) ?: continue; if (v.optBoolean("on", true)) out[v.getString("url")] = ch }
        return out
    }

    // ---------- actions from the car ----------
    fun setFav(e: Episode, on: Boolean) {
        val v = JSONObject().put("on", on).put("at", System.currentTimeMillis())
        if (on) v.put("meta", JSONObject().put("id", e.id).put("ch", Ids.feedChannel(e.feedUrl)).put("chTitle", e.showTitle).put("title", e.title)
            .put("at", e.at).put("dur", e.durSec).put("src", "rss").put("media", e.media).put("kind", "audio").put("img", e.image))
        pending.put("fav", e.id, v)
        // un-starring the audio copy of a starred YouTube video un-stars the video too
        if (!on) ytAlias()[e.id]?.let { pending.put("fav", it, JSONObject().put("on", false).put("at", System.currentTimeMillis())) }
        onChanged?.invoke()
    }
    fun markPlayed(id: String) { pending.put("watched", id, System.currentTimeMillis()); onChanged?.invoke() }
    fun saveProgress(id: String, posSec: Long, durSec: Long) {
        if (posSec < 5) return
        pending.put("progress", id, JSONObject().put("t", posSec.toDouble()).put("d", durSec.toDouble()).put("at", System.currentTimeMillis()))
        if (durSec > 0 && (posSec.toDouble() / durSec > 0.95 || durSec - posSec < 30)) markPlayed(id)
    }

    // ---------- sync ----------
    /** Pull the shared state and all feeds, push any changes made in the car. Returns false if sign-in is needed. */
    suspend fun refresh(feeds: Boolean = true): Boolean = withContext(Dispatchers.IO) {
        syncingNow = true; onChanged?.invoke()
        try { refreshInner(feeds) } finally { syncingNow = false; onChanged?.invoke() }
    }
    private suspend fun refreshInner(feeds: Boolean): Boolean {
        val tok = when (val r = Auth.token(ctx)) {
            is Auth.Result.Token -> r.value
            is Auth.Result.NeedsConsent -> { status = "Open the app on your phone and sign in to Google."; null }
            is Auth.Result.Failed -> { status = "Sign-in problem: ${r.message}"; null }
        }
        var problem: String? = if (tok == null) "Google sign-in needed: open Podshelf Car on your phone" else null
        if (tok != null) {
            try {
                val p = pending.take()
                if (p.length() > 0) {
                    try { Drive.update(tok) { Pending.applyTo(it, p) } } catch (e: Exception) { pending.restore(p); throw e }
                }
                Drive.read(tok)?.let { state = it } ?: run { status = "Open Podshelf on the web once so it can create your sync file."; problem = "No sync file yet: open Podshelf on the web once" }
            } catch (e: Exception) { status = "Drive: ${e.message}"; problem = "Couldn't reach Google Drive (${(e.message ?: "error").take(40)})"; logError("drive", e.message ?: "Drive error") }
        }
        lastStateRead = System.currentTimeMillis()
        // also fetch feeds when the shared state names a feed the car doesn't have yet
        val have = shows.map { it.url }.toSet()
        val wanted = (state.optJSONObject("feeds")?.keys()?.asSequence()?.toList() ?: emptyList()) + twins().keys
        if (feeds || wanted.any { it !in have }) {
            val loaded = fetchFeeds()
            if (loaded) lastRefresh = System.currentTimeMillis()
            else if (problem == null) problem = "Couldn't load any podcast feeds (no internet?)"
            if (tok != null) try { writeHealth(tok) } catch (_: Exception) {}
        }
        if (tok != null && !status.startsWith("Drive") && !status.startsWith("Open Podshelf")) status = "Synced"
        syncProblem = problem
        saveCache()
        return tok != null
    }

    // ---------- health log: what Podshelf's Health tab and the weekly check read ----------
    @Volatile private var feedFailures: Map<String, String> = emptyMap()
    private val errors = java.util.Collections.synchronizedList(ArrayList<JSONObject>())
    /** Note a problem (a failed play, a crash in a sync) for the health log. Keeps the last 20. */
    fun logError(where: String, msg: String) {
        errors.add(JSONObject().put("at", System.currentTimeMillis()).put("where", where).put("msg", msg.take(200)))
        while (errors.size > 20) errors.removeAt(0)
    }
    private fun writeHealth(tok: String) {
        val now = System.currentTimeMillis()
        val ff = JSONArray(); for ((u, m) in feedFailures) ff.put(JSONObject().put("url", u).put("msg", m))
        val errs = JSONArray(); synchronized(errors) { for (e in errors) errs.put(e) }
        val car = JSONObject().put("at", now).put("syncAt", now).put("version", BuildConfig.VERSION_NAME)
            .put("shows", shows.size).put("upNext", upNext().size).put("favorites", favorites().size)
            .put("feedFailures", ff).put("errors", errs)
            // what the car actually lists, so the health check can compare it with what the phone expects
            .put("lists", JSONObject()
                .put("upNext", JSONArray(upNext().take(60).map { it.id }))
                .put("favorites", JSONArray(favorites().map { it.id }))
                .put("favShowFeeds", JSONArray(favShowUrls().toList()))
                .put("feeds", JSONArray(shows.map { it.url })))
        Drive.update(tok) { st -> st.put("health", (st.optJSONObject("health") ?: JSONObject()).put("car", car)) }
    }

    @Volatile var lastStateRead = 0L; private set
    private val syncing = java.util.concurrent.atomic.AtomicBoolean(false)
    /** A sync is running right now (started by the car, the phone screen or the timer). */
    fun isSyncing() = syncing.get() || syncingNow
    /** Sync on its own: favorites and played status at most once a minute, new episodes every 15 minutes. */
    suspend fun autoSync(force: Boolean = false, feedAgeMs: Long = 15 * 60000L) {
        val now = System.currentTimeMillis()
        val needFeeds = force || now - lastRefresh > feedAgeMs
        if (!needFeeds && now - lastStateRead < 60000) return
        if (!syncing.compareAndSet(false, true)) return
        try { refresh(feeds = needFeeds) } catch (e: Exception) { logError("sync", e.message ?: e.javaClass.simpleName) } finally { syncing.set(false) }
    }

    /** Push car changes only (quick, for pause / stop). */
    suspend fun pushPending() = withContext(Dispatchers.IO) {
        if (pending.isEmpty()) return@withContext
        val tok = (Auth.token(ctx) as? Auth.Result.Token)?.value ?: return@withContext
        val p = pending.take()
        try { Drive.update(tok) { Pending.applyTo(it, p) }; Drive.read(tok)?.let { state = it }; saveCache() } catch (_: Exception) { pending.restore(p) }
    }

    /** Returns false when there were feeds to load and none of them loaded (usually no internet). */
    private suspend fun fetchFeeds(): Boolean = coroutineScope {
        val urls = LinkedHashSet<String>()
        state.optJSONObject("feeds")?.let { f -> for (u in f.keys()) if (f.optJSONObject(u)?.optBoolean("on") == true) urls.add(u) }
        urls.addAll(twins().keys)
        val gate = Semaphore(6)
        val old = shows.associateBy { it.url }
        val failed = java.util.concurrent.ConcurrentHashMap<String, String>()
        val results = urls.map { u -> async { gate.withPermit { try { Feeds.fetch(u) } catch (e: Exception) { failed[u] = (e.message ?: e.javaClass.simpleName).take(120); old[u] } } } }.awaitAll()
        feedFailures = HashMap(failed)
        val twinFor = twins()
        shows = results.filterNotNull().map { s ->
            // a YouTube show's audio feed keeps the YouTube name you know it by
            val yt = twinFor[s.url]; val nice = yt?.let { state.optJSONObject("audioTwins")?.optJSONObject(it)?.optString("title") }
            if (!nice.isNullOrEmpty()) s.copy(title = nice, episodes = s.episodes.map { it.copy(showTitle = nice) }) else s
        }
        urls.isEmpty() || failed.size < urls.size
    }

    // ---------- cache (so the car has something to show instantly, even offline) ----------
    private fun saveCache() {
        val arr = JSONArray()
        for (s in shows) {
            val eps = JSONArray()
            for (e in s.episodes) eps.put(JSONObject().put("id", e.id).put("t", e.title).put("at", e.at).put("d", e.durSec).put("m", e.media).put("i", e.image))
            arr.put(JSONObject().put("url", s.url).put("title", s.title).put("img", s.image).put("eps", eps))
        }
        cacheFile.writeText(JSONObject().put("state", state).put("shows", arr).put("at", lastRefresh).toString())
    }
    private fun loadCache() {
        try {
            val j = JSONObject(cacheFile.readText())
            state = j.optJSONObject("state") ?: JSONObject(); lastRefresh = j.optLong("at")
            val arr = j.optJSONArray("shows") ?: JSONArray()
            shows = (0 until arr.length()).map { i ->
                val s = arr.getJSONObject(i); val eps = s.getJSONArray("eps")
                Show(s.getString("url"), s.getString("title"), s.optString("img"), (0 until eps.length()).map { k ->
                    val e = eps.getJSONObject(k)
                    Episode(e.getString("id"), s.getString("url"), s.getString("title"), e.getString("t"), e.getLong("at"), e.optInt("d"), e.getString("m"), e.optString("i"))
                })
            }
            if (lastRefresh > 0) status = "Showing saved copy"
        } catch (_: Exception) {}
    }
}
