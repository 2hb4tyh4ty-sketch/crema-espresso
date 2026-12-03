/**
 * Standalone 24/7 Engine für GitHub Pages (ohne laufenden PC/Server).
 * Speichert Geräte, Bohnen, Bewertungen und Bezüge dauerhaft im Browser (localStorage)
 * und kommuniziert direkt per HTTPS mit der Google Gemini API (inkl. Barista-Physik-Engine & Auto-Failover).
 */
(() => {
  const STORAGE_KEY = 'crema_app_db_v1';
  const IDB_NAME = 'crema_backup_idb';
  const IDB_STORE = 'kv';
  const DEFAULT_MODEL = 'gemini-3-flash-preview';
  const LIVE_SMART_MODELS = [
    'gemini-3-flash-preview',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
  ];

  let lastWorkingModel = null;
  let lastWorkingAt = 0;

  // Dauerhaften Browser-Speicher anfragen (schützt vor Safari/Chrome Bereinigung)
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
  } catch {
    // ignore
  }

  function openIdb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) {
        reject(e);
      }
    });
  }

  async function mirrorToIdb(serialized) {
    try {
      const db = await openIdb();
      if (!db) return;
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(serialized, STORAGE_KEY);
    } catch {
      // ignore idb issues
    }
  }

  async function restoreFromIdbIfNeeded() {
    try {
      const existingRaw = localStorage.getItem(STORAGE_KEY);
      if (existingRaw) {
        try {
          const parsed = JSON.parse(existingRaw);
          if (
            (Array.isArray(parsed.beans) && parsed.beans.length > 0) ||
            (Array.isArray(parsed.shots) && parsed.shots.length > 0) ||
            (parsed.settings && parsed.settings.gemini_api_key)
          ) {
            return;
          }
        } catch {
          // fall through to idb check
        }
      }
      const db = await openIdb();
      if (!db) return;
      const recovered = await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readonly');
          const req = tx.objectStore(IDB_STORE).get(STORAGE_KEY);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
      if (typeof recovered === 'string' && recovered.length > 20) {
        localStorage.setItem(STORAGE_KEY, recovered);
      }
    } catch {
      // ignore
    }
  }

  const storageReadyPromise = restoreFromIdbIfNeeded();

  // One-Tap Hash-Import (#setupKey=...) für mühelose Einrichtung auf dem Smartphone
  try {
    if (window.location.hash && window.location.hash.includes('setupKey=')) {
      const params = new URLSearchParams(window.location.hash.slice(1));
      const importedKey = (params.get('setupKey') || '').trim();
      if (importedKey) {
        const current = loadStore();
        current.settings.gemini_api_key = importedKey;
        saveStore(current);
      }
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  } catch {
    // ignore hash parse issues
  }

  function createInitialStore() {
    return {
      nextIds: { equipment: 3, beans: 1, ratings: 1, shots: 1 },
      settings: {
        gemini_api_key: '',
        gemini_model: DEFAULT_MODEL,
        backflush_interval: 30,
        shots_since_backflush: 0,
        last_backflush_at: null,
      },
      equipment: [
        {
          id: 1,
          type: 'machine',
          name: 'Bezzera Luce S PID',
          brand: 'Bezzera',
          model: 'Luce S PID',
          notes: 'E61 Brühgruppe mit PID-Temperaturregelung, 18g Sieb',
          is_default: 1,
        },
        {
          id: 2,
          type: 'grinder',
          name: 'DF54',
          brand: 'DF / Turin',
          model: 'DF54',
          notes: '54mm Flat Burrs Single-Dose Mühle, stufenlos',
          is_default: 1,
        },
      ],
      beans: [],
      bean_ratings: [],
      shots: [],
    };
  }

  function recomputeNextIds(store) {
    const maxId = (arr) =>
      Array.isArray(arr) && arr.length > 0
        ? arr.reduce((m, item) => Math.max(m, Number(item?.id) || 0), 0)
        : 0;
    store.nextIds = {
      equipment: Math.max(Number(store.nextIds?.equipment) || 1, maxId(store.equipment) + 1),
      beans: Math.max(Number(store.nextIds?.beans) || 1, maxId(store.beans) + 1),
      ratings: Math.max(Number(store.nextIds?.ratings) || 1, maxId(store.bean_ratings) + 1),
      shots: Math.max(Number(store.nextIds?.shots) || 1, maxId(store.shots) + 1),
    };
  }

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        const init = createInitialStore();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(init));
        return init;
      }
      const parsed = JSON.parse(raw);
      if (!parsed.equipment || parsed.equipment.length === 0) {
        parsed.equipment = createInitialStore().equipment;
      }
      if (!Array.isArray(parsed.beans)) parsed.beans = [];
      if (!Array.isArray(parsed.bean_ratings)) parsed.bean_ratings = [];
      if (!Array.isArray(parsed.shots)) parsed.shots = [];
      if (!parsed.settings) {
        parsed.settings = {
          gemini_api_key: '',
          gemini_model: DEFAULT_MODEL,
          backflush_interval: 30,
          shots_since_backflush: 0,
          last_backflush_at: null,
        };
      }
      if (!parsed.settings.gemini_model || parsed.settings.gemini_model.startsWith('gemini-2.')) {
        parsed.settings.gemini_model = DEFAULT_MODEL;
      }
      if (!parsed.settings.backflush_interval) {
        parsed.settings.backflush_interval = 30;
      }
      if (parsed.settings.shots_since_backflush === undefined) {
        parsed.settings.shots_since_backflush = 0;
      }
      recomputeNextIds(parsed);
      return parsed;
    } catch {
      try {
        const broken = localStorage.getItem(STORAGE_KEY);
        if (broken) localStorage.setItem(`${STORAGE_KEY}_recovery`, broken);
      } catch {
        // ignore
      }
      return createInitialStore();
    }
  }

  function saveStore(store) {
    const serialized = JSON.stringify(store);
    localStorage.setItem(STORAGE_KEY, serialized);
    mirrorToIdb(serialized);
  }

  function getMaintenanceStatus(store) {
    const interval = Math.max(5, Math.min(200, Number(store.settings?.backflush_interval || 30)));
    const shotsSinceBackflush = Math.max(0, Number(store.settings?.shots_since_backflush || 0));
    const lastBackflushAt = store.settings?.last_backflush_at || null;
    const totalShots = Array.isArray(store.shots) ? store.shots.length : 0;
    return {
      interval,
      shotsSinceBackflush,
      lastBackflushAt,
      totalShots,
      due: shotsSinceBackflush >= interval,
    };
  }

  function getActiveEquipment(store) {
    const machine =
      store.equipment.find((e) => e.type === 'machine' && e.is_default === 1) ||
      store.equipment.find((e) => e.type === 'machine') ||
      null;
    const grinder =
      store.equipment.find((e) => e.type === 'grinder' && e.is_default === 1) ||
      store.equipment.find((e) => e.type === 'grinder') ||
      null;
    return { machine, grinder };
  }

  function rankShotsByTaste(shots) {
    return [...shots].sort((a, b) => {
      const starDiff = Number(b.stars || 0) - Number(a.stars || 0);
      if (starDiff !== 0) return starDiff;
      const balanceDiff = Math.abs(Number(a.taste_slider || 0)) - Math.abs(Number(b.taste_slider || 0));
      if (Math.abs(balanceDiff) > 0.0001) return balanceDiff;
      return Number(b.id || 0) - Number(a.id || 0);
    });
  }

  function enrichBean(store, bean) {
    if (!bean) return null;
    const ratings = store.bean_ratings
      .filter((r) => r.bean_id === bean.id)
      .sort((a, b) => b.id - a.id);
    const avg =
      ratings.length > 0
        ? Number((ratings.reduce((acc, r) => acc + r.score, 0) / ratings.length).toFixed(1))
        : bean.rating ?? null;
    const beanShots = store.shots.filter((s) => s.bean_id === bean.id);
    const bestShot = beanShots.length > 0 ? rankShotsByTaste(beanShots)[0] : null;
    const latestShot =
      beanShots.length > 0 ? [...beanShots].sort((a, b) => Number(b.id) - Number(a.id))[0] : null;
    return {
      ...bean,
      bag_weight_g:
        bean.bag_weight_g !== undefined && bean.bag_weight_g !== null ? Number(bean.bag_weight_g) : null,
      remaining_g:
        bean.remaining_g !== undefined && bean.remaining_g !== null ? Number(bean.remaining_g) : null,
      rating_count: ratings.length,
      avg_rating: avg,
      shot_count: beanShots.length,
      best_shot: bestShot ? { ...bestShot } : null,
      latest_shot: latestShot ? { ...latestShot } : null,
      ratings: ratings.slice(0, 10),
    };
  }

  function listBeans(store) {
    return [...store.beans]
      .sort((a, b) => b.id - a.id)
      .map((b) => enrichBean(store, b));
  }

  function getCalibrationStatus(store) {
    const totalRatings = store.bean_ratings.length;
    const minRequired = 3;
    const isCalibrating = totalRatings < minRequired;
    const remaining = Math.max(0, minRequired - totalRatings);

    const noteWeights = new Map();
    const dislikedNotes = new Set();
    const ratedBeansDesc = [...store.bean_ratings].sort((a, b) => b.id - a.id);

    for (const r of ratedBeansDesc) {
      const bean = store.beans.find((b) => b.id === r.bean_id);
      if (!bean) continue;
      const notes = String(bean.flavor_notes || '')
        .split(/[,;/•]+/)
        .map((n) => n.trim())
        .filter(Boolean);
      for (const note of notes) {
        const key = note.toLowerCase();
        const prev = noteWeights.get(key) || { label: note, totalScore: 0, count: 0 };
        prev.totalScore += r.score;
        prev.count += 1;
        noteWeights.set(key, prev);
        if (r.score <= 4) {
          dislikedNotes.add(note);
        }
      }
    }

    const favoriteNotes = Array.from(noteWeights.values())
      .map((x) => ({
        label: x.label,
        avgScore: Number((x.totalScore / x.count).toFixed(1)),
        count: x.count,
      }))
      .filter((x) => x.avgScore >= 6.5)
      .sort((a, b) => b.avgScore - a.avgScore || b.count - a.count)
      .slice(0, 5);

    const topBeans = ratedBeansDesc
      .filter((r) => r.score >= 7)
      .slice(0, 3)
      .map((r) => {
        const b = store.beans.find((x) => x.id === r.bean_id);
        return b ? `${b.roaster} ${b.name} (${r.score}/10)` : null;
      })
      .filter(Boolean);

    return {
      totalRatings,
      minRequired,
      remaining,
      isCalibrating,
      statusText: isCalibrating ? 'Kalibrierung läuft...' : 'Präferenz-Profil aktiv',
      favoriteNotes,
      dislikedNotes: Array.from(dislikedNotes).slice(0, 4),
      topBeans,
      summaryForAi: isCalibrating
        ? 'Nutzerpräferenzen befinden sich noch in der Kalibrierung (< 3 Bohnen-Bewertungen).'
        : `Kalibriertes Geschmacksprofil (${totalRatings} Bewertungen): Bevorzugte Noten: ${
            favoriteNotes.map((n) => `${n.label} (Ø ${n.avgScore}/10)`).join(', ') || 'ausgewogen'
          }. Top-Bohnen: ${topBeans.join(', ') || 'k.A.'}.${
            dislikedNotes.size > 0
              ? ` Weniger bevorzugt: ${Array.from(dislikedNotes).join(', ')}.`
              : ''
          }`,
    };
  }

  function enrichShot(store, shot) {
    if (!shot) return null;
    const bean = store.beans.find((b) => b.id === shot.bean_id);
    const machine = store.equipment.find((e) => e.id === shot.machine_id);
    const grinder = store.equipment.find((e) => e.id === shot.grinder_id);
    return {
      ...shot,
      notes: shot.notes || '',
      bean_roaster: bean?.roaster || null,
      bean_name: bean?.name || null,
      bean_flavor_notes: bean?.flavor_notes || null,
      machine_name: machine?.name || null,
      grinder_name: grinder?.name || null,
    };
  }

  function listShots(store, { beanId = null, limit = 25 } = {}) {
    const filtered = beanId
      ? store.shots.filter((s) => s.bean_id === Number(beanId))
      : store.shots;
    return [...filtered]
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map((s) => enrichShot(store, s));
  }

  function buildAiStatus(store) {
    const key = (store.settings.gemini_api_key || '').trim();
    const model = store.settings.gemini_model || DEFAULT_MODEL;
    const maskedKey =
      key.length >= 8 ? `${key.slice(0, 4)}••••${key.slice(-4)}` : key ? '••••••••' : null;
    return {
      configured: Boolean(key),
      source: key ? 'browser' : null,
      maskedKey,
      model,
    };
  }

  function buildCandidateChain(preferredModel) {
    const ordered = [];
    const add = (m) => {
      if (m && !ordered.includes(m)) ordered.push(m);
    };

    // Merke das funktionierende Modell für 3 Minuten für sofortige Antworten (~1–3s)
    if (lastWorkingModel && Date.now() - lastWorkingAt < 180000) {
      add(lastWorkingModel);
    }

    if (!preferredModel || preferredModel === 'gemini-3.8-flash') {
      LIVE_SMART_MODELS.forEach(add);
    } else {
      add(preferredModel);
      LIVE_SMART_MODELS.forEach(add);
    }
    return ordered;
  }

  // --- Direct Browser HTTPS Gemini Call with Smart Failover & Timeout ---
  async function callGeminiDirect(
    store,
    { contents, responseSchema, overrideKey, overrideModel, timeoutMs = 7500 }
  ) {
    const apiKey = (overrideKey || store.settings.gemini_api_key || '').trim();
    if (!apiKey) {
      const err = new Error(
        'Kein Gemini API-Key hinterlegt. Bitte unter „Setup“ deinen Gemini API-Key eintragen.'
      );
      err.code = 'MISSING_API_KEY';
      err.status = 400;
      throw err;
    }

    const preferred = overrideModel || store.settings.gemini_model || DEFAULT_MODEL;
    const candidates = buildCandidateChain(preferred);

    let lastErr = null;
    for (const model of candidates) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent`;

      const body = {
        contents: Array.isArray(contents)
          ? contents
          : [{ role: 'user', parts: [{ text: String(contents) }] }],
      };

      const generationConfig = {};
      if (responseSchema) {
        generationConfig.responseMimeType = 'application/json';
        generationConfig.responseSchema = responseSchema;
      }
      if (
        model === 'gemini-3-flash-preview' ||
        model === 'gemini-3.8-flash' ||
        model === 'gemini-3.7-flash' ||
        model === 'gemini-3.6-flash'
      ) {
        generationConfig.thinkingConfig = { thinkingLevel: 'low' };
      }
      if (Object.keys(generationConfig).length > 0) {
        body.generationConfig = generationConfig;
      }

      const canAbort = typeof AbortController !== 'undefined';
      const controller = canAbort ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(body),
          ...(controller ? { signal: controller.signal } : {}),
        });

        if (res.ok) {
          const json = await res.json();
          const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
          lastWorkingModel = model;
          lastWorkingAt = Date.now();
          return { text, usedModel: model };
        }

        const errData = await res.json().catch(() => ({}));
        const errMsg = errData?.error?.message || `HTTP ${res.status}`;
        lastErr = new Error(errMsg);
        lastErr.status = res.status;

        if (
          (res.status === 400 || res.status === 403) &&
          (errMsg.toLowerCase().includes('api key') || errMsg.includes('API_KEY_INVALID'))
        ) {
          const invalid = new Error('Der eingegebene Gemini API-Key ist ungültig.');
          invalid.status = 400;
          throw invalid;
        }

        if (![503, 429, 404, 500, 504].includes(res.status)) {
          throw lastErr;
        }
      } catch (fetchErr) {
        if (fetchErr?.status === 400 && fetchErr.message.includes('API-Key')) {
          throw fetchErr;
        }
        const isTimeout = fetchErr?.name === 'AbortError';
        lastErr = isTimeout
          ? new Error(`Zeitüberschreitung bei Modell ${model}`)
          : fetchErr;
        if (lastWorkingModel === model) {
          lastWorkingModel = null;
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    throw new Error(
      lastErr?.message ||
        'Die Gemini-Server sind momentan ausgelastet. Bitte kurz erneut versuchen.'
    );
  }

  function describeSlider(val) {
    const v = Number(val || 0);
    const pct = Math.round(Math.abs(v) * 100);
    if (v <= -0.6) return `Stark sauer (${v.toFixed(2)}, ${pct}% links Richtung Sauer)`;
    if (v <= -0.25) return `Deutlich sauer (${v.toFixed(2)}, ${pct}% Richtung Sauer)`;
    if (v < -0.12) return `Leicht sauer / spritzig (${v.toFixed(2)}, ${pct}% Richtung Sauer)`;
    if (v <= 0.12) return `Neutral / Ausgewogen (${v.toFixed(2)}, Sweetspot-Mitte)`;
    if (v < 0.25) return `Leicht bitter / kräftig (${v.toFixed(2)}, ${pct}% Richtung Bitter)`;
    if (v < 0.6) return `Deutlich bitter (${v.toFixed(2)}, ${pct}% Richtung Bitter)`;
    return `Stark bitter / adstringierend (${v.toFixed(2)}, ${pct}% rechts Richtung Bitter)`;
  }

  function computeRoastAgeText(roastDate) {
    if (!roastDate) return 'Unbekannt';
    const parsed = new Date(`${roastDate}T00:00:00`);
    if (Number.isNaN(parsed.getTime())) return roastDate;
    const now = new Date();
    const diffDays = Math.floor((now - parsed) / (1000 * 60 * 60 * 24));
    if (diffDays < 0) return `Röstdatum in der Zukunft (${roastDate})`;
    let phase = 'optimales Extraktionsfenster';
    if (diffDays < 5) phase = 'sehr frisch / starkes CO2-Ausgasen (Channeling-Gefahr)';
    else if (diffDays <= 10) phase = 'frisch / noch etwas CO2-reich';
    else if (diffDays > 60) phase = 'älter / weniger CO2 (tendenziell etwas feiner mahlen nötig)';
    return `${diffDays} Tage nach Röstung (geröstet am ${roastDate} – ${phase})`;
  }

  function buildPhysicsHints({ inG, outG, timeS, tempC, slider, notes }) {
    const hints = [];
    const ratio = inG > 0 ? outG / inG : 2;
    const notesLower = String(notes || '').toLowerCase();

    if (notesLower.includes('channeling') || notesLower.includes('spritz')) {
      hints.push(
        'NUTZER-BEOBACHTUNG CHANNELING/SPRITZEN: Wasser schießt ungleichmäßig durch den Puck. NICHT feiner mahlen! Eher 0.5 gröber mahlen + Puck-Prep (WDT / gleichmäßiges Tampen) prüfen.'
      );
    }
    if (timeS >= 33 && slider <= -0.18) {
      hints.push(
        'EXTRAKTIONS-PARADOXON ERKANNT: Sehr lange Laufzeit (>=33s), aber trotzdem sauer! Typisch für Channeling durch zu feinen Mahlgrad ODER sehr helle Röstung. Nicht noch feiner mahlen -> entweder 0.5 gröber + WDT gegen Channeling, ODER Ratio auf 1:2.2–1:2.5 erhöhen / Temperatur +1°C.'
      );
    }
    if (timeS <= 21 && slider >= 0.18) {
      hints.push(
        'EXTRAKTIONS-PARADOXON ERKANNT: Schnelle Laufzeit (<=21s), aber trotzdem bitter! Typisch für sehr dunkle Röstung, zu hohe Temperatur oder ungleichmäßige Überextraktion durch Channeling. Nicht blind gröber mahlen -> eher Temperatur senken (-1 bis -2°C) oder kürzere Ratio (1:1.7–1:1.8).'
      );
    }
    if (timeS < 23 && slider <= -0.15) {
      hints.push(
        'KLASSISCHE UNTEREXTRAKTION: Zu schnell (<23s) und sauer. Haupthebel: Mahlgrad feiner stellen (auf DF54 kleinere Zahl, ca. -0.5 bis -1.0 je nach Zeitabweichung).'
      );
    }
    if (timeS > 33 && slider >= 0.15) {
      hints.push(
        'KLASSISCHE ÜBEREXTRAKTION: Zu langsam (>33s) und bitter. Haupthebel: Mahlgrad gröber stellen (auf DF54 größere Zahl, ca. +0.5 bis +1.0) oder Bezug etwas früher stoppen.'
      );
    }
    if (timeS >= 25 && timeS <= 32 && Math.abs(slider) > 0.15) {
      hints.push(
        `ZEIT IM ZIELFENSTER (${timeS}s), ABER GESCHMACK NICHT BALANCIERT: Mahlgrad liegt bereits gut! Nutze primär Brew Ratio (Out-Menge: bei sauer +3–4g Out, bei bitter -3–4g Out) ODER PID-Temperatur (±1°C) statt den Mahlgrad stark zu verstellen.`
      );
    }
    if (ratio < 1.65 && slider <= -0.15) {
      hints.push('SEHR KURZE RATIO (<1:1.65) + SAUER: Ristretto-Ratio verstärkt Säure. Erhöhe Out Richtung 1:2.0–1:2.2.');
    }
    if (ratio > 2.4 && slider >= 0.15) {
      hints.push('LANGE RATIO (>1:2.4) + BITTER: Zu viel Wasser löst Bitterstoffe. Verkürze Out Richtung 1:2.0.');
    }
    if (tempC >= 95 && slider >= 0.2) {
      hints.push(`HOHE PID-TEMPERATUR (${tempC}°C) + BITTER: Temperatur um 1–2°C senken wirkt sofort gegen Bitterkeit.`);
    }
    if (notesLower.includes('wässrig') || notesLower.includes('dünn')) {
      hints.push('NUTZER-BEOBACHTUNG WÄSSRIG/DÜNN: Zu hohe Ratio oder zu schneller Durchlauf -> feiner mahlen oder kürzere Ratio.');
    }
    if (notesLower.includes('adstring') || notesLower.includes('trocken')) {
      hints.push('NUTZER-BEOBACHTUNG TROCKEN/ADSTRINGIEREND: Typisch für lokale Überextraktion/Channeling -> leicht gröber mahlen oder Out etwas reduzieren.');
    }
    return hints;
  }

  function buildDeltaSummary(current, priorShots) {
    if (!priorShots || priorShots.length === 0) {
      return 'Erster gespeicherter Bezug für diese Bohne (noch kein Vorher-Nachher-Vergleich).';
    }
    const prev = priorShots[0];
    const diffs = [];
    if (prev.grind_setting !== current.grind) {
      diffs.push(`Mahlgrad ${prev.grind_setting} → ${current.grind}`);
    }
    if (Number(prev.out_g) !== current.outG) {
      diffs.push(`Out ${prev.out_g}g → ${current.outG}g`);
    }
    if (Number(prev.temp_c) !== current.tempC) {
      diffs.push(`Temp ${prev.temp_c}°C → ${current.tempC}°C`);
    }
    if (Number(prev.in_g) !== current.inG) {
      diffs.push(`Dosis ${prev.in_g}g → ${current.inG}g`);
    }
    const timeDelta = Number((current.timeS - Number(prev.time_s)).toFixed(1));
    const timeSign = timeDelta > 0 ? `+${timeDelta}s` : `${timeDelta}s`;
    return `Veränderung seit dem vorherigen Shot (#${prev.id}): ${
      diffs.length ? diffs.join(', ') : 'Parameter unverändert'
    } ⇒ Zeit ${prev.time_s}s → ${current.timeS}s (${timeSign}), Sterne ${prev.stars}★ → ${current.stars}★, Slider ${prev.taste_slider} → ${current.slider}.`;
  }

  function sanitizeBaristaAnalysis(parsed, fallback) {
    const sp = parsed?.suggested_params || {};
    const safeNum = (v, def) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Number(n.toFixed(1)) : def;
    };
    return {
      command: String(parsed?.command || 'Parameter leicht anpassen und erneut testen.').trim(),
      extraction_state: String(parsed?.extraction_state || 'Analyse').trim(),
      diagnosis: String(parsed?.diagnosis || '').trim(),
      expected_effect: String(parsed?.expected_effect || '').trim(),
      changed_param: String(parsed?.changed_param || 'grind').trim(),
      suggested_params: {
        in_g: safeNum(sp.in_g, fallback.inG),
        out_g: safeNum(sp.out_g, fallback.outG),
        time_s: safeNum(sp.time_s, fallback.timeS),
        temp_c: safeNum(sp.temp_c, fallback.tempC),
        grind_setting: String(sp.grind_setting ?? fallback.grind).trim() || fallback.grind,
      },
    };
  }

  function buildBootstrapPayload(store) {
    const shots = listShots(store, { limit: 30 });
    return {
      equipment: store.equipment,
      activeEquipment: getActiveEquipment(store),
      beans: listBeans(store),
      calibration: getCalibrationStatus(store),
      latestShot: shots[0] || null,
      recentShots: shots,
      maintenance: getMaintenanceStatus(store),
      aiStatus: buildAiStatus(store),
    };
  }

  // --- Route Handler for Standalone Mode ---
  async function handleStandaloneRequest(rawUrl, options = {}) {
    await storageReadyPromise;
    const method = (options.method || 'GET').toUpperCase();
    const [url, queryStr] = String(rawUrl).split('?');
    const query = new URLSearchParams(queryStr || '');
    const body =
      typeof options.body === 'string'
        ? JSON.parse(options.body)
        : options.body || {};
    const store = loadStore();

    if (url === '/api/bootstrap' && method === 'GET') {
      return buildBootstrapPayload(store);
    }

    // E61 Wartung & Rückspülen (Feature #5)
    if (url === '/api/maintenance/backflush' && method === 'POST') {
      if (body.interval !== undefined && Number(body.interval) >= 5 && Number(body.interval) <= 200) {
        store.settings.backflush_interval = Math.round(Number(body.interval));
      }
      const shouldReset = body.reset !== undefined ? Boolean(body.reset) : body.interval === undefined;
      if (shouldReset) {
        store.settings.shots_since_backflush = 0;
        store.settings.last_backflush_at = new Date().toISOString();
      }
      saveStore(store);
      return { ok: true, maintenance: getMaintenanceStatus(store) };
    }

    // Backup Export & Import
    if (url === '/api/backup' && method === 'GET') {
      return {
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          equipment: store.equipment,
          beans: store.beans,
          bean_ratings: store.bean_ratings,
          shots: store.shots,
        },
      };
    }

    if (url === '/api/backup' && method === 'POST') {
      const incoming = body.data && typeof body.data === 'object' ? body.data : body;
      if (
        !incoming ||
        (!Array.isArray(incoming.beans) &&
          !Array.isArray(incoming.shots) &&
          !Array.isArray(incoming.equipment))
      ) {
        throw new Error('Ungültige Backup-Datei. Keine Bohnen-, Bezugs- oder Gerätedaten gefunden.');
      }

      if (Array.isArray(incoming.equipment) && incoming.equipment.length > 0) {
        store.equipment = incoming.equipment;
      }
      if (Array.isArray(incoming.beans)) {
        store.beans = incoming.beans;
      }
      if (Array.isArray(incoming.bean_ratings)) {
        store.bean_ratings = incoming.bean_ratings;
      }
      if (Array.isArray(incoming.shots)) {
        store.shots = incoming.shots;
      }

      recomputeNextIds(store);
      saveStore(store);
      return {
        ok: true,
        ...buildBootstrapPayload(store),
      };
    }

    if (url === '/api/settings/api-key' && method === 'POST') {
      if (body.apiKey !== undefined) {
        store.settings.gemini_api_key = String(body.apiKey).trim();
      }
      if (body.model) {
        store.settings.gemini_model = String(body.model).trim();
      }
      saveStore(store);
      return { ok: true, aiStatus: buildAiStatus(store) };
    }

    if (url === '/api/settings/test-ai' && method === 'POST') {
      const { text, usedModel } = await callGeminiDirect(store, {
        contents: 'Antworte nur mit dem Wort: BEREIT',
        overrideKey: body.apiKey,
        overrideModel: body.model,
        timeoutMs: 9000,
      });
      return { ok: true, model: usedModel, reply: text.trim() };
    }

    if (url === '/api/settings/mobile-setup-link' && method === 'POST') {
      const key = (store.settings.gemini_api_key || '').trim();
      if (!key) throw new Error('Bitte zuerst einen Gemini API-Key speichern.');
      const base = `${window.location.origin}${window.location.pathname}`.replace(/\/+$/, '');
      return { setupUrl: `${base}/#setupKey=${encodeURIComponent(key)}` };
    }

    // Equipment
    if (url === '/api/equipment' && method === 'POST') {
      if (body.is_default) {
        store.equipment.forEach((e) => {
          if (e.type === body.type) e.is_default = 0;
        });
      }
      const item = {
        id: store.nextIds.equipment++,
        type: body.type,
        name: String(body.name || '').trim(),
        brand: '',
        model: '',
        notes: String(body.notes || '').trim(),
        is_default: body.is_default ? 1 : 0,
      };
      store.equipment.push(item);
      saveStore(store);
      return {
        item,
        equipment: store.equipment,
        activeEquipment: getActiveEquipment(store),
      };
    }

    const equipDefaultMatch = url.match(/^\/api\/equipment\/(\d+)\/default$/);
    if (equipDefaultMatch && method === 'POST') {
      const id = Number(equipDefaultMatch[1]);
      const target = store.equipment.find((e) => e.id === id);
      if (target) {
        store.equipment.forEach((e) => {
          if (e.type === target.type) e.is_default = e.id === id ? 1 : 0;
        });
        saveStore(store);
      }
      return { equipment: store.equipment, activeEquipment: getActiveEquipment(store) };
    }

    const equipIdMatch = url.match(/^\/api\/equipment\/(\d+)$/);
    if (equipIdMatch && method === 'PUT') {
      const id = Number(equipIdMatch[1]);
      const target = store.equipment.find((e) => e.id === id);
      if (target) {
        if (body.is_default) {
          store.equipment.forEach((e) => {
            if (e.type === (body.type || target.type)) e.is_default = 0;
          });
        }
        target.type = body.type || target.type;
        target.name = body.name !== undefined ? String(body.name).trim() : target.name;
        target.notes = body.notes !== undefined ? String(body.notes).trim() : target.notes;
        target.is_default = body.is_default ? 1 : target.is_default;
        saveStore(store);
      }
      return { equipment: store.equipment, activeEquipment: getActiveEquipment(store) };
    }

    if (equipIdMatch && method === 'DELETE') {
      const id = Number(equipIdMatch[1]);
      const target = store.equipment.find((e) => e.id === id);
      store.equipment = store.equipment.filter((e) => e.id !== id);
      if (target && target.is_default === 1) {
        const fallback = store.equipment.find((e) => e.type === target.type);
        if (fallback) fallback.is_default = 1;
      }
      saveStore(store);
      return { ok: true, equipment: store.equipment, activeEquipment: getActiveEquipment(store) };
    }

    // Beans
    if (url === '/api/beans' && method === 'GET') {
      return { beans: listBeans(store), calibration: getCalibrationStatus(store) };
    }

    if (url === '/api/beans' && method === 'POST') {
      const bagWeight =
        body.bag_weight_g !== undefined && body.bag_weight_g !== null && body.bag_weight_g !== '' && Number(body.bag_weight_g) > 0
          ? Number(body.bag_weight_g)
          : null;
      const remaining =
        body.remaining_g !== undefined && body.remaining_g !== null && body.remaining_g !== ''
          ? Math.max(0, Number(body.remaining_g))
          : bagWeight;

      const bean = {
        id: store.nextIds.beans++,
        roaster: String(body.roaster || 'Unbekannter Röster').trim(),
        name: String(body.name || '').trim(),
        roast_date: String(body.roast_date || ''),
        expiry_date: String(body.expiry_date || ''),
        flavor_notes: String(body.flavor_notes || '').trim(),
        roast_level: String(body.roast_level || '').trim(),
        origin: String(body.origin || '').trim(),
        ai_recipe_tips: String(body.ai_recipe_tips || '').trim(),
        rating: body.rating ? Number(body.rating) : null,
        image_data: String(body.image_data || ''),
        bag_weight_g: bagWeight,
        remaining_g: remaining,
        ref_in_g: null,
        ref_out_g: null,
        ref_time_s: null,
        ref_temp_c: null,
        ref_grind: null,
      };
      store.beans.push(bean);
      if (body.rating) {
        store.bean_ratings.push({
          id: store.nextIds.ratings++,
          bean_id: bean.id,
          score: Number(body.rating),
          created_at: new Date().toISOString(),
        });
      }
      saveStore(store);
      return {
        bean: enrichBean(store, bean),
        beans: listBeans(store),
        calibration: getCalibrationStatus(store),
      };
    }

    const beanRateMatch = url.match(/^\/api\/beans\/(\d+)\/rate$/);
    if (beanRateMatch && method === 'POST') {
      const beanId = Number(beanRateMatch[1]);
      store.bean_ratings.push({
        id: store.nextIds.ratings++,
        bean_id: beanId,
        score: Math.max(1, Math.min(10, Math.round(Number(body.score)))),
        created_at: new Date().toISOString(),
      });
      saveStore(store);
      return {
        beans: listBeans(store),
        calibration: getCalibrationStatus(store),
      };
    }

    const beanRefMatch = url.match(/^\/api\/beans\/(\d+)\/reference-recipe$/);
    if (beanRefMatch && method === 'PUT') {
      const beanId = Number(beanRefMatch[1]);
      const bean = store.beans.find((b) => b.id === beanId);
      if (!bean) throw new Error('Bohne nicht gefunden.');
      if (Number(body.stars) !== 5 || Math.abs(Number(body.taste_slider)) > 0.12) {
        throw new Error('Nur bei 5 Sternen und neutralem Slider speicherbar.');
      }
      bean.ref_in_g = Number(body.in_g);
      bean.ref_out_g = Number(body.out_g);
      bean.ref_time_s = Number(body.time_s);
      bean.ref_temp_c = Number(body.temp_c);
      bean.ref_grind = String(body.grind_setting).trim();
      saveStore(store);
      return { bean: enrichBean(store, bean), beans: listBeans(store) };
    }

    const beanRefillMatch = url.match(/^\/api\/beans\/(\d+)\/refill$/);
    if (beanRefillMatch && method === 'POST') {
      const beanId = Number(beanRefillMatch[1]);
      const bean = store.beans.find((b) => b.id === beanId);
      if (!bean) throw new Error('Bohne nicht gefunden.');
      const weight =
        body.bag_weight_g && Number(body.bag_weight_g) > 0
          ? Number(body.bag_weight_g)
          : bean.bag_weight_g && Number(bean.bag_weight_g) > 0
          ? Number(bean.bag_weight_g)
          : 250;
      bean.bag_weight_g = weight;
      bean.remaining_g = weight;
      if (body.roast_date !== undefined) {
        bean.roast_date = String(body.roast_date);
      }
      saveStore(store);
      return { bean: enrichBean(store, bean), beans: listBeans(store) };
    }

    const beanIdMatch = url.match(/^\/api\/beans\/(\d+)$/);
    if (beanIdMatch && method === 'PUT') {
      const beanId = Number(beanIdMatch[1]);
      const bean = store.beans.find((b) => b.id === beanId);
      if (bean) {
        [
          'roaster',
          'name',
          'roast_date',
          'expiry_date',
          'flavor_notes',
          'roast_level',
          'origin',
          'ai_recipe_tips',
          'image_data',
        ].forEach((k) => {
          if (body[k] !== undefined) bean[k] = String(body[k]);
        });
        if (body.bag_weight_g !== undefined) {
          const w =
            body.bag_weight_g !== null && body.bag_weight_g !== '' && Number(body.bag_weight_g) > 0
              ? Number(body.bag_weight_g)
              : null;
          bean.bag_weight_g = w;
          if (w !== null && (bean.remaining_g === null || bean.remaining_g === undefined)) {
            bean.remaining_g = w;
          } else if (w === null) {
            bean.remaining_g = null;
          }
        }
        if (body.remaining_g !== undefined) {
          bean.remaining_g =
            body.remaining_g !== null && body.remaining_g !== ''
              ? Math.max(0, Number(body.remaining_g))
              : null;
        }
        saveStore(store);
      }
      return {
        bean: enrichBean(store, bean),
        beans: listBeans(store),
        calibration: getCalibrationStatus(store),
      };
    }

    if (beanIdMatch && method === 'DELETE') {
      const beanId = Number(beanIdMatch[1]);
      store.beans = store.beans.filter((b) => b.id !== beanId);
      store.bean_ratings = store.bean_ratings.filter((r) => r.bean_id !== beanId);
      saveStore(store);
      return { ok: true, beans: listBeans(store), calibration: getCalibrationStatus(store) };
    }

    // Shots (inkl. Filter nach bean_id für die gerankte Bohnen-Detailansicht)
    if (url === '/api/shots' && method === 'GET') {
      const beanId = query.get('bean_id') ? Number(query.get('bean_id')) : null;
      const limit = query.get('limit') ? Number(query.get('limit')) : 100;
      const shots = listShots(store, { beanId, limit });
      const latestGlobal = listShots(store, { limit: 1 })[0] || null;
      return {
        latestShot: latestGlobal,
        shots,
      };
    }

    if (url === '/api/shots' && method === 'POST') {
      const active = getActiveEquipment(store);
      const shot = {
        id: store.nextIds.shots++,
        bean_id: body.bean_id ? Number(body.bean_id) : null,
        machine_id: active.machine?.id || null,
        grinder_id: active.grinder?.id || null,
        basket_size: 18,
        in_g: Number(body.in_g),
        out_g: Number(body.out_g),
        time_s: Number(body.time_s),
        temp_c: Number(body.temp_c),
        grind_setting: String(body.grind_setting).trim(),
        stars: Number(body.stars || 3),
        taste_slider: Number(body.taste_slider ?? 0),
        notes: String(body.notes || '').trim(),
        ai_diagnosis: '',
        ai_command: '',
        ai_suggested: null,
        created_at: new Date().toISOString(),
      };
      store.shots.push(shot);

      // Feature #2: Bestand (remaining_g) automatisch um Dosis (in_g) reduzieren
      if (shot.bean_id) {
        const b = store.beans.find((x) => x.id === shot.bean_id);
        if (b && (b.remaining_g !== null && b.remaining_g !== undefined || (b.bag_weight_g && b.bag_weight_g > 0))) {
          const curRem =
            b.remaining_g !== null && b.remaining_g !== undefined
              ? Number(b.remaining_g)
              : Number(b.bag_weight_g);
          b.remaining_g = Math.max(0, Number((curRem - shot.in_g).toFixed(1)));
        }
      }

      // Feature #5: Rückspül-Zähler erhöhen
      store.settings.shots_since_backflush = Number(store.settings.shots_since_backflush || 0) + 1;

      saveStore(store);
      const recentShots = listShots(store, { limit: 30 });
      return {
        shot: enrichShot(store, shot),
        latestShot: recentShots[0] || null,
        recentShots,
        beans: listBeans(store),
        maintenance: getMaintenanceStatus(store),
      };
    }

    const shotDelMatch = url.match(/^\/api\/shots\/(\d+)$/);
    if (shotDelMatch && method === 'DELETE') {
      const id = Number(shotDelMatch[1]);
      store.shots = store.shots.filter((s) => s.id !== id);
      saveStore(store);
      const recentShots = listShots(store, { limit: 30 });
      return {
        ok: true,
        latestShot: recentShots[0] || null,
        recentShots,
        beans: listBeans(store),
        maintenance: getMaintenanceStatus(store),
      };
    }

    // AI: Vision Scan
    if (url === '/api/ai/scan-label' && method === 'POST') {
      const raw = String(body.imageBase64 || '');
      const match = raw.match(/^data:([^;]+);base64,(.+)$/);
      const mimeType = match ? match[1] : 'image/jpeg';
      const data = match ? match[2] : raw;
      const todayIso = new Date().toISOString().slice(0, 10);

      const { text } = await callGeminiDirect(store, {
        timeoutMs: 18000,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Analysiere dieses Foto eines Kaffee-Etiketts / einer Kaffeeverpackung sehr sorgfältig (Heutiges Datum: ${todayIso}).
Extrahiere alle erkennbaren Informationen in die JSON-Felder:
- roaster: Name der Rösterei / Marke (z. B. "19grams", "The Barn", "Elbgold").
- name: Name des Kaffees / Espresso-Blends / Single Origins.
- roast_date: Röstdatum im Format YYYY-MM-DD, falls angegeben (sonst "").
- expiry_date: Mindesthaltbarkeitsdatum (MHD / Best Before) im Format YYYY-MM-DD, falls angegeben (sonst "").
- flavor_notes: Geschmacksnoten auf Deutsch als kommagetrennte Liste (z. B. "Schokoladig, Nussig, Karamell").
- roast_level: Röstgrad ("Hell", "Mittel" oder "Dunkel"), falls erkennbar, sonst "".
- origin: Herkunftsland / Region, falls erkennbar, sonst "".
- summary_hint: Kurzer Hinweis auf Deutsch (1 Satz), welche Felder erkannt wurden.`,
              },
              { inlineData: { mimeType, data } },
            ],
          },
        ],
        responseSchema: {
          type: 'OBJECT',
          properties: {
            roaster: { type: 'STRING' },
            name: { type: 'STRING' },
            roast_date: { type: 'STRING' },
            expiry_date: { type: 'STRING' },
            flavor_notes: { type: 'STRING' },
            roast_level: { type: 'STRING' },
            origin: { type: 'STRING' },
            summary_hint: { type: 'STRING' },
          },
          required: [
            'roaster',
            'name',
            'roast_date',
            'expiry_date',
            'flavor_notes',
            'roast_level',
            'origin',
            'summary_hint',
          ],
        },
      });
      return { extracted: JSON.parse(text || '{}') };
    }

    // AI: Bean Base Recipe
    if (url === '/api/ai/bean-recipe' && method === 'POST') {
      const active = getActiveEquipment(store);
      const cal = getCalibrationStatus(store);
      const machineDesc = active.machine
        ? `${active.machine.name}${active.machine.notes ? ` (${active.machine.notes})` : ''}`
        : 'Bezzera Luce S PID (18g Sieb)';
      const grinderDesc = active.grinder
        ? `${active.grinder.name}${active.grinder.notes ? ` (${active.grinder.notes})` : ''}`
        : 'DF54';
      const roastAge = computeRoastAgeText(body.roast_date);

      const prompt = `Du bist ein erfahrener Specialty-Coffee Head-Barista. Erstelle ein präzises, praxisnahes Espresso-Startrezept auf Deutsch für folgende Bohne und folgendes Equipment:

Equipment des Nutzers:
- Maschine: ${machineDesc}
- Mühle: ${grinderDesc} (bei DF54 liegt Espresso typischerweise bei Stufe 12–18; kleinere Zahl = feiner)
- Siebgröße: fest 18g Sieb

Bohnendaten:
- Röster: ${body.roaster || 'Unbekannt'}
- Name: ${body.name || 'Unbekannt'}
- Röstdatum / Alter: ${roastAge}
- Ablaufdatum (MHD): ${body.expiry_date || 'k.A.'}
- Geschmacksnoten: ${body.flavor_notes || 'k.A.'}

Nutzer-Geschmacksprofil:
- ${cal.summaryForAi}

Formuliere in "recipe_tips" ein klares, kompaktes Startrezept (max. 4 kurze Zeilen mit Aufzählungspunkten):
• Dosis & Ratio (18g In → konkrete g Out passend zu Röststil/Noten)
• Zielzeit (s) & PID-Temperatur (°C)
• Start-Mahlgrad (${active.grinder ? active.grinder.name : 'DF54'})
• 1 konkreter Praxis-Tipp zu Röstalter oder Geschmacksprofil.`;

      const { text } = await callGeminiDirect(store, {
        contents: prompt,
        timeoutMs: 8000,
        responseSchema: {
          type: 'OBJECT',
          properties: {
            recipe_tips: { type: 'STRING' },
            recommended_temp_c: { type: 'NUMBER' },
            recommended_ratio: { type: 'NUMBER' },
            recommended_time_s: { type: 'NUMBER' },
          },
          required: ['recipe_tips', 'recommended_temp_c', 'recommended_ratio', 'recommended_time_s'],
        },
      });
      const parsed = JSON.parse(text || '{}');
      if (body.bean_id && body.auto_save && parsed.recipe_tips) {
        const bean = store.beans.find((b) => b.id === Number(body.bean_id));
        if (bean) {
          bean.ai_recipe_tips = parsed.recipe_tips;
          saveStore(store);
        }
      }
      return parsed;
    }

    // AI: Barista Analysis mit voller Espresso-Physik, Delta, Best-Shot & Channeling-Erkennung
    if (url === '/api/ai/barista' && method === 'POST') {
      const active = getActiveEquipment(store);
      const cal = getCalibrationStatus(store);
      const beanId = body.bean_id ? Number(body.bean_id) : null;
      const bean = beanId ? enrichBean(store, store.beans.find((b) => b.id === beanId)) : null;

      const currentShotId = body.shot_id ? Number(body.shot_id) : null;
      const priorShots = (beanId
        ? store.shots.filter((s) => s.bean_id === beanId && s.id !== currentShotId)
        : store.shots.filter((s) => s.id !== currentShotId)
      )
        .sort((a, b) => b.id - a.id)
        .slice(0, 4);

      const inG = Number(body.in_g);
      const outG = Number(body.out_g);
      const timeS = Number(body.time_s);
      const tempC = Number(body.temp_c);
      const grind = String(body.grind_setting || '').trim();
      const stars = Number(body.stars || 3);
      const slider = Number(body.taste_slider ?? 0);
      const notes = String(body.notes || '').trim();
      const ratio = inG > 0 ? (outG / inG).toFixed(2) : '2.00';
      const flow = timeS > 0 ? (outG / timeS).toFixed(2) : '0.00';

      const historyLines = priorShots.length
        ? priorShots
            .map(
              (s, idx) =>
                `  #${idx + 1}: ${s.in_g}g In -> ${s.out_g}g Out in ${s.time_s}s @ ${s.temp_c}°C, Mahlgrad ${s.grind_setting} | ${s.stars}/5★, Slider ${s.taste_slider}${
                  s.notes ? ` [${s.notes}]` : ''
                }`
            )
            .join('\n')
        : '  Keine vorherigen Bezüge gespeichert.';

      const refLine =
        bean && bean.ref_in_g !== null && bean.ref_in_g !== undefined
          ? `Gespeichertes perfektes Referenzrezept: ${bean.ref_in_g}g In -> ${bean.ref_out_g}g Out in ${bean.ref_time_s}s @ ${bean.ref_temp_c}°C, Mahlgrad ${bean.ref_grind}.`
          : 'Noch kein Referenzrezept gespeichert.';

      const bestShotLine =
        bean && bean.best_shot && bean.best_shot.id !== currentShotId
          ? `Bester bisheriger Bezug dieser Bohne (Rank #1): ${bean.best_shot.stars}/5★ (Slider ${bean.best_shot.taste_slider}) bei ${bean.best_shot.in_g}g -> ${bean.best_shot.out_g}g in ${bean.best_shot.time_s}s @ ${bean.best_shot.temp_c}°C, Mahlgrad ${bean.best_shot.grind_setting}.`
          : '';

      const deltaLine = buildDeltaSummary({ inG, outG, timeS, tempC, grind, stars, slider }, priorShots);
      const physicsHints = buildPhysicsHints({ inG, outG, timeS, tempC, slider, notes });

      const prompt = `Du bist ein weltklasse Specialty-Coffee Chef-Barista & Espresso-Physiker. Deine Aufgabe ist es, einen echten, präzisen, spürbar besseren nächsten Bezug zu berechnen – KEINE generischen Standardfloskeln!

EQUIPMENT-KALIBRIERUNG:
- Maschine: ${active.machine ? active.machine.name : 'Bezzera Luce S PID'} (E61-Brühgruppe, PID-gesteuert, festes 18g Sieb – Dosis 18g NICHT ohne zwingenden Grund ändern!)
- Mühle: ${active.grinder ? active.grinder.name : 'DF54'} (WICHTIG für DF54-Skala: KLEINERE Zahl = FEINER = langsamerer Bezug; GRÖSSERE Zahl = GRÖBER = schnellerer Bezug. Richtwert: 0.5 Schritte ≈ 1.5–2.5s Zeitänderung, 1.0 Schritt ≈ 3–5s. Verstelle niemals wild um 3 Stufen, sondern präzise in 0.25–1.0 Schritten!)

BOHNE:
- ${bean ? `${bean.roaster} – ${bean.name}` : 'Nicht ausgewählt'}
- Röstalter: ${bean ? computeRoastAgeText(bean.roast_date) : 'k.A.'}
- Geschmacksnoten: ${bean && bean.flavor_notes ? bean.flavor_notes : 'k.A.'}
- ${refLine}
${bestShotLine ? `- ${bestShotLine}` : ''}

AKTUELLER BEZUG (IST-WERTE):
- Dosis (In): ${inG} g
- Ergebnis (Out): ${outG} g (Brew Ratio 1:${ratio})
- Bezugszeit: ${timeS} s (Ø Flussrate ${flow} g/s)
- PID-Temperatur: ${tempC} °C
- Mahlgrad: ${grind}
- Bewertung: ${stars}/5 Sterne
- Geschmack (Sauer -1.0 ↔ Neutral 0.0 ↔ Bitter +1.0): ${describeSlider(slider)}
${notes ? `- Beobachtung/Symptome: ${notes}` : ''}

VERLAUF & DELTA:
- ${deltaLine}
${historyLines}

PHYSIKALISCHE VOR-ANALYSE:
${physicsHints.length ? physicsHints.map((h) => `- ${h}`).join('\n') : '- Keine Extraktions-Anomalien erkannt, normale Feinanpassung nach Geschmack.'}

NUTZER-PRÄFERENZ:
- ${cal.summaryForAi}

STRENGE REGELN FÜR DEINE JSON-ANTWORT:
1. "command": GENAU EIN klarer, konkreter Hauptbefehl mit exaktem Zielwert (max. 14 Wörter), z. B. "Mahlgrad auf 14.5 feiner stellen (−0.5)" oder "Ergebnis auf 40g erhöhen (Ratio 1:2.2)" oder "PID-Temperatur auf 92°C senken (−1°C)". Wenn der Shot perfekt ist (5★ & Neutral ±0.12), bestätige den Sweetspot und empfiehl „★ Als Referenz“ zu speichern.
2. "changed_param": Genau einer der Werte: "grind", "out", "temp", "in", "none" — passend zur geänderten Haupt-Stellschraube.
3. "extraction_state": Kurzes präzises Label (2–3 Wörter), z. B. "Unterextrahiert", "Überextrahiert", "Channeling-Verdacht", "Fast im Sweetspot", "Perfekt balanciert".
4. "diagnosis": 2 knappe, konkrete Sätze, die auf die tatsächlichen Zahlen (${timeS}s, 1:${ratio}, Mahlgrad ${grind}) und ggf. das Delta zum vorherigen Shot Bezug nehmen.
5. "expected_effect": 1 kurzer Satz, was sich im nächsten Shot spürbar ändern wird (z. B. "Bezugszeit steigt auf ca. 27–29s, die spitze Säure weicht mehr Süße.").
6. "suggested_params": MUSS exakt konsistent zu "command" sein! Ändere primär die EINE genannte Stellschraube (und passe ggf. die erwartete Ziel-Bezugszeit time_s realistisch an). Dosis in_g bei ${inG}g belassen, außer Dosis war explizit das Problem.`;

      const { text, usedModel } = await callGeminiDirect(store, {
        contents: prompt,
        timeoutMs: 8000,
        responseSchema: {
          type: 'OBJECT',
          properties: {
            command: { type: 'STRING' },
            extraction_state: { type: 'STRING' },
            diagnosis: { type: 'STRING' },
            expected_effect: { type: 'STRING' },
            changed_param: { type: 'STRING' },
            suggested_params: {
              type: 'OBJECT',
              properties: {
                in_g: { type: 'NUMBER' },
                out_g: { type: 'NUMBER' },
                time_s: { type: 'NUMBER' },
                temp_c: { type: 'NUMBER' },
                grind_setting: { type: 'STRING' },
              },
              required: ['in_g', 'out_g', 'time_s', 'temp_c', 'grind_setting'],
            },
          },
          required: [
            'command',
            'extraction_state',
            'diagnosis',
            'expected_effect',
            'changed_param',
            'suggested_params',
          ],
        },
      });

      const rawParsed = JSON.parse(text || '{}');
      const analysis = {
        ...sanitizeBaristaAnalysis(rawParsed, { inG, outG, timeS, tempC, grind }),
        usedModel,
      };
      if (body.shot_id) {
        const s = store.shots.find((x) => x.id === Number(body.shot_id));
        if (s) {
          s.ai_command = analysis.command || '';
          s.ai_diagnosis = analysis.diagnosis || '';
          s.ai_suggested = analysis.suggested_params || null;
          saveStore(store);
        }
      }
      return {
        analysis,
        recentShots: listShots(store, { limit: 30 }),
      };
    }

    throw new Error(`Unbekannter Endpunkt: ${url}`);
  }

  window.CremaStandaloneEngine = {
    isGithubPagesHost: () => window.location.hostname.endsWith('github.io'),
    request: handleStandaloneRequest,
  };
})();
