import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloaderPanel } from '../web/downloaders.js';
import { compareRange } from '../web/comparison.js';
import { createConversionKpi } from '../web/conversion.js';

function setup(fetchImpl, onUpdate) {
  const elements = new Map();
  globalThis.document = { documentElement: {}, getElementById(id) {
    if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', hidden: false, disabled: false, handlers: {}, addEventListener(event, fn) { this.handlers[event] = fn; } });
    return elements.get(id);
  } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '#3987e5' });
  globalThis.fetch = fetchImpl;
  const charts = [];
  const exports = [];
  const panel = createDownloaderPanel({
    chart: (...args) => charts.push(args), downloadCsv: (...args) => exports.push(args),
    dateLabel: (date) => date, rangeLabel: (a, b) => `${a}–${b}`, num: (n) => String(n),
    esc: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    apiUrl: (path) => new URL(path, 'http://localhost'),
    onUpdate,
  });
  return { panel, elements, charts, exports };
}

const view = {
  platform: 'jadiasn', platformLabel: 'JadiASN', platformNames: { jadiasn: 'JadiASN' },
  range: { start: '2026-10-28', end: '2026-10-29', days: 2 },
  compare: { start: '2026-10-26', end: '2026-10-27', short: '2 hari sebelumnya' },
};

function payload(start, values) {
  const data = values.map((total, i) => ({ date: new Date(Date.parse(start) + i * 86400000).toISOString().slice(0, 10), total, known_total: total ?? 2, missing_platforms: total === null ? ['jadiasn'] : [] }));
  const complete = values.every((value) => value !== null);
  return { status: true, demo: true, data, warnings: complete ? [] : ['Data tidak lengkap'], summary: { complete, total: complete ? values.reduce((a, b) => a + b, 0) : null, known_total: data.reduce((a, row) => a + row.known_total, 0), complete_days: values.filter((n) => n !== null).length, days: values.length } };
}

test('dashboard shows daily counts, comparison dates, chart gaps and truthful partial CSV data', async () => {
  const ui = setup(async (url) => Response.json(url.searchParams.get('start_date') === view.range.start ? payload(view.range.start, [10, null]) : payload(view.compare.start, [5, 0])));
  await ui.panel.load(view);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /Data belum tersedia\/lengkap/);
  assert.match(ui.elements.get('downloaderTable').innerHTML, /2026-10-26/);
  assert.match(ui.elements.get('downloaderTable').innerHTML, /Tidak lengkap/);
  assert.equal(ui.elements.get('downloaderWarning').hidden, false);
  assert.deepEqual(ui.charts[0][1].data.datasets[0].data, [10, null]);
  assert.deepEqual(ui.charts[0][1].data.datasets[1].data, [5, 0]);
  ui.elements.get('exportDownloaders').handlers.click();
  const [, rows, columns] = ui.exports[0];
  const column = (name) => columns.find(([label]) => label === name)[1];
  assert.equal(column('downloader')(rows[1]), '');
  assert.equal(column('downloader_pembanding')(rows[1]), 0);
  assert.equal(column('status_data')(rows[1]), 'tidak lengkap');
  assert.equal(column('tanggal_pembanding')(rows[0]), '2026-10-26');
  assert.equal(column('mode_data')(rows[0]), 'demo');
});

test('a failed comparison remains unavailable instead of showing growth from zero', async () => {
  const ui = setup(async (url) => url.searchParams.get('start_date') === view.range.start
    ? Response.json(payload(view.range.start, [10, 20]))
    : Response.json({ status: false, message: 'Pembanding gagal' }, { status: 502 }));
  await ui.panel.load(view);
  assert.match(ui.elements.get('downloaderWarning').textContent, /Pembanding gagal/);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /Pembanding belum tersedia\/lengkap/);
  assert.deepEqual(ui.charts[0][1].data.datasets[1].data, [null, null]);
  assert.equal(ui.elements.get('reloadDownloaders').disabled, false);
});

test('failed current data leave an explicit error and disable exporting', async () => {
  const ui = setup(async () => Response.json({ status: false, message: '<private upstream error>' }, { status: 401 }));
  await ui.panel.load(view);
  assert.equal(ui.elements.get('exportDownloaders').disabled, true);
  assert.equal(ui.elements.get('downloaderChartWrap').hidden, true);
  assert.match(ui.elements.get('downloaderStatus').textContent, /Data sales tetap ditampilkan/);
  assert.equal(ui.elements.get('reloadDownloaders').disabled, false);
});

