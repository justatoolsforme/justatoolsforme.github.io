/* ============================================================
   TUFI TOOLS — app-remote-sync.js
   Remote sync: store server config, ping, send clients and PDF notifications
   ============================================================ */
'use strict';

const REMOTE_CONFIG_KEY = 'tufi_remote_config_v1';
const REMOTE_CLIENTS_KEY = 'tufi_clients_v3'; // sólo si TufiFormContact no está disponible
const REMOTE_SYNC_CHUNK = 200;               // clientes por petición (servidor admite 1000)
let remoteApplyingServerChanges = false;
let remoteConfigRevision = 0;
// Cola de envío en segundo plano: id -> cliente. Se procesa por lotes sin bloquear la UI.
const remoteQueue = new Map();
let remoteQueueRunning = false;
let remoteBulkRunning = false;

const CLIENT_FIELD_ALIASES = {
  nombres: ['nombre', 'firstName', 'first_name'],
  apellidos: ['apellido', 'lastName', 'last_name'],
  cedula: ['ci', 'documento', 'document_number'],
  fechanac: ['fecha_nacimiento', 'fechaNacimiento', 'birthDate', 'birth_date'],
  empresa: ['employer', 'company'],
  salario: ['salary'],
  cargo: ['jobTitle', 'job_title', 'position'],
  cecot: ['ips'],
  idempleador: ['id_empleador', 'employerId', 'employer_id']
};
const CLIENT_INTERNAL_FIELDS = new Set(['_remoteSynced', '_remoteDeleted', '_deleted', '_searchDraft', '_activeClientId', '_syncError']);

function remoteLoadConfig() {
  try { return JSON.parse(localStorage.getItem(REMOTE_CONFIG_KEY) || '{}'); }
  catch (error) {
    console.error('[RemoteSync] Configuración local inválida:', error);
    showToast('⚠ La configuración de Remote Sync no se pudo leer');
    return {};
  }
}
function remoteSaveConfig(cfg, configChanged = false) {
  const savedConfig = { ...(cfg || {}) };
  if (configChanged) {
    delete savedConfig._lastPing;
    remoteConfigRevision += 1;
  }
  localStorage.setItem(REMOTE_CONFIG_KEY, JSON.stringify(savedConfig));
}
function remoteNotifyPingStatus(ok, revision) {
  window.dispatchEvent(new CustomEvent('tufi:remote-ping-status', {
    detail: { ok: Boolean(ok), revision }
  }));
}

/** Estado de pc-home (null = desconocido). Lo escuchan Formularios y el panel Sync. */
let remoteLookupUp = null;
function remoteNotifyLookupStatus(up) {
  const changed = remoteLookupUp !== up;
  remoteLookupUp = up;
  window.dispatchEvent(new CustomEvent('tufi:lookup-status', { detail: { up, changed } }));
}
function getLookupStatus() { return remoteLookupUp; }

