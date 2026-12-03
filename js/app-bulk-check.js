/* ============================================================
   TUFI TOOLS — app-bulk-check.js
   Verificación masiva de cédulas desde el menú Sync.

   Flujo por cada cédula pegada (de a una, en orden):
     1. Nómina de funcionarios  → si figura, es POTABLE (FUNCIONARIO).
     2. IPS                     → fcIpsViability() decide con el empleador activo
                                  (aportes, meses contados, último aporte).
     3. Se crea o completa el cliente guardado con los mismos campos que la
        búsqueda del formulario (fcLookupAdditions) y se sincroniza con el servidor.

   Resultado en dos tablas: verde (potables) y rojo (no potables), con la etiqueta
   corta de cada caso. Las cédulas que no se pudieron consultar (pc-home apagado,
   IPS caído…) van a una tercera lista amarilla para reintentarlas.

   Límites a respetar:
     - La API permite ~10 consultas IPS por minuto por IP (RATE_LIMIT_REQUESTS), así
       que se espera IPS_MIN_INTERVAL_MS entre consultas y, si aun así responde 429,
       se espera lo que indique el servidor y se reintenta la MISMA cédula.
     - Tras MAX_CONSECUTIVE_ERRORS errores seguidos se detiene: casi siempre es
       pc-home apagado y seguir sólo llenaría la lista de errores.

   Depende de funciones globales de app-formcontact.js (fcIpsViability,
   fcLookupAdditions, fcGuessEmployerIdFromClients, clientsLoad/clientsSave…) y de
   window.RemoteSync (app-remote-sync.js), por eso se carga después de ambos.
   ============================================================ */
'use strict';

