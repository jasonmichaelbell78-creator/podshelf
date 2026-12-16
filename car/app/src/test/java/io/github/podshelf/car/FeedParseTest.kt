package io.github.podshelf.car

import org.junit.Assert.assertEquals
import org.junit.Test
import org.kxml2.io.KXmlParser

class FeedParseTest {
    @Test fun parsesLikeWebApp() {
        val url = "https://feeds.test/sample"
        val show = javaClass.getResourceAsStream("/sample.xml")!!.use { Feeds.parse(it, url, KXmlParser()) }
        println("SHOW|" + show.title + "|" + show.image)
        for (e in show.episodes) println("EP|" + e.id + "|" + e.title + "|" + e.durSec + "|" + e.media)
        assertEquals(3, show.episodes.size)
    }
}
