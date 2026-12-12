#!/usr/bin/env node
// Re-encodes src/home.html into the template slot of index.html.
//
// index.html is a single-file bundle: fonts and the x-dc runtime ride along as
// base64 in a manifest, and the page itself is one JSON-encoded line inside
// <script type="__bundler/template">. Editing that line by hand is miserable,
// so src/home.html is the source of truth for the page and everything else in
// the bundle is carried through untouched — the manifest is never rewritten,
// which is also why the bundle isn't duplicated on disk.
//
//   node tools/build.mjs            rebuild index.html from src/home.html
//   node tools/build.mjs --check    verify they agree, write nothing (exit 1 if not)
//   node tools/build.mjs --extract  pull index.html's template back into src/home.html
//
// Use --extract after re-exporting the bundle from the design tool, so hand
// edits and a fresh export meet in the same file.
//
// Two rules the template must respect, both enforced below:
//   - <!DOCTYPE html> stays the first thing in the file. The loader parses the
//     template with DOMParser; anything ahead of the doctype (a comment, a
//     stray blank line) drops the document into quirks mode.
//   - No literal "</" survives into index.html. The template lives inside an
//     inline <script>, where "</script>" would end the block early and split
//     the page in half, so every slash in "</" is written as its JSON unicode
//     escape instead — the same form the original bundler emits.

//
// Besides the template slot, the build owns three generated regions, all
// rendered from src/site.json so nothing here can drift from the MCP server:
//   - <!-- meta --> in both the bundle shell's <head> and the template's
//     <head>: <title>, description, Open Graph, JSON-LD. The shell is what a
//     crawler or link unfurler sees (they don't run the loader); the template
//     is what the tab shows once the loader has swapped the document in.
//   - <!-- static --> in the shell's <body>: the whole page as plain HTML,
//     sitting under the loader's full-screen thumbnail. Visitors with JS never
//     see it (the loader replaces the document); crawlers, readers and no-JS
//     browsers get the real content instead of an empty bundle.
//   - llms.txt at the repo root, the plain-text entry point for agents.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = join(root, 'index.html');
const SOURCE = join(root, 'src', 'home.html');
const DATA = join(root, 'src', 'site.json');
const LLMS = join(root, 'llms.txt');

// src/site.json is the single source of truth for the projects: the page renders
// them from here, and the MCP server (mcp/src/index.mjs) serves the same file, so
// what an agent is told and what a visitor reads can't drift apart.
const REGION =
  /(^[ \t]*\/\/ ── generated from src\/site\.json.*$)([\s\S]*?)(^[ \t]*\/\/ ── end generated ──$)/m;

// Prose lives in the markup rather than the JSON — injecting it would mean
// escaping HTML into a JS string for no gain. It is still checked below, so a
// rewritten headline can't silently leave the MCP server describing the old one.
const PROSE = ['headline', 'summary'];

function literal(value, indent) {
  const pad = ' '.repeat(indent);
  return JSON.stringify(value, null, 2)
    .split('\n')
    .map((line, i) => (i === 0 ? line : pad + line))
    .join('\n');
}

function injectData(template, site) {
  if (!REGION.test(template)) {
    throw new Error('no "generated from src/site.json" region in src/home.html');
  }
  const body =
    `\n    const projects = ${literal(site.projects, 4)};\n` +
    `    const focusAreas = ${literal(site.focusAreas, 4)};\n` +
    `    const news = ${literal(site.news ?? [], 4)};\n` +
    `    const collaboration = ${literal(site.profile.collaboration, 4)};\n`;
  return template.replace(REGION, (_, open, __, close) => open + body + close);
}

// Whitespace and <br> are layout, not content — compare the words only.
const words = (s) => s.replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ').trim();

function checkProse(template, site) {
  // The generated <head> repeats the summary; check the page body, not that.
  const haystack = words(template.replace(/<!-- meta:begin[\s\S]*?<!-- meta:end -->/, ''));
  const missing = [];
  for (const key of PROSE) {
    if (!haystack.includes(words(site.profile[key]))) missing.push(`profile.${key}`);
  }
  // The "For AI agents" note in the Contact section is hand-written markup.
  if (site.profile.links.mcp && !template.includes(site.profile.links.mcp)) {
    missing.push('profile.links.mcp');
  }
  site.profile.about.forEach((para, i) => {
    if (!haystack.includes(words(para))) missing.push(`profile.about[${i}]`);
  });
  return missing;
}

// The template slot. Non-greedy is safe: the encoded payload can never contain
// a literal "</script>" — that is the whole point of the escaping above.
const SLOT = /(<script type="__bundler\/template">\n)([\s\S]*?)(\n[ \t]*<\/script>)/;