function buildBaseUrl(cfg) {
  if (!cfg || !cfg.url) return null;
  // if user included scheme, use as-is
  if (/^https?:\/\//i.test(cfg.url)) return cfg.url.replace(/\/$/, '');
  const scheme = cfg.useHttps ? 'https' : 'http';
  const port = cfg.port ? `:${cfg.port}` : '';
  return `${scheme}://${cfg.url.replace(/\/$/, '')}${port}`;
}

async function testPing({ allowDisabled = false } = {}) {
  const cfg = remoteLoadConfig();
  if (!cfg || (!cfg.enabled && !allowDisabled)) return false;
  const base = buildBaseUrl(cfg);
  if (!base) return false;
  const pingPath = (cfg.endpoints && cfg.endpoints.ping) || '/ping';
  const url = base + pingPath;
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${cfg.token || ''}` } }, 8000);
    if (!res.ok) return false;
    const text = await res.text();
    if (!text) return false;
    if (/pong/i.test(text) || /"pong"\s*:\s*true/i.test(text)) {
      try { const c = remoteLoadConfig(); c._lastPing = Date.now(); remoteSaveConfig(c); } catch(e){}
      // La API indica si pc-home (IPS + nómina) responde: "lookup": "up" | "down".
      try {
        const lookup = JSON.parse(text)?.lookup;
        if (lookup === 'up' || lookup === 'down') remoteNotifyLookupStatus(lookup === 'up');
      } catch (e) {}
      return true;
    }
    return false;
  } catch (e) { return false; }
}

const REMOTE_TIMEOUT_MS = { sync: 45000, search: 100000, default: 20000 };

/** fetch con timeout: una conexión colgada ya no bloquea la cola para siempre. */
async function fetchWithTimeout(url, options = {}, timeoutMs = REMOTE_TIMEOUT_MS.default) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('remote_timeout');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function sendJson(path, payload, timeoutMs = REMOTE_TIMEOUT_MS.sync) {
  const cfg = remoteLoadConfig();
  const base = buildBaseUrl(cfg);
  if (!base) throw new Error('remote_not_configured');
  const url = base + (path.startsWith('/') ? path : `/${path}`);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  const res = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify(payload) }, timeoutMs);
  const text = await res.text();
  if (!res.ok) {
    const error = new Error('remote_error_' + res.status + (text ? `: ${text}` : ''));
    error.status = res.status;
    error.retryAfter = Number(res.headers.get('Retry-After')) || null;
    throw error;
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

/** Errores transitorios (red, timeout, 429, 502/503/504) que conviene reintentar. */
function isRetryableError(error) {
  if (!error) return false;
  if (error.status) return [408, 425, 429, 502, 503, 504].includes(error.status);
  return /remote_timeout|Failed to fetch|NetworkError|network|load failed/i.test(String(error.message || error));
}

/** Reintenta con espera exponencial + aleatoria (evita que 10 navegadores reintenten a la vez). */
async function withRetry(task, { attempts = 4, baseMs = 1500, onRetry } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1 || !isRetryableError(error)) break;
      const serverHint = error.retryAfter ? error.retryAfter * 1000 : 0;
      const wait = Math.max(serverHint, baseMs * 2 ** attempt) + Math.random() * 1000;
      if (onRetry) onRetry(attempt + 1, Math.round(wait / 1000), error);
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
  throw lastError;
}

function getClientField(client, field) {
  const value = client?.[`fc-${field}`];
  if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  if (client?.[field] !== undefined && client[field] !== null && String(client[field]).trim() !== '') return client[field];
  for (const alias of CLIENT_FIELD_ALIASES[field] || []) {
    if (client?.[alias] !== undefined && client[alias] !== null && String(client[alias]).trim() !== '') return client[alias];
  }
  return '';
}

function normalizeRemoteClient(client) {
  const normalized = { ...client };
  Object.keys(CLIENT_FIELD_ALIASES).forEach(field => {
    const value = getClientField(client, field);
    if (value !== '') normalized[`fc-${field}`] = value;
  });
  const cedula = getClientField(normalized, 'cedula');
  if (cedula !== '') normalized.cedula = cedula;
  const nombres = getClientField(normalized, 'nombres');
  const apellidos = getClientField(normalized, 'apellidos');
  if (!normalized.displayName && (nombres || apellidos)) normalized.displayName = `${nombres} ${apellidos}`.trim();
  return normalized;
}

function clientToApiPayload(client) {
  const payload = { ...client };
  delete payload._remoteSynced;
  delete payload._remoteDeleted;
  delete payload._searchDraft;
  delete payload._syncError;
  delete payload._activeClientId;
  return payload;
}

function isFilled(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function countFilled(client) {
  const fields = new Set();
  Object.keys(client || {}).forEach(key => {
    if (CLIENT_INTERNAL_FIELDS.has(key) || ['id', 'clientId', 'displayName', 'savedAt', 'created_at', 'updated_at'].includes(key)) return;
    const value = client[key];
    if (!isFilled(value)) return;
    const normalizedKey = key.replace(/^fc-/, '');
    const canonical = Object.keys(CLIENT_FIELD_ALIASES).find(field =>
      field === normalizedKey || CLIENT_FIELD_ALIASES[field].includes(normalizedKey)
    ) || normalizedKey;
    fields.add(canonical);
  });
  return fields.size;
}

function clientContentSignature(client) {
  const normalized = normalizeRemoteClient(client);
  const fields = Object.keys(normalized)
    // id/clientId/displayName no son contenido: el mismo cliente creado en dos equipos
    // tiene ids distintos y antes quedaba «pendiente» para siempre.
    .filter(key => !CLIENT_INTERNAL_FIELDS.has(key)
      && !['savedAt', 'created_at', 'updated_at', 'id', 'clientId', 'displayName'].includes(key))
    .sort()
    .map(key => [key, normalized[key]]);
  return JSON.stringify(fields);
}

function normalizeIdentity(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function clientsMatch(first, second) {
  const firstCedula = normalizeIdentity(getClientField(first, 'cedula'));
  const secondCedula = normalizeIdentity(getClientField(second, 'cedula'));
  if (firstCedula && secondCedula) return firstCedula === secondCedula;
  if (first?.id && second?.id && String(first.id) === String(second.id)) return true;
  const firstCecot = normalizeIdentity(getClientField(first, 'cecot'));
  const secondCecot = normalizeIdentity(getClientField(second, 'cecot'));
  const firstEmployer = normalizeIdentity(getClientField(first, 'idempleador'));
  const secondEmployer = normalizeIdentity(getClientField(second, 'idempleador'));
  return Boolean(firstCecot && secondCecot && firstEmployer && secondEmployer
    && firstCecot === secondCecot && firstEmployer === secondEmployer);
}

function mergeClientRecords(first, second, preferredId = '') {
  const normalizedFirst = normalizeRemoteClient(first);
  const normalizedSecond = normalizeRemoteClient(second);
  const firstIsRicher = countFilled(normalizedFirst) >= countFilled(normalizedSecond);
  const winner = firstIsRicher ? normalizedFirst : normalizedSecond;
  const other = firstIsRicher ? normalizedSecond : normalizedFirst;
  const merged = { ...other, ...winner };

  Object.keys(other).forEach(key => {
    if (!key.startsWith('_') && !isFilled(merged[key]) && isFilled(other[key])) merged[key] = other[key];
  });
  if (preferredId) merged.id = preferredId;
  else if (!merged.id) merged.id = merged.clientId || `remote_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  if (!isFilled(merged._entidades) && isFilled(other._entidades)) merged._entidades = other._entidades;
  return normalizeRemoteClient(merged);
}

function makeClientIdsUnique(clients) {
  const usedIds = new Set();
  clients.forEach(client => {
    const currentId = String(client.id || client.clientId || '');
    if (!currentId || !usedIds.has(currentId)) {
      if (currentId) usedIds.add(currentId);
      return;
    }

    const idPrefix = `local_${Date.now().toString(36)}`;
    let suffix = 1;
    let replacementId;
    do {
      replacementId = `${idPrefix}_${suffix}`;
      suffix += 1;
    } while (usedIds.has(replacementId));

    client.id = replacementId;
    if (client.clientId) client.clientId = replacementId;
    client._remoteSynced = false;
    usedIds.add(replacementId);
  });
  return clients;
}

// Claves de identidad equivalentes a clientsMatch(), para indexar en O(1).
// Un registro con cédula sólo coincide por cédula; uno sin cédula puede coincidir por id
// (también con registros que sí tienen cédula), igual que clientsMatch().
function clientMatchKeys(client, forIndex = false) {
  const cedula = normalizeIdentity(getClientField(client, 'cedula'));
  if (cedula) return forIndex && client?.id ? [`ci:${cedula}`, `id:${client.id}`] : [`ci:${cedula}`];
  const keys = [];
  if (client?.id) keys.push(`id:${client.id}`);
  const cecot = normalizeIdentity(getClientField(client, 'cecot'));
  const employer = normalizeIdentity(getClientField(client, 'idempleador'));
  if (cecot && employer) keys.push(`ips:${cecot}|${employer}`);
  return keys;
}

// Antes usaba findIndex por cada registro (O(n²)): con 3.000 clientes congelaba la página.
function mergeClientLists(localClients, remoteClients) {
  const merged = [];
  const index = new Map();
  [...localClients, ...remoteClients].forEach(record => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return;
    const keys = clientMatchKeys(record);
    const position = keys.map(key => index.get(key)).find(value => value !== undefined);
    if (position === undefined) {
      merged.push(normalizeRemoteClient(record));
      clientMatchKeys(record, true).forEach(key => { if (!index.has(key)) index.set(key, merged.length - 1); });
    } else {
      const current = merged[position];
      merged[position] = mergeClientRecords(current, record, current.id || record.id || '');
      clientMatchKeys(merged[position], true).forEach(key => { if (!index.has(key)) index.set(key, position); });
    }
  });
  return makeClientIdsUnique(merged);
}

