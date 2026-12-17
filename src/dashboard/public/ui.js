/* global document, location, window, setTimeout, clearTimeout, FormData, confirm, URLSearchParams */
import { mountInbox } from './inbox.js';
const $ = (s) => document.querySelector(s);
const esc = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const game = 'hourglass-sand-sort';
const names = {
  [game]: 'Hourglass Sand Sort',
  blueprint: 'Blueprint',
  bynder: 'Bynder',
  bingory: 'Bingory',
  langory: 'Langory',
};
const icons = {
  [game]: 'M5 3h14M5 21h14M7 3v4l10 10v4M17 3v4L7 17v4',
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  activity: 'M2 12h5l3-9 4 18 3-9h5',
  endpoints: 'M8 5l-6 7 6 7m8-14 6 7-6 7M14 3l-4 18',
  blueprint: 'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10M7 5l9 5',
  bynder: 'M3 6l9-4 9 4-9 4zM3 11l9 4 9-4M3 16l9 4 9-4',
  bingory:
    'M7 3h10q4 0 4 4v10q0 4-4 4H7q-4 0-4-4V7q0-4 4-4M8 8h.4M12 12h.4M16 16h.4M16 8h.4M8 16h.4',
  langory: 'M2 5h12M8 2v3m4 0Q11 13 3 17M5 9l6 6m1 6 5-12 5 12m-8-4h6',
  refresh: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  next: 'M9 6l6 6-6 6',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  check: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
  alert: 'M12 3L2 21h20zM12 10v4m0 3v.2',
  logout: 'M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5',
  settings: 'M3 6h8m4 0h6M3 12h3m4 0h11M3 18h11m4 0h3M11 4h4v4h-4zM6 10h4v4H6zM14 16h4v4h-4z',
};
const icon = (k) =>
  `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[k]}"/></svg>`;
