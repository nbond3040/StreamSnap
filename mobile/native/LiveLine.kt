package expo.modules.video

// Added to expo-video by mobile/native/install.js (the player's own settings don't reach this far).
//
// Live TV over a phone's Wi-Fi. A channel is asked for with the header x-live-offset: how many seconds behind live it should play. It never
// goes out to the provider; it means: start that far back (so that much is in hand when the line drops out), notice a dead line in five
// seconds instead of ten, keep asking while there is picture left, and start again at once when the phone changes networks.
//
// On mobile data (LiveWay.kt): the video is asked for encrypted wherever its server can, and over several lines at once when one is too slow:
// a piece in parts, or several whole pieces from a server that hands out none.
// What comes in is counted (LiveMeter), so the app can tell when that is needed, and a slow way from a provider that sends nothing.

import android.content.Context
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.ParserException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.source.LoadEventInfo
import androidx.media3.exoplayer.source.MediaLoadData
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.MediaSourceEventListener
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import expo.modules.video.records.VideoSource
import okhttp3.MediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.BufferedSource
import okio.ForwardingSource
import okio.buffer
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

internal const val LIVE_HEADER = "x-live-offset"

/** Seconds behind live, for a source that is a live channel. */
internal fun liveOffset(source: VideoSource): Int? = source.headers?.get(LIVE_HEADER)?.toIntOrNull()
internal fun withoutLiveHeader(headers: Map<String, String>?): Map<String, String>? = headers?.filterKeys { it != LIVE_HEADER }

internal fun liveItem(item: MediaItem, offset: Int): MediaItem = item.buildUpon().setLiveConfiguration(
  // (a little slower or faster to get back to that distance: nobody hears three percent)
  MediaItem.LiveConfiguration.Builder().setTargetOffsetMs(offset * 1000L).setMinPlaybackSpeed(0.97f).setMaxPlaybackSpeed(1.03f).build()
).build()

/** Who has the phone's sound. The player is paused whenever something else takes it (a call, the assistant, a video in another app), for a moment
 *  or for good, and isn't started again: the app does that, by what this says. */
internal object Sound {
  @Volatile private var now: String? = null
  fun changed(focus: Int) {
    now = when (focus) {
      AudioManager.AUDIOFOCUS_LOSS -> "gone"
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> "away"
      AudioManager.AUDIOFOCUS_GAIN -> "back"
      else -> return
    }
  }
  fun report(): Map<String, Any?> = mapOf("sound" to now)
}

/** The lines to the providers: one set for all channels, dropped when the phone's network changes. */
internal object LiveLine {
  private var client: OkHttpClient? = null
  private var network: Network? = null
  private var manager: ConnectivityManager? = null
  private val patience = ConcurrentHashMap<String, Int>()   // host -> how long (s) it may be silent

  @Synchronized
  fun client(context: Context): OkHttpClient = client ?: OkHttpClient.Builder()
    .connectTimeout(6, TimeUnit.SECONDS)
    .pingInterval(5, TimeUnit.SECONDS)
    .addInterceptor { chain ->
      // ten seconds for one never heard from, or that just took too long; five for one that answers
      val host = chain.request().url.host
      try {
        chain.withReadTimeout(patience[host] ?: 10, TimeUnit.SECONDS).proceed(chain.request()).also { patience[host] = 5 }
      } catch (e: SocketTimeoutException) {
        patience[host] = 10
        throw e
      }
    }
    .addInterceptor { chain -> LiveMeter.count { LiveSplit.proceed(chain, { side(context) }) { LiveSecure.proceed(chain, it) } } }
    .build().also { client = it; watch(context.applicationContext, it) }

  /** For the further lines of a video in parts: each a connection of its own (HTTP/2 would put them all on one). */
  @Volatile private var sides: OkHttpClient? = null
  private fun side(context: Context): OkHttpClient = sides ?: client(context).newBuilder()
    .apply { interceptors().clear() }.protocols(listOf(Protocol.HTTP_1_1)).readTimeout(5, TimeUnit.SECONDS).build().also { sides = it }

  /** `n` lines at once from now on. What is on its way over fewer is asked for again from where it is (LivePolicy sees to that), if the server
   *  hands out parts; else the next pieces are fetched beside it. 0: nobody watches any more. */
  fun lines(n: Int) {
    if (n < 1) return LiveAhead.quiet()
    val more = n > LiveSplit.lines
    LiveSplit.lines = n
    if (more) { if (LiveSplit.parts) client?.dispatcher?.cancelAll() else LiveAhead.more() }
  }

  /** For the app: what came in so far, and over what. */
  fun report(): Map<String, Any?> {
    val now = try { manager?.let { it.getNetworkCapabilities(it.activeNetwork) } } catch (_: RuntimeException) { null }
    val net = when {
      now == null -> null
      now.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
      now.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "mobile"
      now.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "cable"
      else -> "other"
    }
    return LiveMeter.report() + LiveSplit.report() + LiveAhead.report() + LiveSecure.report() + Sound.report() + mapOf("net" to net, "vpn" to (now?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true))
  }

  private fun watch(context: Context, client: OkHttpClient) {
    val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    this.manager = manager
    try {
      manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(now: Network) {
          val before = network
          network = now
          if (before != null && before != now) renew(client)
        }
        override fun onLost(lost: Network) = renew(client)
      })
    } catch (_: RuntimeException) { /* not allowed to look: dead lines are still noticed by their silence */ }
  }

  /** What was under way fails now, and is asked for again over a new line. */
  private fun renew(client: OkHttpClient) {
    thread {
      LiveSecure.forget()
      LiveSplit.forget()
      LiveAhead.forget()
      client.dispatcher.cancelAll()
      client.connectionPool.evictAll()
    }
  }
}