test('late responses from an old platform filter never overwrite the selected filter', async () => {
  const pending = [];
  const ui = setup((url) => new Promise((resolve) => pending.push({ url, resolve })));
  const oldLoad = ui.panel.load(view);
  const newLoad = ui.panel.load({ ...view, platform: 'jadibumn', platformLabel: 'JadiBUMN' });
  for (const request of pending.filter((entry) => entry.url.searchParams.get('platform') === 'jadibumn')) request.resolve(Response.json(payload(request.url.searchParams.get('start_date'), [20, 30])));
  await newLoad;
  for (const request of pending.filter((entry) => entry.url.searchParams.get('platform') === 'jadiasn')) request.resolve(Response.json(payload(request.url.searchParams.get('start_date'), [1, 1])));
  await oldLoad;
  assert.match(ui.elements.get('downloaderStatus').textContent, /JadiBUMN/);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, />50</);
  assert.equal(ui.charts.length, 1);
});

test('default load totals the entire dashboard range and comparison instead of just the final day', async () => {
  const calls = [];
  const ui = setup(async (url) => {
    calls.push(url);
    return Response.json(payload(url.searchParams.get('start_date'), [10, 20]));
  });
  await ui.panel.load(view);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((url) => [url.searchParams.get('start_date'), url.searchParams.get('end_date')]), [['2026-10-28', '2026-10-29'], ['2026-10-26', '2026-10-27']]);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /Total downloader/);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /class="value">30</);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /vs 2 hari sebelumnya \(30\)/);
  assert.match(ui.elements.get('downloaderRange').textContent, /2026-10-28–2026-10-29/);
});

test('all-platform period mode requests up to 31 days per server call (one Markaz daily-metrics request)', async () => {
  const calls = [];
  const ui = setup(async (url) => {
    calls.push(url);
    return Response.json(payload(url.searchParams.get('start_date'), [10, 10]));
  });
  await ui.panel.load({ ...view, platform: 'all', platformLabel: 'Semua platform' });
  assert.equal(calls.length, 2, 'periode dan pembanding masing-masing satu permintaan');
  assert.deepEqual(calls.map((url) => [url.searchParams.get('start_date'), url.searchParams.get('end_date')]), [['2026-10-28', '2026-10-29'], ['2026-10-26', '2026-10-27']]);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, />20</);
});

test('downloader occupies one KPI and asynchronous updates preserve the transaction cards', async () => {
  const pending = [];
  const ui = setup((url) => new Promise((resolve) => pending.push({ url, resolve })));
  const sales = globalThis.document.getElementById('salesKpis');
  sales.innerHTML = '<div class="kpi">Omzet (sukses)</div><div class="kpi">Transaksi sukses</div>';
  const originalSales = sales.innerHTML;
  const load = ui.panel.load(view);
  assert.equal((ui.elements.get('downloaderKpi').innerHTML.match(/class="kpi"/g) || []).length, 1);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /Sedang memuat/);
  for (const request of pending) request.resolve(Response.json(payload(request.url.searchParams.get('start_date'), request.url.searchParams.get('start_date') === view.range.start ? [10, 20] : [5, 10])));
  await load;
  const kpi = ui.elements.get('downloaderKpi').innerHTML;
  assert.equal((kpi.match(/class="kpi"/g) || []).length, 1);
  assert.match(kpi, /class="value">30</);
  assert.match(kpi, /class="up">▲ 100%/);
  assert.match(kpi, /vs 2 hari sebelumnya \(15\)/);
  assert.match(kpi, /2026-10-28–2026-10-29/);
  assert.equal(sales.innerHTML, originalSales);
});

test('conversion receives full filtered downloader totals and the exact dashboard scope', async () => {
  const updates = [];
  const ui = setup(async (url) => Response.json(payload(url.searchParams.get('start_date'), [10, 20])), (value) => updates.push(value));
  await ui.panel.load({ ...view, requestId: 7 });
  assert.equal(updates[0].loading, true);
  const latest = updates.at(-1);
  assert.equal(latest.loading, false);
  assert.equal(latest.view.requestId, 7);
  assert.deepEqual(latest.view.range, view.range);
  assert.equal(latest.current.summary.total, 30);
  assert.equal(latest.previous.data[0].date, '2026-10-26');
  assert.equal(latest.view.compare.short, '2 hari sebelumnya');
});

test('year comparison preserves its entire range and label for conversion', async () => {
  const updates = [];
  const ui = setup(async (url) => Response.json(payload(url.searchParams.get('start_date'), [10, 20])), (value) => updates.push(value));
  await ui.panel.load({ ...view, compare: { mode: 'yoy', short: 'tahun lalu', start: '2025-10-28', end: '2025-10-29' } });
  const latest = updates.at(-1);
  assert.equal(latest.view.compare.short, 'tahun lalu');
  assert.equal(latest.view.compare.start, '2025-10-28');
  assert.equal(latest.previous.data[0].date, '2025-10-28');
  assert.equal(latest.previous.summary.total, 30);
});

