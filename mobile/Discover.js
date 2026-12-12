import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Image, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { browse, canStream, cast, collection, person } from './catalog';
import Home from './Home';
import { bestSource, compact, mediaId, progress, tag } from './model';
import { Art, Button, C, Choices, Header, Icon, Notice, Search, Tap, elapsed, s, useBack, useRequest } from './ui';

function Posters({ items, open, history, footer, empty, header }) {
  const { width } = useWindowDimensions();
  const cols = Math.max(2, Math.floor((width - 20) / (width < 550 ? 112 : 148)));
  const watched = useMemo(() => new Map(history.map(v => [v.key, v])), [history]);
  return <FlatList key={cols} numColumns={cols} data={items} contentContainerStyle={{ paddingHorizontal: 10 }}
    keyboardShouldPersistTaps="handled" initialNumToRender={12} windowSize={5} keyboardDismissMode="on-drag"
    keyExtractor={item => item.key || item.id} ListHeaderComponent={header} ListFooterComponent={footer} ListEmptyComponent={empty}
    renderItem={({ item }) => {
      const record = watched.get(item.key || item.id);
      return <Tap style={{ width: 100 / cols + '%', padding: 5, marginBottom: 9 }} onPress={() => open(item)}>
        <Art poster uri={item.logo} style={{ width: '100%' }} />
        {record?.done && <View style={{ position: 'absolute', top: 10, right: 10, backgroundColor: C.bg, borderRadius: 16 }}>
          <Icon name="checkmark-circle" color={C.mint} /></View>}
        {!!record?.duration && !record.done && <View style={{ height: 3, backgroundColor: C.line }}>
          <View style={{ height: 3, backgroundColor: C.mint, width: Math.min(100, 100 * record.position / record.duration) + '%' }} /></View>}
        <Text style={[s.name, { marginTop: 6 }]} numberOfLines={2}>{item.name}</Text>
        <Text style={s.small} numberOfLines={1}>{tag(item.episode) || item.subtitle}</Text>
      </Tap>;
    }} />;
}

function Catalog({ page, open, history }) {
  const [skip, set] = useState(0);
  const [items, list] = useState([]);
  const [end, finish] = useState(false);
  const { busy, error, data, retry } = useRequest(signal => browse({}, { ...page, skip }, signal), [skip]);
  useEffect(() => {
    if (!data) return;
    const unique = new Map([...items, ...data].map(v => [v.id, v]));
    finish(unique.size === items.length || !!page.query);
    list([...unique.values()]);
  }, [data]);
  return <Posters items={items} open={open} history={history}
    footer={busy || error ? <Notice busy={busy} text={error} retry={error && retry} /> :
      !end && items.length ? <Button text="Load more" style={{ margin: 12 }} onPress={() => set(skip + data.length)} /> : null}
    empty={end && <Notice title="No results" text="Try a different search or genre." />} />;
}

const genres = ['Action', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'Horror',
  'Mystery', 'Romance', 'Sci-Fi', 'Thriller'];
export function Discover(props) {
  const [kind, select] = useState('home');
  if (kind === 'home') return <View style={s.flex}>
    <View style={{ paddingHorizontal: 14, paddingBottom: 6 }}><Choices value={kind} choose={select} items={kinds} /></View>
    <Home {...props} browseKind={select} />
  </View>;
  return <Browse {...props} kind={kind} select={select} />;
}
const kinds = [['home', 'Home'], ['movie', 'Movies'], ['series', 'Series'], ['anime', 'Anime']];
function Browse({ open, data, kind, select }) {
  const [term, type] = useState('');
  const [query, search] = useState('');
  const [filter, choose] = useState('');
  const anime = kind === 'anime';
  const page = { kind, query, genre: anime ? '' : filter, sort: anime ? filter : '' };
  return <View style={s.flex}>
    <View style={{ paddingHorizontal: 14, gap: 6, paddingBottom: 8 }}>
      <Choices value={kind} choose={v => { select(v); choose(''); }} items={kinds} />
      <Search placeholder={'Search ' + (kind === 'movie' ? 'movies' : kind)} value={term} change={type} submit={search} />
      {!query && <Choices key={kind} value={filter} choose={choose} items={anime ?
        [['', 'Trending'], ['popular', 'Popular'], ['airing', 'Airing'], ['rating', 'Top rated']] :
        [['', 'All genres'], ...genres.map(g => [g, g])]} />}
    </View>
    <Catalog key={JSON.stringify(page)} page={page} open={open} history={data.history} />
  </View>;
}