/** What came in: bytes, and for how long something was asked for or on its way. (More than one request at once counts its time once.) And what
 *  the channel needs: the size of its pieces, known as soon as one starts, against how long each plays, which the player tells (a listener). */
@OptIn(UnstableApi::class)
internal object LiveMeter : MediaSourceEventListener {
  private var seconds = 0.0                                  // of the piece that is being asked for
  private var early = 0L                                     // the size of the first one, when its answer was here before the player's word
  private val pieces = ArrayDeque<Pair<Long, Double>>()      // the last few: size, seconds

  @Synchronized override fun onLoadStarted(windowIndex: Int, id: MediaSource.MediaPeriodId?, load: LoadEventInfo, media: MediaLoadData, retryCount: Int) {
    if (media.dataType == C.DATA_TYPE_MEDIA && media.mediaEndTimeMs > media.mediaStartTimeMs && media.mediaStartTimeMs != C.TIME_UNSET) seconds = (media.mediaEndTimeMs - media.mediaStartTimeMs) / 1000.0
    if (early > 0 && seconds > 0) { pieces.addLast(early to seconds); early = 0 }
  }
  @Synchronized private fun piece(response: Response, path: String) {
    val size = response.header("Content-Range")?.substringAfterLast('/')?.toLongOrNull() ?: response.body?.contentLength() ?: 0
    if (path.endsWith(".m3u8") || !response.isSuccessful || size < 20_000) return
    if (seconds < 0.5) { early = size; return }
    pieces.addLast(size to seconds)
    if (pieces.size > 4) pieces.removeFirst()
  }
  /** kbit/s, 0 until the first piece has started. */
  private fun need() = pieces.sumOf { it.second }.let { if (it > 0) pieces.sumOf { p -> p.first } * 8 / it / 1000 else 0.0 }
  /** Another channel: what the last one needed says nothing about it. */
  @Synchronized fun listen(source: MediaSource): MediaSource {
    LiveAhead.next()
    pieces.clear()
    seconds = 0.0
    early = 0
    source.addEventListener(Handler(Looper.getMainLooper()), this)
    return source
  }

  private var bytes = 0L
  private var busy = 0L
  private var open = 0
  private var since = 0L
  @Volatile private var secure = false   // the last video came encrypted

  @Synchronized private fun begin() { if (open++ == 0) since = SystemClock.elapsedRealtime() }
  @Synchronized private fun end() { if (--open == 0) busy += SystemClock.elapsedRealtime() - since }
  @Synchronized private fun add(n: Long) { bytes += n }
  @Synchronized fun report(): Map<String, Any?> =
    mapOf("bytes" to bytes.toDouble(), "ms" to (busy + if (open > 0) SystemClock.elapsedRealtime() - since else 0L).toDouble(), "secure" to secure, "need" to need())

  fun count(ask: () -> Response): Response {
    begin()
    val response = try { ask() } catch (e: Throwable) { end(); throw e }
    val body = response.body
    if (body == null) { end(); return response }
    piece(response, response.request.url.encodedPath)
    val https = response.request.url.isHttps
    val counted = object : ForwardingSource(body.source()) {
      private var total = 0L
      private var over = false
      private fun done() { if (!over) { over = true; end() } }
      override fun read(sink: Buffer, byteCount: Long): Long {
        val n = try { super.read(sink, byteCount) } catch (e: IOException) { done(); throw e }
        if (n < 0) done() else { add(n); total += n; if (total > 100_000) secure = https }   // (a playlist is no video)
        return n
      }
      override fun close() { done(); super.close() }
    }.buffer()
    return response.newBuilder().body(object : ResponseBody() {
      override fun contentType(): MediaType? = body.contentType()
      override fun contentLength(): Long = body.contentLength()
      override fun source(): BufferedSource = counted
    }).build()
  }
}

/** What a failed download of a live channel means. */
@OptIn(UnstableApi::class)
internal class LivePolicy : DefaultLoadErrorHandlingPolicy() {
  private val since = SystemClock.elapsedRealtime()

  override fun getMinimumLoadableRetryCount(dataType: Int): Int = 60

  override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
    val error: IOException = info.exception
    val playing = SystemClock.elapsedRealtime() - since > 15_000
    if (error is HttpDataSource.InvalidResponseCodeException) {
      // every connection of the account in use: mostly this phone's own old one, which the provider lets go of after a while. (As a channel
      // starts the app is told instead: it says so, or plays another copy)
      if (error.responseCode in BUSY) return if (playing) minOf(2500L, 500L * info.errorCount) else C.TIME_UNSET
      return if (info.errorCount > 3) C.TIME_UNSET else super.getRetryDelayMsFor(info)
    }
    if (error is ParserException || error is HttpDataSource.CleartextNotPermittedException) return if (info.errorCount > 3) C.TIME_UNSET else super.getRetryDelayMsFor(info)
    if (!playing && info.errorCount > 3) return C.TIME_UNSET
    return minOf(2000L, 250L * info.errorCount)
  }

  private companion object { val BUSY = setOf(429, 456, 458, 459, 460, 461, 462, 503, 509) }
}