function loadLocalClients() {
  const apiClients = window.TufiFormContact?.clientsLoad?.();
  if (Array.isArray(apiClients)) return apiClients;
  try {
    const parsed = JSON.parse(localStorage.getItem(REMOTE_CLIENTS_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error('[RemoteSync] No se pudieron leer los clientes locales:', error);
    throw error;
  }
}

function saveLocalClients(clients) {
  remoteApplyingServerChanges = true;
  try {
    if (window.TufiFormContact?.clientsSave) {
      window.TufiFormContact.clientsSave(clients);
    } else {
      localStorage.setItem(REMOTE_CLIENTS_KEY, JSON.stringify(clients));
      window.dispatchEvent(new Event('tufi:clients-changed'));
    }
  } finally {
    remoteApplyingServerChanges = false;
  }
}

function extractClientRecords(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') throw new Error('remote_invalid_response');
  for (const key of ['clients', 'results', 'records', 'data']) {
    if (Array.isArray(payload[key])) return payload[key];
    if (payload[key] && typeof payload[key] === 'object') return extractClientRecords(payload[key]);
  }
  for (const key of ['client', 'result']) {
    if (payload[key] && typeof payload[key] === 'object') return [payload[key]];
  }
  if (getClientField(payload, 'cedula') || getClientField(payload, 'nombres')) return [payload];
  return [];
}

function buildEndpointUrl(path, query = {}) {
  const cfg = remoteLoadConfig();
  const base = buildBaseUrl(cfg);
  if (!base) throw new Error('remote_not_configured');
  const endpoint = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(base + endpoint);
  Object.entries(query).forEach(([key, value]) => {
    if (value !== undefined && value !== null && String(value).trim() !== '') url.searchParams.set(key, String(value));
  });
  return url.toString();
}

async function fetchJson(path, query = {}) {
  const cfg = remoteLoadConfig();
  const base = buildBaseUrl(cfg);
  if (!base) throw new Error('remote_not_configured');
  const url = buildEndpointUrl(path, query);
  const timeout = /\/search(\?|$)/.test(url.replace(/^https?:\/\/[^/]+/, '')) ? REMOTE_TIMEOUT_MS.search : REMOTE_TIMEOUT_MS.sync;
  const res = await fetchWithTimeout(url, { method: 'GET', headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${cfg.token || ''}` } }, timeout);
  const text = await res.text();
  if (!res.ok) throw new Error('remote_error_' + res.status + (text ? `: ${text}` : ''));
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new Error('remote_invalid_json'); }
}

// Nómina: la API exige el token (antes era pública y exponía datos personales).
async function fetchFuncionarioJson(path) {
  const cfg = remoteLoadConfig();
  const base = buildBaseUrl(cfg);
  if (!base) throw new Error('remote_not_configured');
  const endpoint = path.startsWith('/') ? path : `/${path}`;
  const res = await fetchWithTimeout(base + endpoint, {
    method: 'GET',
    headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${cfg.token || ''}` }
  });
  const text = await res.text();
  if (!res.ok) throw new Error('remote_error_' + res.status);
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new Error('remote_invalid_json'); }
}

async function fetchRemoteClientRecords() {
  const cfg = remoteLoadConfig();
  const path = (cfg.endpoints && cfg.endpoints.list) || '/clients';
  return extractClientRecords(await fetchJson(path));
}

function filterDeletedRemoteClients(clients) {
  const isAdmin = !!remoteLoadConfig()._admin;
  return clients.filter(client => !client?._deleted || isAdmin);
}

async function remoteSearchByCedula(cedula) {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const path = (cfg.endpoints && cfg.endpoints.search) || '/search';
  const records = filterDeletedRemoteClients(extractClientRecords(await fetchJson(path, { cedula })));
  return records.map(normalizeRemoteClient);
}

// Código visible de empleador IPS (####-##-#####) → ID interno (p. ej. 131906).
async function remoteSearchEmployerId(code) {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const value = String(code || '').trim();
  if (!/^\d{4}-\d{2}-\d{5}$/.test(value)) throw new Error('invalid_employer_code');
  const path = (cfg.endpoints && cfg.endpoints.search) || '/search';
  let payload;
  try {
    payload = await fetchJson(path, { empleador: value });
  } catch (error) {
    if (/remote_error_404\b/.test(String(error?.message || ''))) return null;
    throw error;
  }
  const id = Number(payload?.ide_empleador_id);
  return Number.isInteger(id) && id > 0 ? { id, fuente: payload?.fuente || '' } : null;
}

async function remoteSearchIp({ cecot = '', idempleador = '' } = {}) {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const path = (cfg.endpoints && cfg.endpoints.searchip) || '/searchip';
  const records = filterDeletedRemoteClients(extractClientRecords(await fetchJson(path, { cecot, idempleador })));
  return records.map(normalizeRemoteClient);
}

async function remoteSearchFuncionario(cedula) {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const digits = String(cedula || '').replace(/[ .-]/g, '');
  if (!/^[0-9]{5,12}$/.test(digits)) throw new Error('invalid_cedula');
  const path = (cfg.endpoints && cfg.endpoints.funcionarios) || '/funcionarios';
  let payload;
  try {
    payload = await fetchFuncionarioJson(`${path.replace(/\/$/, '')}/${encodeURIComponent(digits)}`);
  } catch (error) {
    if (error.message === 'remote_error_404') return [];
    throw error;
  }
  if (payload?.error === 'not_found') return [];
  if (payload?.error) throw new Error(String(payload.error));
  const employee = payload?.funcionario;
  return employee && typeof employee === 'object' ? [employee] : [];
}

// Padrón de RUC (DNIT). Para una persona física el RUC es su cédula. Devuelve el
// objeto { ruc, dv, ruc_completo, razon_social, estado, activo, codigo } o null.
async function remoteSearchRuc(cedula) {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const digits = String(cedula || '').replace(/[ .-]/g, '');
  if (!/^[0-9]{1,12}$/.test(digits)) throw new Error('invalid_ruc');
  const path = (cfg.endpoints && cfg.endpoints.ruc) || '/ruc';
  let payload;
  try {
    payload = await fetchFuncionarioJson(`${path.replace(/\/$/, '')}/${encodeURIComponent(digits)}`);
  } catch (error) {
    if (error.message === 'remote_error_404') return null;
    throw error;
  }
  if (payload?.error === 'not_found') return null;
  if (payload?.error) throw new Error(String(payload.error));
  const ruc = payload?.ruc;
  return ruc && typeof ruc === 'object' ? ruc : null;
}