export function Library({ data, open, sources, offline, downloads }) {
  const watching = data.history.filter(v => !v.done);
  const [section, choose] = useState(watching.length ? 'continue' : 'saved');
  const items = section === 'continue' ? watching : data[section];
  return <View style={s.flex}>
    <View style={{ paddingHorizontal: 14, paddingBottom: 10 }}>
      <Choices value={section} choose={choose} items={[['continue', 'Continue'], ['saved', 'My list'], ['downloads', 'Downloads'], ['history', 'History']]} />
    </View>
    {section === 'downloads' ? <FlatList data={items} keyExtractor={v => v.file} contentContainerStyle={s.box}
      ListEmptyComponent={<Notice title="Watch offline" text="Choose the download icon next to a source to save a copy here." />}
      renderItem={({ item }) => <View style={[s.row, s.item]}>
        <Tap style={[s.row, s.flex]} onPress={() => offline(item)}>
          <Art uri={item.logo} poster style={{ width: 62 }} />
          <View style={s.flex}><Text style={s.name}>{item.name}</Text>
            <Text style={s.text}>{[tag(item.episode), Math.round(item.bytes / 1048576) + ' MB'].filter(Boolean).join(' · ')}</Text></View>
          <Icon name="play" />
        </Tap>
        <Button plain label="Delete download" icon="trash-outline" onPress={() => downloads.remove(item)} />
      </View>} /> :
      <Posters key={section} items={items} history={data.history} open={v => section === 'continue' ? sources(v, v.episode) : open(v)}
        empty={<Notice title={section === 'saved' ? 'Your list is empty' : 'Nothing here yet'}
          text={section === 'saved' ? 'Open a title in Discover and tap My list to save it.' : 'Watch a movie or an episode to see it here.'} />} />}
  </View>;
}

const initials = n => n.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
function People({ names, photos, choose }) {
  const list = photos?.length ? photos : names.map(name => ({ name }));
  if (!list.length) return null;
  return <View style={{ gap: 8 }}>
    <Text style={s.kicker}>CAST</Text>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 12 }}>
      {list.slice(0, 15).map(p => <Tap key={p.name} label={'More from ' + p.name} onPress={() => choose(p.name)}
        style={{ width: 78, alignItems: 'center', gap: 4 }}>
        <View style={{ width: 64, height: 64, borderRadius: 32, overflow: 'hidden', backgroundColor: C.high, alignItems: 'center', justifyContent: 'center' }}>
          {p.photo ? <Image source={{ uri: p.photo }} style={{ width: 64, height: 64 }} /> :
            <Text style={[s.h, { color: C.accent }]}>{initials(p.name)}</Text>}
        </View>
        <Text style={[s.small, { color: C.ink, textAlign: 'center' }]} numberOfLines={2}>{p.name}</Text>
        {!!p.character && <Text style={[s.small, { textAlign: 'center', fontSize: 11 }]} numberOfLines={1}>{p.character}</Text>}
      </Tap>)}
    </ScrollView>
  </View>;
}