function encode(template) {
  return JSON.stringify(template).replaceAll('</', '<\\u002F');
}

function readSlot(bundle) {
  const m = bundle.match(SLOT);
  if (!m) throw new Error('no <script type="__bundler/template"> block in index.html');
  return { match: m, template: JSON.parse(m[2]) };
}

// ── generated regions ───────────────────────────────────────────────────────

const esc = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const slugOf = (p) => p.id.replace(/^proj-/, '');

// Replace the body of <!-- name:begin --> … <!-- name:end -->, or, the first
// time, splice a fresh region in with `insert`.
function region(text, name, content, insert) {
  const open = `<!-- ${name}:begin — generated from src/site.json by tools/build.mjs -->`;
  const close = `<!-- ${name}:end -->`;
  const block = `${open}\n${content}\n${close}`;
  const re = new RegExp(`<!-- ${name}:begin[^>]*-->[\\s\\S]*?<!-- ${name}:end -->`);
  if (re.test(text)) return text.replace(re, () => block);
  const out = insert(text, block);
  if (out === text) throw new Error(`could not place the ${name} region`);
  return out;
}

function metaTags(site) {
  const { profile, focusAreas } = site;
  const title = `${profile.name} — ${profile.title}`;
  const url = profile.links.homepage;
  const person = {
    '@context': 'https://schema.org',
    '@type': 'Person',
    name: profile.name,
    jobTitle: profile.title,
    description: profile.summary,
    url,
    email: `mailto:${profile.links.email}`,
    sameAs: [profile.links.github],
    knowsAbout: focusAreas.map((a) => a.title),
  };
  return [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(profile.summary)}">`,
    `<meta name="author" content="${esc(profile.name)}">`,
    `<link rel="canonical" href="${esc(url)}">`,
    `<link rel="alternate" type="text/plain" title="llms.txt" href="${esc(profile.links.llms)}">`,
    `<meta name="mcp-server" content="${esc(profile.links.mcp)}">`,
    `<meta property="og:type" content="profile">`,
    `<meta property="og:site_name" content="${esc(profile.name)}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(`${profile.headline} ${profile.summary}`)}">`,
    `<meta property="og:url" content="${esc(url)}">`,
    `<meta name="twitter:card" content="summary">`,
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(profile.headline)}">`,
    // JSON.stringify can't emit "<" here, but escape it anyway so a future
    // field can never close the script tag.
    `<script type="application/ld+json">${JSON.stringify(person).replaceAll('<', '\\u003c')}</script>`,
  ].join('\n');
}

// Only seen without JS (the loader replaces the whole document), so: readable,
// light, no fonts from the bundle.
const STATIC_STYLE = `<style>
  #__static { max-width: 760px; padding: 48px 24px 96px; color: #1d1f1e; font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  #__static h1 { font-size: 34px; line-height: 1.2; margin: 0 0 6px; }
  #__static h2 { font-size: 22px; margin: 40px 0 12px; padding-top: 16px; border-top: 1px solid #e3e1da; }
  #__static h3 { font-size: 17px; margin: 22px 0 4px; }
  #__static p { margin: 0 0 12px; }
  #__static ul { margin: 0 0 12px 20px; }
  #__static li { margin: 0 0 6px; }
  #__static a { color: #3d5a4a; }
  #__static .muted { color: #6b6f6c; font-size: 14px; }
</style>
<noscript><style>#__bundler_thumbnail, #__bundler_loading { display: none !important; }</style></noscript>`;