const SYNC_OK_STATUSES = new Set(['created', 'updated', 'unchanged', 'discarded']);
const SYNC_ERROR_LABELS = {
  invalid_cedula: 'Cédula inválida (debe tener entre 5 y 12 dígitos)',
  client_identity_required: 'Sin cédula ni identificador',
  invalid_client: 'Registro vacío o con formato inválido',
  invalid_client_id: 'Identificador local inválido',
  client_too_large: 'El registro es demasiado grande',
  client_field_too_large: 'Un campo es demasiado largo'
};

function syncErrorLabel(code) {
  return SYNC_ERROR_LABELS[code] || String(code || 'Datos incorrectos');
}

function syncResponseResults(response, expectedCount) {
  if (!response || !Array.isArray(response.results) || response.results.length !== expectedCount) {
    throw new Error('remote_invalid_sync_response');
  }
  if (response.results.some(item => !item || !(SYNC_OK_STATUSES.has(item.status) || item.status === 'rejected'))) {
    throw new Error('remote_invalid_sync_response');
  }
  return response.results;
}

function yieldToBrowser() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function clientKey(client) {
  return String(client?.id || client?.clientId || '');
}

/**
 * Aplica el resultado del servidor a los clientes locales en una sola escritura.
 * sent: [{ id, savedAt }] en el mismo orden que el lote enviado.
 * Si el cliente se editó mientras viajaba la petición (savedAt distinto), queda pendiente.
 */
function applySyncResults(sent, results) {
  const local = loadLocalClients();
  const positions = new Map(local.map((client, index) => [clientKey(client), index]));
  const activeId = window.TufiFormContact?.getActiveClientId?.() || null;
  const summary = { ok: 0, rejected: 0, errors: [] };
  let changed = false;

  results.forEach((result, order) => {
    const sentIndex = Number.isInteger(result.index) ? result.index : order;
    const sentRecord = sent[sentIndex];
    if (!sentRecord || !sentRecord.id) return;
    const position = positions.get(sentRecord.id);
    if (position === undefined) return;
    const current = local[position];
    if (String(current.savedAt || '') !== sentRecord.savedAt) return;

    if (result.status === 'rejected') {
      const error = String(result.error || 'invalid_client');
      local[position] = { ...current, _remoteSynced: false, _syncError: { error, at: new Date().toISOString() } };
      summary.rejected += 1;
      summary.errors.push({ id: sentRecord.id, error });
    } else {
      const next = { ...current, _remoteSynced: true };
      delete next._syncError;
      // El servidor devuelve su versión cuando es más completa o la fusionó: completar localmente
      // (no se toca el cliente abierto en el formulario para no pisar lo que se está escribiendo).
      if (result.client && typeof result.client === 'object' && current.id !== activeId) {
        const server = normalizeRemoteClient(result.client);
        Object.keys(server).forEach(key => {
          if (key.startsWith('_') || ['id', 'clientId', 'savedAt'].includes(key)) return;
          if (isFilled(server[key])) next[key] = server[key];
        });
        if (isFilled(server._entidades)) next._entidades = server._entidades;
      }
      local[position] = next;
      summary.ok += 1;
    }
    changed = true;
  });

  if (changed) saveLocalClients(local);
  return summary;
}

const REMOTE_PARALLEL_CHUNKS = 2; // lotes en vuelo a la vez (el servidor serializa las escrituras)

