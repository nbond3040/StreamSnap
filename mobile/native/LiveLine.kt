package expo.modules.video

// Added to expo-video by mobile/native/install.js (the player's own settings don't reach this far).
//
// Live TV over a phone's Wi-Fi. A channel is asked for with the header x-live-offset: how many seconds behind live it should play. It never
// goes out to the provider; it means: start that far back (so that much is in hand when the line drops out), notice a dead line in five
// seconds instead of ten, keep asking while there is picture left, and start again at once when the phone changes networks.

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.ParserException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import expo.modules.video.records.VideoSource
import okhttp3.OkHttpClient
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

/** The lines to the providers: one set for all channels, dropped when the phone's network changes. */
internal object LiveLine {
  private var client: OkHttpClient? = null
  private var network: Network? = null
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
    .build().also { client = it; watch(context.applicationContext, it) }

  private fun watch(context: Context, client: OkHttpClient) {
    val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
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
      client.dispatcher.cancelAll()
      client.connectionPool.evictAll()
    }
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
