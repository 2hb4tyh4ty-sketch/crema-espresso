const { GoogleGenAI, Type } = require('@google/genai');

const DEFAULT_MODEL = 'gemini-3-flash-preview';
const FALLBACK_MODELS = [
  'gemini-3-flash-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
];

let lastWorkingModel = null;
let lastWorkingAt = 0;

function resolveAiConfig(repo) {
  const dbKey = repo.getSetting('gemini_api_key');
  const envKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  const apiKey = (dbKey || envKey || '').trim();
  const source = dbKey ? 'app' : envKey ? 'env' : null;
  const rawModel = (repo.getSetting('gemini_model') || process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  const model = rawModel.startsWith('gemini-2.') ? DEFAULT_MODEL : rawModel;

  let maskedKey = null;
  if (apiKey.length >= 8) {
    maskedKey = `${apiKey.slice(0, 4)}••••${apiKey.slice(-4)}`;
  } else if (apiKey.length > 0) {
    maskedKey = '••••••••';
  }

  return {
    apiKey,
    configured: Boolean(apiKey),
    source,
    maskedKey,
    model,
  };
}

function getClient(repo, overrideKey) {
  const cfg = resolveAiConfig(repo);
  const key = (overrideKey || cfg.apiKey || '').trim();
  if (!key) {
    const err = new Error(
      'Kein Gemini API-Key hinterlegt. Bitte unter „Setup“ deinen Gemini API-Key eintragen.'
    );
    err.code = 'MISSING_API_KEY';
    err.status = 400;
    throw err;
  }
  return {
    ai: new GoogleGenAI({ apiKey: key }),
    model: cfg.model || DEFAULT_MODEL,
  };
}

function isRetryableModelError(err) {
  const status = Number(err?.status || err?.code || 0);
  const msg = String(err?.message || '');
  return (
    err?.name === 'AbortError' ||
    status === 503 ||
    status === 429 ||
    status === 404 ||
    status === 500 ||
    status === 504 ||
    msg.includes('TIMEOUT') ||
    msg.includes('AbortError') ||
    msg.includes('"code":503') ||
    msg.includes('"code":429') ||
    msg.includes('"code":404') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('high demand') ||
    msg.includes('no longer available')
  );
}

function formatCleanAiError(err) {
  const msg = String(err?.message || '');
  if (msg.includes('API_KEY_INVALID') || msg.includes('API key not valid')) {
    const clean = new Error('Der eingegebene Gemini API-Key ist ungültig. Bitte im Setup prüfen.');
    clean.status = 400;
    return clean;
  }
  if (msg.includes('high demand') || msg.includes('UNAVAILABLE') || msg.includes('TIMEOUT')) {
    const clean = new Error('Die Gemini-Server sind momentan stark ausgelastet. Bitte kurz erneut versuchen.');
    clean.status = 503;
    return clean;
  }
  return err;
}

function buildCandidateChain(preferredModel) {
  const ordered = [];
  const add = (m) => {
    if (m && !ordered.includes(m)) ordered.push(m);
  };
  if (lastWorkingModel && Date.now() - lastWorkingAt < 180000) {
    add(lastWorkingModel);
  }
  if (!preferredModel || preferredModel === 'gemini-3.8-flash') {
    FALLBACK_MODELS.forEach(add);
  } else {
    add(preferredModel);
    FALLBACK_MODELS.forEach(add);
  }
  return ordered;
}

async function generateWithFailover(ai, preferredModel, params, timeoutMs = 8000) {
  const candidates = buildCandidateChain(preferredModel);

  let lastErr = null;
  for (const candidateModel of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const mergedConfig = { ...(params.config || {}), abortSignal: controller.signal };
      if (
        candidateModel === 'gemini-3-flash-preview' ||
        candidateModel === 'gemini-3.8-flash' ||
        candidateModel === 'gemini-3.7-flash' ||
        candidateModel === 'gemini-3.6-flash'
      ) {
        mergedConfig.thinkingConfig = { thinkingLevel: 'low' };
      }
      const response = await ai.models.generateContent({
        ...params,
        model: candidateModel,
        config: mergedConfig,
      });
      lastWorkingModel = candidateModel;
      lastWorkingAt = Date.now();
      return { response, usedModel: candidateModel };
    } catch (err) {
      lastErr = err;
      if (lastWorkingModel === candidateModel) {
        lastWorkingModel = null;
      }
      if (!isRetryableModelError(err)) {
        throw formatCleanAiError(err);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw formatCleanAiError(lastErr);
}

function describeTasteSlider(val) {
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
  if (diffDays < 5) phase = 'sehr frisch / starkes CO2-Ausgasen (Channeling-Gefahr, tendenziell gröber/längere Ruhezeit)';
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

async function testApiKey(repo, candidateKey, candidateModel) {
  const { ai, model } = getClient(repo, candidateKey);
  const targetModel = candidateModel || model;
  const { response, usedModel } = await generateWithFailover(
    ai,
    targetModel,
    { contents: 'Antworte nur mit dem Wort: BEREIT' },
    9000
  );
  return {
    ok: true,
    model: usedModel,
    requestedModel: targetModel,
    reply: (response.text || '').trim(),
  };
}

async function scanCoffeeLabel(repo, { base64Data, mimeType }) {
  const { ai, model } = getClient(repo);
  const todayIso = new Date().toISOString().slice(0, 10);

  const { response, usedModel } = await generateWithFailover(
    ai,
    model,
    {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Analysiere dieses Foto eines Kaffee-Etiketts / einer Kaffeeverpackung sehr sorgfältig.
Heutiges Datum zur Orientierung: ${todayIso}.
Extrahiere alle erkennbaren Informationen in die JSON-Felder:
- roaster: Name der Rösterei / Marke (z. B. "19grams", "The Barn", "Gorilla", "Elbgold").
- name: Name des Kaffees / Espresso-Blends / Single Origins.
- roast_date: Röstdatum im Format YYYY-MM-DD, falls auf dem Etikett angegeben (achte auf "Röstdatum", "Geröstet am", "Roasted on" oder Stempeldaten). Falls nicht erkennbar, leerer String "".
- expiry_date: Mindesthaltbarkeitsdatum / Ablaufdatum (MHD / Best Before) im Format YYYY-MM-DD, falls angegeben. Falls nicht erkennbar, leerer String "".
- flavor_notes: Geschmacksnoten auf Deutsch als kommagetrennte Liste (z. B. "Schokoladig, Nussig, Karamell"). Übersetze englische Geschmacksnoten sinnvoll ins Deutsche.
- roast_level: Röstgrad ("Hell", "Mittel" oder "Dunkel"), falls erkennbar, sonst "".
- origin: Herkunftsland / Region / Varietät, falls erkennbar, sonst "".
- summary_hint: Kurzer freundlicher Hinweis auf Deutsch (1 Satz), welche Felder erkannt wurden.`,
            },
            {
              inlineData: {
                mimeType: mimeType || 'image/jpeg',
                data: base64Data,
              },
            },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            roaster: { type: Type.STRING },
            name: { type: Type.STRING },
            roast_date: { type: Type.STRING },
            expiry_date: { type: Type.STRING },
            flavor_notes: { type: Type.STRING },
            roast_level: { type: Type.STRING },
            origin: { type: Type.STRING },
            summary_hint: { type: Type.STRING },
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
      },
    },
    18000
  );

  const parsed = JSON.parse(response.text || '{}');
  return { ...parsed, usedModel };
}

async function generateBeanRecipe(repo, beanInput) {
  const { ai, model } = getClient(repo);
  const equipment = repo.getActiveEquipment();
  const calibration = repo.getCalibrationStatus();

  const machineDesc = equipment.machine
    ? `${equipment.machine.name}${equipment.machine.notes ? ` (${equipment.machine.notes})` : ''}`
    : 'Bezzera Luce S PID (18g Sieb)';
  const grinderDesc = equipment.grinder
    ? `${equipment.grinder.name}${equipment.grinder.notes ? ` (${equipment.grinder.notes})` : ''}`
    : 'DF54';

  const roastAge = computeRoastAgeText(beanInput.roast_date);

  const prompt = `Du bist ein erfahrener Specialty-Coffee Head-Barista. Erstelle ein präzises, praxisnahes Espresso-Startrezept auf Deutsch für folgende Bohne und folgendes Equipment:

Equipment des Nutzers:
- Maschine: ${machineDesc}
- Mühle: ${grinderDesc} (bei DF54 liegt Espresso typischerweise bei Stufe 12–18; kleinere Zahl = feiner)
- Siebgröße: fest 18g Sieb

Bohnendaten:
- Röster: ${beanInput.roaster || 'Unbekannt'}
- Name: ${beanInput.name || 'Unbekannt'}
- Röstdatum / Alter: ${roastAge}
- Ablaufdatum (MHD): ${beanInput.expiry_date || 'k.A.'}
- Geschmacksnoten: ${beanInput.flavor_notes || 'k.A.'}

Nutzer-Geschmacksprofil:
- ${calibration.summaryForAi}

Formuliere in "recipe_tips" ein klares, kompaktes Startrezept (max. 4 kurze Zeilen mit Aufzählungspunkten):
• Dosis & Ratio (18g In → konkrete g Out passend zu Röststil/Noten)
• Zielzeit (s) & PID-Temperatur (°C)
• Start-Mahlgrad (${equipment.grinder ? equipment.grinder.name : 'DF54'})
• 1 konkreter Praxis-Tipp zu Röstalter oder Geschmacksprofil.`;

  const { response, usedModel } = await generateWithFailover(
    ai,
    model,
    {
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            recipe_tips: { type: Type.STRING },
            recommended_temp_c: { type: Type.NUMBER },
            recommended_ratio: { type: Type.NUMBER },
            recommended_time_s: { type: Type.NUMBER },
          },
          required: ['recipe_tips', 'recommended_temp_c', 'recommended_ratio', 'recommended_time_s'],
        },
      },
    },
    8000
  );

  const parsed = JSON.parse(response.text || '{}');
  return { ...parsed, usedModel };
}

async function analyzeShotBarista(repo, payload) {
  const { ai, model } = getClient(repo);
  const equipment = repo.getActiveEquipment();
  const calibration = repo.getCalibrationStatus();

  const beanId = payload.bean_id ? Number(payload.bean_id) : null;
  const currentShotId = payload.shot_id ? Number(payload.shot_id) : null;
  const bean = beanId ? repo.getBean(beanId) : null;

  const allRecent = beanId
    ? repo.listShots({ beanId, limit: 6 })
    : repo.listShots({ limit: 6 });
  const priorShots = allRecent.filter((s) => s.id !== currentShotId).slice(0, 4);

  const inG = Number(payload.in_g);
  const outG = Number(payload.out_g);
  const timeS = Number(payload.time_s);
  const tempC = Number(payload.temp_c);
  const grind = String(payload.grind_setting || '').trim();
  const stars = Number(payload.stars || 3);
  const slider = Number(payload.taste_slider ?? 0);
  const notes = String(payload.notes || '').trim();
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
    bean && bean.ref_in_g !== null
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
- Maschine: ${equipment.machine ? equipment.machine.name : 'Bezzera Luce S PID'} (E61-Brühgruppe, PID-gesteuert, festes 18g Sieb – Dosis 18g NICHT ohne zwingenden Grund ändern!)
- Mühle: ${equipment.grinder ? equipment.grinder.name : 'DF54'} (WICHTIG für DF54-Skala: KLEINERE Zahl = FEINER = langsamerer Bezug; GRÖSSERE Zahl = GRÖBER = schnellerer Bezug. Richtwert: 0.5 Schritte ≈ 1.5–2.5s Zeitänderung, 1.0 Schritt ≈ 3–5s. Verstelle niemals wild um 3 Stufen, sondern präzise in 0.25–1.0 Schritten!)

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
- Geschmack (Sauer -1.0 ↔ Neutral 0.0 ↔ Bitter +1.0): ${describeTasteSlider(slider)}
${notes ? `- Beobachtung/Symptome: ${notes}` : ''}

VERLAUF & DELTA:
- ${deltaLine}
${historyLines}

PHYSIKALISCHE VOR-ANALYSE:
${physicsHints.length ? physicsHints.map((h) => `- ${h}`).join('\n') : '- Keine Extraktions-Anomalien erkannt, normale Feinanpassung nach Geschmack.'}

NUTZER-PRÄFERENZ:
- ${calibration.summaryForAi}

STRENGE REGELN FÜR DEINE JSON-ANTWORT:
1. "command": GENAU EIN klarer, konkreter Hauptbefehl mit exaktem Zielwert (max. 14 Wörter), z. B. "Mahlgrad auf 14.5 feiner stellen (−0.5)" oder "Ergebnis auf 40g erhöhen (Ratio 1:2.2)" oder "PID-Temperatur auf 92°C senken (−1°C)". Wenn der Shot perfekt ist (5★ & Neutral ±0.12), bestätige den Sweetspot und empfiehl „★ Als Referenz“ zu speichern.
2. "changed_param": Genau einer der Werte: "grind", "out", "temp", "in", "none" — passend zur geänderten Haupt-Stellschraube.
3. "extraction_state": Kurzes präzises Label (2–3 Wörter), z. B. "Unterextrahiert", "Überextrahiert", "Channeling-Verdacht", "Fast im Sweetspot", "Perfekt balanciert".
4. "diagnosis": 2 knappe, konkrete Sätze, die auf die tatsächlichen Zahlen (${timeS}s, 1:${ratio}, Mahlgrad ${grind}) und ggf. das Delta zum vorherigen Shot Bezug nehmen.
5. "expected_effect": 1 kurzer Satz, was sich im nächsten Shot spürbar ändern wird (z. B. "Bezugszeit steigt auf ca. 27–29s, die spitze Säure weicht mehr Süße.").
6. "suggested_params": MUSS exakt konsistent zu "command" sein! Ändere primär die EINE genannte Stellschraube (und passe ggf. die erwartete Ziel-Bezugszeit time_s realistisch an). Dosis in_g bei ${inG}g belassen, außer Dosis war explizit das Problem.`;

  const { response, usedModel } = await generateWithFailover(
    ai,
    model,
    {
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            command: { type: Type.STRING },
            extraction_state: { type: Type.STRING },
            diagnosis: { type: Type.STRING },
            expected_effect: { type: Type.STRING },
            changed_param: { type: Type.STRING },
            suggested_params: {
              type: Type.OBJECT,
              properties: {
                in_g: { type: Type.NUMBER },
                out_g: { type: Type.NUMBER },
                time_s: { type: Type.NUMBER },
                temp_c: { type: Type.NUMBER },
                grind_setting: { type: Type.STRING },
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
      },
    },
    8000
  );

  const rawParsed = JSON.parse(response.text || '{}');
  const clean = sanitizeBaristaAnalysis(rawParsed, { inG, outG, timeS, tempC, grind });
  return { ...clean, usedModel };
}

module.exports = {
  DEFAULT_MODEL,
  FALLBACK_MODELS,
  resolveAiConfig,
  testApiKey,
  scanCoffeeLabel,
  generateBeanRecipe,
  analyzeShotBarista,
};