/** Misma regla que el servidor (_normalize_cedula): prefijo «C.I.» opcional, 5-12 dígitos. */
function localCedulaError(client) {
  const raw = getClientField(client, 'cedula');
  if (raw === '' || raw === null || raw === undefined) {
    return clientKey(client) ? null : 'client_identity_required';
  }
  const text = String(raw).trim().replace(/^\s*c\.?\s*i\.?\s*(n[or]?\.?|nro\.?)?\s*[:#]?\s*/i, '');
  if (!text) return null;
  if (!/^[0-9][0-9 .-]{3,20}$/.test(text)) return 'invalid_cedula';
  const digits = text.replace(/[ .-]/g, '');
  return digits.length >= 5 && digits.length <= 12 ? null : 'invalid_cedula';
}

/** Marca como rechazados, sin enviarlos, los clientes cuya cédula ya se sabe inválida. */
function markLocallyInvalid(clients) {
  const invalid = new Map();
  clients.forEach(client => {
    const error = localCedulaError(client);
    if (error) invalid.set(clientKey(client), error);
  });
  if (!invalid.size) return { valid: clients, errors: [] };
  const at = new Date().toISOString();
  const local = loadLocalClients().map(client => {
    const error = invalid.get(clientKey(client));
    return error ? { ...client, _remoteSynced: false, _syncError: { error, at } } : client;
  });
  saveLocalClients(local);
  return {
    valid: clients.filter(client => !invalid.has(clientKey(client))),
    errors: [...invalid].map(([id, error]) => ({ id, error }))
  };
}

/**
 * Envía clientes en lotes de REMOTE_SYNC_CHUNK, con hasta REMOTE_PARALLEL_CHUNKS en
 * vuelo, reintentos con espera ante errores transitorios y cediendo el hilo entre
 * lotes para no trabar la UI. Si un lote falla definitivamente, los demás siguen;
 * los clientes de ese lote quedan pendientes y se informa el error al final.
 */
async function sendClientsInChunks(clients, onProgress, onRetry) {
  const cfg = remoteLoadConfig();
  const saveAllPath = (cfg.endpoints && cfg.endpoints.saveAll) || '/save-all';
  const { valid, errors: localErrors } = markLocallyInvalid(clients);
  const totals = { ok: 0, rejected: localErrors.length, errors: [...localErrors], failedChunks: 0, lastError: null };
  const chunks = [];
  for (let start = 0; start < valid.length; start += REMOTE_SYNC_CHUNK) chunks.push(valid.slice(start, start + REMOTE_SYNC_CHUNK));
  let next = 0;
  let done = 0;

  async function worker() {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      const sent = chunk.map(client => ({ id: clientKey(client), savedAt: String(client.savedAt || '') }));
      await yieldToBrowser();
      const payload = { clients: chunk.map(client => clientToApiPayload(normalizeRemoteClient(client))) };
      try {
        const response = await withRetry(() => sendJson(saveAllPath, payload), { onRetry });
        const summary = applySyncResults(sent, syncResponseResults(response, chunk.length));
        totals.ok += summary.ok;
        totals.rejected += summary.rejected;
        totals.errors.push(...summary.errors);
      } catch (error) {
        totals.failedChunks += 1;
        totals.lastError = error;
        console.error('[RemoteSync] Lote no enviado (queda pendiente):', error);
      }
      done += chunk.length;
      if (onProgress) onProgress(Math.min(done + localErrors.length, clients.length), clients.length, totals);
      await yieldToBrowser();
    }
  }

  await Promise.all(Array.from({ length: Math.min(REMOTE_PARALLEL_CHUNKS, chunks.length) }, worker));
  if (totals.failedChunks && !totals.ok && !totals.rejected) throw totals.lastError;
  return totals;
}

function remoteSetStatus(text) {
  const el = document.getElementById('rs-status');
  if (el) el.textContent = text || '';
}

async function remoteFetchAllClients() {
  const cfg = remoteLoadConfig();
  if (!cfg || !cfg.enabled) {
    showToast('⚠ Remote sync no configurado');
    return false;
  }
  try {
    const remoteClients = filterDeletedRemoteClients(await fetchRemoteClientRecords());
    await yieldToBrowser();
    const local = loadLocalClients();
    const merged = mergeClientLists(local, remoteClients);
    const serverIndex = new Map();
    remoteClients.forEach(record => {
      clientMatchKeys(record, true).forEach(key => { if (!serverIndex.has(key)) serverIndex.set(key, record); });
    });
    merged.forEach(client => {
      const serverRecord = clientMatchKeys(client).map(key => serverIndex.get(key)).find(Boolean);
      const synced = Boolean(
        serverRecord
        && (
          countFilled(serverRecord) > countFilled(client)
          || clientContentSignature(serverRecord) === clientContentSignature(client)
        )
      );
      client._remoteSynced = synced;
      if (synced) delete client._syncError;
    });
    saveLocalClients(merged);
    renderRejectedClients();
    showToast(`✓ ${merged.length} clientes cargados y conciliados desde el servidor`);
    return true;
  } catch (error) {
    console.error('[RemoteSync] Error cargando clientes:', error);
    showToast('⚠ No se pudieron cargar clientes: ' + error.message);
    return false;
  }
}

async function remoteSaveAll() {
  const cfg = remoteLoadConfig();
  if (!cfg || !cfg.enabled) {
    showToast('⚠ Remote sync no configurado');
    return false;
  }
  if (remoteBulkRunning) {
    showToast('La sincronización ya está en curso');
    return false;
  }
  if (!await testPing()) {
    showToast('⚠ Ping falló: servidor no responde');
    return false;
  }

  remoteBulkRunning = true;
  try {
    const pending = loadLocalClients().filter(client => !client._remoteSynced);
    if (!pending.length) {
      remoteSetStatus('Todos los clientes están sincronizados.');
      showToast('✓ Todos los clientes ya están sincronizados');
      return true;
    }
    remoteSetStatus(`Sincronizando 0/${pending.length}…`);
    const totals = await sendClientsInChunks(pending, (done, total, partial) => {
      remoteSetStatus(`Sincronizando ${done}/${total}… (${partial.ok} guardados, ${partial.rejected} con datos incorrectos)`);
    }, (attempt, seconds) => {
      remoteSetStatus(`Servidor ocupado o sin conexión; reintento ${attempt} en ${seconds} s…`);
    });
    const message = `${totals.ok} clientes sincronizados`
      + (totals.rejected ? `, ${totals.rejected} con datos incorrectos (ver lista)` : '')
      + (totals.failedChunks ? `; ${totals.failedChunks} lote(s) no se pudieron enviar y quedan pendientes` : '');
    remoteSetStatus(message + '.');
    showToast((totals.rejected || totals.failedChunks ? '⚠ ' : '✓ ') + message, 6000);
    return !totals.failedChunks;
  } catch (error) {
    console.error('[RemoteSync] Error sincronizando clientes:', error);
    remoteSetStatus('Error sincronizando: ' + error.message + '. Los clientes no enviados siguen pendientes.');
    showToast('⚠ Error sincronizando: ' + error.message);
    return false;
  } finally {
    remoteBulkRunning = false;
    renderRejectedClients();
  }
}

/** Encola un cliente para enviarlo en segundo plano (botón «Sync» del formulario). */
function remoteQueueClient(client) {
  const cfg = remoteLoadConfig();
  if (!cfg || !cfg.enabled) {
    showToast('⚠ Remote sync no está habilitado');
    return false;
  }
  const id = clientKey(client);
  if (!id) return false;
  remoteQueue.set(id, client);
  showToast('Sincronizando cliente…', 2000);
  void remoteProcessQueue();
  return true;
}

async function remoteProcessQueue() {
  if (remoteQueueRunning) return;
  remoteQueueRunning = true;
  try {
    while (remoteQueue.size) {
      const batch = [...remoteQueue.values()].slice(0, REMOTE_SYNC_CHUNK);
      batch.forEach(client => remoteQueue.delete(clientKey(client)));
      try {
        const totals = await sendClientsInChunks(batch, null, (attempt, seconds) => {
          showToast(`Servidor ocupado; reintentando en ${seconds} s…`, 3000);
        });
        if (totals.failedChunks) {
          showToast(`⚠ Parte de los clientes no se pudo enviar (${totals.lastError?.message || 'error'}); quedan pendientes`, 6000);
        } else if (totals.rejected) {
          const reason = syncErrorLabel(totals.errors[0]?.error);
          showToast(`⚠ El servidor no aceptó ${batch.length === 1 ? 'el cliente' : totals.rejected + ' clientes'}: ${reason}`, 6000);
        } else if (totals.ok) {
          showToast(batch.length === 1 ? '✓ Cliente sincronizado' : `✓ ${totals.ok} clientes sincronizados`);
        } else {
          showToast('El cliente cambió durante el envío; vuelve a pulsar Sync', 4000);
        }
      } catch (error) {
        console.error('[RemoteSync] Error enviando cliente:', error);
        showToast('⚠ No se pudo sincronizar: ' + error.message + ' (queda pendiente)', 5000);
        break;
      }
    }
  } finally {
    remoteQueueRunning = false;
    renderRejectedClients();
  }
}

/**
 * Envía al servidor sólo los clientes indicados, sin toasts (lo usa la verificación
 * masiva de cédulas). Devuelve los totales de sendClientsInChunks y refresca la lista
 * de rechazados. Lanza si el servidor no responde (los clientes quedan pendientes).
 */
async function remoteSyncClients(clients, onRetry) {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const list = (Array.isArray(clients) ? clients : []).filter(client => clientKey(client));
  if (!list.length) return { ok: 0, rejected: 0, errors: [], failedChunks: 0, lastError: null };
  try {
    return await sendClientsInChunks(list, null, onRetry);
  } finally {
    renderRejectedClients();
  }
}

// ── Lista de verificación masiva (/checks) ─────────────────────────────────
// El servidor guarda la última verificación de cada cédula (etiqueta + resumen)
// para recuperar la lista desde cualquier equipo y no repetir consultas a IPS.
const REMOTE_CHECKS_BATCH = 200; // máximo que acepta POST /checks por petición

async function remoteFetchChecks() {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const payload = await fetchJson((cfg.endpoints && cfg.endpoints.checks) || '/checks');
  return Array.isArray(payload?.checks) ? payload.checks : [];
}

/** Guarda resultados en el servidor. Devuelve cuántos se guardaron/actualizaron. */
async function remoteSaveChecks(checks) {
  const cfg = remoteLoadConfig();
  if (!cfg?.enabled) throw new Error('remote_not_enabled');
  const path = (cfg.endpoints && cfg.endpoints.checks) || '/checks';
  const list = Array.isArray(checks) ? checks : [];
  let saved = 0;
  for (let start = 0; start < list.length; start += REMOTE_CHECKS_BATCH) {
    const response = await withRetry(() => sendJson(path, { checks: list.slice(start, start + REMOTE_CHECKS_BATCH) }));
    saved += Number(response?.saved || 0);
  }
  return saved;
}

// Compatibilidad: sendClient ahora encola en lugar de enviar en línea.
function remoteSendClient(client) {
  return remoteQueueClient(client);
}

function remoteActivateView(viewName) {
  document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.view === viewName));
  document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === `view-${viewName}`));
  const main = document.getElementById('mainContent');
  if (main) main.scrollTop = 0;
}