function staticPage(site) {
  const { profile, focusAreas, projects, news = [] } = site;
  const c = profile.collaboration ?? {};
  const a = (href, text) => `<a href="${esc(href)}">${esc(text)}</a>`;
  const lines = [
    `<main id="__static">`,
    `<header>`,
    `<h1>${esc(profile.name)}</h1>`,
    `<p class="muted">${esc(profile.title)}</p>`,
    `<p><strong>${esc(profile.headline)}</strong></p>`,
    `<p>${esc(profile.summary)}</p>`,
    `</header>`,
    `<section id="about-static"><h2>About</h2>`,
    ...profile.about.map((p) => `<p>${esc(p)}</p>`),
    `<ul>${focusAreas.map((f) => `<li><strong>${esc(f.title)}</strong>: ${esc(f.desc)}</li>`).join('')}</ul>`,
    `</section>`,
  ];
  if (c.currentWork) {
    lines.push(
      `<section id="collaboration-static"><h2>Working with me</h2>`,
      `<h3>Current work</h3>`,
      `<ul>${c.currentWork.map((w) => `<li><strong>${esc(w.title)}</strong>: ${esc(w.description)}</li>`).join('')}</ul>`,
      `<h3>Expertise</h3><p>${esc(c.expertise)}</p>`,
      `<h3>Delivery example</h3><p>${esc(c.deliveryExample)}</p>`,
      `<h3>How I can help</h3>`,
      `<ul>${c.howICanHelp.map((h) => `<li><strong>${esc(h.title)}</strong>: ${esc(h.description)}</li>`).join('')}</ul>`,
      `</section>`,
    );
  }
  lines.push(`<section id="work-static"><h2>Selected projects</h2>`);
  for (const p of projects) {
    const links = [a(p.repoUrl, 'Repository')];
    if (p.liveUrl) links.push(a(p.liveUrl, (p.liveLabel ?? 'Live').replace(/\s*↗$/, '')));
    lines.push(
      `<article id="${esc(slugOf(p))}-static">`,
      `<h3>${esc(p.name)} — ${esc(p.tagline)}</h3>`,
      `<p>${esc(p.description)}</p>`,
      `<p class="muted">${esc(p.stack.join(' · '))} — ${links.join(' · ')}</p>`,
      `</article>`,
    );
  }
  lines.push(`</section>`);
  if (news.length) {
    lines.push(`<section id="news-static"><h2>News &amp; releases</h2>`);
    for (const n of news) {
      lines.push(
        `<article>`,
        `<h3>${esc(n.title)}</h3>`,
        `<p class="muted">${esc(n.date)} · ${esc(n.tag)}</p>`,
        `<p>${esc(n.summary)}</p>`,
        `<p class="muted">${(n.links ?? []).map((l) => a(l.url, l.label.replace(/\s*↗$/, ''))).join(' · ')}</p>`,
        `</article>`,
      );
    }
    lines.push(`</section>`);
  }
  lines.push(
    `<section id="contact-static"><h2>Contact</h2>`,
    c.howToStart ? `<p>${esc(c.howToStart)}</p>` : '',
    `<ul>`,
    `<li>Email: ${a(`mailto:${profile.links.email}`, profile.links.email)}</li>`,
    `<li>GitHub: ${a(profile.links.github, profile.links.github.replace(/^https:\/\//, ''))}</li>`,
    `<li>For AI agents — MCP server (Streamable HTTP, no auth): <code>${esc(profile.links.mcp)}</code></li>`,
    `<li>Plain-text summary: ${a(profile.links.llms, 'llms.txt')}</li>`,
    `</ul>`,
    `</section>`,
    `</main>`,
  );
  return lines.filter(Boolean).join('\n');
}

async function llmsTxt(site) {
  const { profile, focusAreas, projects, news = [] } = site;
  const c = profile.collaboration ?? {};
  // Tool names come from the server itself, so this file can't advertise a
  // tool that doesn't exist.
  const { TOOLS, RESOURCES } = await import('../mcp/src/index.mjs');
  const out = [
    `# ${profile.name}`,
    '',
    `> ${profile.title}. ${profile.headline} ${profile.summary}`,
    '',
    ...profile.about.flatMap((p) => [p, '']),
    `Focus areas: ${focusAreas.map((f) => `${f.title} (${f.desc.replace(/\.$/, '')})`).join('; ')}.`,
    '',
    '## For agents',
    '',
    `- [MCP server](${profile.links.mcp}): Streamable HTTP, stateless, no authentication, everything public. ` +
      `Tools: ${TOOLS.map((t) => t.name).join(', ')}. ` +
      `Resources: ${RESOURCES.filter((r) => !/\/projects\/./.test(r.uri)).map((r) => r.uri).join(', ')}, homepage://projects/<id>.`,
    `- [Homepage](${profile.links.homepage}): the same content for people (JavaScript-rendered; a static copy is embedded for non-JS readers).`,
    `- [Source](https://github.com/TerrenceYeYang/TerrenceYeYang.github.io): src/site.json is the single source for the page, this file and the MCP server.`,
    '',
  ];
  if (c.currentWork) {
    out.push(
      '## Working with me',
      '',
      ...c.currentWork.map((w) => `- Current — ${w.title}: ${w.description}`),
      `- Expertise: ${c.expertise}`,
      `- Delivery example: ${c.deliveryExample}`,
      ...c.howICanHelp.map((h) => `- How I can help — ${h.title}: ${h.description}`),
      `- How to start: ${c.howToStart}`,
      '',
    );
  }
  out.push('## Projects', '');
  for (const p of projects) {
    const live = p.liveUrl ? ` Live: ${p.liveUrl}` : '';
    out.push(`- [${p.name}](${p.repoUrl}): ${p.tagline}. ${p.description} Stack: ${p.stack.join(', ')}.${live}`);
  }
  out.push('');
  if (news.length) {
    out.push('## News', '');
    for (const n of news) {
      const link = n.links?.[0]?.url;
      out.push(`- ${link ? `[${n.title}](${link})` : n.title} (${n.date}, ${n.tag}): ${n.summary}`);
    }
    out.push('');
  }
  out.push(
    '## Contact',
    '',
    `- [Email](mailto:${profile.links.email}): ${profile.links.email}`,
    `- [GitHub](${profile.links.github})`,
    '',
  );
  return out.join('\n');
}