test('monthly comparison fetches all four matching days and reload preserves both ranges', async () => {
  const calls = [];
  const ui = setup(async (url) => {
    calls.push(url);
    const start = url.searchParams.get('start_date');
    const end = url.searchParams.get('end_date');
    const length = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
    return Response.json(payload(start, Array(length).fill(10)));
  });
  const source = { ...view, range: { start: '2026-11-01', end: '2026-11-04', days: 4 }, compare: compareRange('mom', '2026-11-01', '2026-11-04') };
  await ui.panel.load(source);
  assert.deepEqual(calls.map((url) => [url.searchParams.get('start_date'), url.searchParams.get('end_date')]), [['2026-11-01', '2026-11-04'], ['2026-10-01', '2026-10-04']]);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /vs bulan lalu \(40\)/);
  calls.length = 0;
  await ui.elements.get('reloadDownloaders').handlers.click();
  assert.deepEqual(calls.map((url) => [url.searchParams.get('start_date'), url.searchParams.get('end_date')]), [['2026-11-01', '2026-11-04'], ['2026-10-01', '2026-10-04']]);
  assert.match(ui.elements.get('downloaderKpi').innerHTML, /vs bulan lalu \(40\)/);
});

test('downloader and conversion stay aligned to the full dashboard range for every comparison and platform change', async () => {
  for (const mode of ['prev', 'yoy', 'mom']) {
    const element = { innerHTML: '' };
    const conversion = createConversionKpi({
      element, esc: String, num: String, pct: (value) => `${Number((value * 100).toFixed(1))}%`,
      rangeLabel: (start, end) => `${start}–${end}`,
    });
    const updates = [];
    const ui = setup(async (url) => {
      const start = url.searchParams.get('start_date');
      const end = url.searchParams.get('end_date');
      const days = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
      return Response.json(payload(start, Array(days).fill(start >= '2026-11-01' ? 10 : 20)));
    }, (value) => { updates.push(value); conversion.setDownloaders(value); });
    const source = { ...view, requestId: 1, range: { start: '2026-11-01', end: '2026-11-09', days: 9 }, compare: compareRange(mode, '2026-11-01', '2026-11-09') };
    const buyer = (custKey, day, platform = 'jadiasn', status = 1) => ({ custKey, day, platform, status });
    const sales = {
      rows: [buyer('early', '2026-11-01'), buyer('middle', '2026-11-03'), buyer('late', '2026-11-08'), buyer('early', '2026-11-09'), buyer('pending', '2026-11-04', 'jadiasn', 0), buyer('other', '2026-11-09', 'cerebrum')],
      previousRows: [buyer('old', source.compare.start), buyer('old', source.compare.end)], complete: true, previousComplete: true,
    };
    conversion.begin(1);
    conversion.setSales(1, sales);
    await ui.panel.load(source);
    const result = updates.at(-1);
    assert.deepEqual(result.view.range, source.range);
    assert.deepEqual(result.view.compare, source.compare);
    assert.equal(result.current.summary.days, 9);
    assert.equal(result.current.summary.total, 90);
    assert.equal(result.previous.summary.days, 9);
    assert.equal(result.previous.summary.total, 180);
    assert.match(ui.elements.get('downloaderKpi').innerHTML, /class="value">90</);
    assert.match(element.innerHTML, /class="value">3.3%</);
    assert.match(element.innerHTML, /3 pembeli \/ 90 downloader/);
    assert.ok(element.innerHTML.includes(`vs ${source.compare.short} (0.6%)`));
    assert.match(element.innerHTML, /2026-11-01–2026-11-09/);

    const oneDay = { ...source, requestId: 2, platform: 'cerebrum', platformLabel: 'Cerebrum', range: { start: '2026-11-09', end: '2026-11-09', days: 1 }, compare: compareRange(mode, '2026-11-09', '2026-11-09') };
    conversion.begin(2);
    conversion.setSales(2, { ...sales, previousRows: [buyer('previous-cerebrum', oneDay.compare.start, 'cerebrum')] });
    await ui.panel.load(oneDay);
    assert.match(ui.elements.get('downloaderKpi').innerHTML, /class="value">10</);
    assert.match(element.innerHTML, /class="value">10%</);
    assert.match(element.innerHTML, /1 pembeli \/ 10 downloader/);
    assert.match(element.innerHTML, /2026-11-09–2026-11-09/);
  }
});