function renderRejectedClients() {
  const list = document.getElementById('rs-rejected-list');
  const count = document.getElementById('rs-rejected-count');
  if (!list) return;
  const rejected = loadLocalClients().filter(client => client._syncError && !client._remoteSynced);
  if (count) count.textContent = String(rejected.length);
  if (!rejected.length) {
    list.innerHTML = '<div class="rs-rejected-empty">No hay clientes rechazados.</div>';
    return;
  }
  const escape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const shown = rejected.slice(0, 200);
  list.innerHTML = shown.map(client => {
    const name = client.displayName || `${getClientField(client, 'nombres')} ${getClientField(client, 'apellidos')}`.trim() || 'Sin nombre';
    const cedula = getClientField(client, 'cedula') || 'sin cédula';
    return `
      <div class="rs-rejected-item">
        <span class="rs-rejected-name">${escape(name)} · ${escape(cedula)}</span>
        <span class="rs-rejected-reason">${escape(syncErrorLabel(client._syncError.error))}</span>
        <span class="rs-rejected-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-rs-open="${escape(clientKey(client))}">Abrir</button>
          <button type="button" class="btn btn-danger btn-sm" data-rs-delete="${escape(clientKey(client))}">Eliminar</button>
        </span>
      </div>`;
  }).join('') + (rejected.length > shown.length ? `<div class="rs-rejected-empty">… y ${rejected.length - shown.length} más</div>` : '');
}

document.getElementById('rs-rejected-list')?.addEventListener('click', event => {
  const openId = event.target.closest('[data-rs-open]')?.dataset.rsOpen;
  const deleteId = event.target.closest('[data-rs-delete]')?.dataset.rsDelete;
  if (openId) {
    if (!window.TufiFormContact?.switchToClient) return;
    window.TufiFormContact.switchToClient(openId);
    remoteActivateView('formcontact');
    return;
  }
  if (deleteId) {
    if (!confirm('¿Eliminar este cliente localmente? No se borra nada en el servidor.')) return;
    const remaining = loadLocalClients().filter(client => clientKey(client) !== deleteId);
    saveLocalClients(remaining);
    renderRejectedClients();
    showToast('✓ Cliente eliminado localmente');
  }
});

// Soft-delete on server (mark as deleted) but keep local copy
async function remoteSoftDeleteClient(client) {
  const cfg = remoteLoadConfig();
  if (!cfg || !cfg.enabled) return false;
  const ok = await testPing();
  if (!ok) return false;
  const path = (cfg.endpoints && cfg.endpoints.softDelete) || '/delete';
  try {
    const payload = { id: client.id, cedula: client.cedula, deleted: true };
    await sendJson(path, payload);
    try {
      const arr = loadLocalClients();
      const idx = arr.findIndex(c => c.id === client.id || (c.cedula && client.cedula && c.cedula === client.cedula));
      if (idx >= 0) { arr[idx] = { ...arr[idx], _remoteDeleted: true }; saveLocalClients(arr); }
    } catch (e) { /* ignore */ }
    return true;
  } catch (e) { return false; }
}

// Admin delete on server (permanent) - requires admin token
async function remoteAdminDeleteClient(client) {
  const cfg = remoteLoadConfig();
  if (!cfg || !cfg.enabled || !cfg._admin) return false;
  const ok = await testPing();
  if (!ok) return false;
  const path = (cfg.endpoints && cfg.endpoints.adminDelete) || '/admin-delete';
  try {
    const payload = { id: client.id, cedula: client.cedula };
    await sendJson(path, payload);
    return true;
  } catch(e) { return false; }
}

