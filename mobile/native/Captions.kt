package expo.modules.video.utils

/* The captions inside a film's file. Android's player draws plain text ones well enough; this adds what it lacks. Styled ones (nearly all anime) are drawn
   by libass, the way their makers meant them, with the fonts the file brings along. Picture ones (Blu-ray and DVD) are put where they belong in the picture,
   also when it fills the screen or had its black bars cut off. All text is as large as chosen in the app and keeps clear of the buttons.
   CaptionBook.kt takes down what the file says while the player reads it; the app asks for the track list, its names and the times of the lines. */
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.system.Os
import android.util.TypedValue
import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.CaptioningManager
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.text.Cue
import androidx.media3.common.text.CueGroup
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.extractor.DefaultExtractorInput
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorsFactory
import androidx.media3.extractor.mkv.EbmlProcessor
import androidx.media3.extractor.mkv.MatroskaExtractor
import androidx.media3.extractor.text.DefaultSubtitleParserFactory
import androidx.media3.extractor.text.SubtitleParser
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.PlayerView
import com.facebook.react.common.assets.ReactFontManager
import io.github.peerless2012.ass.Ass
import io.github.peerless2012.ass.AssFrame
import io.github.peerless2012.ass.AssRender
import io.github.peerless2012.ass.AssTex
import io.github.peerless2012.ass.AssTexType
import io.github.peerless2012.ass.AssTrack
import java.io.File
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/** Android's Matroska reader, with everything about captions going through a CaptionBook. */
@OptIn(UnstableApi::class)
private class CaptionReader(private val book: CaptionBook, parsers: SubtitleParser.Factory) : MatroskaExtractor(parsers, 0) {
  override fun getElementType(id: Int): Int = when (id) {
    CaptionBook.CUE_TRACK, CaptionBook.CUE_LENGTH, CaptionBook.SOUNDS -> EbmlProcessor.ELEMENT_TYPE_UNSIGNED_INT
    CaptionBook.FILES, CaptionBook.FILE -> EbmlProcessor.ELEMENT_TYPE_MASTER
    CaptionBook.FILE_NAME, CaptionBook.FILE_TYPE -> EbmlProcessor.ELEMENT_TYPE_STRING
    CaptionBook.FILE_DATA -> EbmlProcessor.ELEMENT_TYPE_BINARY
    else -> super.getElementType(id)
  }
  override fun isLevel1Element(id: Int) = id == CaptionBook.FILES || super.isLevel1Element(id)
  override fun startMasterElement(id: Int, contentPosition: Long, contentSize: Long) { book.start(id); super.startMasterElement(id, contentPosition, contentSize) }
  override fun endMasterElement(id: Int) { book.end(id); super.endMasterElement(id) }
  override fun integerElement(id: Int, value: Long) { if (book.number(id, value)) super.integerElement(id, value) }
  override fun stringElement(id: Int, value: String) { book.text(id, value); super.stringElement(id, value) }
  override fun binaryElement(id: Int, contentSize: Int, input: ExtractorInput) {
    when (id) {
      CaptionBook.FILE_DATA -> if (book.wantsFile(contentSize)) book.file(whole(input, contentSize)) else input.skipFully(contentSize)
      CaptionBook.HEAD -> { val head = whole(input, contentSize); book.head(head); super.binaryElement(id, contentSize, over(head)) }
      CaptionBook.BLOCK, CaptionBook.SIMPLE -> {
        // (the track's number is the first thing in it: one byte, or more past 126 tracks)
        input.resetPeekPosition(); input.peekFully(first, 0, 1)
        var skip = 1; while (skip < 8 && first[0].toInt() and (0x80 shr (skip - 1)) == 0) skip++
        if (skip > 1 && skip <= contentSize) input.peekFully(first, 1, skip - 1)
        input.resetPeekPosition()
        var track = (first[0].toInt() and ((0x80 shr (skip - 1)) - 1)).toLong()
        for (i in 1 until skip) track = (track shl 8) or (first[i].toLong() and 0xff)
        if (skip + 3 <= contentSize && book.reads(track)) {
          val data = book.block(track, whole(input, contentSize), skip, id == CaptionBook.SIMPLE)
          super.binaryElement(id, data.size, over(data))
        } else super.binaryElement(id, contentSize, input)
      }
      else -> super.binaryElement(id, contentSize, input)
    }
  }
  override fun seek(position: Long, timeUs: Long) { book.jumped(); super.seek(position, timeUs) }

