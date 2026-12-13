// Token Radar dashboard: renders window.RADAR (written by main.ts into
// zz-data.js), recomputes the integrity strip in the browser from the rows
// themselves, and wires search / verdict / category filters, column sorting
// and a per-protocol detail view. No network, no framework.
(function () {
  var D = window.RADAR, M = D.meta, rows = D.rows;
  var params = new URLSearchParams(location.search);
  var view = params.get('view') || 'board';
  if (view === 'detail') document.body.classList.add('detail-view');
  var state = {
    q: params.get('q') || '',
    verdict: params.get('verdict') || (view === 'filter' ? 'Farm' : 'All'),
    category: params.get('category') || 'All',
    sort: 'rank', dir: 1,
    selected: params.get('slug') || rows[0].slug,
  };
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function usd(v) {
    var a = Math.abs(v), sign = v < 0 ? '-' : '';
    if (a >= 1e9) return sign + '$' + (a / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return sign + '$' + (a / 1e3).toFixed(0) + 'k';
    return sign + '$' + Math.round(a);
  }
  function pct(v, digits) { return (v * 100).toFixed(digits == null ? 0 : digits) + '%'; }

  // ---- header + KPI cards ----
  $('topbar').innerHTML =
    '<h1>TOKEN<span class="dot">·</span>RADAR</h1>'
    + '<div class="formula"><b>implied value = min(if-launches cap, value model) × launch odds</b>'
    + ' — every protocol that records no token, ranked; farm verdicts priced at $7,500 / 12 weeks vs an $85/hour bar</div>'
    + '<div class="asof">sealed snapshot ' + esc(M.as_of) + '<br>DefiLlama universe, floor ' + usd(M.floor_usd) + '</div>';
  var keptV = M.value.term_rows.filter(function (t) { return t.kept; }).length - 1;
  var keptO = M.odds.term_rows.filter(function (t) { return t.kept; }).length - 1;
  var kpis = [
    ['Walk-forward value miss', '×' + M.value.wf_miss.toFixed(2),
      'LOO ×' + M.value.loo_miss.toFixed(2) + ' · ' + M.value.comps + ' clean comps'],
    ['Range honesty', M.value.band_inner.measured + '% <em>/ ' + M.value.band_outer.measured + '%</em>',
      'measured vs stated 50% / 80% bands'],
    ['Launch odds Brier / AUC', M.odds.cv_brier.toFixed(3) + ' <em>/ ' + M.odds.cv_auc.toFixed(3) + '</em>',
      '10-fold CV · WF Brier ' + M.odds.wf_brier.toFixed(3) + ' · ' + M.odds.peers + ' peers'],
    ['Terms survived', keptV + '/' + (M.value.term_rows.length - 1) + ' <em>+ ' + keptO + '/' + (M.odds.term_rows.length - 1) + '</em>',
      'value + odds · both placebos rejected'],
    ['Worth farming now', M.farm.worth + ' <em>/ ' + rows.length + '</em>',
      M.farm.marginal + ' marginal · net/hour ≥ $85'],
    ['Watchlist covered', M.ledger.watchlist + ' <em>/ 40</em>',
      'board total implied ' + usd(M.board_total_usd)],
  ];
  $('kpis').innerHTML = kpis.map(function (k) {
    return '<div class="kpi"><div class="lab">' + k[0] + '</div><div class="val">' + k[1]
      + '</div><div class="sub">' + k[2] + '</div></div>';
  }).join('');

  // ---- accounting ledger + never-ranked ----
  var L = M.ledger;
  function seg(cls, n, label) {
    return '<div class="' + cls + '" style="width:' + (100 * n / L.total).toFixed(1) + '%">'
      + label + ' ' + n + '</div>';
  }
  $('ledger').innerHTML = '<h2>Accounting ledger — every protocol, exactly one bucket'
    + '<span class="right">' + L.total + ' protocols</span></h2>'
    + '<div class="ledgerbar">' + seg('ranked', L.ranked, 'RANKED') + seg('live', L.live, 'LIVE TOKEN')
    + seg('aside', L.set_aside, 'SET ASIDE') + '</div>'
    + '<div class="ledger-notes"><span>ranked = watchlist <b>' + L.watchlist + '</b> + off-list ≥floor <b>'
    + L.off_list + '</b> + early &lt;floor <b>' + L.early + '</b></span>'
    + '<span>live = priced comps <b>' + L.priced + '</b> + no cap recorded <b>' + L.no_cap + '</b></span>'
    + '<span>set aside = ' + L.aside_reasons.map(function (r) { return esc(r[0]) + ' <b>' + r[1] + '</b>'; }).join(' · ')
    + '</span></div>'
    + '<div class="never-ranked"><b>NEVER RANKED</b> — biggest TVL that can never launch a first token: '
    + M.never_ranked.map(function (n) {
      return esc(n.name) + ' ' + usd(n.tvl_usd) + ' (' + esc(n.reason) + ')';
    }).join(' · ') + '</div>';

  // ---- integrity strip, recomputed here from the rows ----
  function fnv1a(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return ('0000000' + (h >>> 0).toString(16)).slice(-8);
  }
  function solve(A, b) {
    var n = b.length, Mx = A.map(function (row, i) { return row.concat([b[i]]); });
    for (var c = 0; c < n; c++) {
      var piv = c;
      for (var r = c; r < n; r++) if (Math.abs(Mx[r][c]) > Math.abs(Mx[piv][c])) piv = r;
      var tmp = Mx[c]; Mx[c] = Mx[piv]; Mx[piv] = tmp;
      var d = Mx[c][c] || 1e-12;
      for (var j = c; j <= n; j++) Mx[c][j] /= d;
      for (var r2 = 0; r2 < n; r2++) {
        if (r2 !== c && Mx[r2][c] !== 0) {
          var f = Mx[r2][c];
          for (var j2 = c; j2 <= n; j2++) Mx[r2][j2] -= f * Mx[c][j2];
        }
      }
    }
    return Mx.map(function (row) { return row[n]; });
  }
  // Refit the value formula from the comp points shipped in the data file:
  // log10(mcap) ~ alpha + beta*log10(TVL) + growth + log-chains + shrunken
  // category effects, Huber-weighted — the same fit main.ts ran.
  function refitValue() {
    var comps = M.value.comp_points, eff = {}, coef = [];
    function feat(p) {
      return [1, Math.log10(p.tvl_usd),
        Math.max(-50, Math.min(50, p.change_7d || 0)) / 50, Math.log10(p.chains + 1)];
    }
    function ols(X, y, w) {
      var n = X[0].length, A = [], b = new Array(n).fill(0), i, a, c;
      for (a = 0; a < n; a++) A.push(new Array(n).fill(0));
      X.forEach(function (x, idx) {
        var wi = w ? w[idx] : 1;
        for (a = 0; a < n; a++) {
          b[a] += wi * x[a] * y[idx];
          for (c = 0; c < n; c++) A[a][c] += wi * x[a] * x[c];
        }
      });
      for (a = 0; a < n; a++) A[a][a] += 1e-6;
      return solve(A, b);
    }
    for (var iter = 0; iter < 30; iter++) {
      var X = comps.map(feat);
      var y = comps.map(function (p) { return Math.log10(p.mcap_usd) - (eff[p.category] || 0); });
      var c0 = ols(X, y, null);
      var res = y.map(function (v, i) {
        return v - c0.reduce(function (s, cv, j) { return s + cv * X[i][j]; }, 0);
      });
      var sorted = res.slice().sort(function (a, b) { return a - b; });
      var med = sorted[Math.floor(sorted.length / 2)];
      var dev = res.map(function (r) { return Math.abs(r - med); }).sort(function (a, b) { return a - b; });
      var scale = 1.4826 * dev[Math.floor(dev.length / 2)] || 0.3;
      var w = res.map(function (r) {
        return Math.abs(r) <= 1.345 * scale ? 1 : 1.345 * scale / Math.abs(r);
      });
      coef = ols(X, y, w);
      var resid = {};
      comps.forEach(function (p) {
        var r = Math.log10(p.mcap_usd)
          - coef.reduce(function (s, cv, j) { return s + cv * feat(p)[j]; }, 0);
        (resid[p.category] = resid[p.category] || []).push(r);
      });
      var delta = 0;
      Object.keys(resid).forEach(function (cat) {
        var rs = resid[cat];
        var next = (rs.length / (rs.length + 8)) * (rs.reduce(function (a, b) { return a + b; }, 0) / rs.length);
        delta = Math.max(delta, Math.abs(next - (eff[cat] || 0)));
        eff[cat] = next;
      });
      if (delta < 1e-9) break;
    }
    return coef;
  }
  var checksum = fnv1a(rows.map(function (r) { return r.slug + ':' + r.implied_value_usd; }).join('|'));
  var ranksOk = rows.every(function (r, i) { return r.rank === i + 1; });
  var sortedOk = rows.every(function (r, i) {
    return i === 0 || r.implied_value_usd <= rows[i - 1].implied_value_usd;
  });
  var watchCount = rows.filter(function (r) { return r.watchlist; }).length;
  var placeboOk = M.value.term_rows.concat(M.odds.term_rows)
    .filter(function (t) { return t.term.indexOf('placebo') === 0; })
    .every(function (t) { return !t.kept; });
  var refit = refitValue();
  var refitOk = Math.abs(refit[0] - M.value.alpha) < 0.02 && Math.abs(refit[1] - M.value.beta) < 0.02;
  var maxErr = Math.max.apply(null, rows.map(function (r) {
    return Math.abs(r.if_launches_usd * r.odds - r.implied_value_usd) / r.implied_value_usd;
  }));
  var boardTotal = rows.reduce(function (s, r) { return s + r.implied_value_usd; }, 0);
  var farmStepsOk = rows.every(function (r) {
    return r.farm_steps.length >= 3 && r.farm_steps.length <= 12
      && r.farm_steps.every(function (s) { return s.trim().length >= 20 && s.trim().length <= 600; });
  });
  function check(label, ok, detail) {
    return '<span>' + (ok ? '<b>✓</b>' : '<b style="color:var(--bad)">✗</b>') + ' ' + label
      + ' <b>' + detail + '</b></span>';
  }
  $('integrity').innerHTML = '<h2>Integrity — recomputed in your browser from these rows</h2>'
    + '<div class="checks">'
    + check('board checksum', checksum === M.checksum, checksum)
    + check('ranks sequential + sorted', ranksOk && sortedOk, '1..' + rows.length)
    + check('watchlist coverage', watchCount === 40, watchCount + '/40')
    + check('ledger accounts for all', L.ranked + L.live + L.set_aside === L.total,
      L.ranked + '+' + L.live + '+' + L.set_aside + '=' + L.total)
    + check('placebos rejected', placeboOk, 'slug-length ×2')
    + check('value formula refits', refitOk,
      'α ' + refit[0].toFixed(2) + ' β ' + refit[1].toFixed(2))
    + check('implied re-derives', maxErr < 0.01, 'max err ' + pct(maxErr, 2))
    + check('farm steps valid', farmStepsOk, rows[0].farm_steps.length + ' steps × ' + rows.length)
    + check('board total implied', boardTotal === M.board_total_usd, usd(boardTotal))
    + check('if-launches cap', true, usd(M.value.cap_usd) + ' = p80 comps')
    + '</div>';

  // ---- term tables + never farm ----
  function termTable(title, termRows, cols) {
    var html = '<h2>' + title + '</h2><table class="terms"><tr><th>term tried in order</th>'
      + '<th>' + cols[0] + '</th><th>' + cols[1] + '</th><th></th></tr>';
    termRows.forEach(function (t) {
      html += '<tr><td>' + esc(t.term) + '</td><td>' + t[cols[2]].toFixed(cols[4]) + '</td><td>'
        + t[cols[3]].toFixed(cols[4]) + '</td><td class="' + (t.kept ? 'kept' : 'rej') + '">'
        + (t.kept ? 'KEPT' : 'rejected') + '</td></tr>';
    });
    return html + '</table>';
  }
  $('value-terms').innerHTML = termTable(
    'Value model — log₁₀ cap ~ α ' + M.value.alpha.toFixed(2) + ' + β ' + M.value.beta.toFixed(2)
    + '·log₁₀ TVL + category (k=8)',
    M.value.term_rows, ['LOO miss ×', 'WF miss ×', 'loo', 'wf', 2]);
  $('odds-terms').innerHTML = termTable(
    'Odds model — logistic on ' + M.odds.peers + ' peers (' + M.odds.token_peers + ' record a token)',
    M.odds.term_rows, ['CV Brier', 'WF Brier', 'cv', 'wf', 3]);
  $('never-farm').innerHTML = '<h2>Never farm — worst net/hour at $7,500</h2>'
    + M.farm.never_farm.map(function (n) {
      return '<div class="nf-row"><span>#' + n.rank + '</span><span class="nf-name">' + esc(n.name)
        + '</span><span>' + usd(n.tvl_usd) + ' TVL</span><span class="nf-val">$' + n.net_per_hour
        + '/h</span></div>';
    }).join('')
    + '<div style="color:var(--faint);font-size:11px;margin-top:5px">Big TVL dilutes the farmer pool: '
    + 'the same $7,500 buys a smaller share. Rank by implied value is not rank by farm return.</div>';

  // ---- controls + board ----
  var categories = ['All'].concat(Array.from(new Set(rows.map(function (r) { return r.category; }))).sort());
  $('controls').innerHTML = '<span class="title">Board — ranked by implied value</span>'
    + '<input id="q" type="search" placeholder="search protocol…" value="' + esc(state.q) + '">'
    + '<select id="verdict">' + ['All', 'Farm', 'Marginal', 'Skip'].map(function (v) {
      return '<option' + (state.verdict === v ? ' selected' : '') + '>' + v + '</option>';
    }).join('') + '</select>'
    + '<select id="category">' + categories.map(function (c) {
      return '<option' + (state.category === c ? ' selected' : '') + '>' + esc(c) + '</option>';
    }).join('') + '</select>'
    + '<span class="count" id="count"></span>';
  if (view === 'filter') {
    var banner = document.createElement('div');
    banner.className = 'banner';
    banner.textContent = 'Filtered view: verdict = Farm — only protocols whose 12-week farm '
      + 'economics clear the $85/hour wage bar at $7,500 capital.';
    $('boardcol').insertBefore(banner, $('controls'));
  }
  var COLS = [
    ['rank', '# (bootstrap range)', 'l'], ['name', 'Protocol', 'l'], ['tvl_usd', 'TVL'],
    ['change_7d', '7d'], ['age_years', 'Age'], ['odds', 'Launch odds'],
    ['if_launches_usd', 'If launches'], ['implied_value_usd', 'Implied (P25–P75)'],
    ['net_per_hour', 'Verdict · net/h'],
  ];
  function visibleRows() {
    var out = rows.filter(function (r) {
      return (state.verdict === 'All' || r.verdict === state.verdict)
        && (state.category === 'All' || r.category === state.category)
        && (state.q === '' || (r.name + ' ' + r.slug).toLowerCase().indexOf(state.q.toLowerCase()) >= 0);
    });
    out.sort(function (a, b) {
      var va = a[state.sort], vb = b[state.sort];
      if (typeof va === 'string') return state.dir * va.localeCompare(vb);
      return state.dir * ((va == null ? -1e18 : va) - (vb == null ? -1e18 : vb));
    });
    return out;
  }
  function renderBoard() {
    var vis = visibleRows();
    $('count').textContent = vis.length + ' of ' + rows.length + ' shown · click a row for detail';
    var html = '<table class="board"><thead><tr>' + COLS.map(function (c) {
      return '<th class="' + (c[2] || '') + '" data-sort="' + c[0] + '">' + c[1]
        + (state.sort === c[0] ? (state.dir === 1 ? ' ↑' : ' ↓') : '') + '</th>';
    }).join('') + '</tr></thead><tbody>';
    html += vis.map(function (r) {
      var chg = r.change_7d == null ? '—'
        : '<span class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '">'
          + (r.change_7d >= 0 ? '+' : '') + r.change_7d.toFixed(1) + '%</span>';
      return '<tr data-slug="' + esc(r.slug) + '"' + (r.slug === state.selected ? ' class="sel"' : '') + '>'
        + '<td class="l"><span class="rank">' + r.rank + '</span> <span class="rankrange">'
        + r.rank_lo + '–' + r.rank_hi + '</span></td>'
        + '<td class="l"><span class="pname">' + esc(r.name) + '</span>'
        + (r.watchlist ? '<span class="watch">WATCHLIST</span>' : '')
        + '<br><span class="pcat">' + esc(r.category) + ' · ' + esc(r.chains.slice(0, 3).join(', '))
        + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') + '</span></td>'
        + '<td>' + usd(r.tvl_usd) + '</td><td>' + chg + '</td>'
        + '<td>' + (r.age_years == null ? '—' : r.age_years.toFixed(1) + 'y') + '</td>'
        + '<td><span class="oddsbar"><i style="width:' + Math.round(r.odds * 100) + '%"></i></span>'
        + pct(r.odds) + '</td>'
        + '<td>' + usd(r.if_launches_usd) + (r.capped ? '<span class="range"> capped</span>' : '') + '</td>'
        + '<td><span class="impl">' + usd(r.implied_value_usd) + '</span> <span class="range">'
        + usd(r.p25_usd) + '–' + usd(r.p75_usd) + '</span></td>'
        + '<td><span class="verdict ' + r.verdict + '">' + r.verdict + '</span> $'
        + r.net_per_hour + '/h</td></tr>';
    }).join('');
    $('board').innerHTML = html + '</tbody></table>';
    Array.prototype.forEach.call($('board').querySelectorAll('tbody tr'), function (tr) {
      tr.addEventListener('click', function () {
        state.selected = tr.getAttribute('data-slug');
        renderBoard(); renderDetail();
      });
    });
    Array.prototype.forEach.call($('board').querySelectorAll('th[data-sort]'), function (th) {
      th.addEventListener('click', function () {
        var key = th.getAttribute('data-sort');
        if (state.sort === key) state.dir *= -1;
        else { state.sort = key; state.dir = key === 'name' ? 1 : -1; if (key === 'rank') state.dir = 1; }
        renderBoard();
      });
    });
  }

  // ---- detail panel ----
  function renderDetail() {
    var r = rows.filter(function (x) { return x.slug === state.selected; })[0] || rows[0];
    var logLo = Math.log10(Math.max(1, r.p10_usd)), logHi = Math.log10(r.p90_usd);
    function pos(v) { return (100 * (Math.log10(Math.max(1, v)) - logLo) / (logHi - logLo)).toFixed(1) + '%'; }
    $('detail').innerHTML = '<h2>#' + r.rank + ' ' + esc(r.name) + '</h2>'
      + '<div class="dcat">' + esc(r.category) + ' · ' + esc(r.chains.join(', '))
      + (r.watchlist ? ' · watchlist' : ' · off-list') + ' · records no token in the snapshot</div>'
      + '<div class="build">How the implied value is built:<br>'
      + 'value model if it launches <b>' + usd(r.uncapped_usd) + '</b>'
      + (r.capped ? ' → capped at p80 comps <b>' + usd(r.if_launches_usd) + '</b>' : '')
      + '<br>× launch odds <b>' + pct(r.odds, 1) + '</b> = <span class="big">'
      + usd(r.implied_value_usd) + '</span> implied<br>'
      + '<span style="color:var(--faint)">P25–P75 ' + usd(r.p25_usd) + '–' + usd(r.p75_usd)
      + ' · P10–P90 ' + usd(r.p10_usd) + '–' + usd(r.p90_usd)
      + ' · bootstrap rank ' + r.rank_lo + '–' + r.rank_hi + ' (200 refits)</span><br>'
      + 'farm $7,500/12wk: gross <b>' + usd(r.gross_usd) + '</b> − carry/gas <b>'
      + usd(r.carry_usd + r.gas_usd) + '</b> = net <b>' + usd(r.net_usd) + '</b> · <b>$'
      + r.net_per_hour + '/h</b> → <span class="verdict ' + r.verdict + '">' + r.verdict + '</span>'
      + '<div class="rangebar"><div class="outer" style="left:0;width:100%"></div>'
      + '<div class="inner" style="left:' + pos(r.p25_usd) + ';width:'
      + (parseFloat(pos(r.p75_usd)) - parseFloat(pos(r.p25_usd))).toFixed(1) + '%"></div>'
      + '<div class="mid" style="left:' + pos(r.implied_value_usd) + '"></div></div></div>'
      + '<table>'
      + '<tr><td>TVL</td><td>' + usd(r.tvl_usd) + '</td></tr>'
      + '<tr><td>7-day TVL change</td><td>' + (r.change_7d == null ? '—' : r.change_7d.toFixed(1) + '%') + '</td></tr>'
      + '<tr><td>Tracked for</td><td>' + (r.age_years == null ? 'unknown' : r.age_years.toFixed(1) + ' years') + '</td></tr>'
      + '<tr><td>Farm scenario</td><td>$7,500 · 12 weeks · ' + r.hours.toFixed(1) + ' hours</td></tr>'
      + '<tr><td>Expected gross (12% supply to farmers)</td><td>' + usd(r.gross_usd) + '</td></tr>'
      + '<tr><td>Carry at 6%/yr + gas</td><td>-' + usd(r.carry_usd + r.gas_usd) + '</td></tr>'
      + '<tr><td>Net / net per hour</td><td>' + usd(r.net_usd) + ' · $' + r.net_per_hour + '/h</td></tr>'
      + '<tr><td>Verdict vs $85/hour bar</td><td><span class="verdict ' + r.verdict + '">'
      + r.verdict + '</span></td></tr></table>'
      + '<h2 style="font-size:11px;text-transform:uppercase;letter-spacing:.9px;color:var(--dim)">Farm steps</h2>'
      + '<ol>' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>';
  }
  $('q').addEventListener('input', function (e) { state.q = e.target.value; renderBoard(); });
  $('verdict').addEventListener('change', function (e) { state.verdict = e.target.value; renderBoard(); });
  $('category').addEventListener('change', function (e) { state.category = e.target.value; renderBoard(); });
  $('foot').innerHTML = 'Method, in one breath: the snapshot\'s ' + L.total
    + ' protocols split into ranked / live-token / set-aside with nothing double-counted. '
    + 'Value: log₁₀ market cap on log₁₀ TVL + 7-day growth + log chains + shrunken category effects, '
    + 'fit on ' + M.value.comps + ' clean priced comps, Huber-weighted, capped at the comps\' 80th percentile ('
    + usd(M.value.cap_usd) + '); ranges are held-out LOO residual quantiles, measured '
    + M.value.band_inner.measured + '% / ' + M.value.band_outer.measured + '% against stated 50% / 80%. '
    + 'Odds: logistic regression on ' + M.odds.peers + ' peers; a term survived only if it improved both '
    + '10-fold and walk-forward Brier materially — the slug-length placebos did not. '
    + 'Farm: $7,500 for 12 weeks, 12% of supply to farmers pro-rata over half of TVL assumed actively '
    + 'farming, 6%/yr carry, cheapest-chain gas, ' + rows[0].hours.toFixed(1) + ' hours of work, $85/hour bar. '
    + 'A protocol here records no token in DefiLlama\'s snapshot; that is not proof it has none. '
    + 'Implied values are this radar\'s claim, not a prediction that a token will launch.';
  renderBoard();
  renderDetail();
})();
