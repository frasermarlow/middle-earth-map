#!/usr/bin/env node
/*
 * Generates the site's data-driven pages from data.js, which stays the single
 * source of truth. Run `node build_pages.js` after editing data.js, then
 * deploy — there is no CI, so nothing regenerates on its own.
 *
 * Emits:
 *   places/index.html   the index of every place, served at /places/ (B3)
 *   locations.json   the same data as a citable dataset (item B3)
 *   sitemap.xml      rebuilt to cover every page, hand-written and generated
 *
 * See traffic-growth-plan.md for what each item is for.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SITE = 'https://middle-earth-interactive-map.web.app';
const TODAY = new Date().toISOString().slice(0, 10);

// data.js is a plain script, not a module: evaluate it and take what we need.
const data = eval(
    fs.readFileSync(path.join(__dirname, 'data.js'), 'utf8') +
    '; ({ events, CATEGORY_LABELS, COLORS, EVENT_LINKS, JOURNEYS, IMG_W, IMG_H })'
);
const { events, CATEGORY_LABELS, COLORS, EVENT_LINKS, JOURNEYS, IMG_W, IMG_H } = data;

const ERA_NAMES = { FA: 'First Age', SA: 'Second Age', TA: 'Third Age' };
const ERA_ORDER = ['FA', 'SA', 'TA'];

// ── helpers ──────────────────────────────────────────────────────────────
const esc = s => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/* An em-dash separates the place from the event in every name, e.g.
   "Rivendell — The Council of Elrond". The part before it is the place. */
const placeName = evt => evt.name.split('—')[0].trim();
const eventName = evt => {
    const bits = evt.name.split('—');
    return bits.length > 1 ? bits.slice(1).join('—').trim() : '';
};

const mapUrl = evt =>
    `/?fly=${evt.px},${evt.py}&event=${encodeURIComponent(evt.name)}`;

/* Every place has a page now, so the index always links to it. */
const placeUrl = evt => pagePath(evt);

const firstSentence = (text, max = 150) => {
    const m = text.match(/^(.+?[.!?])(\s|$)/);
    let out = m ? m[1] : text;
    if (out.length > max) out = out.slice(0, max).replace(/\s+\S*$/, '') + '…';
    return out;
};

/* Meta descriptions carry the click, so a 60-character first sentence is a
   wasted slot. Take whole sentences until there is enough to be worth
   reading, then stop before Google truncates. */
const metaDescription = (text, min = 110, max = 155) => {
    const sentences = text.match(/[^.!?]+[.!?]?/g) || [text];
    let out = '';
    for (const sentence of sentences) {
        const next = (out + sentence).trim();
        if (next.length > max) break;
        out = next;
        if (out.length >= min) break;
    }
    if (!out) out = text.slice(0, max).replace(/\s+\S*$/, '') + '…';
    // A short opening sentence followed by a long one leaves the slot half
    // empty; fill it from the rest of the text rather than stopping early.
    if (out.length < min && text.length > out.length) {
        out = text.slice(0, max).replace(/\s+\S*$/, '').replace(/[,;:]$/, '') + '…';
    }
    return out;
};

const dateLabel = evt => `${ERA_NAMES[evt.era]} ${evt.year}`;

/* Distance from a point to a line segment, so "a route passes near here"
   means the road itself and not merely one of its waypoints. */
