package expo.modules.video

// StreamSnap: the way a live channel's video takes to the phone, for LiveLine.kt. Nothing of Android in here: check/run.sh tries it on a computer.

import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.BufferedSource
import okio.ForwardingSource
import okio.Pipe
import okio.Source
import okio.Timeout
import okio.buffer
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.TreeMap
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

  @Volatile private var last = ""        // the server the last video came from

  fun forget() = servers.clear()
  /** The address of a further piece from a server that is asked encrypted. */
  fun safe(url: HttpUrl): HttpUrl = if (!url.isHttps && servers[url.host] == Can.YES) url.newBuilder().scheme("https").port(443).build() else url
  /** For the app: why the video isn't encrypted ("number": a server without a name can have no certificate). */
  fun report(): Map<String, Any?> = mapOf("cert" to last.let { if (it.isEmpty()) null else if (it.last().isDigit() || it.contains(':')) "number" else servers[it]?.name?.lowercase() })

  fun proceed(chain: Interceptor.Chain, request: Request): Response {
    val url = request.url
    if (!url.encodedPath.endsWith(".m3u8")) last = url.host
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
  /** Whether the server of the last video says it hands out parts. If not, whole pieces are fetched at once (LiveAhead). */
  @Volatile var parts = false
    private set

  fun proceed(chain: Interceptor.Chain, side: () -> OkHttpClient, ask: (Request) -> Response): Response {
    val request = chain.request()
    if (request.method != "GET") return ask(request)
    if (request.url.encodedPath.endsWith(".m3u8")) return LiveAhead.list(ask(request))
    val range = request.header("Range")
    val from = (if (range == null) 0L else FROM.matchEntire(range)?.groupValues?.get(1)?.toLong()) ?: return ask(request)
    LiveAhead.ready(request, from)?.let { return it }
    if (lines < 2 || alone(request.url.host)) {
      val response = ask(request)
      if (response.isSuccessful) parts = response.header("Accept-Ranges") == "bytes" && !alone(request.url.host)
      return LiveAhead.head(request, response.code == 200, side, response)
    }
    val first = ask(request.newBuilder().header("Range", "bytes=$from-${from + PART - 1}").build())
    if (first.code in NO_PARTS) {
      first.close()
      single[request.url.host] = System.nanoTime()
      return ask(request).let { LiveAhead.head(request, it.code == 200, side, it) }
    }
    val total = if (first.code == 206) first.header("Content-Range")?.substringAfterLast('/')?.toLongOrNull() else null
    val body = first.body
    if (total == null || body == null) {
      if (first.code == 200) single[request.url.host] = System.nanoTime()   // (the whole of it, then)
      return LiveAhead.head(request, first.code == 200, side, first)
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

/** Several whole pieces at once, for servers that hand out no parts (most live ones don't): while the player reads one piece of a channel, the
 *  next ones on its list are on their way already, each over a line of its own, and are here when it asks for them. Another line is taken up
 *  only while what comes in is less than the channel needs, and kept only if more comes in because of it: where the way is slow as a whole it
 *  would just hold up the piece that is needed now. How that went is reported (one line, two, all of them): it tells a limit per line from a
 *  limit on everything. */
internal object LiveAhead {
  private const val ROOM = 40_000_000L                  // bytes at most in pieces nobody asked for yet
  var settle = 1_000L                                   // ms until a new line is up to speed
  var span = 3_000L                                     // ms measured
  private val BUSY = setOf(401, 403, 429, 456, 458, 460, 503, 509)
  private val refused = ConcurrentHashMap<String, Long>()   // server -> since when it won't have several
  @Volatile private var here = Channel()
  @Volatile private var wide = 1                        // what proved right for this network: the next channel starts with it
  @Volatile private var rest = 0L                       // no further try before then
  @Volatile private var misses = 0
  @Volatile private var turned = 0                      // the last refusal's code

  private fun ms() = System.nanoTime() / 1_000_000
  private fun alone(host: String) = refused[host]?.let { ms() - it < 900_000 } == true

  /** Another channel. */
  fun next() = renew(emptyList())
  private fun renew(list: List<Entry>) { val old = here; here = Channel(list); old.stop() }
  /** Another network: what was found out about the last one says nothing about it. */
  fun forget() { wide = 1; rest = 0; misses = 0; turned = 0; refused.clear(); renew(here.pieces()) }
  /** Nobody watches any more: the lines are let go. */
  fun quiet() = here.quiet()
  fun more() = here.more()
  fun report(): Map<String, Any?> = here.report() + mapOf("shared" to (misses > 1), "refused" to turned)

  /** A channel's list went by: which pieces there are. */
  fun list(response: Response): Response {
    if (!response.isSuccessful) return response
    val text = try { response.peekBody(256 * 1024L).string() } catch (e: IOException) { response.close(); throw e }
    if (!text.startsWith("#EXTM3U") || "#EXT-X-STREAM-INF" in text || "#EXT-X-BYTERANGE" in text) return response
    var at = NUMBER.find(text)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
    var seconds = 0.0
    val found = ArrayList<Entry>()
    for (raw in text.lineSequence()) {
      val line = raw.trim()
      if (line.startsWith("#EXTINF:")) seconds = line.substring(8).substringBefore(',').toDoubleOrNull() ?: 0.0
      else if (line.isNotEmpty() && line[0] != '#') { response.request.url.resolve(line)?.let { found += Entry(at, seconds, it) }; at++ }
    }
    here.listed(found)
    return response
  }
  private val NUMBER = Regex("#EXT-X-MEDIA-SEQUENCE:\\s*(\\d+)")

  /** The piece the player asks for, if it is on its way already. */
  fun ready(request: Request, from: Long): Response? {
    val piece = here.take(request.url) ?: return null
    if (from == 0L) piece.answer()?.let { return it }
    piece.stop()
    return null
  }
  /** The piece the player asked for itself: read as it comes, and the next ones are fetched meanwhile. */
  fun head(request: Request, whole: Boolean, side: () -> OkHttpClient, response: Response): Response {
    val body = response.body
    val channel = here
    if (!response.isSuccessful || body == null || !channel.begin(request, whole, side, body.contentLength())) return response
    val counted = object : ForwardingSource(body.source()) {
      private var over = false
      private fun done() { if (!over) { over = true; channel.over() } }
      override fun read(sink: Buffer, byteCount: Long): Long {
        val n = try { super.read(sink, byteCount) } catch (e: IOException) { if (!over) channel.cut(request.url.host); done(); throw e }
        if (n < 0) done() else channel.came(n)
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

  private class Entry(val at: Long, val seconds: Double, val url: HttpUrl)

  private class Channel(private var list: List<Entry> = emptyList()) {
    private var at = -1L                                // the number of the piece the player asked for last
    private val pieces = TreeMap<Long, Piece>()         // on their way or here, not asked for yet
    private var seed: Request? = null
    private var side: (() -> OkHttpClient)? = null
    private var running = 0                             // lines at work, the player's own among them
    private var allow = wide
    private var trying = 0                              // with so many lines it is being tried whether more comes in
    private var before = 0.0                            // kbit/s with one line fewer
    private var level = 0
    private var since = 0L
    private var sum = 0L
    private val rates = DoubleArray(9)                  // kbit/s that came in with so many lines at work
    private val sizes = ArrayDeque<Pair<Long, Double>>()
    private var taken = 0
    private var cuts = 0
    private var single = false                          // its server won't have several
    private var tried = 0L                              // since when it is being tried
    private var closed = false

    @Synchronized fun pieces() = list
    @Synchronized fun listed(found: List<Entry>) { list = found; fill() }
    @Synchronized fun take(url: HttpUrl): Piece? {
      val entry = list.firstOrNull { it.url == url } ?: return null
      at = entry.at
      while (pieces.isNotEmpty() && pieces.firstKey() < at) pieces.pollFirstEntry()!!.value.stop()
      return pieces.remove(at)?.also { taken++; if (it.held) resume(it); fill() }
    }
    @Synchronized fun begin(request: Request, whole: Boolean, side: () -> OkHttpClient, size: Long): Boolean {
      val entry = list.firstOrNull { it.url == request.url } ?: return false
      seed = request.newBuilder().removeHeader("Range").build()
      this.side = side
      single = alone(request.url.host)
      if (whole) sized(size, entry.seconds)
      running++
      fill()
      return true
    }
    @Synchronized fun sized(size: Long, seconds: Double) {
      if (size < 20_000 || seconds < 0.5) return
      sizes.addLast(size to seconds)
      if (sizes.size > 3) sizes.removeFirst()
    }
    @Synchronized fun over() { running--; fill() }
    @Synchronized fun over(piece: Piece) { if (!piece.held) running--; piece.held = false; fill() }
    @Synchronized fun stop() { closed = true; quiet() }
    @Synchronized fun quiet() { pieces.values.forEach { it.stop() }; pieces.clear(); at = -1 }
    /** The app found the channel too slow. */
    @Synchronized fun more() { if (rates[1] > 0 && allow == 1 && !single && ms() >= rest) wider(rates[1]) }
    /** The player's own line broke off. Twice while others were at work: the provider ends one for the other. */
    @Synchronized fun cut(host: String) { if (running > 1 && ++cuts >= 2) refuse(host, 0) }
    @Synchronized fun refuse(host: String, code: Int) { refused[host] = ms(); turned = code; single = true; allow = 1; trying = 0; pieces.entries.removeAll { (_, p) -> (!p.whole()).also { if (it) p.stop() } } }
    /** What is on its way without being needed yet waits, as far as it got, until its turn comes. */
    private fun hold() { for (p in pieces.values) if (!p.held && !p.ended()) { p.held = true; running-- } }
    private fun resume(piece: Piece) { piece.held = false; running++; piece.go() }

    private fun need() = sizes.sumOf { it.second }.let { if (it > 0) sizes.sumOf { p -> p.first } * 8 / it / 1000 else 0.0 }
    private fun wider(rate: Double) { allow++; trying = allow; tried = ms(); before = rate; fill() }

    private fun fill() {
      val first = seed ?: return
      while (!closed && at >= 0 && LiveSplit.lines > 1 && running < minOf(allow, LiveSplit.lines)) {
        val waiting = pieces.values.firstOrNull { it.held }
        if (waiting != null) { resume(waiting); continue }
        val next = list.firstOrNull { it.at > at && it.at !in pieces } ?: return
        if (alone(next.url.host) || pieces.values.sumOf { it.size() } + need() * 125 * next.seconds > ROOM) return
        running++
        pieces[next.at] = Piece(this, next, first.newBuilder().url(LiveSecure.safe(next.url)).build(), side!!()).also { it.start() }
      }
    }

    /** Bytes came in over one of the lines. */
    @Synchronized fun came(n: Long) {
      val t = ms()
      if (running != level) { level = running; since = t + settle; sum = 0; return }
      if (t < since) return
      sum += n
      if (t - since < span) return
      val rate = sum * 8.0 / (t - since)
      sum = 0
      since = t
      judge(level, rate, t)
    }
    private fun judge(n: Int, rate: Double, t: Long) {
      if (n !in 1 until rates.size) return
      rates[n] = rate
      if (trying > 1 && n == trying - 1) before = rate
      if (trying == n) {
        trying = 0
        if (rate < before * (if (n == 2) 1.3 else 1.1)) {
          allow = n - 1
          if (n == 2) { misses++; rest = t + (if (misses > 1) 300_000 else 20_000); hold() } else rest = t + 60_000
          wide = allow
          return
        }
        misses = 0
        wide = n
      }
      val wanted = need().let { if (it > 0) it * 1.3 else 8000.0 }
      if (n == allow && trying == 0 && !single && rate < wanted && allow < LiveSplit.lines && t >= rest) wider(rate)
    }

    @Synchronized fun report(): Map<String, Any?> = mapOf("ahead" to taken, "wide" to minOf(allow, LiveSplit.lines), "trying" to (trying > 0 && ms() - tried < 15_000),
      "one" to rates[1], "two" to rates[2], "most" to maxOf(rates[3], rates[4]))
  }

  /** One piece on its way, kept until the player reads it. */
  private class Piece(private val channel: Channel, private val entry: Entry, private val request: Request, private val client: OkHttpClient) : Callback {
    private val lock = Object()
    private val data = Buffer()
    private var got = 0L
    private var total = -1L
    private var type: MediaType? = null
    private var from: Request = request
    private var open = false
    private var over = false
    private var closed = false
    private var error: IOException? = null
    private var tries = 0
    @Volatile private var call: Call? = null
    @Volatile var held = false                          // (the channel's to say) nothing more is read for now

    fun go() = synchronized(lock) { lock.notifyAll() }
    fun start() {
      call = client.newCall(request).also { it.enqueue(this) }
      if (synchronized(lock) { closed }) call?.cancel()
    }
    fun stop() {
      synchronized(lock) { closed = true; data.clear(); lock.notifyAll() }
      call?.cancel()
    }
    fun whole() = synchronized(lock) { over && error == null }
    fun ended() = synchronized(lock) { over }
    fun size() = synchronized(lock) { maxOf(total, got) }

    override fun onResponse(call: Call, response: Response) {
      try {
        response.use {
          val body = it.body
          if (it.code != 200 || body == null || body.contentType()?.type == "text") {
            if (it.code in BUSY) channel.refuse(request.url.host, it.code)
            return over(IOException("piece refused: ${it.code}"))
          }
          synchronized(lock) { total = body.contentLength(); type = body.contentType(); from = it.request; open = true; lock.notifyAll() }
          channel.sized(total, entry.seconds)
          val some = Buffer()
          var skip = got                                // (broken off before: from the start again, up to where it was)
          while (true) {
            if (held) synchronized(lock) { while (held && !closed) lock.wait(1_000) }
            val n = body.source().read(some, 16_384L)
            if (n < 0) break
            channel.came(n)
            if (skip > 0) minOf(skip, n).let { k -> some.skip(k); skip -= k }
            synchronized(lock) {
              if (closed) throw IOException("left")
              got += some.size
              data.write(some, some.size)
              lock.notifyAll()
            }
          }
          if (total > got) throw IOException("piece cut off")
        }
        over(null)
      } catch (e: IOException) { again(e) }
    }
    override fun onFailure(call: Call, e: IOException) = again(e)

    private fun again(e: IOException) {
      if (synchronized(lock) { closed } || tries++ >= 3) return over(e)
      try { Thread.sleep(200L * tries) } catch (_: InterruptedException) { }
      if (synchronized(lock) { closed }) over(e) else start()
    }
    private fun over(e: IOException?) {
      synchronized(lock) { over = true; error = e; lock.notifyAll() }
      channel.over(this)
    }

    /** What the player gets. null: it didn't work out, ask for it as usual. */
    fun answer(): Response? {
      synchronized(lock) {
        val until = ms() + 8_000
        while (!open && !over && !closed) { val left = until - ms(); if (left <= 0) break; lock.wait(left) }
        if (!open || closed || (over && error != null)) return null
      }
      val source = object : Source {
        override fun read(sink: Buffer, byteCount: Long): Long = synchronized(lock) {
          val until = ms() + 10_000
          while (data.size == 0L) {
            if (closed) throw IOException("closed")
            error?.let { throw it }
            if (over) return@synchronized -1L
            val left = until - ms()
            if (left <= 0) throw SocketTimeoutException("piece stands still")
            lock.wait(left)
          }
          data.read(sink, byteCount)
        }
        override fun timeout(): Timeout = Timeout.NONE
        override fun close() = stop()
      }.buffer()
      return Response.Builder().request(from).protocol(Protocol.HTTP_1_1).code(200).message("OK")
        .apply { if (total >= 0) header("Content-Length", total.toString()) }
        .body(object : ResponseBody() {
          override fun contentType(): MediaType? = type
          override fun contentLength(): Long = total
          override fun source(): BufferedSource = source
        }).build()
    }
  }
}