export function Person({ cfg, name, from, close, open, data }) {
  useBack(useCallback(() => { close(); return true; }, [close]));
  const { data: who, busy, error, retry } = useRequest(signal => person(cfg, name, from, signal), [name, from], true, 30000);
  return <View style={s.page}>
    <Header title={name} back={close} />
    {busy || error ? <Notice busy={busy} text={error || 'Looking through their work…'} retry={error && retry} /> :
      <Posters items={[...who.items, ...who.other]} open={item => { close(); open(item); }} history={data.history}
        empty={<Notice title="No credits found" text={cfg.tmdbKey ? '' : 'Add a TMDB key in Settings for full filmographies.'} />}
        footer={!cfg.tmdbKey && who.items.length ? <Text style={[s.small, { padding: 12 }]}>Showing their best-known work. A TMDB key in Settings lists everything.</Text> : null}
        header={<View style={{ padding: 6, gap: 8, flexDirection: 'row', alignItems: 'center' }}>
          {!!who.photo && <Image source={{ uri: who.photo }} style={{ width: 84, height: 120, borderRadius: 12 }} />}
          <View style={[s.flex, { gap: 4 }]}>
            {!!who.department && <Text style={s.kicker}>{who.department.toUpperCase()}</Text>}
            {!!who.bio && <Text style={s.text} numberOfLines={6}>{who.bio}</Text>}
          </View>
        </View>} />}
  </View>;
}

// Long anime runs come as one season: group them in fifties.
function groups(episodes, anime) {
  const seasons = [...new Set(episodes.map(e => e.season))];
  if (!anime || seasons.length > 1 || episodes.length <= 60) return seasons.map(n => [n, 'Season ' + n, e => e.season === n]);
  const out = [];
  for (let i = 0; i < episodes.length; i += 50) {
    const a = episodes[i].episode, b = episodes[Math.min(episodes.length, i + 50) - 1].episode;
    out.push(['r' + i, a + '–' + b, e => e.episode >= a && e.episode <= b]);
  }
  return out;
}