function segDist(p, a, b) {
    const vx = b[0] - a[0], vy = b[1] - a[1];
    const wx = p[0] - a[0], wy = p[1] - a[1];
    const L = vx * vx + vy * vy;
    let t = L ? (wx * vx + wy * vy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(a[0] + t * vx - p[0], a[1] + t * vy - p[1]);
}

const JOURNEY_NEAR_PX = 150;

function journeysNear(evt) {
    return Object.keys(JOURNEYS).filter(key => {
        const pts = JOURNEYS[key].points;
        let min = Infinity;
        for (let i = 0; i < pts.length - 1; i++) {
            min = Math.min(min, segDist([evt.px, evt.py], pts[i], pts[i + 1]));
        }
        return min <= JOURNEY_NEAR_PX;
    });
}

function relatedEvents(evt) {
    const out = [];
    EVENT_LINKS.forEach(link => {
        if (link.from === evt.id) out.push({ id: link.to, label: link.label, dir: 'to' });
        else if (link.to === evt.id) out.push({ id: link.from, label: link.label, dir: 'from' });
    });
    return out.map(r => ({ ...r, event: events.find(e => e.id === r.id) })).filter(r => r.event);
}

/* A place earns its own page when its description can carry one on its own.
   260 characters is roughly forty words — below that the page would be a
   stub dressed up with the same structured facts as every other stub, which
   is the shape search engines treat as doorway content. Everything below the
   floor still appears on /places and on the map; expanding a description past
   it and re-running this script is all it takes to promote one. */
/* Pages are per PLACE, not per event. Nine places carry two events each, and
   splitting them produced the most similar pairs on the site — two Grey
   Havens pages competing for the same query is precisely the "substantially
   similar pages" shape Google's doorway policy names. Merged, those pages
   also carry both descriptions. */
const slugify = name => name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')   // Cuiviénen -> Cuivienen
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const PLACES = (() => {
    const byName = new Map();
    events.forEach(evt => {
        const name = placeName(evt);
        if (!byName.has(name)) byName.set(name, []);
        byName.get(name).push(evt);
    });
    const out = [];
    const seenSlug = new Map();
    for (const [name, list] of byName) {
        list.sort((a, b) => a.sortKey - b.sortKey);
        let slug = slugify(name);
        if (seenSlug.has(slug)) {                        // never silently collide
            const n = seenSlug.get(slug) + 1;
            seenSlug.set(slug, n);
            slug = `${slug}-${n}`;
        } else {
            seenSlug.set(slug, 1);
        }
        out.push({
            name, slug, events: list,
            sortKey: list[0].sortKey,
            prose: list.map(e => e.description).join(' ')
        });
    }
    return out.sort((a, b) => a.sortKey - b.sortKey);
})();

const PLACE_BY_EVENT = new Map();
PLACES.forEach(pl => pl.events.forEach(e => PLACE_BY_EVENT.set(e.id, pl)));

/* Google publishes no word count, and says so explicitly. What it does name
   is substantially similar pages and content that adds nothing, so the bar
   here is about substance rather than length: a place is offered for
   indexing when its own prose runs past this. Everything else still gets a
   page — reachable from the index, the map popups and its neighbours — but
   carries noindex,follow and stays out of the sitemap, so it serves readers
   without asking Google to rank a stub. Expanding a description and
   re-running promotes it. */
const INDEX_FLOOR = 260;
const isIndexable = place => place.prose.length >= INDEX_FLOOR;
const pagePathFor = place => `/places/${place.slug}/`;
const pagePath = evt => pagePathFor(PLACE_BY_EVENT.get(evt.id));

// ── shared place list ───────────────────────────────────────────────────
/* One row per place: a crop of that spot on the map, the name and event, a
   one-sentence snippet, and the book/date/coordinates. Rows are a grid rather
   than a <table> so they can collapse to two columns on a phone instead of
   forcing a sideways scroll. */
function placeList(items, opts = {}) {
    const showBook = opts.showBook !== false;
    /* Rows are places, like the pages they link to. A place with two events
       shows both rather than appearing twice. */
    const rows = items.map(place => {
        const first = place.events[0];
        const evNames = place.events.map(e => eventName(e)).filter(Boolean).map(esc);
        const books = [...new Set(place.events.map(e => e.category))];
        const href = esc(pagePathFor(place));
        return `                <li class="place-row">
                    <a class="place-thumb" href="${href}" tabindex="-1" aria-hidden="true"><img src="/assets/thumbs/${first.id}.jpg" width="144" height="81" loading="lazy" alt=""></a>
                    <div class="place-body">
                        <a class="place-name" href="${href}">${esc(place.name)}</a>${evNames.length ? `<span class="place-event">${evNames.join(' &middot; ')}</span>` : ''}
                        <p class="place-snippet">${esc(firstSentence(first.description, 180))}</p>
                    </div>
                    <div class="place-meta">
${showBook ? books.map(c => `                        <span class="place-book"><i style="background:${COLORS[c]}"></i>${esc(CATEGORY_LABELS[c])}</span>`).join('\n') + '\n' : ''}                        <span class="place-date">${place.events.map(e => esc(dateLabel(e))).join(', ')}</span>
                        <span class="place-coords">${first.px}, ${first.py}</span>
                    </div>
                </li>`;
    }).join('\n');

    return `        <ul class="place-list">
${rows}
        </ul>`;
}

// ── page shell ───────────────────────────────────────────────────────────
function layout(opts) {
    const { title, description, canonical, h1, standfirst, byline, body,
            jsonLd, activeNav } = opts;
    const og = opts.ogImage || { url: `${SITE}/og-image.jpg`, width: 1200, height: 630,
        alt: 'Map of Middle-earth on aged parchment, showing the Shire, Rohan, Gondor and Mordor' };
    const nav = [
        ['/', 'Map', '&#x1f5fa;&#xfe0e;', 'map'],
        ['/timeline.html', 'Timeline', '&#x23f3;&#xfe0e;', 'timeline'],
        ['/places/', 'Places', '&#x1f4cd;&#xfe0e;', 'places'],
        ['/about.html', 'About', '&#x1f4dc;&#xfe0e;', 'about']
    ];
    const navLink = ([href, label, icon, key]) =>
        `<a href="${href}" class="nav-link${key === activeNav ? ' active' : ''}">${icon} ${esc(label)}</a>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}">
    <link rel="canonical" href="${SITE}${canonical}">
${opts.noindex ? '    <meta name="robots" content="noindex, follow">\n' : ''}
    <link rel="icon" href="/favicon.svg" type="image/svg+xml">
    <meta property="og:type" content="website">
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:description" content="${esc(description)}">
    <meta property="og:url" content="${SITE}${canonical}">
    <meta property="og:image" content="${og.url}">
    <meta property="og:image:width" content="${og.width}">
    <meta property="og:image:height" content="${og.height}">
    <meta property="og:image:alt" content="${esc(og.alt)}">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${esc(title)}">
    <meta name="twitter:description" content="${esc(description)}">
    <meta name="twitter:image" content="${og.url}">
    <link rel="stylesheet" href="/assets/page.css">
${jsonLd ? '    <script type="application/ld+json">\n' + JSON.stringify(jsonLd, null, 4).replace(/^/gm, '    ') + '\n    </script>\n' : ''}</head>
<body>
    <nav id="nav-bar">
        ${navLink(nav[0])}
        <span class="nav-title">Middle-earth</span>
        <span class="nav-right">${nav.slice(1).map(navLink).join('')}</span>
    </nav>

    <main id="article">
        <h1 class="page-title">${h1}</h1>
${standfirst ? `        <p class="standfirst">${standfirst}</p>\n` : ''}${byline ? `        <p class="byline">${byline}</p>\n` : ''}
${body}

        <footer class="page-footer">
            <p>Generated from the map's own dataset on ${TODAY}. <a href="/locations.json">locations.json</a> holds the same data in machine-readable form.</p>
            <p>Place descriptions were written for this project &mdash; please quote them with a link. The parchment artwork is not owned by this project and is used for fan and educational purposes only.</p>
        </footer>
    </main>
</body>
</html>
`;
}

// ── B3: the places index and the dataset ─────────────────────────────────
function buildPlaces() {
    const byEra = ERA_ORDER.map(era => ({
        era,
        name: ERA_NAMES[era],
        items: PLACES.filter(pl => pl.events[0].era === era)
    })).filter(g => g.items.length);

    const anchor = era => era.toLowerCase().replace(/\s+/g, '-');
    const jump = `        <nav class="age-jump" aria-label="Jump to an Age">
${byEra.map(g => `            <a href="#${anchor(g.name)}">${esc(g.name)}<span>${g.items.length}</span></a>`).join('\n')}
        </nav>`;

    const sections = byEra.map(g =>
        `        <section id="${anchor(g.name)}">\n` +
        `        <h2><span class="num">${g.items.length} places</span>${esc(g.name)}</h2>\n` +
        placeList(g.items) + '\n        </section>'
    ).join('\n\n');

    const intro = `        <p>Every place plotted on the <a href="/">interactive map of Middle-earth</a>, in the order the events happen. ${events.length} places across the three Ages, drawn from The Silmarillion, The Hobbit and The Lord of the Rings. Each name opens that place's own page where it has one, and otherwise goes straight to its marker on the map; the <a href="/timeline.html">timeline</a> shows the same events chronologically.</p>

        <p>Two books have their own page: <a href="/hobbit-map">The Hobbit</a>, whose fifteen places run the width of the map in a single year, and <a href="/silmarillion-map">The Silmarillion</a>, whose thirteen span all three Ages. The places of Amazon’s Second Age series have their own page too: the <a href="/rings-of-power-map">Rings of Power map</a>.</p>

        <p>Each row shows that place as it appears on the parchment, with its <strong>x, y</strong> position on the ${IMG_W}&nbsp;&times;&nbsp;${IMG_H} base map &mdash; the coordinates the map's own deep links use, so <code>/?fly=x,y</code> centres the map on a point. The same data, including the full descriptions, is published as <a href="/locations.json">locations.json</a>.</p>`;

    const jsonLd = {
        '@context': 'https://schema.org',
        '@type': 'Dataset',
        name: 'Places on the Middle-earth interactive map',
        description: `Coordinates, dates and descriptions for ${PLACES.length} places and ${events.length} events in Tolkien's Middle-earth, as plotted on the Middle-earth interactive map.`,
        url: `${SITE}/places/`,
        keywords: ['Middle-earth', 'Tolkien', 'map', 'gazetteer', 'The Lord of the Rings', 'The Hobbit', 'The Silmarillion'],
        creator: { '@type': 'Person', name: 'Fraser Marlow', url: 'https://github.com/frasermarlow' },
        isAccessibleForFree: true,
        license: 'https://creativecommons.org/licenses/by-nc/4.0/',
        distribution: [{
            '@type': 'DataDownload',
            encodingFormat: 'application/json',
            contentUrl: `${SITE}/locations.json`
        }]
    };

    const html = layout({
        title: `All ${PLACES.length} Places on the Map of Middle-earth`,
        description: `Every place on the Middle-earth map: ${PLACES.length} locations across the First, Second and Third Ages, with dates, map coordinates and what happened at each.`,
        canonical: '/places/',
        h1: `All ${PLACES.length} places on the map of Middle-earth`,
        standfirst: 'A gazetteer of every location plotted on the map, from the awakening of the Elves at Cuiviénen to the ships leaving the Grey Havens.',
        byline: `${PLACES.length} places &middot; ${events.length} events &middot; ${byEra.length} Ages &middot; ${EVENT_LINKS.length} links between events &middot; ${Object.keys(JOURNEYS).length} journeys`,
        body: intro + '\n\n' + jump + '\n\n' + sections,
        jsonLd,
        activeNav: 'places'
    });
    fs.mkdirSync('places', { recursive: true });
    fs.writeFileSync(path.join('places', 'index.html'), html);

    const dataset = {
        $meta: {
            name: 'Places on the Middle-earth interactive map',
            source: `${SITE}/places/`,
            generated: TODAY,
            count: events.length,
            coordinates: {
                system: 'pixel coordinates on the base map image',
                width: IMG_W,
                height: IMG_H,
                origin: 'top-left',
                deepLink: `${SITE}/?fly={px},{py}&event={name}`
            },
            fields: {
                id: 'stable slug used in the map and timeline',
                name: 'place name, an em dash, then the event at that place',
                place: 'the place name alone',
                event: 'the event alone',
                book: 'the book the event is drawn from',
                era: 'FA, SA or TA — First, Second or Third Age',
                year: 'year within that Age',
                px: 'x coordinate on the base map image',
                py: 'y coordinate on the base map image',
                description: 'what happened there, written for this project',
                characters: 'figures involved',
                map: 'deep link that centres the map on this place'
            },
            attribution: 'Descriptions written for this project — quote with a link. The parchment base map artwork is not owned by this project and is used for fan and educational purposes only.',
            license: 'https://creativecommons.org/licenses/by-nc/4.0/'
        },
        places: events.map(evt => ({
            id: evt.id,
            name: evt.name,
            place: placeName(evt),
            event: eventName(evt),
            book: CATEGORY_LABELS[evt.category],
            era: evt.era,
            eraName: ERA_NAMES[evt.era],
            year: evt.year,
            px: evt.px,
            py: evt.py,
            description: evt.description,
            characters: evt.characters,
            map: `${SITE}${mapUrl(evt)}`,
            page: `${SITE}${pagePath(evt)}`
        }))
    };
    fs.writeFileSync('locations.json', JSON.stringify(dataset, null, 2) + '\n');

    return { pages: ['/places/'], count: PLACES.length };
}

// ── A4: book landing pages ───────────────────────────────────────────────
const BOOK_PAGES = [
    {
        cat: 'hobbit',
        slug: 'hobbit-map',
        journey: 'bilbo',
        title: "The Hobbit Map — Bilbo's Journey from Bag End to Erebor",
        description: 'The Hobbit on an interactive map of Middle-earth: all 15 places from Bag End to the Lonely Mountain, with Bilbo’s route traced across the parchment.',
        h1: 'The Hobbit on the map of Middle-earth',
        standfirst: 'Fifteen places and a single year, along a road that runs most of the width of the map — from a hobbit-hole in the Shire to a dragon’s door under the Lonely Mountain.',
        prose: [
            'Every place in <em>The Hobbit</em> that this map plots, in the order Bilbo reaches them. You can <a href="/?book=hobbit&amp;journey=bilbo">open the map showing only these places</a>, with Bilbo’s route drawn across it, or read the same events in sequence on the <a href="/timeline.html">timeline</a>.',
            'The journey is almost perfectly west to east. Bag End sits at x&nbsp;2746 on the base map; Erebor sits at x&nbsp;5161. Between them the road runs through the Trollshaws, over the Misty Mountains by the High Pass and Goblin-town, down to the Carrock and Beorn’s Hall, through Mirkwood to Thranduil’s Halls, and out to Lake-town on the Long Lake beneath the mountain itself. Thirteen of the fifteen places fall on that line.',
            'The other two sit well off it, and both belong to the parts of the story Bilbo never saw. <strong>Mount Gundabad</strong> is far to the north, where the goblin host mustered before the Battle of Five Armies. <strong>Dol Guldur</strong> is far to the south in Mirkwood, where the White Council struck while the dwarves were still on the road — the errand that takes Gandalf away from the company for much of the book.',
            'Every event here is dated to Third Age 2941, the single year the quest occupies. For the deep past of these same lands, see <a href="/silmarillion-map">The Silmarillion on the map</a>; for all 128 places across every book, see the <a href="/places/">full gazetteer</a>.'
        ]
    },
    {
        cat: 'silmarillion',
        slug: 'silmarillion-map',
        journey: null,
        title: 'The Silmarillion Map — Elder Days on the Middle-earth Map',
        description: 'The Silmarillion on a map of Middle-earth: 13 places from Cuiviénen to the Second Age forges of the Rings of Power, and why Beleriand lies drowned.',
        h1: 'The Silmarillion on the map of Middle-earth',
        standfirst: 'The widest spread of any book here — from the far eastern shore where the Elves first woke, to an island in the western sea that by the Third Age no longer existed.',
        prose: [
            'These are the places from <em>The Silmarillion</em> and the elder days that this map can show. You can <a href="/?book=silmarillion">open the map with only these places</a> marked, or find them among the rest in the <a href="/places/">full gazetteer</a>.',
            'One thing is worth saying plainly, because it explains why the list is short. This is a <strong>Third Age map</strong>. Beleriand — the stage for almost all of <em>The Silmarillion</em>, with Doriath, Gondolin, Nargothrond and the rest — lay west of the Blue Mountains, and was broken and drowned in the War of Wrath at the First Age’s end. It is not off to one side of this map; it is under the sea beyond its western edge. What survived are peaks: the map carries <a href="/?fly=1202,752&amp;event=Himling%20%E2%80%94%20Remnant%20of%20Beleriand">Himling</a>, once Himring where Maedhros held his fortress, and <a href="/?fly=747,874&amp;event=Tol%20Fuin%20%E2%80%94%20Remnant%20of%20Dorthonion">Tol Fuin</a>, all that is left above water of Dorthonion. Both are filed under Appendices rather than here.',
            'What does fall inside the map spans the whole legendarium, edge to edge. <strong>Cuiviénen</strong>, where the Elves awoke, sits at x&nbsp;7091, at the far eastern limit of the parchment; the <strong>Meneltarma</strong> of Númenor sits at x&nbsp;237, out in the western sea. Between them: Durin waking at <strong>Khazad-dûm</strong>, the Dwarven cities of <strong>Ered Luin</strong>, the founding of <strong>Lindon</strong> and the <strong>Grey Havens</strong> after Beleriand’s ruin, the forging of the Rings in <strong>Eregion</strong> and the One in <strong>Mount Doom</strong> &mdash; the Second Age story that <em>The Rings of Power</em> series dramatises, mapped season by season on the <a href="/rings-of-power-map">Rings of Power map</a> &mdash; the raising of <strong>Barad-dûr</strong>, the Corsair haven at <strong>Umbar</strong>, the Last Alliance on <strong>Dagorlad</strong>, and the loss of the Ring at the <strong>Gladden Fields</strong>.',
            'It is the only book on this map whose events run through all three Ages — which is the point of it. For the Third Age story that grows out of these events, start with <a href="/hobbit-map">The Hobbit</a> or open the <a href="/">full map</a>.'
        ]
    }
];

function buildBookPages() {
    const built = [];
    for (const page of BOOK_PAGES) {
        const items = PLACES.filter(pl => pl.events.some(e => e.category === page.cat));
        const eras = ERA_ORDER.filter(era => items.some(pl => pl.events[0].era === era));
        const multiAge = eras.length > 1;

        const tables = multiAge
            ? eras.map(era => {
                  const group = items.filter(pl => pl.events[0].era === era);
                  return `        <h2><span class="num">${group.length} place${group.length === 1 ? '' : 's'}</span>${esc(ERA_NAMES[era])}</h2>\n` +
                         placeList(group, { showBook: false });
              }).join('\n\n')
            : `        <h2><span class="num">${items.length} places</span>Every place, in order</h2>\n` +
              placeList(items, { showBook: false });

        const mapLink = `/?book=${page.cat}` + (page.journey ? `&journey=${page.journey}` : '');
        const yearsNote = multiAge
            ? `${eras.map(e => ERA_NAMES[e]).join(', ')}`
            : `${ERA_NAMES[items[0].events[0].era]} ${items[0].events[0].year}`;

        const jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'CollectionPage',
            name: page.title,
            description: page.description,
            url: `${SITE}/${page.slug}`,
            isPartOf: { '@type': 'WebSite', name: 'Middle-earth Interactive Map', url: `${SITE}/` },
            about: { '@type': 'Book', name: CATEGORY_LABELS[page.cat], author: { '@type': 'Person', name: 'J. R. R. Tolkien' } },
            mainEntity: {
                '@type': 'ItemList',
                numberOfItems: items.length,
                itemListElement: items.map((pl, i) => ({
                    '@type': 'ListItem',
                    position: i + 1,
                    name: pl.name,
                    url: `${SITE}${pagePathFor(pl)}`
                }))
            }
        };

        const body = page.prose.map(par => `        <p>${par}</p>`).join('\n\n') +
                     '\n\n' + tables;

        fs.writeFileSync(`${page.slug}.html`, layout({
            title: page.title,
            description: page.description,
            canonical: `/${page.slug}`,
            h1: page.h1,
            standfirst: page.standfirst,
            byline: `${items.length} places &middot; ${yearsNote} &middot; <a href="${esc(mapLink)}">show these on the map</a>`,
            body,
            jsonLd,
            activeNav: 'places'
        }));
        built.push({ slug: page.slug, count: items.length });
    }
    return built;
}

