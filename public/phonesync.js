'use strict';
/* Settings > Phone: keeping the phone app and this computer in step (src/lib/sync.js). Off until it's switched on; a phone is added with
   the code shown here. */
function syncCard() {
  const body = h('div', {});
  let timer = null;
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 2 ? 'just now' : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  function draw(r) {
    clearTimeout(timer);
    const s = r.sync, act = async (path, b) => { try { draw(await api(path, b)); } catch (e) { toast(e.message); } };
    const say = h('p', { class: 'subtle', style: 'margin:0 0 12px' }, 'Your library, your place in movies and shows, what you’ve watched and your favorite channels, the same here and in the StreamSnap app on your phone. They talk over your home network only. Logins and keys are never sent.');
    if (!s.enabled) { body.replaceChildren(say, h('button', { type: 'button', class: 'btn', onclick: () => act('/sync/enable', { on: true }) }, 'Turn on syncing')); return; }
    body.replaceChildren(...[say,
      s.address ? h('div', { class: 'rm-pair' }, h('div', {}, h('b', {}, s.phones.length ? 'Add another phone' : 'Add your phone'),
        h('p', { class: 'subtle' }, 'In the StreamSnap app on the phone: Settings, This phone, Sync with a computer. It finds ', h('b', {}, s.name), ' by itself, or takes the address ', h('code', {}, s.address), '. Then enter this code:'),
        h('div', { class: 'rm-pin' }, r.pin.replace(/(\d{3})(\d{3})/, '$1 $2')),
        h('small', { class: 'subtle' }, 'The code works once and changes every 15 minutes.')))
        : h('p', { class: 'notice warn' }, 'This computer doesn’t seem to be on a home network (no local address found).'),
      s.phones.length ? h('div', { class: 'rm-devs' }, h('b', {}, 'In step with'), s.phones.map((p) => h('div', { class: 'rm-dev' },
        h('span', {}, p.name, h('small', { class: 'subtle' }, `, synced ${ago(p.seen)}`)),
        h('button', { type: 'button', class: 'btn ghost sm', 'aria-label': `Forget ${p.name}`, onclick: () => act('/sync/forget', { id: p.id }) }, 'Forget')))) : null,
      h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => act('/sync/enable', { on: false }) }, 'Turn off syncing'))].filter(Boolean));
    timer = setTimeout(async () => { if (body.isConnected) draw(await api('/remote/info').catch(() => r)); }, 5000);   // (a phone was added, or a new code)
  }
  api('/remote/info').then(draw).catch((e) => body.replaceChildren(h('p', { class: 'subtle' }, e.message)));
  return h('div', {}, h('h2', { style: 'padding:0 0 12px' }, 'Sync with the phone app'), body);
}
