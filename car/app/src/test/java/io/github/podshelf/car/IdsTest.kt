package io.github.podshelf.car

import org.junit.Assert.assertEquals
import org.junit.Test

/** Episode IDs must match the web app exactly, or favorites and played status won't line up. */
class IdsTest {
    @Test fun matchesWebApp() {
        val expected = mapOf(
"https://rss.amperwave.net/v2/feed/audacy/memphis_wmfsfm-the_gabe_kuhn_show" to "1it9ct1",
"https://dmgrizzlies.libsyn.com/rss|e3b0c44298fc-guid" to "1pvituy",
"https://feeds.example.com/p|Ünïcödé — guid ✓ 🎙️" to "110xi18"
        )
        for ((input, want) in expected) assertEquals(input, want, Ids.hash(input))
    }
    @Test fun durations() {
        assertEquals(3723, Feeds.parseDuration("1:02:03"))
        assertEquals(2400, Feeds.parseDuration("2400"))
        assertEquals(0, Feeds.parseDuration(""))
    }
}