// ── A3: hand-written additions for places that searchers ask about ───────
/* data.js holds one short description per event, shared with the map popups,
   so it stays short. A handful of places draw far more searches than that
   can answer — Khazad-dûm and Eregion took off when The Rings of Power's
   third season (set in the Second Age) premiered in November 2026. These
   entries give such a place its own title, meta description and extra
   sections without touching the popup text. Paragraphs are raw HTML. */
const PLACE_EXTRAS = {
    'khazad-dum': {
        title: 'Khazad-dûm: Map and History of the Dwarf Kingdom of Moria',
        description: 'Where Khazad-dûm lies beneath the Misty Mountains, its Second Age height beside Eregion, and how the greatest Dwarf kingdom became Moria.',
        sections: [
            {
                h2: 'Where is Khazad-dûm?',
                paras: [
                    'Khazad-dûm, the Dwarrowdelf, lies under the middle of the Misty Mountains, beneath three great peaks: <a href="/places/caradhras/">Caradhras</a>, <a href="/places/celebdil/">Celebdil</a> and <a href="/places/fanuidhol/">Fanuidhol</a> &mdash; Barazinbar, Zirakzigil and Bundushathûr in the Dwarves’ own tongue. Its halls ran right through the range. The East-gate opened onto Dimrill Dale and the Mirrormere, where Durin first looked into the water; the West-gate, the <a href="/places/doors-of-durin/">Doors of Durin</a>, faced the Elven land of <a href="/places/eregion/">Eregion</a>.',
                    'On this map it sits at x&nbsp;4000, y&nbsp;1490, east of the Shire and almost directly south of Rivendell. <a href="/?fly=4000,1490&amp;event=Khazad-d%C3%BBm%20%E2%80%94%20The%20Awakening%20of%20Durin">Open it on the interactive map</a> to see how the mountains divide Eriador from the Vale of Anduin, and why a road under them mattered.'
                ]
            },
            {
                h2: 'Khazad-dûm in the Second Age',
                paras: [
                    'The Second Age was Khazad-dûm’s height. Mithril, found nowhere else in the world, made it the wealthiest of the Dwarf kingdoms, and that wealth drew the Noldor to settle in Eregion at its doors around Second Age 750. What followed was the closest friendship Elves and Dwarves ever had. The West-gate itself records it: <em>“I, Narvi, made them. Celebrimbor of Hollin drew these signs.”</em>',
                    'Durin’s line held one of the Seven Rings &mdash; the Dwarves of Durin’s house said it was given to Durin III by the Elven-smiths themselves, not by Sauron. When Sauron overran Eregion in Second Age 1697, the Dwarves of Khazad-dûm came out to fight beside Elrond’s forces, then withdrew and shut their doors. This is the era in which Amazon’s series <em>The Rings of Power</em> is set.'
                ]
            },
            {
                h2: 'From Khazad-dûm to Moria',
                paras: [
                    'In Third Age 1980 the Dwarves, delving ever deeper for mithril beneath Barazinbar, woke a Balrog that had hidden there since the end of the First Age. It slew Durin VI and, a year later, his son Náin I, and the Dwarves fled. From then on the Elves called the place Moria, the Black Pit. Balin led a colony back in Third Age 2989; it was destroyed within five years.',
                    'In January 3019 the Fellowship passed through it from west to east, and Gandalf fell with the Balrog at the Bridge of Khazad-dûm. The <a href="/places/moria/">Moria page</a> follows that crossing.'
                ]
            }
        ],
        rop: [
            'Khazad-dûm is one of the few places in all three seasons. In season 1 Elrond comes to Prince Durin IV and Disa for help, and the Dwarves’ discovery of mithril sets the plot moving. In season 2 King Durin III is consumed by greed through his Dwarven ring, and digs until he wakes the Balrog. Season 3 turns on the rings themselves: Durin IV locks them away, and his elder brother Thráin, secretly working with Sauron, takes the throne from him by trial by combat.',
            'Tolkien’s Khazad-dûm stays at the height of its power right through the Second Age. Durin III did hold one of the Seven, but the Balrog did not wake until Third Age 1980. The series moves that disaster thousands of years earlier.'
        ]
    },
    'eregion': {
        title: 'Eregion Map: Where the Rings of Power Were Forged',
        description: 'Where Eregion (Hollin) lies on the map of Middle-earth: the Elven-smiths’ realm at Moria’s West-gate, where Celebrimbor forged the Rings of Power.',
        sections: [
            {
                h2: 'Where is Eregion?',
                paras: [
                    'Eregion &mdash; Hollin in the Common Speech, named for its holly trees &mdash; lies in eastern Eriador, against the western feet of the Misty Mountains. Its eastern edge is the West-gate of <a href="/places/khazad-dum/">Khazad-dûm</a>, the <a href="/places/doors-of-durin/">Doors of Durin</a>; <a href="/places/rivendell/">Rivendell</a> lies to its north. Its chief city was Ost-in-Edhil, the Fortress of the Elves.',
                    'On this map it sits at x&nbsp;3885, y&nbsp;1520, just west of the mountains. <a href="/?fly=3885,1520&amp;event=Eregion%20%E2%80%94%20The%20Rings%20of%20Power">Open it on the interactive map</a> to see how close the Elven-smiths lived to the Dwarves of Khazad-dûm, and how far Mount Doom lies to the south-east.'
                ]
            },
            {
                h2: 'Eregion in the Second Age',
                paras: [
                    'The Noldor founded Eregion around Second Age 750, drawn by the mithril of Khazad-dûm. Its lord was Celebrimbor, grandson of Fëanor, and its greatest smiths formed the Gwaith-i-Mírdain, the People of the Jewel-smiths. Around 1200 Sauron came to them in fair form as Annatar, the Lord of Gifts, and taught them. By about 1500 they had begun forging the Rings of Power.',
                    'Celebrimbor made the Three alone, without Sauron’s hand, and finished them around 1590. About 1600 Sauron forged the <a href="/places/mount-doom/">One Ring in Mount Doom</a>, and the moment he put it on the Elves knew him. The War of the Elves and Sauron began in 1693. In 1697 Eregion was laid waste and Celebrimbor slain; the Dwarves shut the gates of Khazad-dûm, and Elrond led the survivors north to found Rivendell. That war is where the third season of <em>The Rings of Power</em> picks up.'
                ]
            },
            {
                h2: 'Hollin in the Third Age',
                paras: [
                    'Eregion never recovered. By the time of <em>The Lord of the Rings</em> it was empty country, with only the holly trees and broken stones to show the Elves had lived there. The Fellowship crossed it in January 3019; Legolas heard the stones lament the Elves who made them, and flocks of crebain spied on the company from above. After the snow drove them off Caradhras, they turned to the old West-gate that Eregion and Khazad-dûm had built together.'
                ]
            }
        ],
        rop: [
            'Eregion is the heart of the first two seasons. In season 1 Elrond brings Celebrimbor to build a great forge there, and the three Elven rings are made. In season 2 Sauron, as Annatar, works beside Celebrimbor on the Seven and the Nine, and the season ends with the siege of Eregion and Celebrimbor’s death. The realm does not appear in season 3.',
            'The show reverses Tolkien’s order. In the books the Three were made last, by Celebrimbor alone, after Sauron had left Eregion. The series makes them first.'
        ]
    },
    'northern-waste': {
        title: 'Forodwaith Map: The Northern Waste of Middle-earth',
        description: 'Where Forodwaith, the Northern Waste, lies in Middle-earth: the frozen far north, where The Rings of Power opens with Galadriel’s hunt for Sauron.',
        h1: 'Forodwaith (the Northern Waste)',
        rop: [
            'Forodwaith is where <em>The Rings of Power</em> begins. Season 1 opens with Galadriel leading a company of Elves into the frozen north on Sauron’s trail. They find an abandoned fortress marked with his sign before her companions refuse to go further.',
            'The expedition is the show’s invention. Tolkien’s Galadriel distrusted Sauron, but the books give her no hunt for him in the north.'
        ]
    },
    'mirkwood': {
        rop: [
            'The Greenwood appears in season 3, when a Great Eagle carries Galadriel and Celeborn there from <a href="/places/mount-gundabad/">Gundabad</a>.',
            'In the Second Age the forest was still Greenwood the Great, home of the Silvan Elves. It did not darken into Mirkwood until Sauron settled at <a href="/places/dol-guldur/">Dol Guldur</a>, around Third Age 1050.'
        ]
    },
    'mount-gundabad': {
        title: 'Gundabad Map: Where Mount Gundabad Lies in Middle-earth',
        description: 'Where Mount Gundabad stands at the north end of the Misty Mountains: where Durin woke, later an Orc stronghold, and a Rings of Power season 3 setting.',
        h1: 'Mount Gundabad',
        sections: [
            {
                h2: 'Where is Gundabad?',
                paras: [
                    'Mount Gundabad rises at the far northern end of the <a href="/places/misty-mountains/">Misty Mountains</a>, where the range meets the Grey Mountains. Everything else in the Misty Mountains lies south of it. <a href="/places/rivendell/">Rivendell</a> and <a href="/places/khazad-dum/">Khazad-dûm</a> are far down the western side, and <a href="/places/erebor/">Erebor</a> lies a long march to the south-east, which is why an army from Gundabad could reach the Lonely Mountain at all.',
                    'On this map it sits at x&nbsp;3842, y&nbsp;447, close to the top edge of the parchment. <a href="{{map}}">Open it on the interactive map</a> to see how far north it is from everything else in the Misty Mountains.'
                ]
            },
            {
                h2: 'From Durin’s hall to an Orc-hold',
                paras: [
                    'In Tolkien’s later writings Gundabad is where Durin the Deathless, eldest of the Fathers of the Dwarves, first woke. That made it a sacred place to Durin’s Folk even after they made their great home at Khazad-dûm. The Orcs later took it, and the Dwarves never forgave them.',
                    'By the Third Age it was the chief stronghold of the Orcs of the north. In Third Age 2941 Bolg led the goblin host out of Gundabad to Erebor, which turned the standoff at the Lonely Mountain into the Battle of Five Armies.'
                ]
            }
        ],
        rop: [
            'Gundabad comes into the series in season 3. Its fourth episode is named after it. Galadriel and Arondir travel north to the Orc-hold and find Celeborn alive there as a captive. Sauron arrives soon after, Arondir is killed, and Galadriel and Celeborn escape on a Great Eagle.',
            'The captivity is the show’s invention. Tolkien gives Celeborn no imprisonment in the Second Age; he lived beside Galadriel through those years, in Eregion and then in Lórien.'
        ]
    },
    'dol-guldur': {
        title: 'Dol Guldur Map: Sauron’s Fortress in Southern Mirkwood',
        description: 'Where Dol Guldur stands on the map of Middle-earth: the Necromancer’s fortress on a hill in southern Mirkwood, across the Anduin from Lothlórien.',
        sections: [
            {
                h2: 'Where is Dol Guldur?',
                paras: [
                    'Dol Guldur stands in the south-west of <a href="/places/mirkwood/">Mirkwood</a>, on a bare hill once called Amon Lanc. Across the Great River to the west lies <a href="/places/lothlorien/">Lothlórien</a>, close enough that the two realms watched each other for centuries. <a href="/places/thranduil-s-halls/">Thranduil’s halls</a> are far to the north, on the other side of the forest.',
                    'On this map it sits at x&nbsp;4672, y&nbsp;1578. <a href="{{map}}">Open it on the interactive map</a> to see how near the Necromancer lived to Galadriel’s wood.'
                ]
            },
            {
                h2: 'A history of Dol Guldur',
                paras: [
                    'Amon Lanc was first a seat of the Silvan Elves under Oropher, Thranduil’s father, before they withdrew north into the forest. Around Third Age 1050 a shadow settled on the empty hill. The Wise called it the Necromancer and did not know at first that it was Sauron, returned in secret. From then on the Greenwood the Great darkened and became Mirkwood.',
                    'Gandalf went into Dol Guldur in disguise in 2850 and found Thráin there, dying, and learned the Necromancer’s name. In 2941 the White Council drove Sauron out, while Bilbo and the Dwarves were still on the road to Erebor. Sauron had expected this; he returned to Mordor openly, and three of the Nazgûl reoccupied Dol Guldur in 2951. After the Ring was destroyed, Galadriel led the Elves of Lórien across the Anduin and threw down its walls.'
                ]
            },
            {
                h2: 'Is Dol Guldur in The Rings of Power?',
                paras: [
                    'No. <em>The Rings of Power</em> is set in the Second Age, and Dol Guldur was not built until more than a thousand years into the Third. The series’ third season does visit the Greenwood itself, before its darkening. <a href="/places/mount-gundabad/">Gundabad</a>, <a href="/places/barad-dur/">Barad-dûr</a> and <a href="/places/khazad-dum/">Khazad-dûm</a> are the show’s fortresses.'
                ]
            }
        ]
    },
    'barad-dur': {
        title: 'Barad-dûr Map: Where Sauron’s Dark Tower Stands in Mordor',
        description: 'Where Barad-dûr stands in Mordor: Sauron’s Dark Tower on a spur of the Ash Mountains, built with the One Ring’s power, and his seat in Rings of Power.',
        sections: [
            {
                h2: 'Where is Barad-dûr?',
                paras: [
                    'Barad-dûr stands in the north-west of Mordor, on a great spur thrust south from the Ered Lithui, the Ash Mountains, over the plain of Gorgoroth. <a href="/places/mount-doom/">Mount Doom</a> lies to its west across the plain, joined to it by Sauron’s road. The <a href="/places/the-black-gate/">Black Gate</a> is to the north-west.',
                    'On this map it sits at x&nbsp;5613, y&nbsp;2466. <a href="{{map}}">Open it on the interactive map</a> to see the tower, the mountain and the gate together.'
                ]
            },
            {
                h2: 'The Dark Tower through the Ages',
                paras: [
                    'Sauron began the tower around Second Age 1000 and finished it with the power of the One Ring, which is why it could not be wholly destroyed while the Ring survived. The Last Alliance of Elves and Men besieged it for seven years, from 3434 to 3441, until Sauron came out and was overthrown on the slopes of Mount Doom. The tower was pulled down, but its foundations remained.',
                    'Sauron rebuilt it after he returned to Mordor in Third Age 2951. When the Ring was destroyed on 25 March 3019, the Dark Tower fell.'
                ]
            }
        ],
        rop: [
            'Barad-dûr is Sauron’s seat in season 3. It is where he gives rings to Men, where Celeborn is brought as a prisoner, and where, in the finale, he proclaims the One Ring.',
            'The show makes this happen much faster than Tolkien. In the books the tower took six hundred years to build, and Sauron had it long before the war with the Elves.'
        ]
    },
    'mount-doom': {
        title: 'Mount Doom Map: Where Orodruin and the Crack of Doom Lie',
        description: 'Where Mount Doom (Orodruin) stands in Mordor: where Sauron forged the One Ring and Frodo destroyed it, and how The Rings of Power reshapes its story.',
        h1: 'Mount Doom (Orodruin)',
        sections: [
            {
                h2: 'Where is Mount Doom?',
                paras: [
                    'Mount Doom, Orodruin in Sindarin, stands alone on the plateau of Gorgoroth in north-western Mordor. <a href="/places/barad-dur/">Barad-dûr</a> lies to its east, and the Sammath Naur, the Chambers of Fire, open in its side. The Crack of Doom is inside them.',
                    'On this map it sits at x&nbsp;5440, y&nbsp;2510. <a href="{{map}}">Open it on the interactive map</a> and turn on the Fellowship journeys to follow Frodo and Sam across Mordor to it.'
                ]
            }
        ],
        rop: [
            'Mount Doom is at the centre of seasons 1 and 3. In season 1 an Orc plot floods a chamber beneath it, and the eruption turns the Southlands into Mordor. In season 3 Sauron forges the One Ring in its fires.',
            'Two of those are inventions. In Tolkien, Mordor did not come from an eruption: it was Sauron’s land from about Second Age 1000, and Orodruin was already there. The show also has the Balrog of Khazad-dûm teach Sauron the mountain’s power. That has no basis in the books, where the Balrog lay hidden until it woke in Third Age 1980.'
        ]
    },
    'pelargir': {
        title: 'Pelargir Map: Gondor’s Great Port on the Anduin',
        description: 'Where Pelargir lies in Middle-earth: haven of the Faithful Númenóreans on the lower Anduin, later Gondor’s chief port and a Rings of Power setting.',
        sections: [
            {
                h2: 'Where is Pelargir?',
                paras: [
                    'Pelargir stands on the west bank of the lower Anduin in Lebennin, just above the point where the river Sirith flows into it, and some way up the Great River from its mouths at the Bay of Belfalas. Ships could sail upriver from the sea to its quays. That is how Aragorn brought the captured Corsair fleet up the Anduin to the <a href="/places/pelennor-fields/">Pelennor</a>.',
                    'On this map it sits at x&nbsp;4508, y&nbsp;3010. <a href="{{map}}">Open it on the interactive map</a> to see its place between <a href="/places/minas-tirith/">Minas Tirith</a> upriver and <a href="/places/umbar/">Umbar</a> far to the south.'
                ]
            },
            {
                h2: 'The haven of the Faithful',
                paras: [
                    'The Númenóreans built Pelargir in Second Age 2350, and it became the chief haven of the Faithful, the Númenóreans who stayed loyal to the Elves. That loyalty mattered when Númenor fell: the Faithful already had a home on these coasts when Elendil and his sons were washed up in Middle-earth, and Pelargir was part of the land that became Gondor. <a href="/places/umbar/">Umbar</a>, to the south, was the haven of the King’s Men who turned against the Elves, and the two ports stayed enemies long after.'
                ]
            }
        ],
        rop: [
            'Pelargir appears in seasons 2 and 3 as a Númenórean colony on the coast of Middle-earth. In season 2 Isildur makes his way there, and by the finale Kemen claims it as a Númenórean outpost. In season 3 Kemen turns it into a fortress and works the Southlanders as forced labour, cutting timber for Númenor’s armada. Theo leads a band of them to Mordor, where he takes one of the Nine Rings.',
            'The colony is close to Tolkien. Pelargir really was a Númenórean foundation of the Second Age, built by the Faithful.'
        ]
    },
    'umbar': {
        title: 'Umbar Map: Númenor’s Fortress and the Haven of the Corsairs',
        description: 'Where Umbar lies on the map of Middle-earth: the great southern harbour where Ar-Pharazôn’s army landed to humble Sauron, later the haven of the Corsairs.',
        sections: [
            {
                h2: 'Where is Umbar?',
                paras: [
                    'Umbar is a great natural harbour on the coast far south of Gondor, beyond Harondor and the mouths of the Anduin, on the edge of the lands of Harad. From there a fleet could strike north along the coast at Gondor, which is what the Corsairs did for most of the Third Age.',
                    'On this map it sits at x&nbsp;4204, y&nbsp;3995, near the bottom of the parchment. <a href="{{map}}">Open it on the interactive map</a> to see how far its ships had to sail to reach <a href="/places/pelargir/">Pelargir</a>.'
                ]
            },
            {
                h2: 'Ar-Pharazôn lands at Umbar',
                paras: [
                    'Umbar’s great moment in the Second Age came in 3261. Ar-Pharazôn, the last king of Númenor, landed there with an army so vast that Sauron’s own forces deserted him. Sauron came down to Umbar and gave himself up. Pharazôn took him back to Númenor as a hostage, which is exactly what Sauron wanted: within fifty years he had corrupted the island and brought about its <a href="/places/meneltarma/">Downfall</a>.'
                ]
            }
        ],
        rop: [
            'Umbar appears at the end of season 3. The Númenórean army lands there in the finale and marches inland to camp near Mordor, and Sauron surrenders to Pharazôn.',
            'This is one of the places where the show follows Tolkien closely. The landing at Umbar and Sauron’s surrender to Ar-Pharazôn are straight from the Akallabêth.'
        ]
    },
    'rivendell': {
        title: 'Rivendell Map: Where Elrond’s Hidden Valley Lies',
        description: 'Where Rivendell (Imladris) lies in Middle-earth: Elrond’s hidden valley west of the Misty Mountains, founded after Eregion fell in the Second Age.',
        sections: [
            {
                h2: 'Where is Rivendell?',
                paras: [
                    'Rivendell, Imladris in Sindarin, is a deep valley at the western foot of the <a href="/places/misty-mountains/">Misty Mountains</a>, above the River Bruinen. The road east from the Shire crosses the <a href="/places/ford-of-bruinen/">Ford of Bruinen</a> just below it. <a href="/places/eregion/">Eregion</a> and <a href="/places/khazad-dum/">Khazad-dûm</a> are to the south.',
                    'On this map it sits at x&nbsp;3922, y&nbsp;1096. <a href="{{map}}">Open it on the interactive map</a> to follow the road from <a href="/places/bag-end/">Bag End</a> to its door.'
                ]
            },
            {
                h2: 'Founded in the Second Age',
                paras: [
                    'Rivendell began as a refuge. When Sauron overran Eregion in Second Age 1697, Elrond gathered the survivors and led them north into this hidden valley. It held out through the rest of the war and became the Last Homely House, where Bilbo rested, where the Fellowship was formed, and where Elrond lived until he sailed from the <a href="/places/the-grey-havens/">Grey Havens</a>.'
                ]
            }
        ],
        rop: [
            'Rivendell enters the series at the close of season 2, when the survivors of Eregion find a valley north of the ruined city. In season 3 it is an Elven refuge protected by the Rings of Power, and Galadriel is there at the season’s start.'
        ]
    },
    'forlindon': {
        title: 'Lindon Map: Gil-galad’s Elven Realm by the Blue Mountains',
        description: 'Where Lindon lies in Middle-earth: Gil-galad’s Elven kingdom west of the Blue Mountains, split by the Gulf of Lune, and its role in The Rings of Power.',
        h1: 'Lindon (Forlindon)',
        sections: [
            {
                h2: 'Where is Lindon?',
                paras: [
                    'Lindon is the strip of land west of the <a href="/places/ered-luin/">Blue Mountains</a>, Ered Luin, on the far western edge of Middle-earth. The Gulf of Lune cuts it in two: Forlindon, northern Lindon, lies above the gulf and Harlindon below it. The <a href="/places/the-grey-havens/">Grey Havens</a>, Mithlond, stand at the head of the gulf where the River Lune runs into it.',
                    'This marker sits in Forlindon at x&nbsp;1872, y&nbsp;1008. <a href="{{map}}">Open it on the interactive map</a> to see the gulf and the mountains, and how close <a href="/places/the-shire/">the Shire</a> lies to the east.'
                ]
            },
            {
                h2: 'Gil-galad’s kingdom',
                paras: [
                    'Lindon is almost all that is left of Beleriand, the land of <em>The Silmarillion</em>, which sank at the end of the First Age. The Elves who stayed in Middle-earth gathered there under Gil-galad, the last High King of the Noldor. For the whole Second Age it was the strongest Elven realm in Middle-earth. Gil-galad’s message brought the Númenóreans of Tar-Minastir’s day into the war against Sauron. It ended when he marched out with Elendil in the Last Alliance and died on the slopes of Mount Doom.'
                ]
            }
        ],
        rop: [
            'Lindon is the first Elven realm the series shows. In season 1 it is Gil-galad’s capital, where Galadriel and Elrond return and where mithril is revealed as the Elves’ hope against their fading. Elrond comes back to warn Gil-galad in season 2. In season 3 Lindon is protected by the Elven rings, and Elrond persuades Gil-galad to seek Númenor’s help.'
        ]
    },
    'meneltarma': {
        title: 'Númenor Map: Where Númenor Lay West of Middle-earth',
        description: 'Where Númenor lay in the western sea, shown on the map of Middle-earth: the island kingdom of Men, its holy mountain the Meneltarma, and its fall.',
        h1: 'Númenor and the Meneltarma',
        sections: [
            {
                h2: 'Where was Númenor?',
                paras: [
                    'Númenor was an island in the Great Sea, far west of Middle-earth and closer to Valinor than to any mortal land. It was shaped like a five-pointed star, and the Meneltarma, the Pillar of the Heavens, stood at its centre. Its kings sailed east to the coasts of Middle-earth from ports like Rómenna, founding havens such as <a href="/places/pelargir/">Pelargir</a> and <a href="/places/umbar/">Umbar</a>.',
                    'This map is of the Third Age, when Númenor no longer existed, so the marker at x&nbsp;237, y&nbsp;3780 is placed out in the western sea where the island stood. <a href="{{map}}">Open it on the interactive map</a> to see how far its ships sailed to reach Middle-earth.'
                ]
            },
            {
                h2: 'The rise and fall of Númenor',
                paras: [
                    'The Valar raised Númenor from the sea in the Second Age as a gift to the Edain, the Men who had fought beside the Elves against Morgoth. Elros, Elrond’s brother, became its first king in Second Age 32. Over the next three thousand years it became the greatest realm of Men there has ever been. Its people also came to fear death and envy the Elves.',
                    'In 3262 Ar-Pharazôn brought Sauron back as a prisoner. Within fifty years Sauron ruled the king, and he persuaded him to sail against Valinor itself. In 3319 the island was cast into the sea. Only the Faithful, led by Elendil and his sons Isildur and Anárion, escaped to Middle-earth.'
                ]
            }
        ],
        rop: [
            'Númenor is a main setting in all three seasons. In season 1 Galadriel reaches it with Halbrand, and Queen Regent Míriel sends a force to Middle-earth. Season 2 follows its politics as Pharazôn takes the throne. In season 3 Pharazôn and Míriel marry, and the Númenórean armada sails for Middle-earth.',
            'The broad outline is Tolkien’s, but the show compresses the timeline. In the books Galadriel never went to Númenor, and the forging of the rings and Pharazôn’s reign were more than fifteen hundred years apart. The series puts them in the same lifetime.'
        ]
    },
    'sea-of-rhun': {
        title: 'Rhûn Map: The Sea of Rhûn and the Lands of the East',
        description: 'Where Rhûn lies in Middle-earth: the inland Sea of Rhûn and the Easterling lands beyond, where the Blue Wizards went and the Stranger goes in the show.',
        h1: 'Rhûn and the Sea of Rhûn',
        sections: [
            {
                h2: 'Where is Rhûn?',
                paras: [
                    'Rhûn simply means “the East”. It names the wide lands east of Mirkwood and Mordor, and the Sea of Rhûn is the great inland sea at their western edge. The River Running flows into it from <a href="/places/erebor/">Erebor</a> and the Long Lake, and wine-growing <a href="/places/dorwinion/">Dorwinion</a> lies on its north-western shore. Tolkien never mapped what lies beyond it.',
                    'On this map the sea sits at x&nbsp;6164, y&nbsp;1684. <a href="{{map}}">Open it on the interactive map</a> to see how far east it lies from the rest of the story.'
                ]
            }
        ],
        rop: [
            'Rhûn is the Stranger’s storyline. At the end of season 1 he resolves to go east. Season 2 follows him and Nori through its deserts and their confrontation with the Dark Wizard. Season 3 has Khamûl taking power there with a ring, Gandalf captured, and the Dark Wizard revealed as Pallando.',
            'Tolkien sends the Blue Wizards, Alatar and Pallando, into the East but says almost nothing of their fate. Khamûl, the Easterling among the Nazgûl, is named in <em>Unfinished Tales</em>. Gandalf himself did not arrive in Middle-earth until about a thousand years into the Third Age.'
        ]
    }
};