  private val first = ByteArray(8)
  private fun whole(input: ExtractorInput, size: Int) = ByteArray(size).also { input.readFully(it, 0, size) }
  private fun over(data: ByteArray): ExtractorInput {
    var at = 0
    return DefaultExtractorInput({ to, offset, length -> if (at >= data.size) C.RESULT_END_OF_INPUT else min(length, data.size - at).also { data.copyInto(to, offset, at, at + it); at += it } }, 0, data.size.toLong())
  }
}

/** Styled captions of one file, drawn by libass. Lines and fonts come from the thread that reads the file, pictures are made on a thread of our own. */
private class Styled(context: Context, list: List<CaptionBook.Track>) {
  private val ass: Ass
  private val tracks = HashMap<Long, AssTrack>()
  private var render: AssRender? = null; private var size = 0 to 0; private var video = 0 to 0; private var letters = 0f
  @Volatile var version = 0; @Volatile var fonts = 0
  /** What is on the screen; only the drawing thread and, once handed over, the screen's own touch it. */
  @Volatile var frame: AssFrame? = null; @Volatile var frameSize = 1 to 1

  init {
    settings(context)
    ass = Ass()
    for (t in list) if (t.kind == "ass") {
      var head = String(t.head).replace("\r", "").replace("\u0000", "").trimEnd()
      if (!Regex("^\\[Events]", setOf(RegexOption.IGNORE_CASE, RegexOption.MULTILINE)).containsMatchIn(head)) head += "\n\n[Events]"
      if (!Regex("^\\[Events][^\\[]*^Format:", setOf(RegexOption.IGNORE_CASE, RegexOption.MULTILINE)).containsMatchIn(head)) head += "\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
      tracks[t.number] = ass.createTrack().also { it.readBuffer((head + "\n").toByteArray()) }
    }
  }
  fun has(track: Long) = tracks.containsKey(track)
  fun font(name: String, data: ByteArray) { ass.addFont(name, data); fonts++; version++ }
  fun line(track: Long, start: Long, length: Long, text: ByteArray) {
    val n = text.indexOf(0).let { if (it < 0) text.size else it }
    tracks[track]?.readChunk(start, length, text, 0, n); version++
  }
  /** Draws the moment `at` (ms); true when that differs from what is on the screen. */
  fun draw(track: Long, at: Long, w: Int, h: Int, vw: Int, vh: Int, scale: Float): Boolean {
    val r = render ?: ass.createRender().also { it.setCacheLimit(0, 48); render = it }
    if (video != vw to vh) { video = vw to vh; r.setStorageSize(vw, vh) }
    if (size != w to h) { size = w to h; r.setFrameSize(w, h) }
    if (letters != scale) { letters = scale; r.setFontScale(scale) }
    r.setTrack(tracks[track])
    val f = r.renderFrame(at, AssTexType.BITMAP_ALPHA)
    if (f != null && f.changed == 0) return false
    if (f == null && frame == null) return false
    f?.images?.forEach { it.bitmap?.prepareToDraw() }
    frame = f; frameSize = w to h
    return true
  }
  fun close() { render?.release(); tracks.values.forEach { it.release() }; ass.release() }

  companion object {
    private var ready = false
    /** Which of the phone's fonts stand in for one the file doesn't bring along. libass asks fontconfig, which knows nothing about Android. */
    @Synchronized private fun settings(context: Context) {
      if (ready) return
      ready = true
      val at = File(context.cacheDir, "captions").apply { mkdirs() }; val file = File(at, "fonts.conf")
      fun like(name: String, vararg use: String) = "<alias binding=\"same\"><family>$name</family><prefer>${use.joinToString("") { "<family>$it</family>" }}</prefer></alias>"
      file.writeText("<?xml version=\"1.0\"?><!DOCTYPE fontconfig SYSTEM \"fonts.dtd\"><fontconfig><dir>/system/fonts</dir><dir>/product/fonts</dir><cachedir>$at</cachedir>" +
        like("sans-serif", "Roboto", "Noto Sans CJK JP") + like("serif", "Noto Serif", "Roboto") + like("Times New Roman", "Noto Serif") + like("monospace", "Droid Sans Mono", "Cutive Mono") +
        "<match target=\"pattern\"><edit name=\"family\" mode=\"append_last\"><string>Roboto</string></edit></match></fontconfig>")
      Os.setenv("FONTCONFIG_FILE", file.path, true); Os.setenv("XDG_CACHE_HOME", at.path, true)
    }
  }
}