export function Details({ cfg, item, close, sources, edit, data, open }) {
  const { width } = useWindowDimensions();
  const { data: title, busy, error, retry } = useRequest(signal =>
    browse({}, { ...item, kind: 'details' }, signal), [item]);
  const photos = useRequest(() => cast(cfg, item.id), [item.id, cfg.tmdbKey], !!cfg.tmdbKey);
  const franchise = useRequest(() => collection(cfg, item.id), [item.id, cfg.tmdbKey], !!cfg.tmdbKey && item.type === 'movie');
  const [who, showPerson] = useState(null);
  const records = useMemo(() => new Map(data.history.map(r => [r.key, r])), [data.history]);
  const resume = data.history.find(r => r.id === item.id && !r.done);
  const saved = data.saved.some(v => v.id === item.id);
  const film = title?.type === 'movie';
  const unplayed = title?.episodes.filter(e => !e.upcoming && !records.get(e.id)?.done).length;
  const episode = title?.episodes.find(e => e.id === resume?.key) ||
    title?.episodes.find(e => !e.upcoming && !records.get(e.id)?.done) || title?.episodes[0];
  const sets = useMemo(() => groups(title?.episodes || [], item.anime), [title]);
  const [chosen, select] = useState(null);
  const current = sets.find(g => g[0] === chosen) || sets.find(g => episode && g[2](episode)) || sets[0];
  function mark(ep) {
    const key = mediaId(title, ep);
    edit(d => ({ ...d, history: records.get(key)?.done ? d.history.filter(r => r.key !== key)
      : progress(d.history, title, ep, 0, 0, true) }));
  }
  function toggle() {
    edit(d => ({ ...d, saved: saved ? d.saved.filter(v => v.id !== item.id) : [compact(title || item), ...d.saved] }));
  }
  const backdrop = title?.background || item.background;
  return <View style={s.page}>
    <Header title={item.name} back={close} />
    <FlatList contentContainerStyle={s.box} data={title && current ? title.episodes.filter(current[2]) : []}
      keyExtractor={ep => ep.id} ListHeaderComponent={<View style={{ gap: 14 }}>
        {!!backdrop && <Image source={{ uri: backdrop }} resizeMode="cover"
          style={{ width: '100%', height: Math.min(240, width * 0.45), borderRadius: 16, backgroundColor: C.panel }} />}
        <View style={s.row}>
          <Art poster uri={item.logo || title?.logo} style={{ width: '33%', maxWidth: 160 }} />
          <View style={[s.flex, { gap: 7 }]}>
            <Text style={s.kicker}>{item.anime ? 'ANIME' : item.type.toUpperCase()}</Text>
            <Text style={s.title}>{item.name}</Text>
            <Text style={s.text}>{[title?.subtitle || item.subtitle, title?.runtime, title?.rating && '★ ' + title.rating].filter(Boolean).join(' · ')}</Text>
            <Button icon={saved ? 'checkmark' : 'add'} text="My list" selected={saved} onPress={toggle} />
          </View>
        </View>
        {busy || error ? <Notice busy={busy} text={error} retry={error && retry} /> : <>
          <View style={s.row}>
            <Button primary style={s.flex} icon="play" disabled={!film && (!episode || episode.upcoming)}
              text={[resume ? 'Resume' : 'Play', tag(episode), resume && elapsed(resume.position)].filter(Boolean).join(' · ')}
              onPress={() => sources(title, episode)} />
            <Button icon="list" label="Choose a source" onPress={() => sources(title, episode, false)}
              disabled={!film && (!episode || episode.upcoming)} />
            {film && <Button icon={records.get(item.id)?.done ? 'checkmark-circle' : 'checkmark-circle-outline'}
              label={records.get(item.id)?.done ? 'Mark unwatched' : 'Mark watched'} onPress={() => mark()} />}
          </View>
          {!!title.genres.length && <Text style={s.name}>{title.genres.join('  ·  ')}</Text>}
          {!!title.description && <Text style={s.text}>{title.description}</Text>}
          {!!title.director?.length && <View style={[s.row, { flexWrap: 'wrap', gap: 6 }]}>
            <Text style={s.small}>Directed by</Text>
            {title.director.slice(0, 3).map(n => <Button key={n} text={n} style={{ minHeight: 34, paddingHorizontal: 10 }}
              onPress={() => showPerson(n)} />)}
          </View>}
          <People names={title.cast || []} photos={photos.data} choose={showPerson} />
          {!!franchise.data?.parts?.length && <View style={{ gap: 8 }}>
            <Text style={s.kicker}>{franchise.data.name.toUpperCase()}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
              {franchise.data.parts.map(p => <Tap key={p.id} style={{ width: 96 }} onPress={() => p.id !== item.id && open(p)}>
                <Art poster uri={p.logo} style={{ width: '100%', opacity: p.id === item.id ? 0.5 : 1 }} />
                <Text style={s.small} numberOfLines={2}>{p.name} {p.subtitle && '(' + p.subtitle + ')'}</Text>
              </Tap>)}
            </ScrollView>
          </View>}
          {!film && <Text style={s.kicker}>{unplayed} UNWATCHED</Text>}
          {!film && sets.length > 1 && <Choices items={sets.map(g => [g[0], g[1]])} value={current?.[0]} choose={select} />}
        </>}
      </View>}
      renderItem={({ item: ep }) => {
        const r = records.get(ep.id);
        return <View style={[s.row, s.item]}>
          <Tap style={[s.flex, { minHeight: 46 }]} disabled={ep.upcoming} onPress={() => sources(title, ep)}
            onLongPress={() => sources(title, ep, false)}>
            <Text style={s.name}>{ep.episode}. {ep.name}</Text>
            <Text style={s.small}>{ep.upcoming ? 'Upcoming · ' + ep.released.slice(0, 10) :
              r?.done ? 'Watched' : r ? 'Resume at ' + elapsed(r.position) : cfg.autoSource ? 'Play' : 'Choose source'}</Text>
          </Tap>
          {!ep.upcoming && <Button plain icon={r?.done ? 'checkmark-circle' : 'checkmark-circle-outline'}
            color={r?.done ? C.mint : C.dim} label={r?.done ? 'Mark unwatched' : 'Mark watched'} onPress={() => mark(ep)} />}
        </View>;
      }} />
    {who && <Person cfg={cfg} name={who} from={item.id} close={() => showPerson(null)} open={open} data={data} />}
  </View>;
}