/* The places The Rings of Power uses, with the seasons each appears in. Every
   page here links to the rest, so a reader arriving from a search for one
   show location can walk the others; the season list is what the series
   shows, per its episode synopses, not what Tolkien wrote. */
const ROP_PLACES = [
    { slug: 'forlindon', label: 'Lindon', seasons: [1, 2, 3], group: 'elves',
      tolkien: 'Gil-galad’s kingdom west of the Blue Mountains, the strongest Elven realm of the Second Age.' },
    { slug: 'meneltarma', label: 'Númenor', seasons: [1, 2, 3], group: 'numenor',
      tolkien: 'The island kingdom of Men in the western sea. Sauron corrupted it from within, and it sank in Second Age 3319.' },
    { slug: 'khazad-dum', label: 'Khazad-dûm', seasons: [1, 2, 3], group: 'dwarves',
      tolkien: 'The great Dwarf kingdom, at its height in the Second Age. The Balrog did not wake until Third Age 1980.' },
    { slug: 'mount-doom', side: 'left', label: 'Mount Doom', seasons: [1, 3], group: 'sauron',
      tolkien: 'Where Sauron forged the One Ring, about Second Age 1600, after the Elven rings were made.' },
    { slug: 'eregion', side: 'left', label: 'Eregion', seasons: [1, 2], group: 'elves',
      tolkien: 'The Elven-smiths’ realm. Celebrimbor made the Three last, and alone; Sauron laid Eregion waste in 1697.' },
    { slug: 'sea-of-rhun', label: 'Rhûn', seasons: [2, 3], group: 'east',
      tolkien: 'The far East of the Easterlings. The Blue Wizards went there; Gandalf did not reach Middle-earth until the Third Age.' },
    { slug: 'pelargir', label: 'Pelargir', seasons: [2, 3], group: 'numenor',
      tolkien: 'Built in Second Age 2350 as the haven of the Faithful Númenóreans.' },
    { slug: 'rivendell', label: 'Rivendell', seasons: [2, 3], group: 'elves',
      tolkien: 'Founded by Elrond in Second Age 1697 as a refuge for the survivors of Eregion.' },
    { slug: 'mount-gundabad', label: 'Gundabad', seasons: [3], group: 'sauron',
      tolkien: 'Where Durin woke, later an Orc-hold. Tolkien gives Celeborn no captivity here.' },
    { slug: 'barad-dur', label: 'Barad-dûr', seasons: [3], group: 'sauron',
      tolkien: 'Sauron’s Dark Tower, begun about Second Age 1000 and finished with the One Ring’s power.' },
    { slug: 'umbar', label: 'Umbar', seasons: [3], group: 'numenor',
      tolkien: 'Ar-Pharazôn landed here in Second Age 3261 and Sauron surrendered to him, much as the show tells it.' },
    { slug: 'northern-waste', label: 'Forodwaith', seasons: [1], group: 'elves',
      tolkien: 'The frozen north. Galadriel’s hunt for Sauron here is the show’s invention.' },
    { slug: 'mirkwood', label: 'The Greenwood', seasons: [3], group: 'elves',
      tolkien: 'Greenwood the Great in the Second Age. It darkened into Mirkwood in the Third.' }
];

