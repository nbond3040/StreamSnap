package expo.modules.video

// StreamSnap: the way a live channel's video takes to the phone, for LiveLine.kt. Nothing of Android in here: check/run.sh tries it on a computer.

import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.BufferedSource
import okio.Pipe
import okio.Source
import okio.Timeout
import okio.buffer
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.concurrent.thread

/** The same video, encrypted, from servers that are asked without: some carriers recognize unencrypted video and slow it down. First, whether
 *  the server has a valid certificate at all (that takes no connection of the account), then one request. Anything but a good answer, and that
 *  server is asked the old way until the app or the network changes. */
internal object LiveSecure {
  private enum class Can { ASKING, TRY, YES, NO }
  private val servers = ConcurrentHashMap<String, Can>()

  fun forget() = servers.clear()

  fun proceed(chain: Interceptor.Chain, request: Request): Response {
    val url = request.url
    if (url.isHttps || !named(url) || url.encodedPath.endsWith(".m3u8")) return chain.proceed(request)
    val can = servers.putIfAbsent(url.host, Can.ASKING)
    if (can == null) ask(url.host)
    if (can != Can.TRY && can != Can.YES) return chain.proceed(request)
    val safe = request.newBuilder().url(url.newBuilder().scheme("https").port(443).build()).build()
    try {
      val response = chain.proceed(safe)
      if (can == Can.YES) return response
      if (response.isSuccessful && response.body?.contentType()?.type != "text") {
        servers[url.host] = Can.YES
        return response
      }
      response.close()
    } catch (e: IOException) {
      if (chain.call().isCanceled() || (can == Can.YES && e !is SSLException)) throw e
    }
    servers[url.host] = Can.NO
    return chain.proceed(request)
  }

  /** (a number has no certificate, and what is at home needs none) */
  private fun named(url: HttpUrl) = url.host.contains('.') && !url.host.contains(':') && url.host.last().isLetter() && !url.host.endsWith(".local")

  private fun ask(host: String) {
    thread {
      val ok = try {
        Socket().use { plain ->
          plain.connect(InetSocketAddress(host, 443), 4000)
          plain.soTimeout = 4000
          val line = (SSLSocketFactory.getDefault() as SSLSocketFactory).createSocket(plain, host, 443, true) as SSLSocket
          line.startHandshake()
          HttpsURLConnection.getDefaultHostnameVerifier().verify(host, line.session)
        }
      } catch (_: Exception) { false }
      servers.replace(host, Can.ASKING, if (ok) Can.TRY else Can.NO)
    }
  }
}

/** One piece of video over several lines at once. On a long or lossy way, or one that is held to a speed per line, a single line brings only a
 *  part of what the phone could receive: what a browser gets around by opening six. Off (1) until the app finds a channel slower than it plays.
 *  A server that doesn't hand out parts, or refuses several at a time, is asked as before for a quarter of an hour. */
internal object LiveSplit {
  @Volatile var lines = 1
  private const val PART = 512 * 1024L
  private val single = ConcurrentHashMap<String, Long>()   // server -> since when
  @Volatile private var split = 0

  fun forget() = single.clear()
  private fun alone(host: String) = single[host]?.let { System.nanoTime() - it < 900_000_000_000L } == true
  fun report(): Map<String, Any?> = mapOf("lines" to lines, "split" to split, "single" to single.size)

  fun proceed(chain: Interceptor.Chain, side: () -> OkHttpClient, ask: (Request) -> Response): Response {
    val request = chain.request()
    val range = request.header("Range")
    val from = if (range == null) 0L else FROM.matchEntire(range)?.groupValues?.get(1)?.toLong()
    if (lines < 2 || from == null || request.method != "GET" || request.url.encodedPath.endsWith(".m3u8") || alone(request.url.host)) return ask(request)
    val first = ask(request.newBuilder().header("Range", "bytes=$from-${from + PART - 1}").build())
    if (first.code in NO_PARTS) {
      first.close()
      single[request.url.host] = System.nanoTime()
      return ask(request)
    }
    val total = if (first.code == 206) first.header("Content-Range")?.substringAfterLast('/')?.toLongOrNull() else null
    val body = first.body
    if (total == null || body == null) {
      if (first.code == 200) single[request.url.host] = System.nanoTime()   // (the whole of it, then)
      return first
    }
    split++
    val whole = Parts(side(), first.request, request.url.host, body, from, minOf(total, from + PART), total, lines).buffer()
    return first.newBuilder().removeHeader("Content-Length").removeHeader("Content-Range")
      .apply { if (range == null) code(200) else header("Content-Range", "bytes $from-${total - 1}/$total") }
      .header("Content-Length", (total - from).toString())
      .body(object : ResponseBody() {
        override fun contentType(): MediaType? = body.contentType()
        override fun contentLength(): Long = total - from
        override fun source(): BufferedSource = whole
      }).build()
  }