const logo = (k) => `<span class="logo ${k}">${icon(k)}</span>`;
const title = (s) =>
  s
    .replace(/^settings\./, '')
    .replaceAll('.', ' / ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (v) => v.toUpperCase());
const count = (n) => (n == null ? '—' : n.toLocaleString());
const time = (t) =>
  new Date(t).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
let token = '',
  data,
  app,
  tab,
  range = 60,
  seq = 0,
  timer,
  records,
  model,
  page = 0,
  q = '',
  filter = '',
  selected;
const view = $('#view'),
  dialog = $('#edit').closest('dialog');
function notify(msg) {
  clearTimeout(timer);
  $('#toast').textContent = msg;
  $('#toast').hidden = false;
  timer = setTimeout(() => ($('#toast').hidden = true), 4500);
}
async function api(path, body) {
  const res = await fetch('/dashboard/api/' + path, {
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { method: 'PATCH', body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data) location.reload();
    throw Error(json.error?.message || json.error || 'Request failed (' + res.status + ')');
  }
  return json;
}
const service = () => data.services.find((s) => s.id === app);
const scope = () => (service() ? [service()] : data.services);
const nav = (k, label) =>
  `<a class="${(app || tab) === k ? 'selected' : ''}" href="#${k}">${names[k] ? logo(k) : icon(k)}${label}</a>`;
function layout() {
  $('nav').innerHTML =
    `<small>WORKSPACE</small>${nav('overview', 'Overview')}${nav('activity', 'Activity log')}${nav('endpoints', 'Endpoints')}<small>APPLICATIONS</small>${data.services.map((s) => nav(s.id, names[s.id])).join('')}<small>SYSTEM</small>${nav('settings', 'Gateway settings')}`;
  $('#logout').innerHTML = icon('logout') + 'Sign out';
  $('header').innerHTML =
    `<div class="row">API console ${icon('next')}<b>${app ? names[app] : title(tab)}</b></div><div class="row"><span class="env">${esc(data.environment)}</span><span id="updated">Updated ${time(Date.now())}</span><button data-refresh aria-label="Refresh">${icon('refresh')}</button></div>`;
}
function tabs() {
  return app
    ? `<div class="tabs">${['overview', app === game ? 'inbox' : app === 'langory' ? 'lookup' : 'records', 'activity', 'endpoints', 'settings'].map((t) => `<a class="${t === tab ? 'current' : ''}" href="#${app}/${t}">${title(t)}</a>`).join('')}</div>`
    : '';
}
function status(s) {
  const v = s.paused ? 'Paused' : s.state;
  return `<span class="badge ${v === 'ready' ? 'green' : ['failed', 'Paused', 'unavailable'].includes(v) ? 'red' : ''}">${esc(title(v))}</span>`;
}
function sum(bins) {
  return bins.reduce(
    (a, b) => {
      for (const k of ['total', 'ms', 'client', 'server']) a[k] += b[k];
      return a;
    },
    { total: 0, ms: 0, client: 0, server: 0 },
  );
}
const avg = (b) => (b.total ? Math.round(b.ms / b.total) + ' ms' : '—');
function chart(bins) {
  const top = Math.max(4, Math.ceil(Math.max(...bins.map((b) => b.total)) / 4) * 4);
  const x = (i) => 40 + (i * 536) / (bins.length - 1),
    y = (n) => 170 - (n / top) * 150;
  const path = bins.map((b, i) => `${x(i)},${y(b.total)}`).join(' ');
  return `<svg class="plot" viewBox="0 0 602 205" role="img" aria-label="Requests per minute">
 <defs><linearGradient id="fill" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#13b49a" stop-opacity=".25"/><stop offset="1" stop-color="#13b49a" stop-opacity=".01"/></linearGradient></defs>
 ${[0, 1, 2, 3, 4].map((i) => `<path d="M40 ${y((i * top) / 4)}H576" stroke="#e6ebef" stroke-dasharray="4 4"/><text x="1" y="${y((i * top) / 4) + 4}">${(i * top) / 4}</text>`).join('')}
 <polygon fill="url(#fill)" points="40,170 ${path} 576,170"/><polyline points="${path}" stroke="#009e86" fill="none" stroke-linejoin="round" stroke-width="2.6"/>
 ${bins.map((b, i) => `<rect x="${x(i) - 268 / (bins.length - 1)}" y="12" width="${536 / (bins.length - 1)}" height="161"><title>${time(b.minute * 60000)} · ${b.total} requests · ${avg(b)}</title></rect>`).join('')}
 ${[0, 1, 2, 3, 4]
   .map((n) => {
     const i = Math.round(((bins.length - 1) * n) / 4);
     return `<text text-anchor="middle" x="${x(i)}" y="198">${time(bins[i].minute * 60000)}</text>`;
   })
   .join('')}</svg>`;
}
function breakdown(b) {
  const rows = [
    ['2xx / 3xx', b.total - b.server - b.client, '#0aa58b'],
    ['4xx', b.client, '#eda548'],
    ['5xx', b.server, '#eb6471'],
  ];
  let offset = 0;
  return `<div class="donut"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="49" stroke="#edf1f5"/>${rows
    .map(([, n, c]) => {
      const len = (n / (b.total || 1)) * 100,
        start = offset;
      offset += len;
      return `<circle cx="60" cy="60" r="49" pathLength="100" stroke="${c}" stroke-dasharray="${len} ${100 - len}" stroke-dashoffset="-${start}"/>`;
    })
    .join(
      '',
    )}</svg><strong>${count(b.total)}<small>Requests</small></strong></div>${rows.map(([label, n, c]) => `<div class="between legend"><span><svg width="10" height="10"><circle cx="5" cy="5" r="4" fill="${c}"/></svg> ${label}</span><b>${count(n)}</b></div>`).join('')}`;
}
function table(head, rows) {
  return `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('') || `<tr><td colspan="${head.length}" class="empty">No matching records</td></tr>`}</tbody></table></div>`;
}
async function refreshMail() {
  const node = $('#verification-status');
  if (!node) return;
  try {
    const { enabled, history } = await api(game + '/mail-history');
    const last = history[0];
    node.textContent = enabled
      ? 'Verification mail · ' + (last ? last.state + ' · ' + new Date(last.created).toLocaleString() : 'No recent requests')
      : 'Verification mail disabled';
  } catch {
    node.textContent = 'Verification history unavailable';
  }
}
function overview() {
  const bins = scope()[0]
    .bins.slice(-range)
    .map((b, i) => ({
      ...sum(scope().map((s) => s.bins.at(i - range))),
      minute: b.minute,
    }));
  const b = sum(bins);
  return `<div class="metrics">${[
    ['activity', 'Requests', count(b.total)],
    [
      'check',
      'Success rate',
      b.total ? (((b.total - b.client - b.server) * 100) / b.total).toFixed(1) + '%' : '—',
    ],
    ['time', 'Avg. response', avg(b)],
    ['alert', 'Server errors', count(b.server)],
  ]
    .map(
      ([k, label, n]) =>
        `<section><div class="row">${icon(k)}${label}</div><strong>${n}</strong></section>`,
    )
    .join('')}</div>
 <div class="charts"><section><div class="between"><h2>Request volume</h2><span>Per minute</span></div>${chart(bins)}</section><section><h2>Response codes</h2>${breakdown(b)}</section></div>
 ${
   app
     ? app === game
       ? '<section><h2>Player inbox</h2><a href="#hourglass-sand-sort/inbox">Send a message</a><p id="verification-status"></p></section>'
       : app === 'langory'
         ? lookup()
         : `<section id="counts"><h2>Data overview</h2><p>Loading collection totals…</p></section>`
     : `<section class="panel"><h2>Applications</h2>${table(
         ['Application', 'Status', 'Endpoints', 'Requests', 'Avg. response', 'Errors (5xx)', ''],
         data.services.map((s) => {
           const a = sum(s.bins.slice(-range));
           return `<tr data-go="${s.id}"><td><a class="row" href="#${s.id}">${logo(s.id)}<b>${names[s.id]}</b></a></td><td>${status(s)}</td><td>${s.routes.length}</td><td>${count(a.total)}</td><td>${avg(a)}</td><td>${a.server}</td><td>${icon('next')}</td></tr>`;
         }),
       )}</section>`
 }`;
}
function lookup() {
  return `<section><h2>Dictionary lookup</h2><p>Test a request through Langory and the Free Dictionary API.</p><form id="lookup" class="row"><input aria-label="Language code" name="lang" value="en" required pattern="[a-zA-Z]{2,3}"><input aria-label="Word" name="word" placeholder="Search for a word" maxlength="100" required><label class="row"><input type="checkbox" name="translations" ${data.translations ? 'checked' : ''}> Translations</label><button class="primary">Look up</button></form><pre id="result"></pre></section>`;
}
function access(id, route, paused) {
  return `<button data-id="${id}" data-route="${esc(route)}" data-paused="${paused}">${paused ? 'Resume' : 'Pause'}</button>`;
}
function settings() {
  return `<section><h2>Traffic controls</h2><p>Pausing returns HTTP 503 for new requests on this instance until you resume or restart it.</p>${scope()
    .map(
      (s) =>
        `<div class="between line"><div class="row">${logo(s.id)}<b>${names[s.id]}</b>${status(s)}</div>${access(s.id, '', s.paused)}</div>`,
    )
    .join('')}</section>
 ${
   !app || app === 'langory'
     ? `<section><h2>Runtime settings</h2><p>Changes take effect on this instance until restart.</p><form id="runtime">
 ${!app ? `<label>Requests per IP per 15 minutes<input name="limit" type="number" required min="1" max="1000000" value="${data.limit}"></label>` : `<label>Include translations when the client omits the option<input type="checkbox" name="translations" ${data.translations ? 'checked' : ''}></label>`}
 <button class="primary">Apply changes</button></form></section>`
     : ''
 }
 <section><h2>Gateway</h2>${[
   [
     'Uptime',
     Math.floor(data.uptime / 3600) + ' h ' + Math.floor((data.uptime / 60) % 60) + ' min',
   ],
   ['Process memory', data.memory + ' MB'],
   ['Requests per IP / 15 min', count(data.limit)],
   ['Environment', data.environment],
 ]
   .map(([l, v]) => `<div class="between line">${l}<b>${v}</b></div>`)
   .join('')}</section>
 ${scope()
   .filter((s) => s.config.length)
   .map(
     (s) =>
       `<section><h2>${names[s.id]} configuration</h2><p>Managed in the deployment environment. Values remain private.</p>${s.config.map((c) => `<div class="between line"><code>${c.key}</code><span class="badge ${c.set ? 'green' : ''}">${c.set ? 'Set' : 'Unset'}</span></div>`).join('')}</section>`,
   )
   .join('')}`;
}
let statusGroup = '';
const tracePanel = $('#trace');
function listing() {
  const activity = tab === 'activity';
  return `<section class="panel"><div class="between toolbar">
 ${
   activity
     ? `<div class="row traceFilters"><select id="statusGroup" aria-label="HTTP response group">${[
         ['', 'All requests'],
         ['4', 'Client errors · 4xx'],
         ['5', 'Server errors · 5xx'],
       ]
         .map(
           ([id, label]) =>
             `<option value="${id}" ${statusGroup === id ? 'selected' : ''}>${label}</option>`,
         )
         .join('')}</select><span>Latest 150 across apps</span></div>`
     : '<span>Since startup · pauses reset on restart</span>'
 }
 <input id="filter" placeholder="${activity ? 'Path, code or request ID' : 'Filter by app or path'}" aria-label="Filter rows" value="${esc(filter)}"></div><div id="rows">${listRows()}</div></section>`;
}
function listRows() {
  const log = tab === 'activity';
  const list = log
    ? data.recent.filter((e) => (!app || app === e.id) && String(e.status).startsWith(statusGroup))
    : scope().flatMap((s) => s.routes.map((r) => ({ ...r, id: s.id })));
  const rows = list.filter((r) =>
    [names[r.id], r.route, r.status, r.requestId, r.code, '/api/v1/' + r.id + r.route.split(' ')[1]]
      .join(' ')
      .toLowerCase()
      .includes(filter.toLowerCase()),
  );
  return table(
    log
      ? ['Time', 'App', 'Method', 'Path', 'Status', 'Duration', 'Logs']
      : ['App', 'Method', 'Path', 'Hits', 'Errors', 'Access'],
    rows.map((r) => {
      const [method, path] = r.route.split(' ');
      return `<tr ${log ? `data-trace="${esc(r.traceId)}"` : ''}>${log ? `<td>${new Date(r.time).toLocaleTimeString()}</td>` : ''}<td>${names[r.id]}</td><td><b class="method">${esc(method)}</b></td><td><code>/api/v1/${r.id}${esc(path)}</code>${r.code ? `<div class="fault">${esc(r.code)}</div>` : ''}</td>${log ? `<td><span class="badge ${r.status < 400 ? 'green' : 'red'}">${r.status}</span></td><td>${r.ms} ms</td><td><button aria-label="View request logs" data-trace="${esc(r.traceId)}">${r.logCount} ${icon('next')}</button></td>` : `<td>${r.hits}</td><td>${r.errors}</td><td>${access(r.id, r.route, r.paused)}</td>`}</tr>`;
    }),
  );
}
const timestamp = (t) =>
  new Date(t).toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
function logEntry(entry) {
  const { stack, ...fields } = entry.details;
  return `<li class="entry ${esc(entry.level)}"><div class="row"><time>${timestamp(entry.time)}</time><b>${esc(entry.level)}</b></div>
 <h3>${esc(entry.message)}</h3>
 ${Object.entries(fields)
   .map(
     ([k, v]) =>
       `<div class="field"><span>${esc(title(k))}</span><code>${esc(Array.isArray(v) ? v.join(', ') : v)}</code></div>`,
   )
   .join('')}
 ${stack ? `<details><summary>Stack trace</summary><pre>${esc(stack)}</pre></details>` : ''}</li>`;
}
async function showTrace(id) {
  tracePanel.dataset.id = id;
  tracePanel.innerHTML =
    '<div class="between"><h2 id="traceTitle">Request logs</h2><button data-dismiss>Close</button></div><div id="traceBody">Loading…</div>';
  tracePanel.showModal();
  const body = $('#traceBody');
  try {
    const r = await api('requests/' + encodeURIComponent(id));
    if (!tracePanel.open || tracePanel.dataset.id !== id) return;
    const [method, path] = r.route.split(' ');
    const entries = r.trace.entries;
    body.innerHTML = `<div class="route"><span class="badge ${r.status >= 400 ? 'red' : 'green'}">${r.status}</span> <b>${esc(method)}</b> <code>/api/v1/${esc(r.id + path)}</code></div>
 ${r.trace.code ? `<div class="fault">${esc(r.trace.code)}</div>` : ''}
 <p>${esc(names[r.id])} · ${new Date(r.time).toLocaleDateString()} · ${timestamp(r.time)} · ${r.ms} ms</p>
 <p>Request ID <code>${esc(r.requestId)}</code></p>
 <div class="between traceHead"><h2>Timeline</h2><select id="severity" aria-label="Log severity"><option value="">All entries (${entries.length})</option><option value="warn">Warnings &amp; errors</option><option value="error">Errors only</option></select></div>
 ${r.trace.dropped ? `<p>${r.trace.dropped} earlier entries omitted</p>` : ''}<ol></ol>`;
    function draw() {
      const severity = $('#severity').value;
      const visible = entries.filter(
        (e) => !severity || e.level === 'error' || e.level === severity,
      );
      body.querySelector('ol').innerHTML =
        visible.map(logEntry).join('') || '<li class="empty">No matching log entries</li>';
    }
    $('#severity').onchange = draw;
    draw();
  } catch (err) {
    body.textContent = err.message;
  }
}
const value = (obj, k) => k.split('.').reduce((o, p) => o?.[p], obj);
const display = (v, k) =>
  Array.isArray(v)
    ? v.length
    : typeof v === 'object' && v
      ? v.name || JSON.stringify(v)
      : v == null
        ? '—'
        : k.endsWith('At')
          ? new Date(v).toLocaleString()
          : String(v);
function insightCards(groups) {
  return groups
    .map(
      (group) =>
        `<section><h2>${esc(group.label)}</h2>${group.rows.map((r) => `<div class="between line"><span>${esc(title(String(r._id ?? 'Unknown').replaceAll('_', ' ')))}</span><b>${count(r.total)}${r.amount == null ? '' : app === 'blueprint' ? ' · ₪' + count(Math.round(r.amount * 100) / 100) : ' · ' + count(r.amount) + ' memberships'}</b></div>`).join('') || '<p>No records</p>'}</section>`,
    )
    .join('');
}
function recordTable() {
  const cols = [...new Set(records.spec.columns.slice(0, 4).map((k) => k.split('.')[0]))];
  return (
    table(
      [...cols.map(title), ''],
      records.rows.map(
        (row, i) =>
          `<tr data-record="${i}">${cols.map((k) => `<td>${esc(display(row[k], k))}</td>`).join('')}<td><button data-record="${i}">View ${icon('next')}</button></td></tr>`,
      ),
    ) +
    `<div class="between toolbar"><button data-page="-1" ${page === 0 ? 'disabled' : ''}>Previous</button>Page ${page + 1}<button data-page="1" ${!records.more ? 'disabled' : ''}>Next</button></div>`
  );
}
async function loadRecords(n) {
  const target = $('#results');
  target.innerHTML = '<p>Loading records…</p>';
  try {
    const result = await api(app + '/' + model + '?' + new URLSearchParams({ q, page }));
    if (seq !== n) return;
    records = result;
    target.innerHTML = recordTable();
  } catch (e) {
    if (seq === n) target.innerHTML = `<p>${esc(e.message)}</p>`;
  }
}
function input(k, type, v) {
  const attr = `name="${esc(k)}"`;
  if (type === 'toggle') return `<input type="checkbox" ${attr} ${v ? 'checked' : ''}>`;
  if (type === 'long' || type === 'urls' || type === 'materials')
    return `<textarea ${attr} rows="4" placeholder="${type === 'urls' ? 'One image URL per line' : type === 'materials' ? 'PLA, PETG, TPU' : ''}">${esc(Array.isArray(v) ? v.join('\n') : v)}</textarea>`;
  if (Array.isArray(type) && typeof type[0] === 'string')
    return `<select ${attr}>${type.map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  return `<input ${attr} value="${esc(v)}" ${Array.isArray(type) ? `type="number" min="${type[0]}" max="${type[1]}" step="any"` : ''}>`;
}
function details(i) {
  selected = records.rows[i];
  const fields = records.spec.fields;
  $('#edit').innerHTML =
    `<div class="between"><h2>${title(model)} details</h2><button type="button" data-close>Close</button></div>
 ${Object.entries(selected)
   .filter(([k]) => !Object.hasOwn(fields, k) && k !== 'settings')
   .map(
     ([k, v]) =>
       `<div class="line"><small>${esc(title(k))}</small><pre>${esc(typeof v === 'object' ? JSON.stringify(v, null, 2) : display(v, k))}</pre></div>`,
   )
   .join('')}
 ${Object.entries(fields)
   .map(([k, t]) => `<label>${esc(title(k))}${input(k, t, value(selected, k))}</label>`)
   .join('')}
 ${Object.keys(fields).length ? '<footer><button type="submit" class="primary">Save changes</button></footer>' : ''}`;
  for (const el of dialog.querySelectorAll('select')) el.dataset.initial = el.value;
  dialog.showModal();
}
$('#edit').onsubmit = async (e) => {
  e.preventDefault();
  const patch = {};
  $('#edit footer button').textContent = 'Save changes';
  for (const [key, t] of Object.entries(records.spec.fields)) {
    const el = e.target.elements.namedItem(key);
    if (
      el.type === 'checkbox'
        ? el.checked === el.defaultChecked
        : el.tagName === 'SELECT'
          ? el.value === el.dataset.initial
          : el.value === el.defaultValue
    )
      continue;
    patch[key] =
      el.type === 'checkbox'
        ? el.checked
        : el.type === 'number'
          ? Number(el.value)
          : ['urls', 'materials'].includes(t)
            ? el.value
                .split(t === 'materials' ? /[,\n]/ : /\n/)
                .map((v) => v.trim())
                .filter(Boolean)
            : el.value;
  }
  if (!Object.keys(patch).length) {
    $('#edit footer button').textContent = 'No changes to save';
    return;
  }
  if (!confirm('Save changes to ' + Object.keys(patch).map(title).join(', ') + '?')) return;
  e.submitter.disabled = true;
  try {
    await api(app + '/' + model + '/' + selected._id, patch);
    dialog.close();
    notify('Changes saved');
    await loadRecords(++seq);
  } catch (err) {
    $('#edit footer').prepend(document.createTextNode(err.message + ' '));
  } finally {
    e.submitter.disabled = false;
  }
};
async function render(reset = false) {
  const n = ++seq;
  if (reset) {
    dialog.close();
    tracePanel.close();
    statusGroup = '';
    filter = '';
    q = '';
    page = 0;
    model = null;
  }
  try {
    const latest = await api('overview');
    if (seq !== n) return;
    data = latest;
    const [first, second] = location.hash.slice(1).split('/');
    app = Object.hasOwn(names, first) ? first : null;
    tab = (app
      ? [
          'activity',
          'endpoints',
          'settings',
          app === game ? 'inbox' : app === 'langory' ? 'lookup' : 'records',
        ]
      : ['activity', 'endpoints', 'settings']
    ).includes(app ? second : first)
      ? app
        ? second
        : first
      : 'overview';
    layout();
    $('#login').hidden = true;
    $('#shell').hidden = false;
    const heading = app
      ? names[app]
      : {
          overview: 'API overview',
          activity: 'Activity log',
          endpoints: 'Endpoints',
          settings: 'Gateway settings',
        }[tab];
    view.innerHTML = `<div class="between heading"><div><h1>${app ? logo(app) : ''}${heading} ${app ? status(service()) : ''}</h1><p>${app ? '/api/v1/' + app : tab === 'overview' ? 'Traffic and health across your applications.' : ''}</p></div>
 ${tab === 'overview' ? `<select id="range" aria-label="Time range">${[15, 30, 60].map((v) => `<option value="${v}" ${v === range ? 'selected' : ''}>Last ${v} min</option>`).join('')}</select>` : ''}</div>${tabs()}
 ${tab === 'overview' ? overview() : tab === 'settings' ? settings() : tab === 'records' ? '<section class="panel" id="records"><p>Loading collections…</p></section>' : tab === 'inbox' ? '<section id="inbox"></section>' : tab === 'lookup' ? lookup() : listing()}`;
    void refreshMail();
    if (tab === 'inbox') mountInbox($('#inbox'), token);
    if (app && app !== game && app !== 'langory' && ['overview', 'records'].includes(tab)) {
      const totals = await api(app + '/counts');
      if (seq !== n) return;
      const keys = Object.keys(totals);
      if (tab === 'overview') {
        $('#counts').innerHTML =
          `<div class="between"><h2>Collection totals</h2><span>Estimated</span></div><div class="totals">${keys.map((k) => `<a href="#${app}/records/${k}">${title(k)}<b>${count(totals[k])}</b></a>`).join('')}</div>${keys.some((k) => totals[k] == null) ? '<p>— indicates an unavailable collection or database.</p>' : ''}`;
        const groups = await api(app + '/insights');
        if (seq === n && groups.length)
          $('#counts').insertAdjacentHTML(
            'beforebegin',
            '<div class="insights">' + insightCards(groups) + '</div>',
          );
      } else {
        const key = location.hash.split('/')[2];
        model = keys.includes(key) ? key : keys[0];
        $('#records').innerHTML =
          `<div class="between toolbar"><select id="collection" aria-label="Collection">${keys.map((k) => `<option value="${k}" ${k === model ? 'selected' : ''}>${title(k)} (${count(totals[k])})</option>`).join('')}</select><form id="search" class="row"><input name="q" value="${esc(q)}" placeholder="${app === 'bynder' && model !== 'User' ? 'Record or user ID' : 'Search or enter ID'}" maxlength="80" aria-label="Search records"><button>Search</button></form></div><div id="results"></div>`;
        await loadRecords(n);
      }
    }
  } catch (err) {
    if (!data) $('#error').textContent = err.message;
    else notify(err.message);
  }
}
$('#sign').onsubmit = async (e) => {
  e.preventDefault();
  token = $('#key').value.trim();
  $('#key').value = '';
  await render(true);
};
$('#logout').onclick = () => location.reload();
window.onhashchange = () => {
  if (data) render(true);
};
document.oninput = (e) => {
  if (e.target.id === 'filter') {
    filter = e.target.value;
    $('#rows').innerHTML = listRows();
  }
};
document.onchange = (e) => {
  if (e.target.id === 'statusGroup') {
    statusGroup = e.target.value;
    $('#rows').innerHTML = listRows();
  }
  if (e.target.id === 'range') {
    range = Number(e.target.value);
    render();
  }
  if (e.target.id === 'collection') location.hash = app + '/records/' + e.target.value;
};
view.onsubmit = async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  if (e.target.id === 'runtime') {
    if (!confirm('Apply this setting to live traffic on this instance?')) return;
    try {
      await api(
        'runtime',
        app ? { translations: form.has('translations') } : { limit: Number(form.get('limit')) },
      );
      await render();
      notify('Settings updated');
    } catch (err) {
      notify(err.message);
    }
    return;
  }
  if (e.target.id === 'search') {
    q = form.get('q');
    page = 0;
    await loadRecords(++seq);
  }
  if (e.target.id === 'lookup') {
    const output = $('#result');
    output.textContent = 'Looking up…';
    try {
      const response = await fetch(
        '/api/v1/langory/dictionary/' +
          encodeURIComponent(form.get('lang')) +
          '/' +
          encodeURIComponent(form.get('word')) +
          '?translations=' +
          form.has('translations'),
      );
      const result = await response.json();
      output.textContent = JSON.stringify(result, null, 2);
    } catch {
      output.textContent = 'Lookup failed.';
    }
  }
};
document.onclick = async (e) => {
  const target = e.target.closest('button,[data-record],[data-go],[data-trace]');
  if (!target) return;
  const d = target.dataset;
  if (d.trace) return showTrace(d.trace);
  if ('dismiss' in d) return tracePanel.close();
  if ('refresh' in d) render();
  if ('close' in d) dialog.close();
  if (d.go) location.hash = d.go;
  if (d.record) details(Number(d.record));
  if (d.page) {
    page += Number(d.page);
    loadRecords(++seq);
  }
  if (d.id) {
    const paused = d.paused !== 'true';
    if (
      !confirm(
        (paused ? 'Pause ' : 'Resume ') +
          names[d.id] +
          ' ' +
          (d.route || 'all routes') +
          ' on this instance?',
      )
    )
      return;
    try {
      await api(d.id + '/access', { route: d.route || null, paused });
      await render();
      notify(paused ? 'Traffic paused' : 'Traffic resumed');
    } catch (err) {
      notify(err.message);
    }
  }
};
setInterval(async () => {
  if (
    !data ||
    document.hidden ||
    dialog.open ||
    tracePanel.open ||
    !['overview', 'activity'].includes(tab)
  )
    return;
  const n = seq;
  try {
    const latest = await api('overview');
    if (n !== seq) return;
    data = latest;
    $('#updated').textContent = 'Updated ' + time(Date.now());
    if (tab === 'activity') $('#rows').innerHTML = listRows();
    else {
      const fragment = document.createElement('div');
      fragment.innerHTML = overview();
      for (const s of ['.metrics', '.charts', '.panel'])
        if ($(s) && fragment.querySelector(s)) $(s).replaceWith(fragment.querySelector(s));
      void refreshMail();
      if (app) $('.heading .badge').outerHTML = status(service());
    }
  } catch (err) {
    notify(err.message);
  }
}, 15000);