/* Groups colour the map's Rings of Power markers by storyline. */
const ROP_GROUPS = {
    elves: { label: 'Elven realms', color: '#6fa8c9' },
    dwarves: { label: 'Dwarves', color: '#c08a3e' },
    numenor: { label: 'Númenor and its havens', color: '#4f9a80' },
    sauron: { label: 'Sauron and the Orcs', color: '#b5432f' },
    east: { label: 'The East', color: '#9a74b4' }
};

/* The show's own region, with no Tolkien place of its own: on the map only,
   drawn hollow. Placed inside Mordor, which the Southlands become. */
const ROP_SHOW_ONLY = [
    { id: 'southlands', label: 'The Southlands', seasons: [1], group: 'sauron', px: 5250, py: 2760,
      link: '/rings-of-power-map#season-1',
      show: { 1: 'A land of Men watched over by Elves, home to Arondir, Bronwyn and the village of Tirharad. Mount Doom’s eruption buries it in ash at the end of season 1, and it becomes Mordor.' },
      tolkien: 'Invented for the show. Tolkien’s Mordor was Sauron’s land from about Second Age 1000, not made by an eruption.' }
];
const seasonLabel = s => (s.length > 1 ? 'seasons ' : 'season ') +
    (s.length > 2 ? `${s[0]}&ndash;${s[s.length - 1]}` : s.join(' and '));