// Everything in the bundle ahead of the loader's thumbnail is the shell: the
// part a crawler reads. The manifest, loader and template all come later, so
// edits stay out of them.
const SHELL_END = '<div id="__bundler_thumbnail">';

function buildShell(bundle, site) {
  const at = bundle.indexOf(SHELL_END);
  if (at < 0) throw new Error('no loader thumbnail in index.html — is this still a bundle?');
  let shell = bundle.slice(0, at);
  const rest = bundle.slice(at);

  // The design tool's default noscript note ("This page requires JavaScript")
  // is replaced by the static copy below.
  shell = shell.replace(/[ \t]*<noscript>\s*<style>#__bundler_loading[\s\S]*?<\/noscript>\n?/, '');

  shell = region(shell, 'meta', `${metaTags(site)}\n${STATIC_STYLE}`, (s, block) =>
    s.replace(/[ \t]*<title>[^<]*<\/title>\n?/, () => `${block}\n`),
  );
  shell = region(shell, 'static', staticPage(site), (s, block) =>
    s.replace(/(<body[^>]*>\n)/, (m) => `${m}${block}\n`),
  );
  return shell + rest;
}

function templateMeta(template, site) {
  return region(template, 'meta', metaTags(site), (t, block) =>
    t.replace(/(<meta name="viewport"[^>]*>\n)/, (m) => `${m}${block}\n`),
  );
}

const mode = process.argv[2] ?? '--build';
const bundle = readFileSync(BUNDLE, 'utf8');

if (mode === '--extract') {
  const { template } = readSlot(bundle);
  writeFileSync(SOURCE, template);
  console.log(`extracted ${template.length} chars -> src/home.html`);
  process.exit(0);
}

const site = JSON.parse(readFileSync(DATA, 'utf8'));
const authored = readFileSync(SOURCE, 'utf8');
const template = templateMeta(injectData(authored, site), site);

const drifted = checkProse(template, site);
if (drifted.length) {
  console.error(
    `src/site.json prose no longer appears in src/home.html: ${drifted.join(', ')}\n` +
      'The MCP server serves these strings — update the JSON to match the page.',
  );
  process.exit(1);
}

// Keep the authored file in sync too, so the data you read in src/home.html is
// the data that shipped.
if (template !== authored && mode !== '--check') writeFileSync(SOURCE, template);

if (!template.startsWith('<!DOCTYPE html>')) {
  console.error('src/home.html must begin with <!DOCTYPE html> — anything before it forces quirks mode');
  process.exit(1);
}

const encoded = encode(template);
if (encoded.includes('</')) {
  console.error('encoded template still contains a literal "</" — it would close the inline script early');
  process.exit(1);
}
if (JSON.parse(encoded) !== template) {
  console.error('encode/decode round-trip changed the template');
  process.exit(1);
}

const { match } = readSlot(bundle);
const rebuilt = buildShell(
  bundle.replace(SLOT, (_, open, __, close) => open + encoded + close),
  site,
);
const llms = await llmsTxt(site);
const llmsCurrent = existsSync(LLMS) && readFileSync(LLMS, 'utf8') === llms;

if (mode === '--check') {
  const stale = [];
  if (rebuilt !== bundle) stale.push('index.html');
  if (!llmsCurrent) stale.push('llms.txt');
  if (!stale.length) {
    console.log('index.html and llms.txt are up to date with src/');
    process.exit(0);
  }
  console.error(`${stale.join(' and ')} stale — run: node tools/build.mjs`);
  process.exit(1);
}

if (!llmsCurrent) {
  writeFileSync(LLMS, llms);
  console.log(`wrote llms.txt — ${llms.length} chars`);
}

if (rebuilt === bundle) {
  console.log('index.html already up to date (no change)');
  process.exit(0);
}

writeFileSync(BUNDLE, rebuilt);
console.log(`rebuilt index.html — template ${match[2].length} -> ${encoded.length} chars`);
