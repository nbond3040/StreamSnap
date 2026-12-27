package expo.modules.video.utils

// Reads whole Matroska files through CaptionBook.kt the way the player's reader would, and prints what it took down. check/run.sh compiles and runs it.
import java.io.File
import java.io.RandomAccessFile
import kotlin.system.exitProcess

private const val B = CaptionBook.CAPTIONS
private val MASTERS = setOf(0x18538067, CaptionBook.TRACKS, CaptionBook.TRACK, 0x6D80, 0x6240, CaptionBook.PACKING, 0x1F43B675, CaptionBook.GROUP, CaptionBook.CUES, 0xBB, CaptionBook.CUE_PLACE, CaptionBook.FILES, CaptionBook.FILE, 0x1549A966)
private val NUMBERS = setOf(CaptionBook.NUMBER, CaptionBook.TYPE, CaptionBook.SOUNDS, CaptionBook.SCALE, CaptionBook.TIME, CaptionBook.LENGTH, CaptionBook.PACKED_AS, CaptionBook.CUE_TIME, CaptionBook.CUE_TRACK, CaptionBook.CUE_LENGTH)
private val TEXTS = setOf(CaptionBook.CODEC, CaptionBook.FILE_NAME, CaptionBook.FILE_TYPE)

private class Walk(val f: RandomAccessFile, val book: CaptionBook, val passed: (Long, ByteArray) -> Unit) {
  fun number(keep: Boolean): Long {
    val a = f.read(); if (a < 0) return -1
    var n = 1; while (n <= 8 && a and (0x80 shr (n - 1)) == 0) n++
    var x = (if (keep) a else a and ((0x80 shr (n - 1)) - 1)).toLong(); var ones = x == ((0x80 shr (n - 1)) - 1).toLong()
    repeat(n - 1) { val b = f.read(); if (b != 0xff) ones = false; x = (x shl 8) or b.toLong() }
    return if (!keep && ones) -2 else x
  }
  fun bytes(n: Long) = ByteArray(n.toInt()).also { f.readFully(it) }
  fun run(until: Long) {
    while (f.filePointer < until) {
      val id = number(true).toInt(); val n = number(false); if (n == -1L) return
      val end = if (n == -2L) until else f.filePointer + n
      when (id) {
        in MASTERS -> { book.start(id); run(end); book.end(id) }
        in NUMBERS -> book.number(id, bytes(n).fold(0L) { a, b -> (a shl 8) or (b.toLong() and 0xff) })
        in TEXTS -> book.text(id, String(bytes(n)))
        CaptionBook.HEAD -> book.head(bytes(n))
        CaptionBook.FILE_DATA -> if (book.wantsFile(n.toInt())) book.file(bytes(n))
        CaptionBook.BLOCK, CaptionBook.SIMPLE -> {
          val at = f.filePointer; val t = number(false); val skip = (f.filePointer - at).toInt(); f.seek(at)
          if (book.reads(t)) passed(t, book.block(t, bytes(n), skip, id == CaptionBook.SIMPLE))
        }
      }
      f.seek(end)
    }
  }
}

fun main(files: Array<String>) {
  var bad = 0
  fun check(ok: Boolean, what: String) { println((if (ok) "ok   " else "BAD  ") + what); if (!ok) bad++ }

  // Blu-ray captions: a set that uses the picture of the one before it, two pictures at once, one that only clears
  fun part(type: Int, vararg b: Int) = byteArrayOf(type.toByte(), 0, b.size.toByte()) + ByteArray(b.size) { b[it].toByte() }
  fun page(state: Int, vararg objects: IntArray) = part(0x16, 7, 128, 4, 56, 16, 0, 1, state, 0, 0, objects.size, *objects.flatMap { it.toList() }.toIntArray())
  fun thing(id: Int, x: Int) = intArrayOf(0, id, 0, 0, 0, x, 0, 9)
  fun picture(id: Int) = part(0x15, 0, id, 0, 0xc0, 0, 0, 8, 0, 4, 0, 1, 1, 1, 1, 1)
  val colors = part(0x14, 0, 0, 1, 200, 128, 128, 255); val end = part(0x80)
  val p = CaptionBook.Pictures()
  val one = page(0x80, thing(1, 5)) + colors + picture(1) + end
  check(p.whole(one).contentEquals(one), "a set that is whole stays as it is")
  check(p.whole(page(0, thing(1, 7)) + end).contentEquals(page(0, thing(1, 7)) + colors + picture(1) + end), "a set without its picture gets the one sent before")
  check(p.whole(page(0, thing(1, 5), thing(2, 6)) + picture(2) + end).contentEquals(page(0, thing(1, 5)) + colors + picture(1) + end + page(0, thing(2, 6)) + colors + picture(2) + end), "two pictures become two sets")
  check(CaptionBook.Pictures.empty(p.whole(page(0) + end)), "one that clears still does")
  check(p.whole(page(0x80, thing(1, 7)) + end).let { CaptionBook.Pictures.empty(it) }, "after a new scene nothing is taken from the old one")
  check(p.whole(byteArrayOf(1, 2, 3)).size == 3, "damaged data goes through as it is")

  for (name in files) {
    var fonts = 0; var lines = 0; var first = ""
    val book = CaptionBook(object : CaptionBook.Reader {
      override fun tracks(list: List<CaptionBook.Track>) {}
      override fun font(name: String, data: ByteArray) { fonts++ }
      override fun line(track: CaptionBook.Track, start: Long, length: Long, text: ByteArray) { lines++; if (first.isEmpty()) first = "$start+$length " + String(text).take(60) }
    })
    val passed = HashMap<Long, Int>(); val f = RandomAccessFile(File(name), "r")
    Walk(f, book) { t, b -> passed[t] = (passed[t] ?: 0) + b.size }.run(f.length())
    for (t in book.all()) {
      val (whole, all) = book.starts(t.number); val at = all.distinct(); val seen = t.seen.keys.toList()
      println("     ${File(name).name} #${t.number} ${t.kind}${if (t.zip) " packed" else ""}: ${seen.size} lines, listed ${if (whole) at.size else "no"}, ${passed[t.number]} bytes")
      if (whole && t.type == B) check(at.count { a -> seen.any { kotlin.math.abs(it - a) <= 2 } } >= at.size * 0.98 && kotlin.math.abs(at.size - seen.size) <= seen.size * 0.05 + 1, "${File(name).name} #${t.number}: the list agrees with the lines")
    }
    println("     fonts $fonts, styled lines $lines: $first")
  }
  exitProcess(if (bad > 0) 1 else 0)
}