// ── Rings of Power landing page ──────────────────────────────────────────
/* /rings-of-power-map answers the searches the series sends here: "rings of
   power map", "map of middle earth rings of power", "second age map" and
   "rings of power map vs lord of the rings map". It is built from ROP_PLACES
   and the season lists below, so a season added there shows up here, on the
   overview image (generate_rop_map.py) and on every show location's page.
   Season content follows the series' episode synopses; canon notes follow
   Tolkien. Keep the two apart: that contrast is what the page is for. */
const ROP_SEASONS = [
    {
        n: 1, aired: '1 September to 14 October 2022',
        intro: 'The first season sets up the world: the Elves hunting for Sauron, the Dwarves’ mithril, the Men of the Southlands, the island of Númenor, and a stranger who falls from the sky among the Harfoots.',
        places: [
            ['northern-waste', 'Forodwaith', 'The series opens in the frozen north, where Galadriel leads a company of Elves hunting for Sauron and finds a fortress marked with his sign.'],
            ['forlindon', 'Lindon', 'Gil-galad’s court. Galadriel returns from the north, and Elrond is sent to help Celebrimbor in Eregion.'],
            ['eregion', 'Eregion', 'Celebrimbor plans a great forge. At the season’s end the three Elven rings are made here.'],
            ['khazad-dum', 'Khazad-dûm', 'Elrond asks his friend Prince Durin IV for help, and the Dwarves’ new vein of mithril draws the Elves’ interest.'],
            ['meneltarma', 'Númenor', 'Galadriel and Halbrand reach the island, and Queen Regent Míriel sails with a force to the Southlands.'],
            ['mount-doom', 'The Southlands and Mount Doom', 'Arondir, Bronwyn and the villagers of Tirharad face Adar’s Orcs. The eruption of Mount Doom buries the Southlands in ash, and they become Mordor.']
        ]
    },
    {
        n: 2, aired: '29 August to 3 October 2024',
        intro: 'The second season is the forging of the Rings and the fall of Eregion. It also opens two new fronts: Rhûn in the east, and the Númenórean colony at Pelargir.',
        places: [
            ['eregion', 'Eregion', 'Sauron, disguised as Annatar, works beside Celebrimbor on the Seven and the Nine. Adar’s Orcs besiege the city, and Celebrimbor is killed.'],
            ['khazad-dum', 'Khazad-dûm', 'King Durin III is consumed by his Dwarven ring and digs until he wakes the Balrog.'],
            ['meneltarma', 'Númenor', 'Pharazôn takes the throne from Míriel, and the island turns against the Elves.'],
            ['sea-of-rhun', 'Rhûn', 'The Stranger and the Harfoots cross Rhûn’s deserts, meet Tom Bombadil, and confront the Dark Wizard.'],
            ['pelargir', 'Pelargir', 'Isildur makes his way to this old Númenórean colony, and Kemen claims it as an outpost.'],
            ['forlindon', 'Lindon', 'Elrond returns to Gil-galad to warn him of the danger in Eregion.'],
            ['rivendell', 'Rivendell', 'At the season’s close, Eregion’s survivors find a hidden valley to the north.']
        ]
    },
    {
        n: 3, aired: '11 to 24 November 2026',
        intro: 'The third season is the forging of the One Ring. It moves the story north to Gundabad, east to Barad-dûr, and ends with Númenor’s army landing at Umbar.',
        places: [
            ['khazad-dum', 'Khazad-dûm', 'Durin IV locks the Dwarven rings away. His elder brother Thráin, secretly in league with Sauron, wins the throne by trial by combat, and Durin is imprisoned, then banished.'],
            ['mount-gundabad', 'Gundabad', 'Galadriel and Arondir go north to rescue Maitalle, the last Elven-smith, and find instead that she is dead and Celeborn is alive. Arondir is killed by Theo, now a Ringwraith, and Galadriel and Celeborn escape on a Great Eagle.'],
            ['mirkwood', 'The Greenwood', 'The Eagle carries Galadriel and Celeborn to the Greenwood, long before it darkened into Mirkwood.'],
            ['barad-dur', 'Barad-dûr', 'Sauron’s seat. He gives rings to Khamûl and Theo here, holds Celeborn prisoner, and in the finale proclaims the One Ring.'],
            ['mount-doom', 'Mount Doom', 'Sauron forges the One Ring in its fires.'],
            ['sea-of-rhun', 'Rhûn', 'Khamûl takes power with a ring, Gandalf is captured, and the Dark Wizard is revealed as Pallando.'],
            ['meneltarma', 'Númenor', 'Pharazôn and Míriel marry, and the Númenórean armada sails for Middle-earth.'],
            ['forlindon', 'Lindon', 'Protected by the Elven rings. Elrond persuades Gil-galad to seek Númenor’s help.'],
            ['rivendell', 'Rivendell', 'Elrond’s new refuge, protected by the rings. Galadriel and Arondir defend it as the season opens.'],
            ['pelargir', 'Pelargir', 'Kemen works the Southlanders as forced labour for the armada. Theo leads some of them to Mordor and takes one of the Nine Rings.'],
            ['umbar', 'Umbar', 'The Númenórean army lands here in the finale, and Sauron surrenders to Pharazôn.']
        ]
    }
];

/* Second Age (the show) beside the Third Age (The Lord of the Rings): the
   comparison people search for as "rings of power map vs lord of the rings
   map". Canon dates throughout. */
const AGE_COMPARE = [
    ['Númenor', 'An island kingdom in the western sea, the greatest realm of Men.', 'Gone. It sank in Second Age 3319.', 'meneltarma'],
    ['Eregion', 'The Elven-smiths’ realm, where the Rings of Power were made.', 'Hollin: empty country and broken stones. Sauron laid it waste in 1697.', 'eregion'],
    ['Khazad-dûm', 'The greatest Dwarf kingdom, at the height of its wealth.', 'Moria, the Black Pit, abandoned since the Balrog woke in Third Age 1980.', 'khazad-dum'],
    ['The Greenwood', 'Greenwood the Great, the forest of the Silvan Elves.', 'Mirkwood, darkened by Sauron from Dol Guldur.', 'mirkwood'],
    ['Mordor', 'Sauron’s realm from about Second Age 1000; in the show, born when Mount Doom buries the Southlands.', 'Sauron’s realm again, guarded by the Black Gate.', 'barad-dur'],
    ['Gondor and Arnor', 'Not yet founded. Pelargir and Umbar are Númenórean havens on the coast.', 'The two kingdoms of Elendil’s heirs, founded after Númenor fell.', null],
    ['Rivendell', 'Founded by Elrond in Second Age 1697, as Eregion fell.', 'The Last Homely House, where the Fellowship is formed.', 'rivendell'],
    ['The Shire', 'Not yet settled. The show’s Harfoots wander the wild lands to the east.', 'The hobbits’ home since Third Age 1601.', 'the-shire'],
    ['Lindon', 'Gil-galad’s kingdom, the strongest Elven realm in Middle-earth.', 'Still Elvish, but emptying as the Elves sail from the Grey Havens.', 'forlindon']
];

const ROP_FAQ = [
    ['Is this an official Rings of Power map?',
     'No. It is an unofficial fan resource. The show’s locations are placed on a parchment map of Middle-earth where Tolkien puts them, and each place page sets what the series shows beside what the books say.'],
    ['Where is Númenor on the map?',
     'Far out in the western sea, beyond the map’s left edge in most versions. This map marks it at the bottom-left, where the island stood before it sank at the end of the Second Age. Maps of The Lord of the Rings leave it out because by then it no longer existed.'],
    ['Is Khazad-dûm the same as Moria?',
     'Yes. Khazad-dûm is the Dwarves’ own name for their kingdom under the Misty Mountains. The Elves called it Moria, the Black Pit, after the Dwarves woke a Balrog and fled in Third Age 1980. The Rings of Power shows it in its Second Age glory, as Khazad-dûm.'],
    ['Where are the Southlands in The Rings of Power?',
     'The Southlands are the show’s own invention: the land of Men that Mount Doom’s eruption turns into Mordor at the end of season 1. Tirharad, Bronwyn and Arondir’s village, is invented too. In Tolkien, Mordor was Sauron’s land from about Second Age 1000 and was not made by an eruption.'],
    ['Where were the Rings of Power forged?',
     'The Three, the Seven and the Nine were made in Eregion, beside the West-gate of Khazad-dûm. The One Ring was forged by Sauron in Mount Doom, in Mordor.'],
    ['How far is Eregion from Khazad-dûm?',
     'They were neighbours. Eregion’s eastern border was the West-gate of Khazad-dûm, the Doors of Durin, so Elves and Dwarves could walk between them. That closeness is why the Elven-smiths settled there.'],
    ['Does the show follow Tolkien’s geography?',
     'Mostly. Lindon, Eregion, Khazad-dûm, Númenor, Pelargir, Umbar, Rhûn and Gundabad all sit where Tolkien put them. The main changes are the invented Southlands, Tom Bombadil living in Rhûn rather than the Old Forest, and a much shorter timeline: events Tolkien spread across three thousand years happen within a few lifetimes.']
];

