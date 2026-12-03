(() => {
  const state = {
    activeTab: 'shot',
    equipment: [],
    activeEquipment: { machine: null, grinder: null },
    beans: [],
    calibration: {
      totalRatings: 0,
      minRequired: 3,
      remaining: 3,
      isCalibrating: true,
      statusText: 'Kalibrierung läuft...',
      favoriteNotes: [],
    },
    latestShot: null,
    recentShots: [],
    maintenance: {
      interval: 30,
      shotsSinceBackflush: 0,
      lastBackflushAt: null,
      totalShots: 0,
      due: false,
    },
    aiStatus: { configured: false, source: null, maskedKey: null, model: 'gemini-3-flash-preview' },

    shotStars: 3,
    tasteSlider: 0,
    selectedSymptoms: new Set(),
    lastAiSuggestedParams: null,

    timerRunning: false,
    timerStartMs: 0,
    timerInterval: null,

    beanFormRating: null,
    beanFormBagWeight: 250,
    pendingScanFullDataUrl: '',
    pendingBeanThumbDataUrl: '',

    // Bohnen-Detailansicht & gerankte Extraktionen
    selectedBeanDetailId: null,
    detailShots: [],
    detailSort: 'taste', // 'taste' | 'date'
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, type = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 3000);
  }

  async function api(url, options = {}) {
    if (
      state.useStandalone ||
      (window.CremaStandaloneEngine && window.CremaStandaloneEngine.isGithubPagesHost())
    ) {
      state.useStandalone = true;
      return window.CremaStandaloneEngine.request(url, options);
    }

    const opts = { ...options };
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }

    let res;
    try {
      res = await fetch(url, opts);
    } catch (netErr) {
      if (window.CremaStandaloneEngine) {
        state.useStandalone = true;
        return window.CremaStandaloneEngine.request(url, options);
      }
      throw netErr;
    }

    if (res.status === 404 && url === '/api/bootstrap' && window.CremaStandaloneEngine) {
      state.useStandalone = true;
      return window.CremaStandaloneEngine.request(url, options);
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Fehler (${res.status})`);
      err.code = data.code;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function handleApiError(err, customMissingKeyMsg) {
    if (err && err.code === 'MISSING_API_KEY') {
      showToast(
        customMissingKeyMsg || 'Bitte trage unter „Setup“ deinen Gemini API-Key ein.',
        'error'
      );
      switchTab('equipment');
      $('input-gemini-key').focus();
      return;
    }
    showToast(err?.message || 'Ein Fehler ist aufgetreten.', 'error');
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.view').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `panel-${tabName}`);
    });
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    if (tabName !== 'beans') {
      closeBeanDetail(false);
    }
  }

  // --- Hilfsfunktionen: Röstalter, Bestand, Datum, Geschmacks-Ranking ---
  function getRoastAgeInfo(roastDate) {
    if (!roastDate) return null;
    const parsed = new Date(`${roastDate}T00:00:00`);
    if (Number.isNaN(parsed.getTime())) return null;
    const diffDays = Math.floor((Date.now() - parsed.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays < 0) return { days: diffDays, short: roastDate, badge: `Röstung ${roastDate}`, cls: '' };
    if (diffDays === 0) return { days: 0, short: 'Heute geröstet', badge: 'Heute · Sehr frisch', cls: 'fresh-warn' };
    if (diffDays < 5) return { days: diffDays, short: `vor ${diffDays} T.`, badge: `${diffDays} T. · Sehr frisch`, cls: 'fresh-warn' };
    if (diffDays <= 45) return { days: diffDays, short: `vor ${diffDays} T.`, badge: `${diffDays} T. · Optimal gereift`, cls: 'fresh-ok' };
    return { days: diffDays, short: `vor ${diffDays} T.`, badge: `${diffDays} T. · Ältere Röstung`, cls: '' };
  }

  function getBeanStockInfo(bean) {
    if (!bean || !bean.bag_weight_g || Number(bean.bag_weight_g) <= 0) return null;
    const total = Number(bean.bag_weight_g);
    const rem =
      bean.remaining_g !== null && bean.remaining_g !== undefined
        ? Math.max(0, Number(bean.remaining_g))
        : total;
    const pct = Math.max(0, Math.min(100, Math.round((rem / total) * 100)));
    const shotsLeft = Math.floor(rem / 18);
    const cls = rem <= 0 ? 'empty' : rem < 55 ? 'low' : '';
    return {
      total,
      rem: Math.round(rem),
      pct,
      shotsLeft,
      cls,
      label: `${Math.round(rem)}g / ${Math.round(total)}g`,
      shotsText: rem <= 0 ? 'Leer' : `~${shotsLeft} ${shotsLeft === 1 ? 'Bezug' : 'Bezüge'}`,
    };
  }

  function getBeanInitials(bean) {
    const src = (bean?.name || bean?.roaster || 'C').trim();
    const parts = src.split(/\s+/).filter(Boolean);
    return parts.length >= 2
      ? (parts[0][0] + parts[1][0]).toUpperCase()
      : src.slice(0, 2).toUpperCase();
  }

  function formatShotDate(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr.includes('T') ? isoStr : `${isoStr.replace(' ', 'T')}Z`);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('de-DE', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function rankShotsByTaste(shots) {
    return [...shots].sort((a, b) => {
      const starDiff = Number(b.stars || 0) - Number(a.stars || 0);
      if (starDiff !== 0) return starDiff;
      const balDiff = Math.abs(Number(a.taste_slider || 0)) - Math.abs(Number(b.taste_slider || 0));
      if (Math.abs(balDiff) > 0.0001) return balDiff;
      return Number(b.id || 0) - Number(a.id || 0);
    });
  }

  function renderStarsText(stars) {
    const n = Math.max(1, Math.min(5, Math.round(Number(stars || 0))));
    return '★'.repeat(n) + '☆'.repeat(5 - n);
  }

  // --- Header, KI Status & E61 Wartung (Feature #5) ---
  function renderHeaderAndAiStatus() {
    const machineName = state.activeEquipment.machine?.name || 'Keine Maschine';
    const grinderName = state.activeEquipment.grinder?.name || 'Keine Mühle';
    $('header-setup-line').textContent = `${machineName} · ${grinderName}`;
    $('grind-grinder-hint').textContent = grinderName;

    const dot = $('ai-status-dot');
    const label = $('ai-status-label');
    if (state.aiStatus.configured) {
      dot.classList.add('ready');
      label.textContent = 'KI bereit';
      $('modal-key-current-status').textContent = `Aktiv (${state.aiStatus.model}) · Gespeichert: ${
        state.aiStatus.maskedKey || 'Ja'
      }`;
      const canBuildLink =
        Boolean(state.aiStatus.githubPagesUrl) ||
        window.location.hostname.endsWith('github.io');
      $('mobile-link-box').classList.toggle('hidden', !canBuildLink);
    } else {
      dot.classList.remove('ready');
      label.textContent = 'KI einrichten';
      $('modal-key-current-status').textContent = 'Aktuell ist noch kein API-Key hinterlegt.';
      $('mobile-link-box').classList.add('hidden');
    }

    if (state.aiStatus.model) {
      const sel = $('input-gemini-model');
      if ([...sel.options].some((o) => o.value === state.aiStatus.model)) {
        sel.value = state.aiStatus.model;
      }
    }
  }

  function renderMaintenanceStatus() {
    const m = state.maintenance || {
      interval: 30,
      shotsSinceBackflush: 0,
      lastBackflushAt: null,
      totalShots: 0,
      due: false,
    };

    // Banner im Brühen-Tab nur wenn fällig
    const banner = $('brew-maintenance-banner');
    banner.classList.toggle('hidden', !m.due);
    $('nav-setup-maint-dot').classList.toggle('hidden', !m.due);
    if (m.due) {
      $('brew-maint-title').textContent = 'E61 Rückspülen fällig';
      $('brew-maint-sub').textContent = `${m.shotsSinceBackflush} Bezüge seit letzter Reinigung`;
    }

    // Setup-Tab Wartungskarte
    $('maint-total-shots').textContent = `${m.totalShots} ${m.totalShots === 1 ? 'Bezug' : 'Bezüge'} gesamt`;
    $('maint-counter-text').textContent = `${m.shotsSinceBackflush} / ${m.interval} Bezüge`;
    $('maint-last-text').textContent = m.lastBackflushAt
      ? `Zuletzt rückgespült: ${formatShotDate(m.lastBackflushAt)}`
      : 'Noch kein Rückspülen dokumentiert';

    const pct = Math.min(100, Math.round((m.shotsSinceBackflush / Math.max(1, m.interval)) * 100));
    const fill = $('maint-progress-fill');
    fill.style.width = `${pct}%`;
    fill.className = `stock-fill ${m.due ? 'empty' : pct >= 80 ? 'low' : 'ok'}`;

    document.querySelectorAll('[data-maint-interval]').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.maintInterval) === Number(m.interval));
    });
  }

  // --- Live Ratio, Flussrate & Extraktions-Fenster ---
  function updateLiveShotMetrics() {
    const inG = Number($('shot-in').value);
    const outG = Number($('shot-out').value);
    const timeS = Number($('shot-time').value);
    $('live-ratio-text').textContent =
      inG > 0 && outG > 0 ? `1:${(outG / inG).toFixed(1)}` : '—';
    $('live-flow-text').textContent =
      outG > 0 && timeS > 0 ? `${(outG / timeS).toFixed(1)} g/s` : '—';

    const zoneEl = $('live-zone-text');
    if (!timeS || Number.isNaN(timeS)) {
      zoneEl.textContent = '—';
      zoneEl.className = 'zone-label';
    } else if (timeS < 23) {
      zoneEl.textContent = 'Schnell';
      zoneEl.className = 'zone-label fast';
    } else if (timeS <= 33) {
      zoneEl.textContent = 'Sweetspot';
      zoneEl.className = 'zone-label sweet';
    } else {
      zoneEl.textContent = 'Langsam';
      zoneEl.className = 'zone-label slow';
    }
  }

  function renderBeanSelectDropdown() {
    const select = $('shot-bean-select');
    const prevValue = select.value;

    $('no-beans-hint').classList.toggle('hidden', state.beans.length > 0);

    select.innerHTML = [
      '<option value="">Ohne feste Bohne</option>',
      ...state.beans.map((b) => {
        const star = b.ref_in_g !== null ? ' ★' : '';
        return `<option value="${b.id}">${escapeHtml(b.roaster)} – ${escapeHtml(b.name)}${star}</option>`;
      }),
    ].join('');

    if (prevValue && state.beans.some((b) => String(b.id) === String(prevValue))) {
      select.value = prevValue;
    } else if (
      state.latestShot?.bean_id &&
      state.beans.some((b) => b.id === state.latestShot.bean_id)
    ) {
      select.value = String(state.latestShot.bean_id);
    } else if (state.beans.length > 0 && !prevValue) {
      select.value = String(state.beans[0].id);
    }

    updateCockpitBeanExtras();
    updatePerfectRecipeButtonState();
  }

  function updateCockpitBeanExtras() {
    const beanId = Number($('shot-bean-select').value);
    const bean = state.beans.find((b) => b.id === beanId);
    const banner = $('shot-reference-banner');
    const rankingBtn = $('btn-open-selected-bean-ranking');
    const stockBox = $('brew-bean-stock');

    rankingBtn.classList.toggle('hidden', !bean);

    // Feature #2: Bestand im Cockpit anzeigen
    const stock = getBeanStockInfo(bean);
    if (stock) {
      stockBox.classList.remove('hidden');
      $('brew-stock-text').textContent = `Vorrat: ${stock.label}`;
      $('brew-stock-shots').textContent = stock.shotsText;
      const fill = $('brew-stock-fill');
      fill.style.width = `${stock.pct}%`;
      fill.className = `stock-fill ${stock.cls}`;
    } else {
      stockBox.classList.add('hidden');
    }

    if (bean && bean.ref_in_g !== null) {
      banner.classList.remove('hidden');
      $('shot-reference-summary').textContent = `${bean.ref_in_g}g → ${bean.ref_out_g}g · ${bean.ref_time_s}s · ${bean.ref_temp_c}°C · MG ${bean.ref_grind}`;
    } else {
      banner.classList.add('hidden');
    }
  }

  // Feature #1: Automatischer Bohnen-Wechsel-Speicher (lädt Referenz oder #1 Best-Shot der Bohne!)
  function applyBeanPresetOnSwitch(bean, { notify = true } = {}) {
    if (!bean) return;
    if (bean.ref_in_g !== null && bean.ref_in_g !== undefined) {
      $('shot-in').value = bean.ref_in_g;
      $('shot-out').value = bean.ref_out_g;
      $('shot-time').value = bean.ref_time_s;
      $('shot-temp').value = bean.ref_temp_c;
      $('shot-grind').value = bean.ref_grind;
      $('shot-prefill-badge').textContent = `★ Referenz · ${bean.name}`;
      updateLiveShotMetrics();
      if (notify) showToast(`★ Referenzrezept für „${bean.name}“ geladen.`, 'info');
      return;
    }
    const target = bean.best_shot || bean.latest_shot;
    if (target) {
      $('shot-in').value = target.in_g;
      $('shot-out').value = target.out_g;
      $('shot-time').value = target.time_s;
      $('shot-temp').value = target.temp_c;
      $('shot-grind').value = target.grind_setting;
      $('shot-prefill-badge').textContent = bean.best_shot
        ? `🏆 Bester Bezug (${target.stars}★) · MG ${target.grind_setting}`
        : `Letzter Bezug · MG ${target.grind_setting}`;
      updateLiveShotMetrics();
      if (notify) {
        showToast(
          `Werte von „${bean.name}“ geladen (MG ${target.grind_setting}).`,
          'info'
        );
      }
    }
  }

  // Zwingendes Vorausfüllen der exakten Parameter des vorherigen Bezugs beim Laden
  function hydrateShotMaskFromLatest(latestShot) {
    if (latestShot) {
      $('shot-in').value = latestShot.in_g;
      $('shot-out').value = latestShot.out_g;
      $('shot-time').value = latestShot.time_s;
      $('shot-temp').value = latestShot.temp_c;
      $('shot-grind').value = latestShot.grind_setting;

      if (latestShot.bean_id && state.beans.some((b) => b.id === latestShot.bean_id)) {
        $('shot-bean-select').value = String(latestShot.bean_id);
      }
      $('shot-prefill-badge').textContent = `Vom letzten Bezug (#${latestShot.id})`;
    } else {
      $('shot-in').value = 18;
      $('shot-out').value = 36;
      $('shot-time').value = 28;
      $('shot-temp').value = 93;
      $('shot-grind').value = '15';
      $('shot-prefill-badge').textContent = '18g Sieb · Startwerte';
    }

    updateLiveShotMetrics();
    updateCockpitBeanExtras();
    updatePerfectRecipeButtonState();
  }

  // --- Sterne, Sauer-Neutral-Bitter Slider & Beobachtungs-Chips ---
  function setShotStars(stars) {
    state.shotStars = Math.max(1, Math.min(5, Number(stars)));
    document.querySelectorAll('#shot-stars-group .star-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.star) <= state.shotStars);
    });
    updatePerfectRecipeButtonState();
  }

  function formatTasteSliderLabel(val) {
    const v = Number(val);
    const pct = Math.round(Math.abs(v) * 100);
    if (Math.abs(v) <= 0.12) {
      return { text: 'Ausgewogen', cls: '' };
    }
    if (v < 0) {
      return { text: v <= -0.5 ? `Deutlich sauer (${pct}%)` : `Leicht sauer (${pct}%)`, cls: 'sour' };
    }
    return {
      text: v >= 0.5 ? `Deutlich bitter (${pct}%)` : `Leicht bitter (${pct}%)`,
      cls: 'bitter',
    };
  }

  function setTasteSlider(val) {
    const clamped = Math.max(-1, Math.min(1, Number(val)));
    state.tasteSlider = clamped;
    $('shot-taste-slider').value = String(clamped);
    const info = formatTasteSliderLabel(clamped);
    const pill = $('taste-readout-pill');
    pill.textContent = info.text;
    pill.className = `taste-status ${info.cls}`.trim();
    updatePerfectRecipeButtonState();
  }

  function clearSymptoms() {
    state.selectedSymptoms.clear();
    document.querySelectorAll('#shot-symptom-chips .symptom-chip').forEach((chip) => {
      chip.classList.remove('active');
    });
  }

  function updatePerfectRecipeButtonState() {
    const isFiveStars = state.shotStars === 5;
    const isNeutral = Math.abs(state.tasteSlider) <= 0.12;
    const hasBean = Boolean($('shot-bean-select').value);

    const btn = $('btn-save-reference-recipe');
    if (isFiveStars && isNeutral && hasBean) {
      btn.disabled = false;
      btn.textContent = '★ Als Referenz';
    } else if (isFiveStars && isNeutral && !hasBean) {
      btn.disabled = true;
      btn.textContent = '★ Bohne wählen';
    } else {
      btn.disabled = true;
      btn.textContent = '★ Referenz (5★)';
    }
  }

  // --- Chronograph Stoppuhr ---
  function toggleShotTimer() {
    const btn = $('btn-shot-timer');
    const icon = $('shot-timer-icon');
    const label = $('shot-timer-label');

    if (!state.timerRunning) {
      state.timerRunning = true;
      state.timerStartMs = performance.now();
      btn.classList.add('running');
      icon.textContent = '■';
      label.textContent = 'Stopp';
      state.timerInterval = setInterval(() => {
        const elapsed = ((performance.now() - state.timerStartMs) / 1000).toFixed(1);
        $('shot-time').value = elapsed;
        updateLiveShotMetrics();
      }, 100);
    } else {
      clearInterval(state.timerInterval);
      state.timerRunning = false;
      const finalSec = Math.max(
        1,
        Math.round(((performance.now() - state.timerStartMs) / 1000) * 2) / 2
      );
      $('shot-time').value = finalSec;
      btn.classList.remove('running');
      icon.textContent = '▶';
      label.textContent = 'Start';
      updateLiveShotMetrics();
    }
  }

  function readShotPayload() {
    const beanVal = $('shot-bean-select').value;
    return {
      bean_id: beanVal ? Number(beanVal) : null,
      basket_size: 18,
      in_g: Number($('shot-in').value),
      out_g: Number($('shot-out').value),
      time_s: Number($('shot-time').value),
      temp_c: Number($('shot-temp').value),
      grind_setting: $('shot-grind').value.trim(),
      stars: state.shotStars,
      taste_slider: state.tasteSlider,
      notes: Array.from(state.selectedSymptoms).join(', '),
    };
  }

  function renderAiBaristaAnalysis(analysis) {
    if (!analysis) return;
    const card = $('ai-barista-result-card');
    card.classList.remove('hidden');
    $('ai-extraction-state').textContent = analysis.extraction_state || 'Analyse';
    $('ai-command-text').textContent = analysis.command || '—';
    $('ai-diagnosis-text').textContent = analysis.diagnosis || '';

    const effectEl = $('ai-effect-text');
    if (analysis.expected_effect) {
      effectEl.textContent = `→ ${analysis.expected_effect}`;
      effectEl.classList.remove('hidden');
    } else {
      effectEl.classList.add('hidden');
    }

    const sp = analysis.suggested_params;
    const changed = String(analysis.changed_param || '').toLowerCase();
    if (sp) {
      state.lastAiSuggestedParams = sp;
      $('ai-suggested-strip').classList.remove('hidden');
      const chips = [
        { key: 'in', label: `In ${sp.in_g}g` },
        { key: 'out', label: `Out ${sp.out_g}g` },
        { key: 'time', label: `Ziel ~${sp.time_s}s` },
        { key: 'grind', label: `MG ${sp.grind_setting}` },
        { key: 'temp', label: `${sp.temp_c}°C` },
      ];
      $('ai-suggested-metrics').innerHTML = chips
        .map(
          (c) =>
            `<span class="metric-chip ${c.key === changed ? 'changed' : ''}">${escapeHtml(c.label)}</span>`
        )
        .join('');
    } else {
      state.lastAiSuggestedParams = null;
      $('ai-suggested-strip').classList.add('hidden');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function saveShot({ runAi = false } = {}) {
    if (state.timerRunning) toggleShotTimer();
    const payload = readShotPayload();
    if (
      [payload.in_g, payload.out_g, payload.time_s, payload.temp_c].some(
        (n) => Number.isNaN(n) || n <= 0
      ) ||
      !payload.grind_setting
    ) {
      showToast('Bitte gültige Werte für Dosis, Ergebnis, Zeit, Temperatur & Mahlgrad eingeben.', 'error');
      return;
    }

    const btnMain = $('btn-save-and-analyze');
    const btnOnly = $('btn-save-shot-only');
    btnMain.disabled = true;
    btnOnly.disabled = true;

    let savedShot = null;
    try {
      const saved = await api('/api/shots', { method: 'POST', body: payload });
      savedShot = saved.shot;
      state.latestShot = saved.latestShot;
      state.recentShots = saved.recentShots;
      state.beans = saved.beans;
      if (saved.maintenance) state.maintenance = saved.maintenance;

      clearSymptoms();
      hydrateShotMaskFromLatest(state.latestShot);
      renderMaintenanceStatus();
      renderShotsHistory();
      renderBeansList();

      if (runAi) {
        btnMain.textContent = 'KI-Barista analysiert…';
        const aiRes = await api('/api/ai/barista', {
          method: 'POST',
          body: { ...payload, shot_id: savedShot.id },
        });
        state.recentShots = aiRes.recentShots;
        renderAiBaristaAnalysis(aiRes.analysis);
        renderShotsHistory();
      } else {
        showToast('Bezug gespeichert.', 'success');
      }
    } catch (err) {
      handleApiError(
        err,
        savedShot
          ? 'Bezug gespeichert! Trage hier deinen Gemini API-Key ein, um den KI-Barista zu nutzen.'
          : undefined
      );
    } finally {
      btnMain.disabled = false;
      btnOnly.disabled = false;
      btnMain.textContent = '✦ Speichern & KI-Barista fragen';
    }
  }

  async function savePerfectReferenceRecipe() {
    const beanId = Number($('shot-bean-select').value);
    if (!beanId) return;
    const payload = readShotPayload();
    const btn = $('btn-save-reference-recipe');
    btn.disabled = true;

    try {
      const res = await api(`/api/beans/${beanId}/reference-recipe`, {
        method: 'PUT',
        body: payload,
      });
      state.beans = res.beans;
      updateCockpitBeanExtras();
      renderBeanSelectDropdown();
      renderBeansList();
      showToast('Als perfektes Referenzrezept gespeichert!', 'success');
    } catch (err) {
      handleApiError(err);
    } finally {
      updatePerfectRecipeButtonState();
    }
  }

  function loadShotIntoBrewMask(shot) {
    if (!shot) return;
    hydrateShotMaskFromLatest(shot);
    setShotStars(shot.stars);
    setTasteSlider(shot.taste_slider);
    $('shot-prefill-badge').textContent = `Geladen · Bezug #${shot.id}`;
    switchTab('shot');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    showToast('Parameter in Cockpit geladen.', 'info');
  }

  function renderShotsHistory() {
    const list = $('shots-history-list');
    $('shots-count-label').textContent = `${state.recentShots.length}`;

    if (state.recentShots.length === 0) {
      list.innerHTML = '<div class="empty-state">Noch keine Bezüge gespeichert.</div>';
      return;
    }

    list.innerHTML = state.recentShots
      .map((s) => {
        const sliderInfo = formatTasteSliderLabel(s.taste_slider);
        const beanLabel = s.bean_name
          ? `${escapeHtml(s.bean_roaster)} – ${escapeHtml(s.bean_name)}`
          : `Bezug #${s.id}`;

        return `
          <div class="history-item">
            <div class="row-split">
              <strong>${beanLabel}</strong>
              <span class="mono muted-sm">${s.stars}★ · ${escapeHtml(sliderInfo.text)}</span>
            </div>
            <div class="mono muted-sm" style="margin-top:4px;">
              ${s.in_g}g → ${s.out_g}g · ${s.time_s}s · ${s.temp_c}°C · MG ${escapeHtml(s.grind_setting)}
            </div>
            ${
              s.ai_command
                ? `<div class="shot-ai-line" style="margin-top:5px;">→ ${escapeHtml(s.ai_command)}</div>`
                : ''
            }
            <div class="bean-sub-actions" style="margin-top:6px;">
              <button type="button" class="text-btn" data-load-shot="${s.id}">Laden</button>
              <button type="button" class="muted-btn" data-delete-shot="${s.id}">Löschen</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  // --- Kalibrierung & Bohnen-Übersicht ---
  function renderCalibrationStatus() {
    const cal = state.calibration;
    const dot = $('calib-dot');
    const navDot = $('nav-beans-calib-dot');
    const statusEl = $('calib-status-text');
    const counterEl = $('calib-counter-badge');
    const descEl = $('calib-desc');
    const progWrap = $('calib-progress-wrap');
    const fillEl = $('calib-progress-fill');
    const tagsEl = $('calib-learned-tags');

    if (cal.isCalibrating) {
      dot.classList.remove('ready');
      navDot.classList.remove('hidden');
      statusEl.textContent = 'Kalibrierung läuft...';
      counterEl.textContent = `${cal.totalRatings} / ${cal.minRequired}`;
      descEl.textContent = `Noch ${cal.remaining} Bohnen-Bewertung${
        cal.remaining === 1 ? '' : 'en'
      } (1–10), damit die KI deine Vorlieben lernt.`;
      progWrap.classList.remove('hidden');
      fillEl.style.width = `${Math.min(100, Math.round((cal.totalRatings / cal.minRequired) * 100))}%`;
      tagsEl.classList.add('hidden');
      tagsEl.innerHTML = '';
    } else {
      dot.classList.add('ready');
      navDot.classList.add('hidden');
      statusEl.textContent = 'Geschmacksprofil aktiv';
      counterEl.textContent = `${cal.totalRatings} Bewertungen`;
      descEl.textContent = 'Fließt automatisch in alle KI-Empfehlungen ein.';
      progWrap.classList.add('hidden');

      if (cal.favoriteNotes && cal.favoriteNotes.length > 0) {
        tagsEl.classList.remove('hidden');
        tagsEl.innerHTML = cal.favoriteNotes
          .map((n) => `<span class="note-pill">♥ ${escapeHtml(n.label)}</span>`)
          .join('');
      } else {
        tagsEl.classList.add('hidden');
      }
    }
  }

  function setBagWeightForm(weight) {
    const num = Number(weight || 0);
    state.beanFormBagWeight = num;
    $('bean-bag-weight').value = String(num);
    document.querySelectorAll('#bean-bag-presets .bag-chip').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.bagWeight) === num);
    });
    $('bean-bag-shots-hint').textContent =
      num > 0 ? `~${Math.floor(num / 18)} Bezüge (18g)` : 'Kein Bestand';
  }

  function renderBeanFormRatingGrid() {
    $('bean-form-rating-grid').innerHTML = Array.from({ length: 10 }, (_, idx) => {
      const score = idx + 1;
      const active = state.beanFormRating === score ? 'active' : '';
      return `<button type="button" class="rate-btn mono ${active}" data-form-rate="${score}">${score}</button>`;
    }).join('');
    $('bean-form-rating-display').textContent = state.beanFormRating
      ? `${state.beanFormRating} / 10`
      : 'Optional';
  }

  function resetBeanForm() {
    $('bean-edit-id').value = '';
    $('bean-form-title').textContent = 'Neue Bohne';
    $('bean-roaster').value = '';
    $('bean-name').value = '';
    $('bean-roast-date').value = '';
    $('bean-expiry-date').value = '';
    $('bean-flavor-notes').value = '';
    $('bean-ai-tips').value = '';
    setBagWeightForm(250);
    state.beanFormRating = null;
    state.pendingScanFullDataUrl = '';
    state.pendingBeanThumbDataUrl = '';
    $('scan-preview-box').classList.add('hidden');
    $('bean-initial-rating-wrap').classList.remove('hidden');
    renderBeanFormRatingGrid();
  }

  function openBeanFormForEdit(bean) {
    closeBeanDetail(false);
    resetBeanForm();
    $('bean-edit-id').value = String(bean.id);
    $('bean-form-title').textContent = 'Bohne bearbeiten';
    $('bean-roaster').value = bean.roaster || '';
    $('bean-name').value = bean.name || '';
    $('bean-roast-date').value = bean.roast_date || '';
    $('bean-expiry-date').value = bean.expiry_date || '';
    $('bean-flavor-notes').value = bean.flavor_notes || '';
    $('bean-ai-tips').value = bean.ai_recipe_tips || '';
    setBagWeightForm(bean.bag_weight_g || 0);
    state.pendingBeanThumbDataUrl = bean.image_data || '';
    $('bean-initial-rating-wrap').classList.add('hidden');
    $('bean-form-card').classList.remove('hidden');
    $('bean-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderBeansList() {
    const list = $('beans-list');
    if (state.beans.length === 0) {
      list.innerHTML =
        '<div class="empty-state">Noch keine Bohnen gespeichert. Scanne oben ein Etikett oder trage deine erste Bohne ein.</div>';
      return;
    }

    list.innerHTML = state.beans
      .map((b) => {
        const age = getRoastAgeInfo(b.roast_date);
        const metaParts = [b.roaster];
        if (age) metaParts.push(age.short);
        metaParts.push(`${b.shot_count || 0} ${b.shot_count === 1 ? 'Bezug' : 'Bezüge'}`);

        const best = b.best_shot;
        const bestLine = best
          ? `🏆 ${best.stars}★ · ${best.in_g}g → ${best.out_g}g · ${best.time_s}s · MG ${best.grind_setting}`
          : b.ref_in_g !== null
          ? `★ Referenz · ${b.ref_in_g}g → ${b.ref_out_g}g · ${b.ref_time_s}s · MG ${b.ref_grind}`
          : '';

        const scorePill =
          b.avg_rating !== null && b.avg_rating !== undefined
            ? `<span class="bean-score-pill mono">${b.avg_rating}/10</span>`
            : '';

        const stock = getBeanStockInfo(b);
        const avatarHtml = b.image_data
          ? `<img class="bean-thumb" src="${escapeHtml(b.image_data)}" alt="" />`
          : `<div class="bean-avatar">${escapeHtml(getBeanInitials(b))}</div>`;

        return `
          <button type="button" class="bean-row-card" data-open-bean="${b.id}">
            <div class="bean-card-main">
              <div class="bean-row-left">
                ${avatarHtml}
                <div class="bean-row-info">
                  <span class="bean-name-text">${escapeHtml(b.name)}</span>
                  <span class="bean-meta-line">${escapeHtml(metaParts.join(' · '))}</span>
                  ${
                    bestLine
                      ? `<span class="bean-best-line mono">${escapeHtml(bestLine)}</span>`
                      : ''
                  }
                </div>
              </div>
              <div class="bean-row-right">
                ${scorePill}
                <span class="chevron" aria-hidden="true">›</span>
              </div>
            </div>
            ${
              stock
                ? `<div class="bean-card-stock">
                    <div class="stock-meta">
                      <span>${escapeHtml(stock.label)}</span>
                      <span class="mono">${escapeHtml(stock.shotsText)}</span>
                    </div>
                    <div class="stock-track">
                      <div class="stock-fill ${stock.cls}" style="width: ${stock.pct}%"></div>
                    </div>
                  </div>`
                : ''
            }
          </button>
        `;
      })
      .join('');
  }

  // --- Feature #3: Mahlgrad- & Zeit-Verlaufskurve (Inline SVG) ---
  function renderDialInChart(bean, shots) {
    const section = $('detail-chart-section');
    const container = $('detail-dialin-chart');
    const caption = $('detail-chart-caption');

    const chrono = [...(shots || [])]
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((s, idx) => {
        const g = parseFloat(String(s.grind_setting || '').replace(',', '.'));
        const t = Number(s.time_s);
        let xLabel = `#${idx + 1}`;
        if (bean?.roast_date && s.created_at) {
          const rd = new Date(`${bean.roast_date}T00:00:00`);
          const sd = new Date(s.created_at.includes('T') ? s.created_at : `${s.created_at.replace(' ', 'T')}Z`);
          if (!Number.isNaN(rd.getTime()) && !Number.isNaN(sd.getTime())) {
            const d = Math.floor((sd - rd) / (1000 * 60 * 60 * 24));
            if (d >= 0 && d < 365) xLabel = `T${d}`;
          }
        }
        return { ...s, g, t, xLabel };
      })
      .filter((p) => Number.isFinite(p.g) && Number.isFinite(p.t))
      .slice(-12);

    if (chrono.length < 2) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');

    const W = 340;
    const H = 148;
    const padL = 34;
    const padR = 34;
    const padT = 16;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const gVals = chrono.map((p) => p.g);
    const tVals = chrono.map((p) => p.t);
    const gMin = Math.min(...gVals) - 0.5;
    const gMax = Math.max(...gVals) + 0.5;
    const tMin = Math.max(5, Math.min(...tVals) - 3);
    const tMax = Math.max(...tVals) + 3;

    const xAt = (i) => padL + (chrono.length === 1 ? plotW / 2 : (i / (chrono.length - 1)) * plotW);
    const yGrind = (v) => padT + plotH - ((v - gMin) / Math.max(0.1, gMax - gMin)) * plotH;
    const yTime = (v) => padT + plotH - ((v - tMin) / Math.max(1, tMax - tMin)) * plotH;

    const grindPath = chrono
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yGrind(p.g).toFixed(1)}`)
      .join(' ');
    const timePath = chrono
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yTime(p.t).toFixed(1)}`)
      .join(' ');

    const bestId = rankShotsByTaste(chrono)[0]?.id;

    const gridLines = [0, 0.5, 1]
      .map((f) => {
        const y = (padT + f * plotH).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,244,230,0.07)" stroke-width="1" />`;
      })
      .join('');

    const grindPoints = chrono
      .map((p, i) => {
        const cx = xAt(i).toFixed(1);
        const cy = yGrind(p.g).toFixed(1);
        const isBest = p.id === bestId;
        return `<circle cx="${cx}" cy="${cy}" r="${isBest ? 5 : 3.5}" fill="${
          isBest ? '#f5b942' : '#e69546'
        }" stroke="#0d0b0a" stroke-width="1.5" />`;
      })
      .join('');

    const timePoints = chrono
      .map((p, i) => {
        const cx = xAt(i).toFixed(1);
        const cy = yTime(p.t).toFixed(1);
        return `<circle cx="${cx}" cy="${cy}" r="3" fill="#38d9a9" stroke="#0d0b0a" stroke-width="1.2" />`;
      })
      .join('');

    const xLabels = chrono
      .map((p, i) => {
        if (chrono.length > 6 && i !== 0 && i !== chrono.length - 1 && i % 2 !== 0) return '';
        return `<text x="${xAt(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#766d65" font-size="10" font-family="JetBrains Mono, monospace">${escapeHtml(
          p.xLabel
        )}</text>`;
      })
      .join('');

    container.innerHTML = `
      <svg class="dialin-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Dial-In Verlauf">
        ${gridLines}
        <text x="${padL - 5}" y="${padT + 4}" text-anchor="end" fill="#e69546" font-size="9.5" font-family="JetBrains Mono, monospace">${gMax.toFixed(1)}</text>
        <text x="${padL - 5}" y="${padT + plotH + 3}" text-anchor="end" fill="#e69546" font-size="9.5" font-family="JetBrains Mono, monospace">${gMin.toFixed(1)}</text>
        <text x="${W - padR + 5}" y="${padT + 4}" text-anchor="start" fill="#38d9a9" font-size="9.5" font-family="JetBrains Mono, monospace">${Math.round(tMax)}s</text>
        <text x="${W - padR + 5}" y="${padT + plotH + 3}" text-anchor="start" fill="#38d9a9" font-size="9.5" font-family="JetBrains Mono, monospace">${Math.round(tMin)}s</text>
        <path d="${timePath}" fill="none" stroke="#38d9a9" stroke-width="2" stroke-dasharray="4 3" stroke-linecap="round" />
        <path d="${grindPath}" fill="none" stroke="#e69546" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
        ${timePoints}
        ${grindPoints}
        ${xLabels}
      </svg>
    `;

    const first = chrono[0];
    const last = chrono[chrono.length - 1];
    const best = rankShotsByTaste(chrono)[0];
    caption.textContent = `Mahlgrad ${first.g} → ${last.g} · Bester Bezug: MG ${best.grind_setting} in ${best.time_s}s (${best.stars}★)`;
  }

  // --- BOHNEN-DETAILANSICHT & GERANKTE EXTRAKTIONEN ---
  async function openBeanDetail(beanId) {
    const id = Number(beanId);
    const bean = state.beans.find((b) => b.id === id);
    if (!bean) return;

    state.selectedBeanDetailId = id;
    $('beans-overview').classList.add('hidden');
    $('bean-detail-view').classList.remove('hidden');
    $('detail-chart-section').classList.add('hidden');
    $('detail-shots-list').innerHTML = '<div class="empty-state">Lade Extraktionen…</div>';
    renderBeanDetailHeader(bean);
    window.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      const res = await api(`/api/shots?bean_id=${id}&limit=200`);
      state.detailShots = res.shots || [];
      renderDialInChart(bean, state.detailShots);
      renderBeanDetailShots();
    } catch (err) {
      handleApiError(err);
    }
  }

  function closeBeanDetail(scrollTop = true) {
    state.selectedBeanDetailId = null;
    $('bean-detail-view').classList.add('hidden');
    $('beans-overview').classList.remove('hidden');
    if (scrollTop) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  function renderBeanDetailHeader(bean) {
    if (!bean) return;
    const thumb = $('detail-bean-thumb');
    const avatar = $('detail-bean-avatar');
    if (bean.image_data) {
      thumb.src = bean.image_data;
      thumb.classList.remove('hidden');
      avatar.classList.add('hidden');
    } else {
      thumb.classList.add('hidden');
      avatar.textContent = getBeanInitials(bean);
      avatar.classList.remove('hidden');
    }

    $('detail-bean-roaster').textContent = bean.roaster || 'Unbekannter Röster';
    $('detail-bean-name').textContent = bean.name || '';

    const badges = [];
    const age = getRoastAgeInfo(bean.roast_date);
    if (age) {
      badges.push(`<span class="meta-badge ${age.cls}">${escapeHtml(age.badge)}</span>`);
    }
    if (bean.expiry_date) {
      badges.push(`<span class="meta-badge">MHD ${escapeHtml(bean.expiry_date)}</span>`);
    }
    $('detail-bean-meta').innerHTML = badges.join('');

    const notes = String(bean.flavor_notes || '')
      .split(/[,;/•]+/)
      .map((n) => n.trim())
      .filter(Boolean);
    const notesEl = $('detail-bean-notes');
    if (notes.length > 0) {
      notesEl.classList.remove('hidden');
      notesEl.innerHTML = notes.map((n) => `<span class="note-pill">${escapeHtml(n)}</span>`).join('');
    } else {
      notesEl.classList.add('hidden');
    }

    // Bestand in Detailansicht (Feature #2)
    const stock = getBeanStockInfo(bean);
    if (stock) {
      $('detail-stock-label').textContent = `${stock.label} · ${stock.shotsText}`;
      const fill = $('detail-stock-fill');
      fill.style.width = `${stock.pct}%`;
      fill.className = `stock-fill ${stock.cls}`;
    } else {
      $('detail-stock-label').textContent = 'Kein Bestand aktiv (250g per Klick starten)';
      const fill = $('detail-stock-fill');
      fill.style.width = '0%';
      fill.className = 'stock-fill';
    }

    const refBlock = $('detail-ref-block');
    if (bean.ref_in_g !== null && bean.ref_in_g !== undefined) {
      refBlock.classList.remove('hidden');
      $('detail-ref-values').textContent = `${bean.ref_in_g}g → ${bean.ref_out_g}g · ${bean.ref_time_s}s · ${bean.ref_temp_c}°C · Mahlgrad ${bean.ref_grind}`;
    } else {
      refBlock.classList.add('hidden');
    }

    $('detail-ai-tips').textContent =
      bean.ai_recipe_tips ||
      'Noch kein KI-Startrezept gespeichert. Tippe oben auf „✨ KI-Startrezept“, um eins zu erstellen.';

    $('detail-rating-avg').textContent =
      bean.avg_rating !== null && bean.avg_rating !== undefined
        ? `Ø ${bean.avg_rating} / 10 (${bean.rating_count || 1}×)`
        : 'Noch unbewertet';

    const currentRounded = bean.avg_rating ? Math.round(bean.avg_rating) : 0;
    $('detail-rating-grid').innerHTML = Array.from({ length: 10 }, (_, i) => {
      const s = i + 1;
      return `<button type="button" class="rate-btn mono ${
        currentRounded === s ? 'active' : ''
      }" data-detail-rate="${s}">${s}</button>`;
    }).join('');
  }

  function renderBeanDetailShots() {
    const list = $('detail-shots-list');
    const count = state.detailShots.length;
    $('detail-shots-heading').textContent =
      count === 1 ? '1 Extraktion' : `${count} Extraktionen`;

    document.querySelectorAll('[data-detail-sort]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.detailSort === state.detailSort);
    });

    if (count === 0) {
      list.innerHTML =
        '<div class="empty-state">Noch keine Extraktionen für diese Bohne gespeichert. Tippe oben auf „☕ Diese Bohne brühen“!</div>';
      return;
    }

    const tasteRanked = rankShotsByTaste(state.detailShots);
    const rankById = new Map();
    tasteRanked.forEach((s, i) => rankById.set(s.id, i + 1));

    const displayed =
      state.detailSort === 'taste'
        ? tasteRanked
        : [...state.detailShots].sort((a, b) => Number(b.id) - Number(a.id));

    list.innerHTML = displayed
      .map((s) => {
        const rank = rankById.get(s.id) || 1;
        const badgeCls = rank === 1 ? 'gold' : rank === 2 ? 'silver' : rank === 3 ? 'bronze' : '';
        const rankText = rank === 1 ? '🏆 #1' : `#${rank}`;
        const sliderInfo = formatTasteSliderLabel(s.taste_slider);
        const ratio = s.in_g > 0 ? (s.out_g / s.in_g).toFixed(1) : '2.0';
        const dateStr = formatShotDate(s.created_at);

        return `
          <article class="ranked-shot-card ${rank === 1 && state.detailSort === 'taste' ? 'rank-1' : ''}">
            <div class="ranked-top">
              <div class="rank-left">
                <span class="rank-badge mono ${badgeCls}">${rankText}</span>
                <span class="shot-stars-inline" aria-label="${s.stars} Sterne">${renderStarsText(s.stars)}</span>
                <span class="shot-balance-pill ${sliderInfo.cls}">${escapeHtml(sliderInfo.text)}</span>
              </div>
              <span class="shot-date-text mono">${escapeHtml(dateStr)}</span>
            </div>

            <div class="shot-params-line mono">
              ${s.in_g}g → ${s.out_g}g (1:${ratio}) · ${s.time_s}s · ${s.temp_c}°C · MG ${escapeHtml(s.grind_setting)}
            </div>

            ${
              s.notes
                ? `<div class="shot-note-line">Beobachtung: ${escapeHtml(s.notes)}</div>`
                : ''
            }

            ${
              s.ai_command
                ? `<div class="shot-ai-line">KI-Tipp: ${escapeHtml(s.ai_command)}</div>`
                : ''
            }

            <div class="ranked-actions">
              <button type="button" class="text-btn" data-detail-load-shot="${s.id}">
                Werte in Cockpit laden →
              </button>
              <button type="button" class="muted-btn" data-detail-delete-shot="${s.id}">
                Löschen
              </button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // --- Gemini Vision Etikettenscan ---
  function resizeImageFile(file, maxDim, quality) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Bild konnte nicht gelesen werden.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Ungültiges Bildformat.'));
        img.onload = () => {
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width >= height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          canvas.getContext('2d').drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function processLabelImageFile(file) {
    if (!file) return;
    switchTab('beans');
    closeBeanDetail(false);
    resetBeanForm();
    $('bean-form-card').classList.remove('hidden');

    try {
      const [fullDataUrl, thumbDataUrl] = await Promise.all([
        resizeImageFile(file, 1500, 0.85),
        resizeImageFile(file, 200, 0.72),
      ]);
      state.pendingScanFullDataUrl = fullDataUrl;
      state.pendingBeanThumbDataUrl = thumbDataUrl;

      $('scan-preview-img').src = thumbDataUrl;
      $('scan-preview-box').classList.remove('hidden');
      await runGeminiVisionScan();
    } catch (err) {
      handleApiError(err);
    }
  }

  async function runGeminiVisionScan() {
    if (!state.pendingScanFullDataUrl) return;
    $('scan-status-title').textContent = 'Etikett wird gelesen…';
    $('scan-status-msg').textContent = 'Gemini erkennt die Bohnen-Daten';
    $('btn-rescan-image').disabled = true;

    try {
      const { extracted } = await api('/api/ai/scan-label', {
        method: 'POST',
        body: { imageBase64: state.pendingScanFullDataUrl },
      });

      if (extracted.roaster) $('bean-roaster').value = extracted.roaster;
      if (extracted.name) $('bean-name').value = extracted.name;
      if (extracted.roast_date) $('bean-roast-date').value = extracted.roast_date;
      if (extracted.expiry_date) $('bean-expiry-date').value = extracted.expiry_date;
      if (extracted.flavor_notes) $('bean-flavor-notes').value = extracted.flavor_notes;

      $('scan-status-title').textContent = 'Etikett erkannt';
      $('scan-status-msg').textContent = extracted.summary_hint || 'Bitte kurz prüfen & speichern.';
      showToast('Etikett erfolgreich ausgelesen.', 'success');
    } catch (err) {
      $('scan-status-title').textContent = 'Auslesen pausiert';
      $('scan-status-msg').textContent = err.message || 'API-Key unter Setup prüfen.';
      handleApiError(err);
    } finally {
      $('btn-rescan-image').disabled = false;
    }
  }

  async function generateRecipeIntoBeanForm() {
    const btn = $('btn-generate-bean-recipe');
    btn.disabled = true;
    btn.textContent = 'Erstelle…';
    try {
      const payload = {
        roaster: $('bean-roaster').value.trim(),
        name: $('bean-name').value.trim(),
        roast_date: $('bean-roast-date').value,
        expiry_date: $('bean-expiry-date').value,
        flavor_notes: $('bean-flavor-notes').value.trim(),
      };
      const res = await api('/api/ai/bean-recipe', { method: 'POST', body: payload });
      if (res.recipe_tips) {
        $('bean-ai-tips').value = res.recipe_tips;
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ Per KI vorschlagen';
    }
  }

  async function submitBeanForm(e) {
    e.preventDefault();
    const editId = $('bean-edit-id').value;
    const name = $('bean-name').value.trim();
    if (!name) {
      showToast('Bitte gib den Namen der Bohne ein.', 'error');
      $('bean-name').focus();
      return;
    }

    const bagW = Number($('bean-bag-weight').value || 0);
    const body = {
      roaster: $('bean-roaster').value.trim() || 'Unbekannter Röster',
      name,
      roast_date: $('bean-roast-date').value,
      expiry_date: $('bean-expiry-date').value,
      flavor_notes: $('bean-flavor-notes').value.trim(),
      ai_recipe_tips: $('bean-ai-tips').value.trim(),
      image_data: state.pendingBeanThumbDataUrl || '',
      bag_weight_g: bagW > 0 ? bagW : null,
    };

    if (!editId && state.beanFormRating) {
      body.rating = state.beanFormRating;
    }

    const btn = $('btn-submit-bean');
    btn.disabled = true;
    try {
      const res = editId
        ? await api(`/api/beans/${editId}`, { method: 'PUT', body })
        : await api('/api/beans', { method: 'POST', body });

      state.beans = res.beans;
      state.calibration = res.calibration;
      renderCalibrationStatus();
      renderBeansList();
      renderBeanSelectDropdown();

      $('bean-form-card').classList.add('hidden');
      resetBeanForm();
      showToast('Bohne gespeichert.', 'success');
    } catch (err) {
      handleApiError(err);
    } finally {
      btn.disabled = false;
    }
  }

  // --- Equipment ---
  function renderEquipmentLists() {
    const container = $('equipment-combined-list');
    if (state.equipment.length === 0) {
      container.innerHTML = '<div class="empty-state">Noch keine Geräte eingetragen.</div>';
      return;
    }

    container.innerHTML = state.equipment
      .map((item) => {
        const typeLabel = item.type === 'machine' ? 'Maschine' : 'Mühle';
        return `
          <div class="param-row">
            <div class="param-label">
              <span>${escapeHtml(item.name)}</span>
              <small>${typeLabel}${item.notes ? ` · ${escapeHtml(item.notes)}` : ''}</small>
              <div class="bean-sub-actions" style="margin-top:4px;">
                <button type="button" class="muted-btn" data-edit-equip="${item.id}">Bearbeiten</button>
                <button type="button" class="muted-btn" data-delete-equip="${item.id}">Entfernen</button>
              </div>
            </div>
            <div>
              ${
                item.is_default
                  ? '<span class="accent-text">Aktiv</span>'
                  : `<button type="button" class="pill-btn" data-default-equip="${item.id}">Aktivieren</button>`
              }
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function submitEquipmentForm(e) {
    e.preventDefault();
    const editId = $('equip-edit-id').value;
    const name = $('equip-name').value.trim();
    if (!name) return;

    const body = {
      type: $('equip-type').value,
      name,
      notes: $('equip-notes').value.trim(),
      is_default: $('equip-default').checked ? 1 : 0,
    };

    try {
      const res = editId
        ? await api(`/api/equipment/${editId}`, { method: 'PUT', body })
        : await api('/api/equipment', { method: 'POST', body });

      state.equipment = res.equipment;
      state.activeEquipment = res.activeEquipment;
      renderHeaderAndAiStatus();
      renderEquipmentLists();
      $('equipment-form').classList.add('hidden');
      $('equip-edit-id').value = '';
      showToast('Gerät gespeichert.', 'success');
    } catch (err) {
      handleApiError(err);
    }
  }

  async function recordBackflush(opts = { reset: true }) {
    try {
      const res = await api('/api/maintenance/backflush', { method: 'POST', body: opts });
      state.maintenance = res.maintenance;
      renderMaintenanceStatus();
      if (opts.reset) {
        showToast('Rückspülen dokumentiert – Zähler auf 0 gesetzt!', 'success');
      } else {
        showToast(`Erinnerung alle ${state.maintenance.interval} Bezüge aktiv.`, 'info');
      }
    } catch (err) {
      handleApiError(err);
    }
  }

  // --- Event Listeners ---
  function bindEvents() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab === 'beans' && state.activeTab === 'beans' && state.selectedBeanDetailId) {
          closeBeanDetail();
          return;
        }
        switchTab(btn.dataset.tab);
      });
    });

    $('btn-go-setup').addEventListener('click', () => {
      switchTab('equipment');
      $('input-gemini-key').focus();
    });

    $('btn-close-ai-card').addEventListener('click', () => {
      $('ai-barista-result-card').classList.add('hidden');
    });

    // Feature #5: Wartung Reset & Intervall
    $('btn-brew-maint-done').addEventListener('click', () => recordBackflush({ reset: true }));
    $('btn-maint-backflush').addEventListener('click', () => recordBackflush({ reset: true }));
    $('maint-interval-presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-maint-interval]');
      if (!btn) return;
      recordBackflush({ reset: false, interval: Number(btn.dataset.maintInterval) });
    });

    // Setup: API-Key & Modell
    $('btn-save-ai-key').addEventListener('click', async () => {
      try {
        const keyVal = $('input-gemini-key').value.trim();
        const payload = { model: $('input-gemini-model').value };
        if (keyVal) payload.apiKey = keyVal;
        const res = await api('/api/settings/api-key', { method: 'POST', body: payload });
        state.aiStatus = res.aiStatus;
        $('input-gemini-key').value = '';
        renderHeaderAndAiStatus();
        showToast('KI-Einstellungen gespeichert.', 'success');
      } catch (err) {
        handleApiError(err);
      }
    });

    $('btn-test-ai-key').addEventListener('click', async () => {
      const btn = $('btn-test-ai-key');
      btn.disabled = true;
      btn.textContent = 'Prüfe…';
      try {
        const res = await api('/api/settings/test-ai', {
          method: 'POST',
          body: {
            apiKey: $('input-gemini-key').value.trim() || undefined,
            model: $('input-gemini-model').value,
          },
        });
        showToast(`Verbindung steht (${res.model})!`, 'success');
      } catch (err) {
        showToast(err.message || 'Verbindung fehlgeschlagen.', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Testen';
      }
    });

    $('btn-copy-mobile-link').addEventListener('click', async () => {
      try {
        const res = await api('/api/settings/mobile-setup-link', { method: 'POST', body: {} });
        await navigator.clipboard.writeText(res.setupUrl);
        showToast('24/7 Handy-Startlink (inkl. Key) kopiert!', 'success');
      } catch (err) {
        handleApiError(err);
      }
    });

    // Tab 1: Bohne, Auto-Preset bei Wechsel (Feature #1) & Ranking-Shortcut
    const openAddBean = () => {
      switchTab('beans');
      closeBeanDetail(false);
      resetBeanForm();
      $('bean-form-card').classList.remove('hidden');
      $('bean-roaster').focus();
    };
    $('btn-quick-add-bean').addEventListener('click', openAddBean);
    $('btn-first-bean').addEventListener('click', openAddBean);

    $('btn-open-selected-bean-ranking').addEventListener('click', () => {
      const beanId = Number($('shot-bean-select').value);
      if (!beanId) return;
      switchTab('beans');
      openBeanDetail(beanId);
    });

    $('shot-bean-select').addEventListener('change', () => {
      const beanId = Number($('shot-bean-select').value);
      const bean = state.beans.find((b) => b.id === beanId);
      updateCockpitBeanExtras();
      updatePerfectRecipeButtonState();
      if (bean) {
        applyBeanPresetOnSwitch(bean, { notify: true });
      }
    });

    $('btn-apply-reference').addEventListener('click', () => {
      const beanId = Number($('shot-bean-select').value);
      const bean = state.beans.find((b) => b.id === beanId);
      if (bean && bean.ref_in_g !== null) {
        applyBeanPresetOnSwitch(bean, { notify: true });
      }
    });

    $('btn-reset-18g-ratio').addEventListener('click', () => {
      $('shot-in').value = 18;
      $('shot-out').value = 36;
      updateLiveShotMetrics();
    });

    document.querySelectorAll('[data-step-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $(btn.dataset.stepTarget);
        const step = Number(btn.dataset.step);
        const min = Number(input.min || 0);
        const max = Number(input.max || 999);
        const current = Number(input.value || 0);
        input.value = Math.min(max, Math.max(min, Number((current + step).toFixed(2))));
        updateLiveShotMetrics();
      });
    });

    document.querySelectorAll('[data-grind-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $('shot-grind');
        const step = Number(btn.dataset.grindStep);
        const parsed = parseFloat(input.value.replace(',', '.'));
        input.value = !Number.isNaN(parsed)
          ? String(Math.max(0, Number((parsed + step).toFixed(2))))
          : '15';
      });
    });

    ['shot-in', 'shot-out', 'shot-time'].forEach((id) => {
      $(id).addEventListener('input', updateLiveShotMetrics);
    });

    $('btn-shot-timer').addEventListener('click', toggleShotTimer);

    document.querySelectorAll('#shot-stars-group .star-btn').forEach((btn) => {
      btn.addEventListener('click', () => setShotStars(Number(btn.dataset.star)));
    });

    $('shot-taste-slider').addEventListener('input', (e) => setTasteSlider(e.target.value));
    document.querySelectorAll('[data-slider-set]').forEach((btn) => {
      btn.addEventListener('click', () => setTasteSlider(Number(btn.dataset.sliderSet)));
    });

    $('shot-symptom-chips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-symptom]');
      if (!chip) return;
      const val = chip.dataset.symptom;
      if (state.selectedSymptoms.has(val)) {
        state.selectedSymptoms.delete(val);
        chip.classList.remove('active');
      } else {
        state.selectedSymptoms.add(val);
        chip.classList.add('active');
      }
    });

    $('shot-form').addEventListener('submit', (e) => {
      e.preventDefault();
      saveShot({ runAi: true });
    });
    $('btn-save-shot-only').addEventListener('click', () => saveShot({ runAi: false }));
    $('btn-save-reference-recipe').addEventListener('click', savePerfectReferenceRecipe);

    $('btn-apply-ai-suggestion').addEventListener('click', () => {
      const sp = state.lastAiSuggestedParams;
      if (!sp) return;
      $('shot-in').value = sp.in_g;
      $('shot-out').value = sp.out_g;
      $('shot-time').value = sp.time_s;
      $('shot-temp').value = sp.temp_c;
      $('shot-grind').value = sp.grind_setting;
      updateLiveShotMetrics();
      $('shot-prefill-badge').textContent = '✦ KI-Empfehlung geladen';
      showToast('Werte für den nächsten Bezug eingetragen.', 'success');
    });

    $('shots-history-list').addEventListener('click', async (e) => {
      const loadBtn = e.target.closest('[data-load-shot]');
      if (loadBtn) {
        const shot = state.recentShots.find((s) => s.id === Number(loadBtn.dataset.loadShot));
        if (shot) loadShotIntoBrewMask(shot);
        return;
      }

      const delBtn = e.target.closest('[data-delete-shot]');
      if (delBtn) {
        if (!window.confirm('Diesen Bezug wirklich löschen?')) return;
        try {
          const res = await api(`/api/shots/${delBtn.dataset.deleteShot}`, { method: 'DELETE' });
          state.latestShot = res.latestShot;
          state.recentShots = res.recentShots;
          state.beans = res.beans;
          if (res.maintenance) state.maintenance = res.maintenance;
          hydrateShotMaskFromLatest(state.latestShot);
          renderMaintenanceStatus();
          renderShotsHistory();
          renderBeansList();
          showToast('Bezug gelöscht.', 'info');
        } catch (err) {
          handleApiError(err);
        }
      }
    });

    // Tab 2: Bohnen-Formular, Scan & Packungsgröße
    $('bean-camera-input').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      processLabelImageFile(file);
    });
    $('btn-rescan-image').addEventListener('click', runGeminiVisionScan);

    $('btn-toggle-bean-form').addEventListener('click', () => {
      const form = $('bean-form-card');
      if (form.classList.contains('hidden')) {
        resetBeanForm();
        form.classList.remove('hidden');
        $('bean-roaster').focus();
      } else {
        form.classList.add('hidden');
      }
    });
    $('btn-close-bean-form').addEventListener('click', () => {
      $('bean-form-card').classList.add('hidden');
    });

    $('bean-bag-presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-bag-weight]');
      if (!btn) return;
      setBagWeightForm(Number(btn.dataset.bagWeight));
    });

    document.querySelectorAll('.chip-tag').forEach((tag) => {
      tag.addEventListener('click', () => {
        const input = $('bean-flavor-notes');
        const note = tag.dataset.flavor;
        const existing = input.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (!existing.some((x) => x.toLowerCase() === note.toLowerCase())) {
          existing.push(note);
          input.value = existing.join(', ');
        }
      });
    });

    $('bean-form-rating-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-form-rate]');
      if (!btn) return;
      const val = Number(btn.dataset.formRate);
      state.beanFormRating = state.beanFormRating === val ? null : val;
      renderBeanFormRatingGrid();
    });

    $('btn-generate-bean-recipe').addEventListener('click', generateRecipeIntoBeanForm);
    $('bean-form-card').addEventListener('submit', submitBeanForm);

    $('beans-list').addEventListener('click', (e) => {
      const card = e.target.closest('[data-open-bean]');
      if (!card) return;
      openBeanDetail(Number(card.dataset.openBean));
    });

    // Tab 2B: Detailansicht Interaktionen
    $('btn-back-to-beans').addEventListener('click', () => closeBeanDetail());

    $('btn-detail-edit-bean').addEventListener('click', () => {
      const bean = state.beans.find((b) => b.id === state.selectedBeanDetailId);
      if (bean) openBeanFormForEdit(bean);
    });

    // Feature #2: Neue Packung nachfüllen
    $('btn-detail-refill-bean').addEventListener('click', async () => {
      const bean = state.beans.find((b) => b.id === state.selectedBeanDetailId);
      if (!bean) return;
      const defaultWeight = bean.bag_weight_g && bean.bag_weight_g > 0 ? bean.bag_weight_g : 250;
      try {
        const res = await api(`/api/beans/${bean.id}/refill`, {
          method: 'POST',
          body: { bag_weight_g: defaultWeight },
        });
        state.beans = res.beans;
        const updated = state.beans.find((b) => b.id === bean.id);
        renderBeansList();
        renderBeanDetailHeader(updated);
        updateCockpitBeanExtras();
        showToast(`Vorrat auf ${defaultWeight}g aufgefüllt!`, 'success');
      } catch (err) {
        handleApiError(err);
      }
    });

    $('btn-detail-brew-bean').addEventListener('click', () => {
      if (!state.selectedBeanDetailId) return;
      const bean = state.beans.find((b) => b.id === state.selectedBeanDetailId);
      $('shot-bean-select').value = String(state.selectedBeanDetailId);
      updateCockpitBeanExtras();
      updatePerfectRecipeButtonState();
      if (bean) applyBeanPresetOnSwitch(bean, { notify: false });
      switchTab('shot');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    $('btn-detail-load-ref').addEventListener('click', () => {
      const bean = state.beans.find((b) => b.id === state.selectedBeanDetailId);
      if (!bean || bean.ref_in_g === null) return;
      $('shot-bean-select').value = String(bean.id);
      updateCockpitBeanExtras();
      applyBeanPresetOnSwitch(bean, { notify: true });
      switchTab('shot');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.querySelectorAll('[data-detail-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.detailSort = btn.dataset.detailSort;
        renderBeanDetailShots();
      });
    });

    $('detail-shots-list').addEventListener('click', async (e) => {
      const loadBtn = e.target.closest('[data-detail-load-shot]');
      if (loadBtn) {
        const shot = state.detailShots.find((s) => s.id === Number(loadBtn.dataset.detailLoadShot));
        if (shot) loadShotIntoBrewMask(shot);
        return;
      }

      const delBtn = e.target.closest('[data-detail-delete-shot]');
      if (delBtn) {
        if (!window.confirm('Diese Extraktion wirklich löschen?')) return;
        const shotId = Number(delBtn.dataset.detailDeleteShot);
        try {
          const res = await api(`/api/shots/${shotId}`, { method: 'DELETE' });
          state.latestShot = res.latestShot;
          state.recentShots = res.recentShots;
          state.beans = res.beans;
          if (res.maintenance) state.maintenance = res.maintenance;
          state.detailShots = state.detailShots.filter((s) => s.id !== shotId);
          hydrateShotMaskFromLatest(state.latestShot);
          renderMaintenanceStatus();
          renderShotsHistory();
          renderBeansList();
          const curBean = state.beans.find((b) => b.id === state.selectedBeanDetailId);
          renderDialInChart(curBean, state.detailShots);
          renderBeanDetailShots();
          showToast('Extraktion gelöscht.', 'info');
        } catch (err) {
          handleApiError(err);
        }
      }
    });

    $('btn-detail-ai-recipe').addEventListener('click', async () => {
      const bean = state.beans.find((b) => b.id === state.selectedBeanDetailId);
      if (!bean) return;
      const btn = $('btn-detail-ai-recipe');
      btn.disabled = true;
      btn.textContent = 'Erstelle…';
      try {
        await api('/api/ai/bean-recipe', {
          method: 'POST',
          body: { ...bean, bean_id: bean.id, auto_save: true },
        });
        const refreshed = await api('/api/beans');
        state.beans = refreshed.beans;
        const updatedBean = state.beans.find((b) => b.id === bean.id);
        renderBeansList();
        renderBeanDetailHeader(updatedBean);
        showToast('KI-Startrezept erstellt.', 'success');
      } catch (err) {
        handleApiError(err);
      } finally {
        btn.disabled = false;
        btn.textContent = '✨ KI-Startrezept';
      }
    });

    $('detail-rating-grid').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-detail-rate]');
      if (!btn || !state.selectedBeanDetailId) return;
      const score = Number(btn.dataset.detailRate);
      try {
        const res = await api(`/api/beans/${state.selectedBeanDetailId}/rate`, {
          method: 'POST',
          body: { score },
        });
        state.beans = res.beans;
        state.calibration = res.calibration;
        renderCalibrationStatus();
        renderBeansList();
        const updated = state.beans.find((b) => b.id === state.selectedBeanDetailId);
        renderBeanDetailHeader(updated);
        showToast(`Mit ${score}/10 bewertet.`, 'success');
      } catch (err) {
        handleApiError(err);
      }
    });

    $('btn-detail-delete-bean').addEventListener('click', async () => {
      const bean = state.beans.find((b) => b.id === state.selectedBeanDetailId);
      if (!bean) return;
      if (!window.confirm(`Möchtest du „${bean.name}“ wirklich löschen?`)) return;
      try {
        const res = await api(`/api/beans/${bean.id}`, { method: 'DELETE' });
        state.beans = res.beans;
        state.calibration = res.calibration;
        closeBeanDetail();
        renderCalibrationStatus();
        renderBeansList();
        renderBeanSelectDropdown();
        showToast('Bohne gelöscht.', 'info');
      } catch (err) {
        handleApiError(err);
      }
    });

    // Tab 3: Equipment
    $('btn-toggle-equip-form').addEventListener('click', () => {
      $('equip-edit-id').value = '';
      $('equip-name').value = '';
      $('equip-notes').value = '';
      $('equip-default').checked = true;
      $('equipment-form').classList.toggle('hidden');
    });
    $('btn-cancel-equip').addEventListener('click', () => {
      $('equipment-form').classList.add('hidden');
    });
    $('equipment-form').addEventListener('submit', submitEquipmentForm);

    $('equipment-combined-list').addEventListener('click', async (e) => {
      const defBtn = e.target.closest('[data-default-equip]');
      if (defBtn) {
        try {
          const res = await api(`/api/equipment/${defBtn.dataset.defaultEquip}/default`, {
            method: 'POST',
          });
          state.equipment = res.equipment;
          state.activeEquipment = res.activeEquipment;
          renderHeaderAndAiStatus();
          renderEquipmentLists();
        } catch (err) {
          handleApiError(err);
        }
        return;
      }

      const editBtn = e.target.closest('[data-edit-equip]');
      if (editBtn) {
        const item = state.equipment.find((x) => x.id === Number(editBtn.dataset.editEquip));
        if (!item) return;
        $('equip-edit-id').value = String(item.id);
        $('equip-type').value = item.type;
        $('equip-name').value = item.name;
        $('equip-notes').value = item.notes;
        $('equip-default').checked = Boolean(item.is_default);
        $('equipment-form').classList.remove('hidden');
        return;
      }

      const delBtn = e.target.closest('[data-delete-equip]');
      if (delBtn) {
        const targetEquip = state.equipment.find((x) => x.id === Number(delBtn.dataset.deleteEquip));
        const label = targetEquip ? `„${targetEquip.name}“` : 'dieses Gerät';
        if (!window.confirm(`Möchtest du ${label} wirklich entfernen?`)) return;
        try {
          const res = await api(`/api/equipment/${delBtn.dataset.deleteEquip}`, {
            method: 'DELETE',
          });
          state.equipment = res.equipment;
          state.activeEquipment = res.activeEquipment;
          renderHeaderAndAiStatus();
          renderEquipmentLists();
          showToast('Gerät entfernt.', 'info');
        } catch (err) {
          handleApiError(err);
        }
      }
    });

    // Datensicherung (Backup Export & Import)
    const exportBtn = $('btn-export-backup');
    if (exportBtn) {
      exportBtn.addEventListener('click', async () => {
        try {
          const backup = await api('/api/backup');
          const blob = new Blob([JSON.stringify(backup, null, 2)], {
            type: 'application/json',
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          const dateStr = new Date().toISOString().slice(0, 10);
          a.href = url;
          a.download = `crema-backup-${dateStr}.json`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          showToast('Backup-Datei gespeichert.', 'success');
        } catch (err) {
          handleApiError(err);
        }
      });
    }

    const importInput = $('input-import-backup');
    if (importInput) {
      importInput.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        if (
          !window.confirm(
            'Backup wiederherstellen? Deine gespeicherten Bohnen, Bezüge und Geräte werden aus der Datei geladen (dein API-Key bleibt erhalten).'
          )
        ) {
          return;
        }
        try {
          const text = await file.text();
          const parsed = JSON.parse(text);
          const data = await api('/api/backup', { method: 'POST', body: parsed });
          state.equipment = data.equipment || [];
          state.activeEquipment = data.activeEquipment || { machine: null, grinder: null };
          state.beans = data.beans || [];
          state.calibration = data.calibration || state.calibration;
          state.latestShot = data.latestShot || null;
          state.recentShots = data.recentShots || [];
          if (data.maintenance) state.maintenance = data.maintenance;
          state.aiStatus = data.aiStatus || state.aiStatus;

          closeBeanDetail(false);
          renderHeaderAndAiStatus();
          renderMaintenanceStatus();
          renderEquipmentLists();
          renderCalibrationStatus();
          renderBeansList();
          renderBeanSelectDropdown();
          hydrateShotMaskFromLatest(state.latestShot);
          renderShotsHistory();
          showToast('Backup erfolgreich wiederhergestellt!', 'success');
        } catch (err) {
          showToast(err.message || 'Backup-Datei konnte nicht geladen werden.', 'error');
        }
      });
    }
  }

  async function init() {
    bindEvents();
    setShotStars(3);
    setTasteSlider(0);
    setBagWeightForm(250);
    renderBeanFormRatingGrid();

    try {
      const data = await api('/api/bootstrap');
      state.equipment = data.equipment || [];
      state.activeEquipment = data.activeEquipment || { machine: null, grinder: null };
      state.beans = data.beans || [];
      state.calibration = data.calibration || state.calibration;
      state.latestShot = data.latestShot || null;
      state.recentShots = data.recentShots || [];
      if (data.maintenance) state.maintenance = data.maintenance;
      state.aiStatus = data.aiStatus || state.aiStatus;

      renderHeaderAndAiStatus();
      renderMaintenanceStatus();
      renderEquipmentLists();
      renderCalibrationStatus();
      renderBeansList();
      renderBeanSelectDropdown();
      hydrateShotMaskFromLatest(state.latestShot);
      renderShotsHistory();
    } catch (err) {
      handleApiError(err);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