export function Sources({ cfg, request, close, settings, data, watch, downloads, done }) {
  const { title, episode } = request;
  const [auto, pickMyself] = useState(request.auto ?? cfg.autoSource);
  const [audio, choose] = useState(request.audio || cfg.animeAudio);
  const id = mediaId(title, episode);
  const record = data.history.find(r => r.key === id && !r.done);
  const resume = record?.position || 0;
  const [start, from] = useState(resume);
  const { busy, error, data: rows, retry } = useRequest(signal =>
    browse(cfg, { kind: 'sources', type: title.type, id, anime: title.anime, audio }, signal), [audio]);
  // Continue entries deliberately omit full episode lists from local storage.
  const details = useRequest(signal => browse(cfg, { ...title, kind: 'details' }, signal),
    [title], !!episode && !title.episodes);
  const play = (row, notice) => watch({ title: details.data || title, episode, rows, row, start, audio, notice });
  // Like the desktop app: Play goes straight to the best source. The list is
  // one tap away, and Change source in the player shows it too.
  useEffect(() => {
    if (!auto || !rows?.length || (episode && !title.episodes && details.busy)) return;
    const row = bestSource(rows, record?.release);
    play(row, row.fallback ? 'No release in your language. Playing ' + row.name : '');
    done?.();
  }, [rows, auto, details.busy]);
  if (auto && !error && (busy || rows?.length)) return <View style={s.page}>
    <Header title={title.name} back={close} />
    <Notice busy title={[tag(episode), resume ? 'Resuming at ' + elapsed(resume) : ''].filter(Boolean).join(' · ') || title.name}
      text="Finding the best stream…">
      <Button text="Choose a source" icon="list" onPress={() => pickMyself(false)} />
    </Notice>
  </View>;
  const saved = data.downloads.some(v => v.key === id);
  return <View style={s.page}>
    <Header title={title.name} back={close} />
    <FlatList data={rows || []} contentContainerStyle={s.box} keyExtractor={v => v.id}
      ListHeaderComponent={<View style={{ gap: 10 }}>
        <Text style={s.kicker}>{tag(episode) || 'MOVIE'}  /  CHOOSE SOURCE</Text>
        {!!episode && <Text style={s.h}>{episode.name}</Text>}
        {title.anime && <Choices value={audio} choose={choose} items={[['sub', 'Subbed'], ['dub', 'Dubbed']]} />}
        {!!resume && <Choices value={start} choose={from} items={[[resume, 'Resume ' + elapsed(resume)], [0, 'Start over']]} />}
        {rows?.[0]?.fallback && <Text style={[s.text, { color: C.warn }]}>No matches in your language. Showing other languages.</Text>}
        {saved && <Text style={s.text}>Saved in Library → Downloads</Text>}
      </View>}
      ListEmptyComponent={<Notice busy={busy} text={busy ? 'Finding streams…' : error || 'No cached streams match these filters.'}
        retry={!busy && canStream(cfg) && retry}>
        {!busy && <Button text="Settings" icon="settings-outline" onPress={settings} />}
      </Notice>}
      renderItem={({ item }) => <View style={[s.row, s.item]}>
        <Tap style={[s.flex, { gap: 4 }]} onPress={() => play(item)}>
          <Text style={s.name}>{item.name}</Text>
          {!!item.warn && <Text style={[s.small, { color: C.warn }]}>{item.warn}</Text>}
          <Text style={s.small} numberOfLines={3}>{item.subtitle}</Text>
        </Tap>
        {!saved && <Button plain icon="download-outline" label={'Download ' + item.name} disabled={!!downloads.job}
          onPress={() => downloads.start(title, episode, item)} />}
      </View>} />
  </View>;
}