/* rop-data.js feeds the map's Rings of Power view (?layer=rop) from the same
   lists as the landing page, so the two cannot drift apart. A place's season
   list must match the seasons whose lists name it; the build stops if not. */
function buildRopData() {
    const placeBySlug = Object.fromEntries(PLACES.map(pl => [pl.slug, pl]));
    const known = new Set(ROP_PLACES.map(r => r.slug));
    ROP_SEASONS.forEach(s => s.places.forEach(([slug]) => {
        if (!known.has(slug)) throw new Error(`season ${s.n} names ${slug}, which is not in ROP_PLACES`);
    }));
    const items = ROP_PLACES.map(r => {
        const pl = placeBySlug[r.slug];
        if (!pl) throw new Error(`ROP_PLACES names ${r.slug}, which has no place page`);
        const show = {};
        ROP_SEASONS.forEach(s => {
            const hit = s.places.find(([slug]) => slug === r.slug);
            if (hit) show[s.n] = hit[2];
        });
        const listed = Object.keys(show).map(Number);
        if (listed.join() !== r.seasons.join()) {
            throw new Error(`${r.slug}: ROP_PLACES says seasons ${r.seasons}, season lists say ${listed}`);
        }
        if (!ROP_GROUPS[r.group]) throw new Error(`${r.slug}: unknown group ${r.group}`);
        const e = pl.events[0];
        return { id: r.slug, label: r.label, seasons: r.seasons, group: r.group, side: r.side || 'right',
                 px: e.px, py: e.py, link: `/places/${r.slug}/`, show, tolkien: r.tolkien };
    });
    ROP_SHOW_ONLY.forEach(x => items.push({ ...x, showOnly: true }));
    const out = {
        groups: ROP_GROUPS,
        seasons: ROP_SEASONS.map(s => ({ n: s.n, aired: s.aired })),
        places: items
    };
    fs.writeFileSync('rop-data.js',
        '// Generated by build_pages.js — the map\'s Rings of Power view (?layer=rop).\n' +
        'const ROP_DATA = ' + JSON.stringify(out) + ';\n');
    return items.length;
}

function buildRopPage() {
    const slug = 'rings-of-power-map';
    const title = 'Rings of Power Map: Every Location on the Middle-earth Map';
    const description = 'An unofficial Rings of Power map of Middle-earth: every location in seasons 1–3, where each lies, and how the Second Age differs from Lord of the Rings.';
    const placeBySlug = Object.fromEntries(PLACES.map(pl => [pl.slug, pl]));
    const thumbOf = s => `/assets/thumbs/${placeBySlug[s].events[0].id}.jpg`;

    const row = n => ([s, label, line]) => {
        const href = `/places/${s}/`;
        return `                <li class="place-row">
                    <a class="place-thumb" href="${href}" tabindex="-1" aria-hidden="true"><img src="${thumbOf(s)}" width="144" height="81" loading="lazy" alt=""></a>
                    <div class="place-body">
                        <a class="place-name" href="${href}">${esc(label)}</a>
                        <p class="place-snippet">${esc(line)}</p>
                    </div>
                    <div class="place-meta">
                        <span class="place-date"><a href="/?layer=rop&amp;season=${n}&amp;place=${s}">show on the map</a></span>
                    </div>
                </li>`;
    };

    const seasons = ROP_SEASONS.map(season => `        <section id="season-${season.n}">
        <h2><span class="num">${season.places.length} places</span>Season ${season.n} locations</h2>
        <p><em>Aired ${esc(season.aired)}.</em> ${esc(season.intro)} <a href="/?layer=rop&amp;season=${season.n}">See season ${season.n} on the interactive map</a>.</p>
        <ul class="place-list">
${season.places.map(row(season.n)).join('\n')}
        </ul>
        </section>`).join('\n\n');

    const allRows = ROP_PLACES.map(r => `            <li><a href="/places/${r.slug}/">${esc(r.label)}</a> &mdash; ${seasonLabel(r.seasons)}</li>`).join('\n');

    const compare = `        <div class="table-wrap">
            <table>
                <thead><tr><th>Place</th><th>Second Age (<em>The Rings of Power</em>)</th><th>Third Age (<em>The Lord of the Rings</em>)</th></tr></thead>
                <tbody>
${AGE_COMPARE.map(([name, sa, ta, s]) => `                    <tr><th>${s ? `<a href="/places/${s}/">${esc(name)}</a>` : esc(name)}</th><td>${esc(sa)}</td><td>${esc(ta)}</td></tr>`).join('\n')}
                </tbody>
            </table>
        </div>`;

    const faq = ROP_FAQ.map(([q, a]) => `        <h3>${esc(q)}</h3>\n        <p>${esc(a)}</p>`).join('\n\n');

    const body = `        <figure>
            <a href="/assets/rings-of-power-map.jpg"><img src="/assets/rings-of-power-map.jpg" width="1600" height="914" alt="Map of Middle-earth marking the locations of The Rings of Power: Lindon, Númenor, Eregion, Khazad-dûm, Rivendell, Gundabad, the Greenwood, Rhûn, Barad-dûr, Mount Doom, the Southlands, Pelargir, Umbar and Forodwaith"></a>
            <figcaption>The locations of <em>The Rings of Power</em> on the parchment map of Middle-earth. The hollow marker is the Southlands, a region the show invented. <a href="/?layer=rop">Open the Rings of Power view of the interactive map</a> to filter by season, zoom in, or switch to the satellite view.</figcaption>
        </figure>

        <p><em>The Rings of Power</em> is set in the Second Age of Middle-earth, thousands of years before <em>The Hobbit</em> and <em>The Lord of the Rings</em>. The land is almost the same shape: Beleriand had already sunk at the end of the First Age, so the coast is the one on every Lord of the Rings map. What is different is who lives on it. Númenor still stands in the western sea, the Elves of Eregion are forging rings beside the Dwarves of Khazad-dûm, and Gondor, Rohan and the Shire do not exist yet.</p>

        <p>This page places every location in the series on a map of Middle-earth, season by season. Each one links to its own page, which explains where it lies and sets what the show does beside what Tolkien wrote. This is an unofficial fan resource, not affiliated with Amazon or the Tolkien Estate.</p>

        <h2>Every Rings of Power location</h2>
        <ul>
${allRows}
        </ul>

${seasons}

        <h2>Rings of Power map vs Lord of the Rings map</h2>
        <p>The show and the books share one map, but the Second Age and the Third Age look very different on it. Here is what changes at the places the series visits.</p>
${compare}

        <h2>Places the show invents</h2>
        <p>Most of the series happens in places Tolkien named. A few are its own:</p>
        <ul>
            <li><strong>The Southlands</strong> &mdash; a land of Men watched over by Elves, which Mount Doom’s eruption turns into Mordor at the end of season 1. Tolkien’s Mordor was Sauron’s from about Second Age 1000.</li>
            <li><strong>Tirharad</strong> &mdash; the Southlands village of Bronwyn and Theo.</li>
            <li><strong>Tom Bombadil in Rhûn</strong> &mdash; Bombadil is Tolkien’s, but he lives in the Old Forest by the Shire, not in the deserts of the east.</li>
            <li><strong>Celeborn’s captivity at Gundabad</strong> &mdash; season 3’s story. Tolkien gives Celeborn no imprisonment in the Second Age.</li>
        </ul>
        <p>The biggest change is time. Tolkien spreads the forging of the Rings, the fall of Eregion and the rise of Ar-Pharazôn across nearly two thousand years. The series compresses them into a few lifetimes, so Isildur is a young man while the Rings are being forged; in the books he was born some fifteen hundred years after Celebrimbor died.</p>

        <h2>Questions about the Rings of Power map</h2>
${faq}

        <p>For the elder days before the Second Age, see <a href="/silmarillion-map">The Silmarillion on the map</a>. For every place across all three Ages, see the <a href="/places/">full gazetteer</a>.</p>`;

    const listed = ROP_PLACES.map(r => [r.slug, r.label]);

    const jsonLd = [
        {
            '@context': 'https://schema.org',
            '@type': 'CollectionPage',
            name: title,
            description,
            url: `${SITE}/${slug}`,
            image: `${SITE}/assets/rings-of-power-map.jpg`,
            isPartOf: { '@type': 'WebSite', name: 'Middle-earth Interactive Map', url: `${SITE}/` },
            about: { '@type': 'TVSeries', name: 'The Lord of the Rings: The Rings of Power' },
            mainEntity: {
                '@type': 'ItemList',
                numberOfItems: listed.length,
                itemListElement: listed.map(([s, label], i) => ({
                    '@type': 'ListItem', position: i + 1, name: label, url: `${SITE}/places/${s}/`
                }))
            }
        },
        {
            '@context': 'https://schema.org',
            '@type': 'FAQPage',
            mainEntity: ROP_FAQ.map(([q, a]) => ({
                '@type': 'Question', name: q,
                acceptedAnswer: { '@type': 'Answer', text: a }
            }))
        }
    ];

    fs.writeFileSync(`${slug}.html`, layout({
        title,
        description,
        canonical: `/${slug}`,
        h1: 'The Rings of Power map of Middle-earth',
        standfirst: 'Every location in Amazon’s Second Age series, placed on the map of Middle-earth, from Lindon in the west to Rhûn in the east and Númenor out in the sea.',
        byline: `${listed.length} places &middot; seasons 1&ndash;3 &middot; <a href="#season-1">season 1</a> &middot; <a href="#season-2">season 2</a> &middot; <a href="#season-3">season 3</a>`,
        body,
        jsonLd,
        activeNav: 'places',
        ogImage: { url: `${SITE}/assets/rings-of-power-map.jpg`, width: 1600, height: 914,
                   alt: 'The locations of The Rings of Power marked on a parchment map of Middle-earth' }
    }));
    return { slug, count: listed.length };
}

