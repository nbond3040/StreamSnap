package expo.modules.video

// Tries LiveWay.kt on a computer, against servers that behave like the ones it was written for. check/run.sh compiles and runs it.
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import java.io.BufferedOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.system.exitProcess

val video = ByteArray(3_000_000) { (it * 31 + it / 977).toByte() }

/** Sends the video at `rate` bytes a second on each line. ranges: hands out parts. most: more lines at once are refused with 460. cut: every third answer breaks off. */
class Server(val rate: Int, val ranges: Boolean = true, val most: Int = 99, val cut: Boolean = false) {
  private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
  val url = "http://127.0.0.1:${socket.localPort}/hls/token/1.ts"
  val now = AtomicInteger(); val top = AtomicInteger(); val asked: MutableList<String> = Collections.synchronizedList(mutableListOf<String>()); private val n = AtomicInteger()
  init { thread(isDaemon = true) { while (true) { val s = socket.accept(); thread(isDaemon = true) { try { serve(s) } catch (_: Exception) { } finally { s.close() } } } } }
  private fun serve(s: Socket) {
    val lines = s.getInputStream().bufferedReader(); val out = BufferedOutputStream(s.getOutputStream(), 4096)
    while (true) {
      val head = generateSequence { lines.readLine() }.takeWhile { it.isNotEmpty() }.toList(); if (head.isEmpty()) return
      val range = head.firstOrNull { it.startsWith("Range:", true) }?.substringAfter("bytes=")
      asked += range ?: "all"
      val open = now.incrementAndGet(); top.accumulateAndGet(open, ::maxOf)
      try {
        if (open > most) { out.write("HTTP/1.1 460 \r\nContent-Length: 0\r\n\r\n".toByteArray()); out.flush(); continue }
        val part = if (ranges) range else null
        val from = part?.substringBefore('-')?.toInt() ?: 0; val to = minOf(video.size - 1, part?.substringAfter('-')?.toIntOrNull() ?: (video.size - 1))
        out.write((if (part != null) "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes $from-$to/${video.size}\r\n" else "HTTP/1.1 200 OK\r\n").toByteArray())
        out.write("Content-Type: video/mp2t\r\nContent-Length: ${to - from + 1}\r\n\r\n".toByteArray())
        val stop = if (cut && n.incrementAndGet() % 3 == 0) from + (to - from) / 2 else to + 1
        var at = from; val t0 = System.nanoTime()
        while (at < stop) {
          val k = minOf(8192, stop - at); out.write(video, at, k); out.flush(); at += k
          val due = (at - from) * 1000L / rate - (System.nanoTime() - t0) / 1_000_000; if (due > 0) Thread.sleep(due)
        }
        if (stop <= to) return
      } finally { now.decrementAndGet() }
    }
  }
}

/** A live channel as most providers send it: a list of the last six pieces, whole pieces only. `each` bytes a second on a line, `all` over all of
 *  them; most: more lines at once are refused; a new piece every `every` ms, said to last as long. */
class Station(val each: Int, val all: Int = Int.MAX_VALUE, val most: Int = 99, val every: Long = 1000, val size: Int = 400_000, val cut: Boolean = false) {
  private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1")); private val t0 = System.nanoTime()
  val list = "http://127.0.0.1:${socket.localPort}/live/7.m3u8"
  val now = AtomicInteger(); val top = AtomicInteger(); val refusals = AtomicInteger(); private val n = AtomicInteger(); private var used = 0L; private var from = 0L
  fun piece(k: Int) = ByteArray(size) { (it * 7 + k * 13 + it / 251).toByte() }
  private fun newest() = 6 + ((System.nanoTime() - t0) / 1_000_000 / every).toInt()
  /** (all lines share this) */
  @Synchronized private fun wait(k: Int): Long { val t = System.nanoTime() / 1000; if (from + used < t) { from = t; used = 0 }; used += k * 1_000_000L / all; return (from + used - t) / 1000 }
  init { thread(isDaemon = true) { while (true) { val s = socket.accept(); thread(isDaemon = true) { try { serve(s) } catch (_: Exception) { } finally { s.close() } } } } }
  private fun serve(s: Socket) {
    val lines = s.getInputStream().bufferedReader(); val out = BufferedOutputStream(s.getOutputStream(), 4096)
    while (true) {
      val head = generateSequence { lines.readLine() }.takeWhile { it.isNotEmpty() }.toList(); if (head.isEmpty()) return
      val path = head[0].split(' ')[1]
      if (path.endsWith(".m3u8")) {
        val last = newest(); val text = "#EXTM3U\n#EXT-X-TARGETDURATION:${maxOf(1, every / 1000)}\n#EXT-X-MEDIA-SEQUENCE:${last - 5}\n" + (last - 5..last).joinToString("") { "#EXTINF:${every / 1000.0},\n/hls/t/7_$it.ts\n" }
        out.write("HTTP/1.1 200 OK\r\nContent-Type: application/x-mpegURL\r\nContent-Length: ${text.length}\r\n\r\n$text".toByteArray()); out.flush(); continue
      }
      val open = now.incrementAndGet(); top.accumulateAndGet(open, ::maxOf)
      try {
        if (open > most) { refusals.incrementAndGet(); out.write("HTTP/1.1 460 \r\nContent-Length: 0\r\n\r\n".toByteArray()); out.flush(); continue }
        val body = piece(path.substringAfterLast('_').removeSuffix(".ts").toInt())
        out.write("HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: $size\r\n\r\n".toByteArray())
        val stop = if (cut && n.incrementAndGet() % 4 == 0) size / 2 else size
        var at = 0; val t1 = System.nanoTime()
        while (at < stop) {
          val k = minOf(8192, stop - at); out.write(body, at, k); out.flush(); at += k
          val due = maxOf(at * 1000L / each - (System.nanoTime() - t1) / 1_000_000, wait(k)); if (due > 0) Thread.sleep(due)
        }
        if (stop < size) return
      } finally { now.decrementAndGet() }
    }
  }
}