// Test whether token has admin rights by calling /me or /whoami
async function testAdmin() {
  const cfg = remoteLoadConfig();
  if (!cfg || !cfg.enabled) return false;
  const base = buildBaseUrl(cfg);
  if (!base) return false;
  const mePath = (cfg.endpoints && cfg.endpoints.me) || '/me';
  try {
    const res = await fetch(base + mePath, { method: 'GET', headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${cfg.token || ''}` } });
    if (!res.ok) return false;
    const info = await res.json();
    const isAdmin = !!(info && info.admin);
    // cache small flag
    try { const c = remoteLoadConfig(); c._admin = isAdmin; remoteSaveConfig(c); } catch(e){}
    return isAdmin;
  } catch(e) { return false; }
}

async function handlePdfNotification(filename, content) {
  const cfg = remoteLoadConfig();
  if (!cfg || !cfg.enabled) return false;
  const ok = await testPing();
  if (!ok) return false;
  // decide by filename/key words
  const name = String(filename || '').toLowerCase();
  if (!/\b(ci|cedula|cedula nro|c)\b/i.test(name)) return false;
  const path = (cfg.endpoints && cfg.endpoints.pdf) || '/pdf';
  try {
    await sendJson(path, { filename, content });
    showToast('✓ Notificación PDF enviada');
    return true;
  } catch(e) { return false; }
}

// Expose API and wire to UI/buttons/events
window.RemoteSync = {
  loadConfig: remoteLoadConfig,
  saveConfig: remoteSaveConfig,
  testPing,
  getLookupStatus,
  notifyLookupStatus: remoteNotifyLookupStatus,
  getConfigRevision: () => remoteConfigRevision,
  saveAll: remoteSaveAll,
  syncAll: remoteSaveAll,
  sendClient: remoteSendClient,
  queueClient: remoteQueueClient,
  syncClients: remoteSyncClients,
  fetchChecks: remoteFetchChecks,
  saveChecks: remoteSaveChecks,
  renderRejected: renderRejectedClients,
  searchByCedula: remoteSearchByCedula,
  searchEmployerId: remoteSearchEmployerId,
  searchIp: remoteSearchIp,
  searchFuncionario: remoteSearchFuncionario,
  searchRuc: remoteSearchRuc,
  notifyPdfGenerated: handlePdfNotification,
  fetchAll: remoteFetchAllClients,
  softDelete: remoteSoftDeleteClient,
  adminDelete: remoteAdminDeleteClient,
  testAdmin
};

// Insert a small config button next to fc-genurl if present
try {
  const genBtn = document.getElementById('fc-genurl');
  if (genBtn && !document.getElementById('fc-remote-config-btn')) {
    const btn = document.createElement('button');
    btn.id = 'fc-remote-config-btn'; btn.type = 'button'; btn.className = 'btn small';
    btn.style.marginLeft = '6px'; btn.textContent = 'Remote Sync';
    genBtn.parentElement?.insertBefore(btn, genBtn.nextSibling);
    btn.addEventListener('click', async () => {
      const cfg = remoteLoadConfig();
      const base = cfg.url || '';
      const port = cfg.port || '';
      const https = !!cfg.useHttps;
      const token = cfg.token || '';
      const enabled = !!cfg.enabled;
      const endpoints = Object.assign({ ping: '/ping', save: '/save', saveAll: '/save-all', pdf: '/pdf' }, cfg.endpoints || {});
      const ok = await (window.Swal ? window.Swal.confirm(`Remote sync is ${enabled ? 'ENABLED' : 'DISABLED'}\n\nPress OK to edit configuration in prompts.`) : Promise.resolve(confirm(`Remote sync is ${enabled ? 'ENABLED' : 'DISABLED'}\n\nPress OK to edit configuration in prompts.`)));
      if (!ok) return;
      const nurl = prompt('Server host (domain or ip):', base);
      if (nurl === null) return;
      const nport = prompt('Port (optional):', port);
      if (nport === null) return;
      const nhttps = await (window.Swal ? window.Swal.confirm('Use HTTPS? Click OK for yes, Cancel for no') : Promise.resolve(confirm('Use HTTPS? Click OK for yes, Cancel for no')));
      const ntoken = prompt('Token (se enviará como Authorization: Bearer):', token);
      if (ntoken === null) return;
      const nEnabled = await (window.Swal ? window.Swal.confirm('Enable remote sync now? OK=Yes, Cancel=No') : Promise.resolve(confirm('Enable remote sync now? OK=Yes, Cancel=No')));
      const nping = prompt('Ping endpoint (GET)', endpoints.ping || '/ping'); if (nping === null) return;
      const nsave = prompt('Save endpoint (POST per client)', endpoints.save || '/save'); if (nsave === null) return;
      const nsaveAll = prompt('SaveAll endpoint (POST bulk)', endpoints.saveAll || '/save-all'); if (nsaveAll === null) return;
      const npdf = prompt('PDF notify endpoint (POST)', endpoints.pdf || '/pdf'); if (npdf === null) return;
      const newCfg = { url: nurl.trim(), port: (nport||'').trim(), useHttps: !!nhttps, token: ntoken.trim(), enabled: !!nEnabled, endpoints: { ping: nping.trim(), save: nsave.trim(), saveAll: nsaveAll.trim(), pdf: npdf.trim() } };
      remoteSaveConfig(newCfg, true);
      window.dispatchEvent(new CustomEvent('tufi:remote-config-changed'));
      showToast('✓ Remote config guardada');
    });
  }
} catch(e) { /* ignore */ }

// Wire saveAll action to existing downloadAllBtn if present
try {
  const saveAllBtn = document.getElementById('downloadAllBtn');
  if (saveAllBtn) saveAllBtn.addEventListener('click', (e) => { setTimeout(() => { RemoteSync.saveAll(); }, 50); });
} catch(e) {}

// Ya NO se envía el cliente con cada cambio (tufi:clients-changed se dispara en cada
// autoguardado local). El envío es manual: botón «Sync» del formulario o SaveAll del menú.
function remoteUpdateSyncButton() {
  const button = document.getElementById('fc-sync-client');
  if (button) button.hidden = !remoteLoadConfig().enabled;
}
remoteUpdateSyncButton();
window.addEventListener('tufi:remote-config-changed', remoteUpdateSyncButton);
renderRejectedClients();

// Provide a custom event listener for PDF generation notifications
window.addEventListener('tufi:pdf-generated', e => {
  try { const { filename, content } = e.detail || {}; RemoteSync.notifyPdfGenerated(filename, content); } catch(e){}
});

// Ensure module loaded
console.log('[Tufi] RemoteSync loaded');

// On load: if pingpong enabled, try to fetch server clients and merge
(async function(){
  try {
    const cfg = remoteLoadConfig();
    if (cfg && cfg.enabled) {
      const revision = remoteConfigRevision;
      const ok = await testPing();
      remoteNotifyPingStatus(ok, revision);
      if (ok) {
        await testAdmin(); // populate admin flag
        // Si 10 equipos abren la app a la vez (inicio de jornada), repartir la descarga.
        await new Promise(resolve => setTimeout(resolve, 500 + Math.random() * 4000));
        await remoteFetchAllClients();
      }
    }
  } catch(e) { console.error('[RemoteSync] Error inicializando sincronización:', e); }
})();

// Secret UI: open remoteSyncPanel by left-clicking calculadora button 7 times
(function(){
  try {
    const calcBtn = document.querySelector('.nav-btn[data-view="calculadora"]');
    const panel = document.getElementById('remoteSyncPanel');
    if (!calcBtn || !panel) return;
    let clicks = 0; let timer = null;
    calcBtn.addEventListener('click', (e) => {
      if (e.button !== 0) return; // left click only
      clicks++;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { clicks = 0; }, 2500);
      if (clicks >= 7) {
        clicks = 0; if (timer) clearTimeout(timer);
        try {
          console.log('[RemoteSync] secret activated');
          const realPanel = document.getElementById('remoteSyncPanel') || panel;
          if (!realPanel) { console.warn('[RemoteSync] panel element not found'); return; }

          // reveal Sync sidebar button
          const syncBtn = document.getElementById('sync_button');
          if (syncBtn) syncBtn.style.display = '';

          // activate view-sync
          const viewSync = document.getElementById('view-sync');
          const current = document.querySelector('.view.active');
          if (current && viewSync && current !== viewSync) current.classList.remove('active');
          if (viewSync) viewSync.classList.add('active');
          // update nav active state
          document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
          const navSync = document.querySelector('.nav-btn[data-view="sync"]');
          if (navSync) navSync.classList.add('active');

          // ensure panel is inside view-sync
          if (viewSync) {
            const header = viewSync.querySelector('.view-header');
            if (header && header.parentNode && header.nextSibling !== realPanel) header.parentNode.insertBefore(realPanel, header.nextSibling);
            else if (!viewSync.contains(realPanel)) viewSync.appendChild(realPanel);
          }

          // show it
          realPanel.style.display = 'inherit';
          try { realPanel.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch(e){}

          // populate fields from config
          const cfg = remoteLoadConfig() || {};
          document.getElementById('rs-host').value = cfg.url || '';
          document.getElementById('rs-port').value = cfg.port || '';
          document.getElementById('rs-https').checked = !!cfg.useHttps;
          document.getElementById('rs-token').value = cfg.token || '';
          document.getElementById('rs-pingpong').checked = !!cfg.pingpong;
          document.getElementById('rs-enabled').checked = !!cfg.enabled;
          const autoLookup = document.getElementById('rs-autolookup');
          if (autoLookup) autoLookup.checked = cfg.autoLookup === true;
          renderRejectedClients();
          const eps = cfg.endpoints || {};
          document.getElementById('rs-endpoint-ping').value = eps.ping || '/ping';
          document.getElementById('rs-endpoint-list').value = eps.list || '/clients';
          document.getElementById('rs-endpoint-search').value = eps.search || '/search';
          document.getElementById('rs-endpoint-searchip').value = eps.searchip || '/searchip';
          document.getElementById('rs-endpoint-funcionarios').value = eps.funcionarios || '/funcionarios';
          document.getElementById('rs-endpoint-save').value = eps.save || '/save';
          document.getElementById('rs-endpoint-saveall').value = eps.saveAll || '/save-all';
          document.getElementById('rs-endpoint-softdelete').value = eps.softDelete || '/delete';
          document.getElementById('rs-endpoint-admindelete').value = eps.adminDelete || '/admin-delete';
        } catch (err) { console.error('[RemoteSync] show error', err); }
      }
    });

    // Wire panel buttons
    document.getElementById('rs-close')?.addEventListener('click', () => {
      try { panel.style.display = 'none'; } catch(e){}
      try { const sb = document.getElementById('sync_button'); if (sb) sb.style.display = 'none'; } catch(e){}
    });
    document.getElementById('rs-test-ping')?.addEventListener('click', async () => {
      const cfg = remoteLoadConfig();
      try { // temporarily set config from inputs to allow test
        const tmp = Object.assign({}, cfg, { url: document.getElementById('rs-host').value.trim(), port: document.getElementById('rs-port').value.trim(), useHttps: !!document.getElementById('rs-https').checked, token: document.getElementById('rs-token').value.trim(), endpoints: { ...(cfg.endpoints || {}), ping: document.getElementById('rs-endpoint-ping').value.trim() || '/ping' } });
        remoteSaveConfig(tmp, true);
        window.dispatchEvent(new CustomEvent('tufi:remote-config-changed', { detail: { pingPending: true } }));
        const revision = remoteConfigRevision;
        const ok = await testPing({ allowDisabled: true });
        remoteNotifyPingStatus(ok, revision);
        showToast(ok ? '✓ PONG recibido' : '⚠ No hubo respuesta PONG');
      } catch (e) { showToast('⚠ Error test ping'); }
    });

    document.getElementById('rs-save-config')?.addEventListener('click', async () => {
      try {
        const cfg = {
          url: document.getElementById('rs-host').value.trim(),
          port: document.getElementById('rs-port').value.trim(),
          useHttps: !!document.getElementById('rs-https').checked,
          token: document.getElementById('rs-token').value.trim(),
          pingpong: !!document.getElementById('rs-pingpong').checked,
          enabled: !!document.getElementById('rs-enabled').checked,
          autoLookup: !!document.getElementById('rs-autolookup')?.checked,
          endpoints: {
            ping: document.getElementById('rs-endpoint-ping').value.trim() || '/ping',
            list: document.getElementById('rs-endpoint-list').value.trim() || '/clients',
            search: document.getElementById('rs-endpoint-search').value.trim() || '/search',
            searchip: document.getElementById('rs-endpoint-searchip').value.trim() || '/searchip',
            funcionarios: document.getElementById('rs-endpoint-funcionarios').value.trim() || '/funcionarios',
            save: document.getElementById('rs-endpoint-save').value.trim() || '/save',
            saveAll: document.getElementById('rs-endpoint-saveall').value.trim() || '/save-all',
            softDelete: document.getElementById('rs-endpoint-softdelete').value.trim() || '/delete',
            adminDelete: document.getElementById('rs-endpoint-admindelete').value.trim() || '/admin-delete'
          }
        };
        remoteSaveConfig(cfg, true);
        window.dispatchEvent(new CustomEvent('tufi:remote-config-changed', { detail: { pingPending: true } }));
        showToast('✓ Configuración guardada');
        const revision = remoteConfigRevision;
        const pingOk = cfg.enabled && await testPing();
        remoteNotifyPingStatus(pingOk, revision);
        if (pingOk) await remoteFetchAllClients();
      } catch(e) {
        console.error('[RemoteSync] No se pudo guardar la configuración:', e);
        showToast('⚠ No se pudo guardar la configuración');
      }
    });

    document.getElementById('rs-sync')?.addEventListener('click', async () => {
      try { await remoteSaveAll(); } catch(e){ showToast('⚠ Error sincronizando'); }
    });

    document.getElementById('rs-load')?.addEventListener('click', async () => {
      try { const ok = await remoteFetchAllClients(); if (!ok) showToast('⚠ No se pudo cargar desde servidor'); } catch(e){ showToast('⚠ Error cargando'); }
    });
  } catch(e) { /* ignore */ }
})();