@OptIn(UnstableApi::class)
class Captions(private val context: Context, private val player: ExoPlayer) : Player.Listener {
  /** One reading of one file. */
  private inner class Source : CaptionBook.Reader {
    val book = CaptionBook(this)
    @Volatile var styled: Styled? = null
    override fun tracks(list: List<CaptionBook.Track>) {
      if (styled != null || list.none { it.kind == "ass" }) return
      try { styled = Styled(context, list) } catch (e: Throwable) { failed(e) }
    }
    override fun font(name: String, data: ByteArray) { try { styled?.font(name, data) } catch (e: Throwable) { failed(e) } }
    override fun line(track: CaptionBook.Track, start: Long, length: Long, text: ByteArray) { try { styled?.line(track.number, start, length, text) } catch (e: Throwable) { failed(e) } }
    fun close() { val s = styled ?: return; styled = null; work.post { s.close() } }
  }
  private val ui = Handler(Looper.getMainLooper())
  private val thread = lazy { HandlerThread("captions", android.os.Process.THREAD_PRIORITY_DISPLAY).apply { start() } }
  private val work by lazy { Handler(thread.value.looper) }
  @Volatile private var source: Source? = null
  @Volatile private var trouble: String? = null
  private var on: Long? = null; private var pictures: List<Cue> = emptyList(); private var video = VideoSize.UNKNOWN
  private var layer: Layer? = null; private var over: PlayerView? = null
  private var letters = 20f; private var taken = 26f   // (not "bottom": a View has one of its own)
  private var typeface: Typeface? = null
  private var drawn = 0; private var spent = 0L

  init { player.addListener(this) }

  /** The readers for a new video. */
  val extractors = object : ExtractorsFactory {
    private var usual = DefaultExtractorsFactory(); private var parsers: SubtitleParser.Factory = DefaultSubtitleParserFactory()
    override fun setSubtitleParserFactory(factory: SubtitleParser.Factory): ExtractorsFactory { parsers = factory; usual.setSubtitleParserFactory(factory); return this }
    override fun createExtractors() = ours(usual.createExtractors())
    override fun createExtractors(uri: Uri, headers: Map<String, List<String>>) = ours(usual.createExtractors(uri, headers))
    private fun ours(list: Array<Extractor>): Array<Extractor> {
      val i = list.indexOfFirst { it is MatroskaExtractor }; if (i < 0) return list
      source?.close()
      list[i] = CaptionReader(Source().also { source = it; trouble = null }.book, parsers)
      return list
    }
  }

  // ---------- what the app asks ----------
  private fun number(id: String?) = id?.substringAfterLast(':')?.toLongOrNull()
  /** When the lines of a track start (seconds), and whether that's all of them. */
  fun times(id: String): Map<String, Any> = source?.book?.starts(number(id) ?: -1).let { r -> mapOf("whole" to (r?.first ?: false), "at" to (r?.second ?: emptyList()).map { it / 1000.0 }) }
  /** Of each track its kind and number of lines; and how the drawing goes. */
  fun info(): Map<String, Any?> = mapOf(
    "tracks" to (source?.book?.all() ?: emptyList()).associate { it.number.toString() to mapOf("kind" to it.kind, "lines" to (source?.book?.starts(it.number)?.second?.size ?: 0), "sounds" to it.sounds, "packed" to it.zip) },
    "styled" to styledOn(), "drawn" to drawn, "ms" to (if (drawn > 0) spent / drawn else 0), "fonts" to (source?.styled?.fonts ?: 0), "error" to trouble)
  /** size: of the text, in the app's own measure (20 is normal); clear: how much of the bottom is taken (dp). */
  fun look(size: Double, clear: Double, font: String?) {
    letters = size.toFloat(); taken = clear.toFloat()
    if (font != null) typeface = try { ReactFontManager.getInstance().getTypeface(font, Typeface.NORMAL, context.assets) } catch (e: Throwable) { null }
    dress(); layer?.stale = true; layer?.invalidate()
  }

