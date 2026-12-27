const React = require('react');
const players = [];
class Player {
  constructor(source) {
    this.source = source; this.status = 'loading'; this.currentTime = 0; this.duration = 0; this.playing = false;
    this.availableAudioTracks = []; this.availableSubtitleTracks = []; this.audioTrack = null; this.subtitleTrack = null;
    this.bufferedPosition = 0; this.currentOffsetFromLive = null; this.playbackRate = 1; this.timeUpdateEventInterval = 0;
    this.videoTrack = null; this.l = {}; this.released = false; this.volume = 1; this.muted = false;
  }
  // (what native/Captions.kt answers; a test sets `known` and `starts`)
  captionInfo() { if (this.released) throw Error('released'); return { tracks: this.known || {}, styled: false, drawn: 0, ms: 0, fonts: 0, error: null }; }
  captionTimes(id) { if (this.released) throw Error('released'); return (this.starts || {})[id] || { whole: false, at: [] }; }
  captionLook(...look) { this.look = look; }
  addListener(e, f) { (this.l[e] ||= []).push(f); return { remove: () => { this.l[e] = this.l[e].filter(x => x !== f); } }; }
  emit(e, payload) { (this.l[e] || []).slice().forEach(f => f(payload)); }
  play() { this.playing = true; } pause() { this.playing = false; }
  seekBy(s) { this.currentTime += s; } replace(s) { this.source = s; }
  release() { this.released = true; }
}
function useVideoPlayer(source, setup) {
  const ref = React.useRef(null);
  if (!ref.current) { ref.current = new Player(source); players.push(ref.current); setup?.(ref.current); }
  React.useEffect(() => () => ref.current.release(), []);
  return ref.current;
}
const VideoView = React.forwardRef((props, ref) => {
  React.useImperativeHandle(ref, () => ({ startPictureInPicture: async () => { props.onPictureInPictureStart?.(); } }));
  return React.createElement('VideoView', props);
});
module.exports = { useVideoPlayer, VideoView, _players: players };
