// What the desktop's shared code (src/lib) takes for granted and React Native lacks. Imported first.
if (typeof AbortSignal !== 'undefined' && !AbortSignal.timeout) {
  AbortSignal.timeout = ms => { const ctrl = new AbortController(); setTimeout(() => ctrl.abort(), ms); return ctrl.signal; };
}
