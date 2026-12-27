package expo.modules.video.utils

/* What a Matroska file says about its captions, taken down while the player reads it: which tracks there are, when their lines start, the fonts that came
   along. It also puts right what Android's own reader can't cope with: captions packed with zlib (it refuses to play such a file at all) and Blu-ray
   captions that use a picture sent earlier, or two at once (it drops them). Nothing in here is Android's, so check/run.sh can try it on a computer. */
import java.io.ByteArrayOutputStream
import java.util.TreeMap
import java.util.zip.Inflater

class CaptionBook(private val reader: Reader) {
  /** Who wants to know: Captions.kt, for the drawing of styled captions. Called by the thread that reads the file. */
  interface Reader {
    /** Every track is known, the fonts come next. */
    fun tracks(list: List<Track>)
    fun font(name: String, data: ByteArray)
    /** A line of styled text, times in ms. */
    fun line(track: Track, start: Long, length: Long, text: ByteArray)
  }

  class Track {
    var number = 0L; var type = 0L; var codec = ""; var head = ByteArray(0); var zip = false; var sounds = false
    /** Start of each line seen so far (ms) to how long it stays. */
    val seen = TreeMap<Long, Long>()
    /** The file's own list of them: start and length in ms (0: it doesn't say). */
    val listed = ArrayList<LongArray>()
    val pictures by lazy { Pictures() }
    val kind get() = when {
      codec == "S_TEXT/ASS" || codec == "S_TEXT/SSA" -> "ass"
      codec == "S_HDMV/PGS" -> "pgs"
      codec == "S_VOBSUB" -> "dvd"
      codec.startsWith("S_TEXT/") -> "text"
      else -> "other"
    }
  }

  private val tracks = LinkedHashMap<Long, Track>()
  private var track = Track()
  private var scale = 1_000_000L; private var cluster = 0L
  private var packing = -1L
  private var cueAt = 0L; private var cueTrack = 0L; private var cueLength = 0L
  private var open: Open? = null
  private var fileName = ""; private var fileType = ""; private var fonts = 0
  private class Open(val track: Track, val at: Long, val data: ByteArray)

  private fun ms(x: Long) = x * scale / 1_000_000

  @Synchronized fun start(id: Int) {
    when (id) {
      TRACKS -> tracks.clear()
      TRACK -> track = Track()
      PACKING -> packing = 0                  // (zlib unless it says otherwise)
      CUES -> tracks.values.forEach { it.listed.clear() }
      CUE_PLACE -> { cueTrack = 0; cueLength = 0 }
      GROUP -> open = null
      FILE -> { fileName = ""; fileType = "" }
    }
  }
  fun end(id: Int) {
    when (id) {
      TRACK -> synchronized(this) { tracks[track.number] = track }
      PACKING -> { if (packing == 0L) track.zip = true; packing = -1 }
      TRACKS -> reader.tracks(all())
      CUE_PLACE -> synchronized(this) { tracks[cueTrack]?.takeIf { it.type == CAPTIONS }?.listed?.add(longArrayOf(ms(cueAt), ms(cueLength))) }
      GROUP -> { open?.let { line(it, 0) }; open = null }
    }
  }
  /** False: the player's reader had better not hear of it. */
  fun number(id: Int, value: Long): Boolean {
    when (id) {
      NUMBER -> track.number = value
      TYPE -> track.type = value
      SOUNDS -> track.sounds = value == 1L
      SCALE -> scale = value
      TIME -> cluster = value
      LENGTH -> open?.let { line(it, ms(value)); open = null }
      PACKED_AS -> { packing = value; return value != 0L }
      CUE_TIME -> cueAt = value
      CUE_TRACK -> cueTrack = value
      CUE_LENGTH -> cueLength = value
    }
    return true
  }
  fun text(id: Int, value: String) {
    when (id) { CODEC -> track.codec = value; FILE_NAME -> fileName = value; FILE_TYPE -> fileType = value }
  }
  fun head(data: ByteArray) { track.head = data }
  /** Is the file coming next a font worth keeping? (some releases bring along a hundred megabytes of them) */
  fun wantsFile(size: Int): Boolean {
    val font = FONT.containsMatchIn(fileType) || FONT_FILE.containsMatchIn(fileName)
    return font && fonts + size <= FONT_ROOM && tracks.values.any { it.kind == "ass" }
  }
  fun file(data: ByteArray) { fonts += data.size; reader.font(fileName.ifEmpty { "font" }, data) }

  /** Does this block belong to a track that has to go through `block`? Everything else is passed on untouched. */
  fun reads(number: Long) = tracks[number]?.let { it.type == CAPTIONS || it.zip } == true
  /**
   * A whole block of such a track, `skip` bytes of it the track's number: as the player's reader should see it.
   * In a group its length comes after it, so what to do with a line waits for that; a line on its own has none.
   */
  fun block(number: Long, data: ByteArray, skip: Int, alone: Boolean): ByteArray {
    val t = tracks[number] ?: return data; val from = skip + 3
    if (data.size < from || data[skip + 2].toInt() and 0x06 != 0) return data
    var body = data.copyOfRange(from, data.size)
    if (t.zip) body = inflate(body)
    if (t.type == CAPTIONS) {
      val at = ms(cluster + ((data[skip].toInt() shl 8) or (data[skip + 1].toInt() and 0xff)))
      if (t.kind == "pgs") body = t.pictures.whole(body)
      if (alone) line(Open(t, at, body), 0) else open = Open(t, at, body)
    }
    return data.copyOf(from) + body
  }
  private fun line(o: Open, length: Long) {
    if (o.track.kind == "pgs" && Pictures.empty(o.data)) return     // (the end of one, not the start)
    synchronized(this) { o.track.seen[o.at] = length }
    if (o.track.kind == "ass" && length > 0) reader.line(o.track, o.at, length, o.data)
  }
  /** The player went elsewhere in the file. */
  fun jumped() { open = null; tracks.values.forEach { if (it.kind == "pgs") it.pictures.forget() } }

