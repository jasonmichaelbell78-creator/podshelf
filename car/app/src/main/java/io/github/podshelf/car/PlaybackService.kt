package io.github.podshelf.car

import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.CommandButton
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.guava.future
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** The part Android Auto talks to: the tabs, the lists, and the player. */
class PlaybackService : MediaLibraryService() {
    companion object {
        const val ROOT = "root"
        const val TAB_UP_NEXT = "tab_upnext"
        const val TAB_PROGRESS = "tab_progress"
        const val TAB_FAV = "tab_fav"
        const val TAB_SHOWS = "tab_shows"
        const val SHOW_PREFIX = "show|"
        const val NOTICE = "notice"
        private const val CMD_BACK = "back15"
        private const val CMD_FWD = "fwd30"
        private const val CMD_FAV = "fav"
        private const val CMD_PLAYED = "played"
        private const val CMD_SPEED = "speed"
        private val SPEEDS = floatArrayOf(1f, 1.25f, 1.5f, 1.75f, 2f)
        // Android Auto content-style hints
        private const val STYLE_BROWSABLE = "android.media.browse.CONTENT_STYLE_BROWSABLE_HINT"
        private const val STYLE_PLAYABLE = "android.media.browse.CONTENT_STYLE_PLAYABLE_HINT"
        private const val STYLE_LIST = 1
        private const val STYLE_GRID = 2
    }

    private lateinit var player: ExoPlayer
    private lateinit var session: MediaLibrarySession
    private lateinit var lib: Library
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val handler = Handler(Looper.getMainLooper())
    private var speedIdx = 0

    private val tick = object : Runnable {
        override fun run() { saveSpot(); handler.postDelayed(this, 15000) }
    }