  // ---------- the player ----------
  override fun onTracksChanged(tracks: Tracks) {
    on = tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_TEXT && it.isSelected }?.let { g -> number((0 until g.length).firstOrNull { g.isTrackSelected(it) }?.let { g.getTrackFormat(it).id }) }
    show()
  }
  override fun onCues(cues: CueGroup) { pictures = cues.cues.filter { it.bitmap != null }; show() }
  override fun onVideoSizeChanged(size: VideoSize) { video = size; layer?.stale = true }
  private fun styledOn() = on?.let { trouble == null && source?.styled?.has(it) == true } == true
  /** Only one of the three draws: the player's own text, our pictures, or libass. */
  private fun show() {
    val styled = styledOn()
    over?.subtitleView?.visibility = if (styled || pictures.isNotEmpty()) View.INVISIBLE else View.VISIBLE
    layer?.let { it.stale = true; it.run(styled); it.invalidate() }
  }
  private fun failed(e: Throwable) { trouble = "${e.javaClass.simpleName}: ${e.message}".take(120); ui.post { show() } }

  /** The view the video is shown in now (none: it has gone). */
  fun over(view: PlayerView?) {
    if (view === over) return
    layer?.let { it.run(false); (it.parent as? ViewGroup)?.removeView(it) }
    over?.removeOnLayoutChangeListener(moved); frameOf(over)?.removeOnLayoutChangeListener(moved)
    layer = null; over = view
    if (view == null) return
    val l = Layer(view.context); layer = l
    view.addView(l, min(1, view.childCount), ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    view.addOnLayoutChangeListener(moved); frameOf(view)?.addOnLayoutChangeListener(moved)
    ui.post { fit() }
    show()
  }
  private val moved = View.OnLayoutChangeListener { _, l, t, r, b, ol, ot, or, ob -> if (l != ol || t != ot || r != or || b != ob) ui.post { fit() } }
  private fun frameOf(view: PlayerView?) = view?.findViewById<AspectRatioFrameLayout>(androidx.media3.ui.R.id.exo_content_frame)
  /** (the app's own layout doesn't come round for views added later) */
  private fun fit() { val v = over ?: return; layer?.layout(0, 0, v.width, v.height); layer?.stale = true; dress() }

  /** Text drawn by the player itself. Your own caption style from the phone's settings goes first, when you have one switched on. */
  fun dress() {
    val view = over ?: return; val text = view.subtitleView ?: return; val frame = frameOf(view) ?: return
    if (frame.height == 0 || view.height == 0) return
    val dp = view.resources.displayMetrics.density
    // (a picture that fills the screen is larger than it: text stays on the screen)
    val x = max(0, (frame.width - view.width) / 2); val y = max(0, (frame.height - view.height) / 2)
    if (text.paddingLeft != x || text.paddingTop != y) {
      text.setPadding(x, y, x, y)
      text.measure(View.MeasureSpec.makeMeasureSpec(frame.width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(frame.height, View.MeasureSpec.EXACTLY))
      text.layout(0, 0, frame.width, frame.height)
    }
    val height = frame.height - 2f * y; val below = max(0, (view.height - frame.height) / 2) / dp
    text.setApplyEmbeddedStyles(false); text.setApplyEmbeddedFontSizes(false)
    text.setFixedTextSize(TypedValue.COMPLEX_UNIT_PX, min(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, letters, view.resources.displayMetrics), height * 0.11f))
    text.setBottomPaddingFraction((max(min(26f * dp, height * 0.07f), (taken - below) * dp) / height).coerceIn(0f, 0.6f))
    val own = (context.getSystemService(Context.CAPTIONING_SERVICE) as? CaptioningManager)?.takeIf { it.isEnabled }?.userStyle
    text.setStyle(if (own != null) CaptionStyleCompat.createFromCaptionStyle(own) else CaptionStyleCompat(0xffffffff.toInt(), 0xaa000000.toInt(), 0, CaptionStyleCompat.EDGE_TYPE_NONE, 0, typeface ?: Typeface.DEFAULT_BOLD))
  }

  fun close() { ui.post { player.removeListener(this); over(null); source?.close(); if (thread.isInitialized()) thread.value.quitSafely() } }

  /** Over the whole player: styled captions and picture ones. */
  private inner class Layer(context: Context) : View(context), Choreographer.FrameCallback {
    var stale = true
    private var running = false; private var busy = false; private var at = -1L; private var version = -1; private var last = 0L
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG); private val to = RectF(); private val place = RectF()

    fun run(want: Boolean) { if (want == running) return; running = want; if (want) Choreographer.getInstance().postFrameCallback(this) else Choreographer.getInstance().removeFrameCallback(this) }
    override fun doFrame(nanos: Long) {
      if (!running) return
      Choreographer.getInstance().postFrameCallback(this)
      val s = source?.styled ?: return; val track = on ?: return; val now = SystemClock.uptimeMillis()
      if (busy || now - last < 30 || !where(place)) return
      // a moment that is drawn already only again when lines or fonts came in since
      val moment = player.currentPosition
      if (moment == at && !stale && (version == s.version || now - last < 400)) return
      last = now; at = moment; version = s.version; stale = false; busy = true
      // (no more dots than a full HD picture has: enough for a phone, and light work for a big screen)
      val k = min(1.0, sqrt(1920.0 * 1080 / max(1f, place.width() * place.height()))); val w = (place.width() * k).roundToInt() and 1.inv(); val h = (place.height() * k).roundToInt() and 1.inv()
      val vw = video.width; val vh = video.height; val scale = if (letters > 22) 1.2f else if (letters < 18) 0.85f else 1f
      work.post {
        val t0 = SystemClock.uptimeMillis()
        val new = try { s.draw(track, moment, max(2, w), max(2, h), vw, vh, scale) } catch (e: Throwable) { failed(e); false }
        ui.post { busy = false; if (new) { drawn++; spent += SystemClock.uptimeMillis() - t0; invalidate() } }
      }
    }
    /** Where the picture is. It may be larger than the screen (when it fills it). */
    private fun where(r: RectF): Boolean {
      val f = frameOf(over) ?: return false; if (f.width < 2 || f.height < 2 || width < 2 || video.width < 2) return false
      r.set(f.left.toFloat(), f.top.toFloat(), f.right.toFloat(), f.bottom.toFloat())
      return true
    }
    override fun onDraw(canvas: Canvas) {
      if (styledOn()) {
        val s = source?.styled ?: return; val images = s.frame?.images ?: return; if (!where(place)) return
        val kx = place.width() / s.frameSize.first; val ky = place.height() / s.frameSize.second
        // The buttons cover the lowest lines, and stay while the film is paused; and a picture that fills the screen loses its edges. What stands low goes
        // up and what stands high goes down, just as far as it takes to be seen. Everything between (signs) stays where the film has it.
        val dp = resources.displayMetrics.density; val tall = s.frameSize.second; val edge = height - if (taken > 40) taken * dp else if (place.bottom > height + 1) 10 * dp else 0f
        val middle = { i: AssTex, b: Bitmap -> (i.y + b.height / 2f) / tall }; var up = 0f; var down = 0f
        for (i in images) {
          val b = i.bitmap ?: continue; val y = place.top + i.y * ky; val m = middle(i, b)
          if (m > 0.6f) up = max(up, y + b.height * ky - edge) else if (m < 0.2f && place.top < -1) down = max(down, 10 * dp - y)
        }
        for (i in images) {
          val b = i.bitmap ?: continue; val m = middle(i, b); val y = place.top + i.y * ky - (if (m > 0.6f) up else 0f) + (if (m < 0.2f) down else 0f)
          paint.color = (0xff - (i.color and 0xff) shl 24) or (i.color ushr 8)
          to.set(place.left + i.x * kx, y, place.left + (i.x + b.width) * kx, y + b.height * ky)
          canvas.drawBitmap(b, null, to, paint)
        }
      } else if (pictures.isNotEmpty() && where(place)) {
        paint.color = 0xff000000.toInt()
        val dp = resources.displayMetrics.density; val big = letters / 20f
        for (c in pictures) {
          val b = c.bitmap ?: continue; if (c.size <= 0 || c.bitmapHeight <= 0 || c.position == Cue.DIMEN_UNSET || c.line == Cue.DIMEN_UNSET) continue
          // its page is as wide as the picture; a film with its black bars cut off is less high than that page
          val pw = b.width / c.size; val ph = b.height / c.bitmapHeight; val k = place.width() / pw
          val w = b.width * k * big; val h = b.height * k * big; val low = c.line + c.bitmapHeight / 2 > 0.5f
          val x = place.left + c.position * pw * k - (w - b.width * k) / 2
          var y = place.top + (place.height() - ph * k) / 2 + c.line * ph * k - if (low) h - b.height * k else 0f
          y = if (low) min(y, height - h - taken * dp * (if (taken > 40) 1f else 0.5f)) else max(y, 8 * dp)
          to.set(x, y, x + w, y + h); canvas.drawBitmap(b, null, to, paint)
        }
      }
    }
    override fun onDetachedFromWindow() { Choreographer.getInstance().removeFrameCallback(this); running = false; super.onDetachedFromWindow() }
    override fun onAttachedToWindow() { super.onAttachedToWindow(); run(styledOn()) }
  }
}