  @Synchronized fun all() = tracks.values.filter { it.type == CAPTIONS }
  /**
   * When lines of a track start, in ms, and whether that's all of them. Most files list them for the whole film. Of pictures only those that show
   * something count: such a list has no word on that, but the ones that end a caption last no time (or, with no lengths at all, are every other one).
   */
  @Synchronized fun starts(number: Long): Pair<Boolean, List<Long>> {
    val t = tracks[number] ?: return false to emptyList()
    if (t.listed.size <= 20) return false to t.seen.keys.toList()
    val sized = t.listed.any { it[1] > 0 }
    return true to t.listed.filterIndexed { i, x -> t.kind != "pgs" || if (sized) x[1] > 0 else i % 2 == 0 }.map { it[0] }.sorted()
  }

  /** The pictures of a Blu-ray track: each set made whole with what came before it, and one set for each picture in it. */
  class Pictures {
    private val colors = HashMap<Int, ByteArray>(); private val pieces = HashMap<Int, ArrayList<ByteArray>>()
    fun forget() { colors.clear(); pieces.clear() }
    fun whole(data: ByteArray): ByteArray {
      val parts = parts(data) ?: return data
      val page = parts.firstOrNull { it[0].toInt() == PAGE && it.size >= 14 } ?: return data
      if (page[10].toInt() and 0xc0 == 0x80) forget()               // (a new scene: nothing from before counts)
      for (p in parts) when {
        p[0].toInt() == COLORS && p.size > 5 -> colors[p[3].toInt() and 0xff] = p
        p[0].toInt() == PICTURE && p.size > 7 -> {
          val id = two(p, 3)
          if (p[6].toInt() and 0x80 != 0) pieces[id] = arrayListOf(p) else pieces[id]?.add(p)
        }
      }
      val count = page[13].toInt() and 0xff; val out = ByteArrayOutputStream(data.size + 64); var at = 14
      for (i in 0 until count) {
        if (at + 8 > page.size) break
        val cut = page[at + 3].toInt() and 0x80 != 0; val size = if (cut) 16 else 8
        val picture = pieces[two(page, at)]; val palette = colors[page[12].toInt() and 0xff] ?: colors.values.firstOrNull()
        if (picture != null && palette != null && at + size <= page.size) {
          out.write(byteArrayOf(PAGE.toByte(), 0, 19)); out.write(page, 3, 10); out.write(1); out.write(page, at, 8)
          out.write(palette); picture.forEach { out.write(it) }; out.write(END)
        }
        at += size
      }
      if (out.size() == 0) { out.write(byteArrayOf(PAGE.toByte(), 0, 11)); out.write(page, 3, 10); out.write(0); out.write(END) }
      return out.toByteArray()
    }
    companion object {
      private const val PAGE = 0x16; private const val COLORS = 0x14; private const val PICTURE = 0x15
      private val END = byteArrayOf(0x80.toByte(), 0, 0)
      private fun two(b: ByteArray, i: Int) = ((b[i].toInt() and 0xff) shl 8) or (b[i + 1].toInt() and 0xff)
      private fun parts(data: ByteArray): List<ByteArray>? {
        val list = ArrayList<ByteArray>(); var i = 0
        while (i + 3 <= data.size) { val n = two(data, i + 1); if (i + 3 + n > data.size) return null; list.add(data.copyOfRange(i, i + 3 + n)); i += 3 + n }
        return list
      }
      /** A set that only takes the last one off the screen. */
      fun empty(data: ByteArray) = data.size >= 14 && data[0].toInt() == PAGE && data[13].toInt() == 0
    }
  }

  companion object {
    const val CAPTIONS = 17L
    const val TRACKS = 0x1654AE6B; const val TRACK = 0xAE; const val NUMBER = 0xD7; const val TYPE = 0x83; const val CODEC = 0x86; const val HEAD = 0x63A2; const val SOUNDS = 0x55AB
    const val PACKING = 0x5034; const val PACKED_AS = 0x4254; const val SCALE = 0x2AD7B1; const val TIME = 0xE7
    const val GROUP = 0xA0; const val BLOCK = 0xA1; const val LENGTH = 0x9B; const val SIMPLE = 0xA3
    const val CUES = 0x1C53BB6B; const val CUE_TIME = 0xB3; const val CUE_PLACE = 0xB7; const val CUE_TRACK = 0xF7; const val CUE_LENGTH = 0xB2
    const val FILES = 0x1941A469; const val FILE = 0x61A7; const val FILE_NAME = 0x466E; const val FILE_TYPE = 0x4660; const val FILE_DATA = 0x465C
    private val FONT = Regex("font|opentype", RegexOption.IGNORE_CASE); private val FONT_FILE = Regex("\\.(ttf|otf|ttc|woff2?)$", RegexOption.IGNORE_CASE)
    private const val FONT_ROOM = 48_000_000; private const val MOST = 16_000_000

    /** Unpacked, or as it is when it wasn't packed after all. */
    fun inflate(data: ByteArray): ByteArray {
      val z = Inflater(); val out = ByteArrayOutputStream(data.size * 4); val room = ByteArray(16384)
      try {
        z.setInput(data)
        while (!z.finished() && out.size() < MOST) { val n = z.inflate(room); if (n == 0 && (z.needsInput() || z.needsDictionary())) break; out.write(room, 0, n) }
        return if (z.finished()) out.toByteArray() else data
      } catch (e: java.util.zip.DataFormatException) { return data } finally { z.end() }
    }
  }
}