    override fun onCreate() {
        super.onCreate()
        lib = Library.get(this)
        player = ExoPlayer.Builder(this)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .setSeekBackIncrementMs(15000).setSeekForwardIncrementMs(30000)
            .build()
        player.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                handler.removeCallbacks(tick)
                if (isPlaying) handler.postDelayed(tick, 15000) else { saveSpot(); scope.launch { lib.pushPending() } }
            }
            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                // finished the previous one on its own: it counts as played
                if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) lastId?.let { lib.markPlayed(it) }
                lastId = mediaItem?.mediaId?.let { epId(it) }
                updateButtons()
            }
            override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                val title = player.currentMediaItem?.mediaMetadata?.title ?: "an episode"
                lib.logError("playback", "$title: ${error.errorCodeName}")
            }
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_ENDED) { lastId?.let { lib.markPlayed(it) }; scope.launch { lib.pushPending() } }
            }
        })
        session = MediaLibrarySession.Builder(this, player, Callback()).build()
        lib.onChanged = { handler.post { refreshLists(); updateButtons() } }
        updateButtons()
        // refresh in the background if the saved copy is more than 20 minutes old
        handler.post(autoTick)
    }

    // sync on its own: right away, then every 15 minutes while the app is running
    private val autoTick: Runnable = object : Runnable {
        override fun run() { autoSync(); handler.postDelayed(this, 15 * 60000L) }
    }
    private fun autoSync(feedAgeMs: Long = 15 * 60000L) { scope.launch { lib.autoSync(feedAgeMs = feedAgeMs); refreshLists() } }

    private var lastId: String? = null
    private fun epId(mediaId: String) = mediaId.substringAfter('|', mediaId)

    private fun saveSpot() {
        val id = player.currentMediaItem?.mediaId?.let { epId(it) } ?: return
        val dur = player.duration
        lib.saveProgress(id, player.currentPosition / 1000, if (dur > 0) dur / 1000 else (lib.byId(id)?.durSec?.toLong() ?: 0))
    }

    private fun refreshLists() {
        // tell the car the real number of items in each list, so it redraws what's on screen
        session.notifyChildrenChanged(TAB_UP_NEXT, lib.upNext().size + (if (noticeItem() != null) 1 else 0), null)
        session.notifyChildrenChanged(TAB_PROGRESS, lib.inProgress().size, null)
        session.notifyChildrenChanged(TAB_FAV, lib.favorites().size + (if (noticeItem() != null) 1 else 0), null)
        session.notifyChildrenChanged(TAB_SHOWS, lib.showList().size, null)
        // an open show page updates too, not only the tabs
        for (s in lib.showList()) session.notifyChildrenChanged(SHOW_PREFIX + s.url, s.episodes.size, null)
    }

    // ---------- items ----------
    private fun folder(id: String, title: String, childStyle: Int = STYLE_LIST) = MediaItem.Builder().setMediaId(id)
        .setMediaMetadata(MediaMetadata.Builder().setTitle(title).setIsBrowsable(true).setIsPlayable(false)
            .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_PODCASTS)
            .setExtras(Bundle().apply { putInt(STYLE_BROWSABLE, childStyle); putInt(STYLE_PLAYABLE, STYLE_LIST) }).build()).build()

    /** A line at the top of Up Next when the car couldn't update, so it never looks up to date when it isn't. */
    private fun noticeItem(): MediaItem? {
        val sub = if (lib.lastRefresh > 0) "Last updated ${ago(lib.lastRefresh)}" else "Nothing loaded yet"
        val title = when {
            lib.syncingNow -> "↻ Checking for new episodes…"
            lib.syncProblem != null -> "⚠ Not updating: ${lib.syncProblem}"
            else -> return null
        }
        return MediaItem.Builder().setMediaId(NOTICE)
            .setMediaMetadata(MediaMetadata.Builder().setTitle(title).setSubtitle(sub)
                .setIsBrowsable(true).setIsPlayable(false).setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED).build()).build()
    }

    private fun showItem(s: Show) = MediaItem.Builder().setMediaId(SHOW_PREFIX + s.url)
        .setMediaMetadata(MediaMetadata.Builder().setTitle(s.title).setIsBrowsable(true).setIsPlayable(false)
            .setMediaType(MediaMetadata.MEDIA_TYPE_PODCAST)
            .setArtworkUri(s.image.takeIf { it.isNotEmpty() }?.let { Uri.parse(it) }).build()).build()

    private fun ago(at: Long): String {
        val m = (System.currentTimeMillis() - at) / 60000
        return when { m < 60 -> "${maxOf(m, 1)}m ago"; m < 1440 -> "${m / 60}h ago"; m < 1440 * 14 -> "${m / 1440}d ago"
            else -> java.text.SimpleDateFormat("MMM d", java.util.Locale.US).format(java.util.Date(at)) }
    }

    private fun epItem(list: String, e: Episode, withUri: Boolean = false): MediaItem {
        val sub = buildString {
            append(e.showTitle)
            if (e.at > 0) append(" · ").append(ago(e.at))
            lib.progress(e.id)?.let { (t, d) -> if (t > 30 && !lib.isWatched(e.id) && d > 0) append(" · ${(d - t) / 60} min left") }
            if (lib.isFav(e.id)) append(" · ★")
        }
        val b = MediaItem.Builder().setMediaId("$list|${e.id}")
            .setMediaMetadata(MediaMetadata.Builder().setTitle(e.title).setArtist(e.showTitle).setSubtitle(sub)
                .setDisplayTitle(e.title).setIsBrowsable(false).setIsPlayable(true)
                .setMediaType(MediaMetadata.MEDIA_TYPE_PODCAST_EPISODE)
                .setArtworkUri(e.image.takeIf { it.isNotEmpty() }?.let { Uri.parse(it) }).build())
        if (withUri) b.setUri(e.media)
        return b.build()
    }

    private fun listFor(key: String): List<Episode> = when {
        key == TAB_UP_NEXT -> lib.upNext()
        key == TAB_PROGRESS -> lib.inProgress()
        key == TAB_FAV -> lib.favorites()
        key.startsWith(SHOW_PREFIX) -> lib.show(key.removePrefix(SHOW_PREFIX))?.episodes ?: emptyList()
        key == "search" -> lastSearch
        else -> emptyList()
    }
    private var lastSearch: List<Episode> = emptyList()

    /** Start at the chosen episode and line up the rest of that list after it. */
    private fun queueFrom(list: String, epIdStr: String): MediaSession.MediaItemsWithStartPosition {
        val eps = listFor(list).ifEmpty { listOfNotNull(lib.byId(epIdStr)) }
        val start = eps.indexOfFirst { it.id == epIdStr }.coerceAtLeast(0)
        val queue = eps.drop(start).take(25).filter { it.id == epIdStr || !lib.isWatched(it.id) }
        val first = queue.firstOrNull()
        var pos = C.TIME_UNSET
        if (first != null) lib.progress(first.id)?.let { (t, d) -> if (t > 30 && !lib.isWatched(first.id) && (d == 0L || t < d - 10)) pos = t * 1000 }
        return MediaSession.MediaItemsWithStartPosition(queue.map { epItem(list, it, true) }, 0, pos)
    }

    // ---------- buttons on the playing screen ----------
    private fun updateButtons() {
        val id = player.currentMediaItem?.mediaId?.let { epId(it) }
        val fav = id != null && lib.isFav(id)
        val buttons = listOf(
            CommandButton.Builder().setDisplayName("Back 15").setIconResId(R.drawable.ic_replay15).setSessionCommand(SessionCommand(CMD_BACK, Bundle.EMPTY)).build(),
            CommandButton.Builder().setDisplayName("Forward 30").setIconResId(R.drawable.ic_forward30).setSessionCommand(SessionCommand(CMD_FWD, Bundle.EMPTY)).build(),
            CommandButton.Builder().setDisplayName(if (fav) "Unfavorite" else "Favorite").setIconResId(if (fav) R.drawable.ic_star else R.drawable.ic_star_border).setSessionCommand(SessionCommand(CMD_FAV, Bundle.EMPTY)).build(),
            CommandButton.Builder().setDisplayName("Speed ${SPEEDS[speedIdx]}x").setIconResId(R.drawable.ic_speed).setSessionCommand(SessionCommand(CMD_SPEED, Bundle.EMPTY)).build(),
            CommandButton.Builder().setDisplayName("Mark played").setIconResId(R.drawable.ic_check).setSessionCommand(SessionCommand(CMD_PLAYED, Bundle.EMPTY)).build(),
        )
        if (::session.isInitialized) session.setCustomLayout(ImmutableList.copyOf(buttons))
    }

    private inner class Callback : MediaLibrarySession.Callback {
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            val cmds = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
            for (c in listOf(CMD_BACK, CMD_FWD, CMD_FAV, CMD_PLAYED, CMD_SPEED)) cmds.add(SessionCommand(c, Bundle.EMPTY))
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session).setAvailableSessionCommands(cmds.build()).build()
        }

        override fun onPostConnect(session: MediaSession, controller: MediaSession.ControllerInfo) { updateButtons() }

        override fun onCustomCommand(session: MediaSession, controller: MediaSession.ControllerInfo, customCommand: SessionCommand, args: Bundle): ListenableFuture<SessionResult> {
            val id = player.currentMediaItem?.mediaId?.let { epId(it) }
            when (customCommand.customAction) {
                CMD_BACK -> player.seekBack()
                CMD_FWD -> player.seekForward()
                CMD_FAV -> id?.let { i -> lib.byId(i)?.let { lib.setFav(it, !lib.isFav(i)) } }
                CMD_SPEED -> { speedIdx = (speedIdx + 1) % SPEEDS.size; player.setPlaybackSpeed(SPEEDS[speedIdx]) }
                CMD_PLAYED -> id?.let { lib.markPlayed(it); if (player.hasNextMediaItem()) player.seekToNextMediaItem() else player.pause() }
            }
            updateButtons(); scope.launch { lib.pushPending() }
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }

        override fun onGetLibraryRoot(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, params: LibraryParams?): ListenableFuture<LibraryResult<MediaItem>> =
            Futures.immediateFuture(LibraryResult.ofItem(folder(ROOT, "Podshelf"), params)).also { autoSync(feedAgeMs = 2 * 60000L) } // car connected or app opened: check for new episodes now

        override fun onGetChildren(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, parentId: String, page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            if (parentId == TAB_UP_NEXT || parentId == TAB_FAV || parentId == TAB_PROGRESS) {
                // Sync first (at most once a minute; new episodes every 15), and wait up to 10 seconds for it,
                // so the car draws the fresh list instead of the saved copy. If it takes longer, the saved copy
                // shows with "Checking for new episodes…" on top, and the list redraws when the sync finishes.
                return scope.future {
                    val job = scope.launch { lib.autoSync(); refreshLists() }
                    withTimeoutOrNull(10_000L) { job.join(); while (lib.isSyncing()) delay(250) }
                    LibraryResult.ofItemList(ImmutableList.copyOf(childrenOf(parentId)), params)
                }
            }
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(childrenOf(parentId)), params))
        }

        private fun childrenOf(parentId: String): List<MediaItem> {
            val items: List<MediaItem> = when {
                parentId == ROOT -> listOf(folder(TAB_UP_NEXT, "Up Next"), folder(TAB_PROGRESS, "In Progress"), folder(TAB_FAV, "Favorites"), folder(TAB_SHOWS, "Shows", STYLE_GRID))
                parentId == TAB_SHOWS -> lib.showList().map { showItem(it) }
                parentId == NOTICE -> emptyList()
                parentId == TAB_UP_NEXT || parentId == TAB_FAV -> listOfNotNull(noticeItem()) + listFor(parentId).map { epItem(parentId, it) }
                else -> listFor(parentId).map { epItem(parentId, it) }
            }
            return items
        }

        override fun onGetItem(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, mediaId: String): ListenableFuture<LibraryResult<MediaItem>> {
            val e = lib.byId(epId(mediaId)) ?: return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE))
            return Futures.immediateFuture(LibraryResult.ofItem(epItem(mediaId.substringBefore('|'), e, true), null))
        }

        override fun onSearch(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, params: LibraryParams?): ListenableFuture<LibraryResult<Void>> {
            lastSearch = lib.search(query)
            session.notifySearchResultChanged(browser, query, lastSearch.size, params)
            return Futures.immediateFuture(LibraryResult.ofVoid())
        }

        override fun onGetSearchResult(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            lastSearch = lib.search(query)
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(lastSearch.map { epItem("search", it) }), params))
        }

        override fun onSetMediaItems(mediaSession: MediaSession, controller: MediaSession.ControllerInfo, mediaItems: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val first = mediaItems.firstOrNull()
            // "Hey Google, play New Heights on Podshelf": a search request instead of a tapped item
            val q = first?.requestMetadata?.searchQuery
            if (first != null && !q.isNullOrBlank()) {
                lastSearch = lib.search(q)
                val e = lastSearch.firstOrNull() ?: return Futures.immediateFuture(MediaSession.MediaItemsWithStartPosition(emptyList(), 0, C.TIME_UNSET))
                return Futures.immediateFuture(queueFrom("search", e.id))
            }
            if (first != null && first.mediaId.contains('|')) return Futures.immediateFuture(queueFrom(first.mediaId.substringBefore('|'), epId(first.mediaId)))
            if (first != null && first.mediaId.isEmpty()) return Futures.immediateFuture(queueFrom(TAB_UP_NEXT, lib.upNext().firstOrNull()?.id ?: ""))
            return super.onSetMediaItems(mediaSession, controller, mediaItems, startIndex, startPositionMs)
        }

        override fun onAddMediaItems(mediaSession: MediaSession, controller: MediaSession.ControllerInfo, mediaItems: MutableList<MediaItem>): ListenableFuture<MutableList<MediaItem>> {
            val out = mediaItems.mapNotNull { m -> lib.byId(epId(m.mediaId))?.let { epItem(m.mediaId.substringBefore('|'), it, true) } }.toMutableList()
            return Futures.immediateFuture(out)
        }

        // "Resume" from the car or a Bluetooth button when nothing is loaded: pick up the newest in-progress episode
        override fun onPlaybackResumption(mediaSession: MediaSession, controller: MediaSession.ControllerInfo): ListenableFuture<MediaSession.MediaItemsWithStartPosition> =
            scope.future {
                val e = lib.inProgress().firstOrNull() ?: lib.upNext().firstOrNull()
                if (e == null) MediaSession.MediaItemsWithStartPosition(emptyList(), 0, C.TIME_UNSET)
                else queueFrom(if (lib.inProgress().any { it.id == e.id }) TAB_PROGRESS else TAB_UP_NEXT, e.id)
            }
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession = session

    override fun onDestroy() {
        handler.removeCallbacks(autoTick)
        saveSpot()
        handler.removeCallbacksAndMessages(null)
        session.release(); player.release()
        scope.cancel()
        super.onDestroy()
    }
}
