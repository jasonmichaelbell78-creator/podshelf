package io.github.podshelf.car

import android.util.Xml
import org.xmlpull.v1.XmlPullParser
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Locale

/** Same short hash Podshelf (the web app) uses, so episode IDs match across the two apps. */
object Ids {
    fun hash(s: String): String {
        var h = 5381
        for (c in s) h = (h shl 5) + h + c.code
        return (h.toLong() and 0xffffffffL).toString(36)
    }
    fun feedChannel(url: String) = "rss:" + hash(url)
    fun episode(url: String, guid: String) = "rss:" + hash("$url|$guid")
}

data class Episode(
    val id: String,
    val feedUrl: String,
    val showTitle: String,
    val title: String,
    val at: Long,
    val durSec: Int,
    val media: String,
    val image: String,
)

data class Show(val url: String, val title: String, val image: String, val episodes: List<Episode>)

object Feeds {
    private val dateFormats = listOf(
        "EEE, dd MMM yyyy HH:mm:ss Z", "EEE, dd MMM yyyy HH:mm:ss zzz", "EEE, d MMM yyyy HH:mm:ss Z",
        "EEE, d MMM yyyy HH:mm:ss zzz", "dd MMM yyyy HH:mm:ss Z", "EEE, dd MMM yyyy HH:mm Z"
    )

    fun parseDate(s: String): Long {
        val t = s.trim()
        for (f in dateFormats) {
            try { return SimpleDateFormat(f, Locale.US).parse(t)?.time ?: continue } catch (_: Exception) {}
        }
        return 0L
    }

    fun parseDuration(s: String): Int {
        val t = s.trim()
        if (t.isEmpty()) return 0
        t.toIntOrNull()?.let { return it }
        val parts = t.split(":").map { it.trim().toIntOrNull() ?: return 0 }
        return parts.fold(0) { a, b -> a * 60 + b }
    }

    fun fetch(url: String): Show {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15000; readTimeout = 30000
            setRequestProperty("User-Agent", "PodshelfCar/0.1 (Android)")
            instanceFollowRedirects = true
        }
        try {
            if (conn.responseCode !in 200..299) throw IllegalStateException("Feed error ${conn.responseCode}")
            return conn.inputStream.use { parse(it, url) }
        } finally { conn.disconnect() }
    }

    /**
     * Mirrors the web app's parser: only direct children of <channel> and <item> count, the guid falls back to the
     * media link (the video alternate if the feed offers one, exactly as the web app picks it), so IDs line up.
     * For playback the car prefers the plain audio enclosure.
     */
    fun parse(input: InputStream, url: String, parser: XmlPullParser? = null): Show {
        val p = parser ?: Xml.newPullParser()
        p.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false)
        p.setInput(input, null)
        var showTitle = ""; var showImage = ""; var itunesImg = false
        val eps = ArrayList<Episode>()
        var depth = 0; var channelDepth = -1; var itemDepth = -1; var imageDepth = -1
        // per-item
        var title = ""; var guid = ""; var pub = ""; var dur = ""; var encUrl = ""; var encType = ""; var itemImg = ""
        var altUrl = ""; var altType = ""; var inAlt = false
        var ev = p.eventType
        while (ev != XmlPullParser.END_DOCUMENT) {
            when (ev) {
                XmlPullParser.START_TAG -> {
                    depth++
                    val n = p.name
                    if (n == "channel" && channelDepth < 0) channelDepth = depth
                    else if (n == "item" && channelDepth > 0 && depth == channelDepth + 1) {
                        itemDepth = depth; title = ""; guid = ""; pub = ""; dur = ""; encUrl = ""; encType = ""; itemImg = ""; altUrl = ""; altType = ""
                    } else if (itemDepth > 0 && depth == itemDepth + 1) {
                        when (n) {
                            "title" -> title = p.nextText().trim().also { depth-- }
                            "guid" -> guid = p.nextText().trim().also { depth-- }
                            "pubDate" -> pub = p.nextText().also { depth-- }
                            "itunes:duration" -> dur = p.nextText().also { depth-- }
                            "enclosure" -> { if (encUrl.isEmpty()) { encUrl = p.getAttributeValue(null, "url") ?: ""; encType = p.getAttributeValue(null, "type") ?: "" } }
                            "itunes:image" -> itemImg = p.getAttributeValue(null, "href") ?: ""
                            "podcast:alternateEnclosure" -> { altType = p.getAttributeValue(null, "type") ?: ""; inAlt = true }
                        }
                    } else if (inAlt && n == "podcast:source" && altUrl.isEmpty() && altType.startsWith("video/", true)) {
                        altUrl = p.getAttributeValue(null, "uri") ?: ""
                    } else if (itemDepth < 0 && channelDepth > 0 && depth == channelDepth + 1) {
                        when (n) {
                            "title" -> showTitle = p.nextText().trim().also { depth-- }
                            "itunes:image" -> { val h = p.getAttributeValue(null, "href") ?: ""; if (h.isNotEmpty()) { showImage = h; itunesImg = true } }
                            "image" -> imageDepth = depth
                        }
                    } else if (imageDepth > 0 && depth == imageDepth + 1 && n == "url" && !itunesImg) {
                        showImage = p.nextText().trim(); depth--
                    }
                }
                XmlPullParser.END_TAG -> {
                    val n = p.name
                    if (n == "podcast:alternateEnclosure") inAlt = false
                    if (n == "image" && depth == imageDepth) imageDepth = -1
                    if (n == "item" && depth == itemDepth) {
                        // The web app's guid fallback is the media link it chose (a video alternate wins there)
                        val chosen = if (altUrl.isNotEmpty()) altUrl else encUrl
                        if (chosen.isNotEmpty()) {
                            val g = guid.ifEmpty { chosen }
                            val play = if (encUrl.isNotEmpty()) encUrl else altUrl
                            eps.add(Episode(Ids.episode(url, g), url, "", title.ifEmpty { "Untitled episode" }, parseDate(pub), parseDuration(dur), play, itemImg))
                        }
                        itemDepth = -1
                        // some feeds are huge (MeidasTouch is 30 MB); the newest are at the top, so stop early
                        if (eps.size >= 200) break
                    }
                    depth--
                }
            }
            ev = p.next()
        }
        val st = showTitle.ifEmpty { url }
        val sorted = eps.sortedByDescending { it.at }.take(60).map { it.copy(showTitle = st, image = it.image.ifEmpty { showImage }) }
        return Show(url, st, showImage, sorted)
    }
}