  private val FROM = Regex("bytes=(\\d+)-")
  private val NO_PARTS = setOf(400, 405, 416, 501)

  /** The parts, read one after the other while the next ones are on their way. */
  private class Parts(private val client: OkHttpClient, private val request: Request, private val host: String, first: ResponseBody, from: Long, to: Long, private val total: Long, lines: Int) : Source {
    private val size = maxOf(PART, (total - to) / (lines * 2) + 1)
    private val ready = ArrayDeque<Part>()   // in order: done, under way or still to be asked for
    private var most = lines
    private var running = 1                  // (the first part's own line)
    private var next = to
    @Volatile private var closed = false
    private var head: ResponseBody? = first   // the first part, read as it comes
    private var headAt = from
    private val headTo = to

    init { fill() }

    /** Asks for the next parts, as many at once as it may. */
    @Synchronized private fun fill() {
      while (!closed && running < most) {
        val part = ready.firstOrNull { it.waiting } ?: following() ?: return
        part.waiting = false
        running++
        part.start()
      }
    }
    private fun following(): Part? = if (next < total) Part(next, minOf(total, next + size)).also { next = it.to; ready.addLast(it) } else null
    @Synchronized private fun over() { running--; fill() }
    /** The server won't have several at a time: one after the other. */
    @Synchronized private fun oneByOne() { most = 1; single[host] = System.nanoTime() }

    override fun read(sink: Buffer, byteCount: Long): Long {
      while (true) {
        val line = head
        if (line != null) {
          try {
            val n = line.source().read(sink, byteCount)
            if (n > 0) { headAt += n; return n }
          } catch (e: IOException) {
            if (closed) throw e
          }
          line.close()
          head = null
          // (cut off: the rest of it over a line of its own)
          if (headAt < headTo) synchronized(this) { ready.addFirst(Part(headAt, headTo)) }
          over()
        }
        val part = synchronized(this) { ready.firstOrNull() ?: following() } ?: return -1   // (read faster than the next one was asked for)
        val n = part.pipe.source.read(sink, byteCount)
        if (n >= 0) return n
        part.error?.let { throw it }
        synchronized(this) { ready.removeFirst() }
      }
    }

    override fun timeout(): Timeout = Timeout.NONE

    override fun close() {
      closed = true
      head?.close()
      for (part in synchronized(this) { ready.toList() }) part.stop()
    }

    private inner class Part(private var at: Long, val to: Long) : Callback {
      val pipe = Pipe(maxOf(1, to - at)).also { it.source.timeout().timeout(20, TimeUnit.SECONDS) }   // (room for all of it: a line never waits for the player)
      var waiting = true
      @Volatile var error: IOException? = null
      private var tries = 0
      @Volatile private var call: Call? = null

      fun start() {
        call = client.newCall(request.newBuilder().header("Range", "bytes=$at-${to - 1}").build()).also { it.enqueue(this) }
        if (closed) call?.cancel()
      }
      fun stop() {
        call?.cancel()
        try { pipe.source.close() } catch (_: IOException) { }
      }

      override fun onResponse(call: Call, response: Response) {
        try {
          response.use {
            if (it.code != 206) {
              if (it.code in 400..499 || it.code == 503 || it.code == 509) oneByOne()
              throw IOException("part refused: ${it.code}")
            }
            val source = it.body!!.source()
            val some = Buffer()
            while (at < to) {
              val n = source.read(some, minOf(16_384L, to - at))
              if (n < 0) throw IOException("part cut off")
              pipe.sink.write(some, n)
              at += n
            }
          }
          pipe.sink.close()
          over()
        } catch (e: IOException) { again(e) }
      }
      override fun onFailure(call: Call, e: IOException) = again(e)

      private fun again(e: IOException) {
        if (!closed && tries++ < 5) {
          try { Thread.sleep(200L * tries) } catch (_: InterruptedException) { }
          synchronized(this@Parts) { waiting = true }
        } else {
          error = e
          try { pipe.sink.close() } catch (_: IOException) { }
        }
        over()
      }
    }
  }
}