(function initBulkCheck() {
  const RESULTS_KEY = 'tufi_bulk_check_v1';   // últimos resultados (sobreviven a recargar)
  const IPS_MIN_INTERVAL_MS = 6500;           // 60 s / 10 consultas + margen
  const RATE_LIMIT_WAIT_MS = 60000;           // espera si el servidor no manda retry_after
  const MAX_RATE_LIMIT_RETRIES = 5;
  const MAX_CONSECUTIVE_ERRORS = 3;
  const SYNC_EVERY = 5;                       // clientes por envío al servidor
  const MAX_INPUT = 500;                      // tope por corrida (~55 min a 10/min)

  // Etiquetas → grupo. `ok` = verde, `bad` = rojo, `err` = sin verificar (amarillo).
  const GROUP_BY_CODE = {
    IPS_ACTIVO: 'ok',
    FUNCIONARIO: 'ok',
    NO_IPSNOMINA: 'bad',
    SIN_EMPLEADORES: 'bad',
    SIN_EMPLEADOR_ACTIVO: 'bad',
    POCOS_APORTES: 'bad',
    APORTES_ANTIGUOS: 'bad',
    POCOS_MESES_CONTADOS: 'bad',
    CEDULA_INVALIDA: 'bad',
    ERROR: 'err'
  };

  const el = id => document.getElementById(id);
  const textarea = el('bulk-cedulas');
  if (!textarea) return; // la vista Sync no está en esta página

  let results = loadResults();   // Map cédula → { cedula, code, name, detail, at }
  let running = false;
  let stopRequested = false;
  let lastIpsAt = 0;

  /* ── Persistencia de resultados ─────────────────────────────────────────── */
  function loadResults() {
    try {
      const list = JSON.parse(localStorage.getItem(RESULTS_KEY) || '[]');
      return new Map((Array.isArray(list) ? list : []).filter(r => r?.cedula).map(r => [r.cedula, r]));
    } catch {
      return new Map();
    }
  }

  function saveResults() {
    try { localStorage.setItem(RESULTS_KEY, JSON.stringify([...results.values()])); }
    catch (error) { console.warn('[BulkCheck] No se pudieron guardar los resultados:', error); }
  }

  /* ── Entrada ────────────────────────────────────────────────────────────── */
  // Acepta salto de línea, coma, punto y coma, tabulación o espacios. Quita los
  // separadores de miles («1.234.567») y guiones. Devuelve únicas, en orden.
  function parseInput(text) {
    const seen = new Set();
    const valid = [];
    const invalid = [];
    String(text || '').split(/[\s,;]+/).forEach(token => {
      const raw = token.trim();
      if (!raw) return;
      const cedula = raw.replace(/[.\-]/g, '');
      if (seen.has(cedula)) return;
      seen.add(cedula);
      if (/^[0-9]{5,12}$/.test(cedula)) valid.push(cedula);
      else invalid.push(raw);
    });
    return { valid, invalid };
  }

  function updateInputCount() {
    const { valid, invalid } = parseInput(textarea.value);
    el('bulk-input-count').textContent = `${valid.length} ${valid.length === 1 ? 'cédula' : 'cédulas'}`
      + (invalid.length ? ` · ${invalid.length} ${invalid.length === 1 ? 'inválida' : 'inválidas'}` : '')
      + (valid.length > MAX_INPUT ? ` · se procesarán las primeras ${MAX_INPUT}` : '')
      + (valid.length ? ` · ~${Math.ceil(valid.length * IPS_MIN_INTERVAL_MS / 60000)} min` : '');
  }

  /* ── Consultas remotas ──────────────────────────────────────────────────── */
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  // Espera en tramos cortos para que «Detener» responda enseguida.
  async function interruptibleSleep(ms) {
    const end = Date.now() + ms;
    while (!stopRequested && Date.now() < end) await sleep(Math.min(500, end - Date.now()));
  }

  function errorText(error) {
    return String(error?.message || error || '');
  }

  // pc-home apagado o IPS caído: no tiene sentido clasificar, es un error de consulta.
  function isLookupDown(error) {
    return /lookup_service_unavailable|remote_error_50[234]\b|ips_temporarily_unavailable|ips_busy|remote_timeout|Failed to fetch|NetworkError/i
      .test(errorText(error));
  }

  function retryAfterMs(error) {
    const match = errorText(error).match(/"retry_after"\s*:\s*(\d+)/);
    return match ? Math.min(Number(match[1]), 120) * 1000 : RATE_LIMIT_WAIT_MS;
  }

  // IPS con ritmo controlado (≤10/min) y reintento ante 429 sobre la misma cédula.
  async function searchIps(cedula) {
    const cached = fcGetCachedIpsRecords(cedula);
    if (cached !== null) return cached; // ya consultada en esta sesión (formulario u otra corrida)

    for (let attempt = 0; ; attempt++) {
      const wait = lastIpsAt + IPS_MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await interruptibleSleep(wait);
      if (stopRequested) throw new Error('bulk_stopped');
      lastIpsAt = Date.now();
      try {
        const records = await window.RemoteSync.searchByCedula(cedula);
        if (!Array.isArray(records)) throw new Error('invalid_ips_response');
        const matching = records.filter(record => fcLookupRecordMatchesCedula(record, 'ips', cedula));
        if (records.length && !matching.length) throw new Error('ips_cedula_mismatch');
        return fcCachePositiveIpsRecords(cedula, matching);
      } catch (error) {
        if (!/remote_error_429\b/.test(errorText(error)) || attempt >= MAX_RATE_LIMIT_RETRIES) throw error;
        const ms = retryAfterMs(error);
        setProgress(`Límite de consultas IPS alcanzado; se reanuda en ${Math.round(ms / 1000)} s…`, true);
        await interruptibleSleep(ms);
        if (stopRequested) throw new Error('bulk_stopped');
      }
    }
  }

  async function searchNomina(cedula) {
    const list = await window.RemoteSync.searchFuncionario(cedula);
    window.RemoteSync.notifyLookupStatus?.(true); // pc-home respondió
    return (Array.isArray(list) ? list : []).find(record =>
      fcLookupRecordMatchesCedula(record, 'funcionarios', cedula)
    ) || null;
  }

  /* ── Clasificación ──────────────────────────────────────────────────────── */
  function personName(nomina, ips) {
    const fromNomina = `${fcLookupText(nomina?.nombres, nomina?.['fc-nombres'])} ${fcLookupText(nomina?.apellidos, nomina?.['fc-apellidos'])}`.trim();
    const fromIps = `${fcLookupText(ips?.cotizante?.nombre)} ${fcLookupText(ips?.cotizante?.apellido)}`.trim();
    return fromNomina || fromIps;
  }

  // Consulta nómina + IPS y decide la etiqueta. Devuelve
  // { code, detail, name, nomina, ips } donde `ips` es null si no se debe usar
  // (no figura, o es otra persona con la misma cédula).
  async function classify(cedula) {
    let nomina = null;
    let nominaError = null;
    try {
      nomina = await searchNomina(cedula);
    } catch (error) {
      if (isLookupDown(error)) throw error;
      nominaError = error;
      console.warn('[BulkCheck] Nómina no verificada para', cedula, error);
    }

    let ipsRecords = [];
    let ipsError = null;
    try {
      ipsRecords = await searchIps(cedula);
    } catch (error) {
      if (errorText(error) === 'bulk_stopped') throw error;
      // Sin IPS sólo se puede decidir si está en nómina; si no, es error de consulta.
      if (!nomina) throw error;
      ipsError = error;
    }

    const ipsRecord = ipsRecords[0] || null;
    // La misma cédula puede ser otra persona en IPS (documentos de extranjero):
    // en ese caso no se usan su CECOT ni su empleador.
    const samePerson = !nomina || !ipsRecord || fcSamePersonNominaIps(nomina, ipsRecord);
    const ips = samePerson ? ipsRecord : null;
    const viability = ips ? fcIpsViability(ips) : null;
    const name = personName(nomina, ips);

    if (nomina) {
      const entity = fcLookupText(nomina.entidad, nomina['fc-empresa']);
      const ipsNote = ipsError ? 'IPS no respondió (sin CECOT)'
        : !samePerson ? 'IPS devuelve otra persona con esta cédula (no se usó)'
          : viability ? `IPS: ${viability.text}`
            : 'no figura en IPS (sin CECOT)';
      return { code: 'FUNCIONARIO', detail: `En nómina${entity ? ` (${entity})` : ''} · ${ipsNote}`, name, nomina, ips };
    }
    if (viability) return { code: viability.code, detail: viability.text, name, nomina, ips };
    return {
      code: 'NO_IPSNOMINA',
      detail: nominaError ? 'No figura en IPS (no se pudo verificar la nómina)' : 'No está en nómina ni en IPS',
      name, nomina, ips
    };
  }

  /* ── Guardado del cliente ───────────────────────────────────────────────── */
  const normalizeCi = value => String(value || '').replace(/\D/g, '');

  // Crea o completa el cliente con los datos encontrados. Igual que el formulario,
  // sólo rellena campos VACÍOS: nunca pisa lo cargado a mano. Devuelve
  // { client, note }; client es null si no había nada que guardar.
  function upsertClient(cedula, outcome, potable) {
    const fields = {};
    const merge = additions => Object.entries(additions || {}).forEach(([key, value]) => {
      if (value && !String(fields[key] || '').trim()) fields[key] = value;
    });
    if (outcome.nomina) merge(fcLookupAdditions(outcome.nomina, 'funcionarios', cedula));
    if (outcome.ips) merge(fcLookupAdditions(outcome.ips, 'ips', cedula));
    const hasData = Object.keys(fields).some(key => key !== 'fc-cedula');
    if (!hasData) return { client: null, note: '' };

    const clients = clientsLoad();
    const index = clients.findIndex(client => normalizeCi(client.cedula || client['fc-cedula']) === cedula);
    const existing = index >= 0 ? clients[index] : null;
    const activeId = window.TufiFormContact?.getActiveClientId?.() || null;
    // El cliente abierto en el formulario se guarda desde el propio formulario
    // (autoguardado): modificarlo aquí se perdería en su próximo guardado.
    if (existing && existing.id === activeId) {
      return { client: null, note: 'abierto en el formulario: no se modificó' };
    }

    const client = existing
      ? { ...existing }
      : { id: randomId(), 'fc-cedula': cedula, 'fc-etapa': potable ? 'NUEVOS' : 'RECHAZADOS' };
    let changed = !existing;
    Object.entries(fields).forEach(([key, value]) => {
      if (!String(client[key] || '').trim()) { client[key] = value; changed = true; }
    });

    // ID de empleador: si IPS no lo trajo, el de otro cliente con el mismo
    // código/empresa (misma regla que el formulario).
    let note = '';
    if (outcome.ips && !String(client['fc-idempleador'] || '').trim()) {
      const guess = fcGuessEmployerIdFromClients(outcome.ips, client['fc-empresa'], client.id);
      if (guess.id) { client['fc-idempleador'] = guess.id; changed = true; }
      note = guess.note;
    }

    if (!changed) {
      // Nada nuevo: se reenvía sólo si quedó pendiente de sincronizar.
      return { client: existing._remoteSynced ? null : existing, note: note || 'ya estaba guardado' };
    }

    client.cedula = client['fc-cedula'] || cedula;
    client.etapa = client['fc-etapa'] || 'EN_PROCESO';
    client.displayName = `${String(client['fc-nombres'] || '').trim()} ${String(client['fc-apellidos'] || '').trim()}`.trim() || cedula;
    client.savedAt = new Date().toISOString();
    delete client._remoteSynced;
    delete client._syncError;
    if (existing) clients[index] = client;
    else clients.push(client);
    clientsSave(clients);
    return { client, note: note || (existing ? 'cliente existente completado' : '') };
  }

  /* ── Render ─────────────────────────────────────────────────────────────── */
  function row(result) {
    const tr = document.createElement('tr');
    [['bulk-ced', result.cedula], ['bulk-code', result.code], ['bulk-name', result.name || ''], ['bulk-detail', result.detail || '']]
      .forEach(([className, text]) => {
        const td = document.createElement('td');
        td.className = className;
        td.textContent = text;
        tr.appendChild(td);
      });
    return tr;
  }

  function render() {
    const groups = { ok: [], bad: [], err: [] };
    results.forEach(result => groups[GROUP_BY_CODE[result.code] || 'err'].push(result));
    [['ok', 'Aún no hay potables'], ['bad', 'Aún no hay no potables'], ['err', '']].forEach(([group, empty]) => {
      const body = el(`bulk-${group}-body`);
      body.replaceChildren(...groups[group].map(row));
      if (!groups[group].length && empty) {
        const tr = document.createElement('tr');
        tr.className = 'bulk-empty';
        const td = document.createElement('td');
        td.colSpan = 4;
        td.textContent = empty;
        tr.appendChild(td);
        body.appendChild(tr);
      }
      el(`bulk-${group}-count`).textContent = String(groups[group].length);
    });
    el('bulk-err-head').hidden = el('bulk-err-table').hidden = !groups.err.length;
    el('bulk-retry').hidden = running || !groups.err.length;
  }

  function setProgress(text, transient = false) {
    const progress = el('bulk-progress');
    if (!transient) progress.dataset.base = text;
    progress.textContent = text;
  }

  function setRunning(value) {
    running = value;
    el('bulk-start').disabled = value;
    el('bulk-clear').disabled = value;
    textarea.readOnly = value;
    el('bulk-stop').hidden = !value;
    render();
  }

  /* ── Corrida ────────────────────────────────────────────────────────────── */
  function record(cedula, code, name, detail) {
    results.delete(cedula); // reinsertar para que quede al final (orden de proceso)
    results.set(cedula, { cedula, code, name, detail, at: new Date().toISOString() });
    saveResults();
    render();
  }

  async function syncPending(pending) {
    if (!pending.length) return '';
    const batch = pending.splice(0, pending.length);
    try {
      const totals = await window.RemoteSync.syncClients(batch);
      if (totals.failedChunks) return `${batch.length - totals.ok} sin enviar (quedan pendientes para «Sincronizar»)`;
      if (totals.rejected) return `${totals.rejected} rechazados por el servidor (ver lista de datos incorrectos)`;
      return '';
    } catch (error) {
      console.error('[BulkCheck] No se pudo sincronizar:', error);
      return `no se pudo sincronizar (${errorText(error).slice(0, 60)}); quedan pendientes para «Sincronizar»`;
    }
  }

  // invalidCount: cédulas mal escritas ya anotadas como CEDULA_INVALIDA (cuentan como no potables).
  async function run(cedulas, invalidCount = 0) {
    const remote = window.RemoteSync;
    const config = remote?.loadConfig?.();
    if (!fcLookupConfigIsReady(remote, config) || typeof remote.syncClients !== 'function') {
      showToast('⚠ Configura y habilita Remote Sync (host, token) antes de verificar', 6000);
      return;
    }
    if (!await remote.testPing()) {
      showToast('⚠ El servidor no responde al ping', 5000);
      return;
    }
    if (remote.getLookupStatus?.() === false) {
      showToast('⚠ pc-home (IPS + nómina) está apagado: enciéndelo antes de verificar', 7000);
      return;
    }

    stopRequested = false;
    setRunning(true);
    const pending = [];
    const syncNotes = [];
    const counts = { ok: 0, bad: invalidCount, err: 0, saved: 0 };
    let consecutiveErrors = 0;
    let stoppedReason = '';
    try {
      for (let i = 0; i < cedulas.length; i++) {
        if (stopRequested) { stoppedReason = 'detenido por el usuario'; break; }
        const cedula = cedulas[i];
        setProgress(`Verificando ${i + 1}/${cedulas.length}: ${cedula}…`
          + `\n✓ ${counts.ok} potables · ✗ ${counts.bad} no potables · ⚠ ${counts.err} errores · ${counts.saved} guardados`);
        try {
          const outcome = await classify(cedula);
          const potable = GROUP_BY_CODE[outcome.code] === 'ok';
          const { client, note } = upsertClient(cedula, outcome, potable);
          if (client) { pending.push(client); counts.saved += 1; }
          record(cedula, outcome.code, outcome.name, outcome.detail + (note ? ` · ${note}` : ''));
          counts[potable ? 'ok' : 'bad'] += 1;
          consecutiveErrors = 0;
        } catch (error) {
          if (errorText(error) === 'bulk_stopped') { stoppedReason = 'detenido por el usuario'; break; }
          console.error('[BulkCheck] Error consultando', cedula, error);
          fcNoteLookupError(error);
          record(cedula, 'ERROR', '', fcLookupErrorMessage(error));
          counts.err += 1;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            stoppedReason = `${MAX_CONSECUTIVE_ERRORS} errores seguidos: ${fcLookupErrorMessage(error)}`;
            break;
          }
        }
        if (pending.length >= SYNC_EVERY) {
          const note = await syncPending(pending);
          if (note) syncNotes.push(note);
        }
      }
    } finally {
      const note = await syncPending(pending);
      if (note) syncNotes.push(note);
      setRunning(false);
      if (typeof pipelineUpdateCounts === 'function') pipelineUpdateCounts();
      const summary = `✓ ${counts.ok} potables · ✗ ${counts.bad} no potables · ⚠ ${counts.err} errores · ${counts.saved} clientes guardados`;
      setProgress((stoppedReason ? `Detenido (${stoppedReason}). ` : 'Terminado. ') + summary
        + (syncNotes.length ? `\nSincronización: ${[...new Set(syncNotes)].join('; ')}` : ''));
      showToast((stoppedReason || counts.err ? '⚠ ' : '✓ ') + 'Verificación: ' + summary, 8000);
    }
  }

  function start(cedulas, invalidCount = 0) {
    if (running) return;
    if (!cedulas.length) {
      showToast('⚠ Pega al menos una cédula válida (5 a 12 dígitos)', 4000);
      return;
    }
    void run(cedulas.slice(0, MAX_INPUT), invalidCount);
  }

  /* ── Eventos ────────────────────────────────────────────────────────────── */
  textarea.addEventListener('input', updateInputCount);

  el('bulk-start').addEventListener('click', () => {
    const { valid, invalid } = parseInput(textarea.value);
    invalid.forEach(raw => record(raw, 'CEDULA_INVALIDA', '', 'Debe tener entre 5 y 12 dígitos'));
    start(valid, invalid.length);
  });

  el('bulk-stop').addEventListener('click', () => {
    stopRequested = true;
    setProgress('Deteniendo después de la consulta en curso…', true);
  });

  el('bulk-retry').addEventListener('click', () => {
    start([...results.values()].filter(result => result.code === 'ERROR').map(result => result.cedula));
  });

  el('bulk-clear').addEventListener('click', () => {
    if (running) return;
    results = new Map();
    saveResults();
    setProgress('');
    render();
  });

  // «Copiar»: una línea por cédula, «1234567 IPS_ACTIVO», lista para pegar en un chat.
  document.querySelectorAll('[data-bulk-copy]').forEach(button => {
    button.addEventListener('click', async () => {
      const group = button.dataset.bulkCopy;
      const lines = [...results.values()]
        .filter(result => GROUP_BY_CODE[result.code] === group)
        .map(result => `${result.cedula} ${result.code}`);
      if (!lines.length) { showToast('No hay cédulas en esa lista', 3000); return; }
      try {
        await navigator.clipboard.writeText(lines.join('\n'));
        showToast(`✓ ${lines.length} ${lines.length === 1 ? 'línea copiada' : 'líneas copiadas'}`, 3000);
      } catch {
        if (typeof fallbackCopy === 'function') fallbackCopy(lines.join('\n'));
      }
    });
  });

  updateInputCount();
  render();
})();