// ── A3: one page per place ───────────────────────────────────────────────
function buildPlacePages() {
    const indexable = [];
    const noindexed = [];

    PLACES.forEach((place, i) => {
        const first = place.events[0];
        const extra = PLACE_EXTRAS[place.slug] || {};
        const pageTitle = extra.title || `${place.name} — Map of Middle-earth`;
        const pageDesc = extra.description || metaDescription(place.prose);
        const prev = PLACES[i - 1];
        const next = PLACES[i + 1];
        const indexed = isIndexable(place);
        const routes = journeysNear(first);
        const related = place.events.flatMap(e => relatedEvents(e))
            .filter(r => PLACE_BY_EVENT.get(r.event.id) !== place);
        const books = [...new Set(place.events.map(e => e.category))];
        const bookPage = BOOK_PAGES.find(b => books.includes(b.cat));

        const cropImg = `        <figure>
            <a href="${esc(mapUrl(first))}"><img src="/assets/crops/${place.slug}.jpg" width="640" height="360" loading="lazy" alt="${esc(place.name)} and its surroundings on the parchment map of Middle-earth"></a>
            <figcaption>${esc(place.name)} on the parchment map. <a href="${esc(mapUrl(first))}">Open this spot on the interactive map</a> to pan, zoom or switch to the satellite view.</figcaption>
        </figure>`;

        /* One section per event at this place. Nine places carry two. */
        const eventSections = place.events.map(evt => {
            const ev = eventName(evt);
            const heading = place.events.length > 1
                ? `        <h2>${esc(ev || dateLabel(evt))}<span class="event-date">${esc(dateLabel(evt))}</span></h2>\n`
                : '';
            const figures = evt.characters && evt.characters.trim()
                ? `        <p class="event-figures"><strong>Figures:</strong> ${esc(evt.characters)}</p>\n`
                : '';
            return heading + `        <p>${esc(evt.description)}</p>\n` + figures;
        }).join('\n');

        const fillMap = par => par.replace(/\{\{map\}\}/g, esc(mapUrl(first)));
        const rop = ROP_PLACES.find(r => r.slug === place.slug);
        const ropShort = rop ? rop.label : place.name;
        const allSections = [...(extra.sections || [])];
        if (extra.rop) allSections.push({ h2: `${ropShort} in The Rings of Power`, paras: extra.rop });
        const extraSections = allSections.map(sec =>
            `        <h2>${esc(sec.h2)}</h2>\n` +
            sec.paras.map(par => `        <p>${fillMap(par)}</p>`).join('\n\n')
        ).join('\n\n');

        const ropBlock = rop ? `        <h2>Rings of Power locations on the map</h2>
        <p>Where the places in Amazon’s <em>The Rings of Power</em> lie, with the seasons each appears in. See them all together, season by season, on the <a href="/rings-of-power-map">Rings of Power map</a>, or <a href="/?layer=rop&amp;place=${place.slug}">open this place in the map’s Rings of Power view</a>. This is an unofficial fan resource; each page sets the show beside what Tolkien wrote.</p>
        <ul>
${ROP_PLACES.filter(r => r !== rop).map(r => `            <li><a href="/places/${r.slug}/">${esc(r.label)}</a> &mdash; ${seasonLabel(r.seasons)}</li>`).join('\n')}
        </ul>` : '';

        const facts = `        <div class="table-wrap">
            <table>
                <tbody>
                    <tr><th>Place</th><td>${esc(place.name)}</td></tr>
                    <tr><th>Book${books.length > 1 ? 's' : ''}</th><td>${books.map(c => bookPage && bookPage.cat === c ? `<a href="/${bookPage.slug}">${esc(CATEGORY_LABELS[c])}</a>` : esc(CATEGORY_LABELS[c])).join(', ')}</td></tr>
                    <tr><th>Date${place.events.length > 1 ? 's' : ''}</th><td>${place.events.map(e => esc(dateLabel(e))).join(', ')}</td></tr>
                    <tr><th>Map x, y</th><td><code>${first.px}, ${first.py}</code></td></tr>
                </tbody>
            </table>
        </div>`;

        const relatedBlock = related.length ? `        <h2>What this connects to</h2>
        <ul>
${related.map(r => `            <li><a href="${esc(placeUrl(r.event))}">${esc(placeName(r.event))}</a> &mdash; ${esc(r.label)}${r.dir === 'from' ? ' (leading here)' : ''}</li>`).join('\n')}
        </ul>` : '';

        const routesBlock = routes.length ? `        <h2>Routes passing through</h2>
        <p>${routes.length === 1 ? 'One traced route runs' : `${routes.length} traced routes run`} within ${JOURNEY_NEAR_PX} map-pixels of here:</p>
        <ul>
${routes.map(k => `            <li><a href="/?journey=${k}&amp;fly=${first.px},${first.py}">${esc(JOURNEYS[k].label)}</a></li>`).join('\n')}
        </ul>` : '';

        const walk = `        <p class="page-walk">
${prev ? `            &#8592; <a href="${pagePathFor(prev)}">${esc(prev.name)}</a><br>` : ''}
${next ? `            <a href="${pagePathFor(next)}">${esc(next.name)}</a> &#8594;<br>` : ''}
            <a href="/places/">All ${PLACES.length} places</a> &middot; <a href="/">the map</a> &middot; <a href="/timeline.html">the timeline</a>
        </p>`;

        const jsonLd = [
            {
                '@context': 'https://schema.org',
                '@type': 'WebPage',
                name: pageTitle,
                description: pageDesc,
                url: `${SITE}${pagePathFor(place)}`,
                isPartOf: { '@type': 'WebSite', name: 'Middle-earth Interactive Map', url: `${SITE}/` },
                about: { '@type': 'Place', name: place.name, description: place.prose }
            },
            {
                '@context': 'https://schema.org',
                '@type': 'BreadcrumbList',
                itemListElement: [
                    { '@type': 'ListItem', position: 1, name: 'Map', item: `${SITE}/` },
                    { '@type': 'ListItem', position: 2, name: 'Places', item: `${SITE}/places/` },
                    { '@type': 'ListItem', position: 3, name: place.name }
                ]
            }
        ];

        // escape each name, then join with the entity — escaping the joined
        // string would turn "&middot;" into "&amp;middot;"
        const eventNames = place.events.map(e => eventName(e)).filter(Boolean).map(esc);
        const body = [cropImg, eventSections, extraSections, ropBlock, facts, relatedBlock, routesBlock, walk]
            .filter(Boolean).join('\n\n');

        const dir = path.join('places', place.slug);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), layout({
            title: pageTitle,
            description: pageDesc,
            canonical: pagePathFor(place),
            h1: esc(extra.h1 || place.name),
            standfirst: eventNames.join(' &middot; '),
            byline: `${books.map(c => esc(CATEGORY_LABELS[c])).join(', ')} &middot; ${place.events.map(e => esc(dateLabel(e))).join(', ')} &middot; <a href="${esc(mapUrl(first))}">show on the map</a>`,
            body,
            jsonLd,
            activeNav: 'places',
            noindex: !indexed
        }));

        (indexed ? indexable : noindexed).push(place);
    });

    // The map popups link every place, so the id -> slug map covers them all.
    fs.writeFileSync('place-pages.js',
        '// Generated by build_pages.js — event id to the place page it belongs to.\n' +
        'const PLACE_PAGES = ' + JSON.stringify(
            Object.fromEntries(events.map(e => [e.id, PLACE_BY_EVENT.get(e.id).slug]))) + ';\n');

    return { indexable, noindexed };
}

// ── A3: one page per place ─── end ───────────────────────────────────────

// ── sitemap ──────────────────────────────────────────────────────────────
function buildSitemap(generated) {
    const imageEntry = (loc, title, caption) => `
    <image:image>
      <image:loc>${loc}</image:loc>
      <image:title>${esc(title)}</image:title>
      <image:caption>${esc(caption)}</image:caption>
    </image:image>`;

    const urls = [
        { loc: '/', lastmod: TODAY, changefreq: 'monthly', priority: '1.0',
          images: imageEntry(`${SITE}/map-of-middle-earth.jpg`, 'Map of Middle-earth',
              'Map of Middle-earth on aged parchment, showing the Shire, the Misty Mountains, Rohan, Gondor and Mordor.') },
        { loc: '/timeline.html', lastmod: TODAY, changefreq: 'monthly', priority: '0.8' },
        { loc: '/places/', lastmod: TODAY, changefreq: 'monthly', priority: '0.9' },
        { loc: '/about.html', lastmod: '2026-08-20', changefreq: 'yearly', priority: '0.6',
          images: imageEntry(`${SITE}/middle-earth-satellite-map.jpg`, 'Satellite map of Middle-earth',
              'An AI-generated satellite view of Middle-earth, rendered from the hand-drawn parchment map.') },
        ...generated.map(g => ({ loc: g.loc, lastmod: TODAY, changefreq: 'monthly', priority: g.priority || '0.5' }))
    ];

    const body = urls.map(u => `  <url>
    <loc>${SITE}${u.loc}</loc>
    <lastmod>${u.lastmod}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>${u.images || ''}
  </url>`).join('\n');

    fs.writeFileSync('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${body}
</urlset>
`);
    return urls.length;
}

// ── run ──────────────────────────────────────────────────────────────────
const leaves = buildPlacePages();

/* Consumed by generate_place_crops.py; a dotfile so Firebase never uploads
   it. Thumbnails are keyed by event because the index has a row per event;
   crops are keyed by place slug because pages are per place. */
fs.writeFileSync('.crops.json', JSON.stringify({
    thumbs: events.map(e => ({ id: e.id, px: e.px, py: e.py })),
    crops: PLACES.map(pl => ({ id: pl.slug, px: pl.events[0].px, py: pl.events[0].py }))
}, null, 1) + '\n');
const places = buildPlaces();
const books = buildBookPages();
const ropPage = buildRopPage();
const ropCount = buildRopData();
/* Only indexable pages go in the sitemap — listing a noindex URL asks Google
   to index something the page itself refuses. */
const urlCount = buildSitemap([
    { loc: `/${ropPage.slug}`, priority: '0.8' },
    ...books.map(b => ({ loc: `/${b.slug}`, priority: '0.7' })),
    ...leaves.indexable.map(pl => ({ loc: pagePathFor(pl), priority: '0.5' }))
]);
console.log(`places/*         ${PLACES.length} place pages — ${leaves.indexable.length} indexable, ${leaves.noindexed.length} noindex,follow`);
console.log(`places/index    ${places.count} places`);
console.log(`locations.json   ${(fs.statSync('locations.json').size / 1024).toFixed(0)} KB`);
books.forEach(b => console.log(`${(b.slug + '.html').padEnd(17)}${b.count} places`));
console.log(`${ropPage.slug}.html  ${ropPage.count} places`);
console.log(`rop-data.js      ${ropCount} map markers`);
console.log(`sitemap.xml      ${urlCount} URLs`);
if (leaves.noindexed.length) {
    console.log('\nnoindex — expand the description past ' + INDEX_FLOOR + ' characters to promote:');
    leaves.noindexed.sort((a, b) => a.prose.length - b.prose.length)
        .forEach(pl => console.log(`  ${String(pl.prose.length).padStart(3)}  ${pl.name}`));
}
