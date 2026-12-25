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
  exitProcess(if (bad > 0) 1 else 0)
}