fun main() {
  val side = OkHttpClient.Builder().protocols(listOf(Protocol.HTTP_1_1)).build()
  val client = OkHttpClient.Builder().addInterceptor { c -> LiveSplit.proceed(c, { side }) { LiveSecure.proceed(c, it) } }.build()
  var bad = 0
  fun check(name: String, ok: Boolean, note: Any = "") { println((if (ok) "ok   " else "FAIL ") + name + "  " + note); if (!ok) bad++ }
  fun get(url: String, from: Int = 0): Triple<Int, ByteArray, Double> {
    val t0 = System.nanoTime()
    client.newCall(Request.Builder().url(url).apply { if (from > 0) header("Range", "bytes=$from-") }.build()).execute().use { val b = it.body!!; val size = b.contentLength(); val got = b.bytes()
      if (size != got.size.toLong()) bad++
      return Triple(it.code, got, (System.nanoTime() - t0) / 1e9) }
  }
  fun same(b: ByteArray, from: Int = 0) = b.contentEquals(video.copyOfRange(from, video.size))

  val slow = Server(500_000)
  LiveSplit.lines = 1
  val one = get(slow.url); check("one line, as before", one.first == 200 && same(one.second) && slow.asked == listOf("all"), "%.1f s".format(one.third))
  LiveSplit.lines = 4
  val four = get(slow.url); check("four lines: the same video, at least 2.5 times as fast", four.first == 200 && same(four.second) && four.third < one.third / 2.5 && slow.top.get() in 4..5, "%.1f s, ${slow.top} at once".format(four.third))
  val rest = get(slow.url, 1_234_567); check("the rest of a video that was cut off", rest.first == 206 && same(rest.second, 1_234_567), "%.1f s".format(rest.third))

  val whole = Server(3_000_000, ranges = false)
  val all = get(whole.url); check("a server without parts: the whole of it, in one go", all.first == 200 && same(all.second) && whole.asked.size == 1)
  LiveSplit.forget()
  val strict = Server(1_500_000, most = 1)
  val a = get(strict.url); val b = get(strict.url)
  check("a server that refuses several lines: the video still arrives, and then it is asked over one", same(a.second) && same(b.second) && strict.asked.last() == "all", strict.asked.size)
  LiveSplit.forget()
  val flaky = Server(2_000_000, cut = true)
  val f = get(flaky.url); check("lines that break off are taken up where they were", same(f.second), "%.1f s, ${flaky.asked.size} questions".format(f.third))
  // the same with nothing to wait for, again and again: a reader that is ahead of the lines, and lines ahead of the reader
  val rush = listOf(Server(2_000_000_000), Server(2_000_000_000, most = 1), Server(2_000_000_000, cut = true)); var whole60 = 0
  repeat(60) { LiveSplit.forget(); if (same(get(rush[if (it < 50) it % 2 else 2].url).second)) whole60++ }
  check("60 more at full speed, all whole", whole60 == 60, whole60)
  LiveSplit.forget()
  val left = Server(200_000)
  val call = client.newCall(Request.Builder().url(left.url).build()).execute(); call.body!!.source().readByteArray(20_000); call.close(); Thread.sleep(600)
  check("a channel that was left lets go of every line", left.now.get() == 0, left.now)

  /** Watches like the player: the list, then one piece after the other. Every piece must arrive whole and in order. → pieces a second, right ones, times it fell off the list */
  fun watch(at: Station, secs: Double): Triple<Double, Boolean, Int> {
    LiveAhead.next()
    fun list() = client.newCall(Request.Builder().url(at.list).build()).execute().use { r -> r.body!!.string().lines().filter { it.startsWith("/hls") } }
    val t0 = System.nanoTime(); var next = -1; var got = 0; var right = true; var fell = 0; var listed = emptyList<String>(); var seen = 0L
    while (System.nanoTime() - t0 < secs * 1e9) {
      if (System.nanoTime() - seen > 300e6) { listed = list(); seen = System.nanoTime() }
      val numbers = listed.map { it.substringAfterLast('_').removeSuffix(".ts").toInt() }
      if (next < 0) next = numbers.first()
      if (next < numbers.first()) { fell++; next = numbers.first() }
      if (next > numbers.last()) { Thread.sleep(50); continue }
      val url = at.list.substringBefore("/live") + "/hls/t/7_$next.ts"
      var tries = 0
      while (true) {
        try {
          val b = client.newCall(Request.Builder().url(url).build()).execute().use { if (it.code == 200) it.body!!.bytes() else null }
          if (b != null) { if (!b.contentEquals(at.piece(next))) right = false; break }
        } catch (_: java.io.IOException) { }
        if (++tries > 8) { right = false; break }
        Thread.sleep(100)
      }
      next++; got++
    }
    return Triple(got / secs, right, fell)
  }
  LiveAhead.settle = 200; LiveAhead.span = 600
  fun said() = LiveAhead.report().filterKeys { it in setOf("ahead", "wide", "one", "two", "most", "shared", "refused") }.mapValues { (_, v) -> if (v is Double) v.toInt() else v }
  fun fresh(n: Int) { LiveSplit.forget(); LiveAhead.forget(); LiveSplit.lines = n }

  // 400 kB a second are needed, a line brings 250
  val held = Station(250_000)
  fresh(1); val w1 = watch(held, 9.0); check("a channel over one line that is too slow falls behind", w1.second && w1.first < 0.85 && w1.third > 0, "%.2f of real time, fell off %d times".format(w1.first, w1.third))
  fresh(4); val w4 = watch(held, 9.0); check("the next pieces fetched beside it: it keeps up, every piece whole and in order", w4.second && w4.first > 0.95 && LiveAhead.report()["shared"] == false, "%.2f of real time, fell off %d times, ${said()}".format(w4.first, w4.third))
  val w4b = watch(held, 6.0); check("the next channel starts that way", w4b.second && w4b.third == 0 && w4b.first > 1, "%.2f of real time, ${said()}".format(w4b.first))
  LiveAhead.quiet(); Thread.sleep(500); check("nobody watches: every line is let go", held.now.get() == 0, held.now)

  // the way as a whole brings 300: more lines only take from each other
  val tight = Station(300_000, all = 300_000)
  fresh(1); val t1 = watch(tight, 8.0)
  LiveAhead.settle = 200; fresh(4); val t4 = watch(tight, 8.0); check("a way that is slow as a whole: found out, and back to one line", t4.second && LiveAhead.report()["wide"] == 1 && t4.first > t1.first * 0.8, "%.2f and %.2f of real time, ${said()}".format(t1.first, t4.first))

  val one1 = Station(250_000, most = 1)
  fresh(4); val o = watch(one1, 8.0); check("a provider that refuses a second line: asked once or twice, then one after the other", o.second && one1.refusals.get() <= 3 && LiveAhead.report()["refused"] == 460 && LiveAhead.report()["trying"] == false && LiveAhead.report()["wide"] == 1, "${one1.refusals} refused, ${said()}")

  val torn = Station(250_000, cut = true)
  fresh(4); val c = watch(torn, 8.0); check("pieces that break off arrive whole all the same", c.second, "%.2f of real time, ${said()}".format(c.first))

  val quick = Station(2_000_000_000, every = 20, size = 60_000); LiveAhead.settle = 0; LiveAhead.span = 1
  var fine = 0; repeat(12) { fresh(if (it % 3 == 0) 2 else 4); if (watch(quick, 0.7).second) fine++ }
  check("a dozen channels at full speed, all whole", fine == 12, fine)
  LiveAhead.quiet(); Thread.sleep(500); check("and none left open", quick.now.get() == 0, quick.now)
  exitProcess(if (bad > 0) 1 else 0)
}
