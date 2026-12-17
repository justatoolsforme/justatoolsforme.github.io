/* ============================================================
   TUFI TOOLS — app-entity-status.js
   Estado por entidad en el formulario + sugerencia automática.

   Cada botón de entidad (TUFI, Solar, Solución…) tiene 3 estados:
     - sin observar  (por defecto)       → casilla vacía
     - potable                            → casilla marcada (como siempre)
     - no potable                         → casilla con ✕ roja
   Al pulsar el botón se abre un modal para elegir el estado y dejar un
   comentario. El aspecto de los botones no cambia: sólo el contenido de la
   casilla indica el estado; el comentario se ve al pasar el mouse.

   Dónde se guarda:
     - Campo oculto #fc-entidades-estado (JSON), dentro de FC_FIELD_IDS: viaja con
       el cliente (localStorage + servidor) como cualquier otro campo.
         { "TU_FINANCIERA": { "e": "potable"|"no_potable", "c": "comentario", "t": ISO } }
       «sin observar» sin comentario no se guarda (es el valor por defecto).
     - _entidades (lista de potables) se sigue derivando de las casillas marcadas:
       el texto para copiar, los PDF y los clientes viejos siguen funcionando.
     - Al guardar en el modal se guarda el cliente y se envía al servidor.

   Sugerencia automática («IA» del formulario):
     Aplica los criterios de la Guía Operativa (menú Referencias) a los datos del
     cliente: edad, salario, ciudad, empresa/cargo y el perfil de la última
     búsqueda IPS/nómina (#fc-ipsresumen: aportes del empleador activo, meses
     contados, último aporte, si figura en nómina). Devuelve potable / no potable /
     revisar con los motivos. Sólo sugiere: el estado lo decide el usuario.
   ============================================================ */
'use strict';

/* ── Estado (campo oculto) ──────────────────────────────────────────────────── */
const FC_ENTITY_STATES = ['sin', 'potable', 'no_potable'];
const FC_ENTITY_STATE_LABEL = { sin: 'Sin observar', potable: 'Potable', no_potable: 'No potable' };

function fcReadEntityStates() {
  const el = document.getElementById('fc-entidades-estado');
  try {
    const parsed = JSON.parse(el?.value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function fcWriteEntityStates(states) {
  const el = document.getElementById('fc-entidades-estado');
  if (!el) return;
  const clean = {};
  Object.entries(states || {}).forEach(([entity, state]) => {
    if (!state || !FC_ENTITY_STATES.includes(state.e)) return;
    if (state.e === 'sin' && !String(state.c || '').trim()) return; // valor por defecto
    clean[entity] = { e: state.e, c: String(state.c || '').slice(0, 500), t: state.t || new Date().toISOString() };
  });
  el.value = Object.keys(clean).length ? JSON.stringify(clean) : '';
}

/**
 * Refleja el estado en las casillas. Se llama desde formWrite/formClear y tras
 * aplicar las reglas de disponibilidad. legacyChecked: _entidades de un cliente
 * guardado antes de existir los 3 estados (se interpretan como «potable»).
 */
function fcRenderEntityStates({ legacyChecked = null } = {}) {
  let states = fcReadEntityStates();
  if (!Object.keys(states).length && Array.isArray(legacyChecked) && legacyChecked.length) {
    legacyChecked.forEach(entity => { states[entity] = { e: 'potable', c: '', t: '' }; });
    fcWriteEntityStates(states);
    states = fcReadEntityStates();
  }
  document.querySelectorAll('input[name="entidad"]').forEach(cb => {
    const state = states[cb.value] || { e: 'sin', c: '' };
    // Una entidad deshabilitada por las reglas (ciudad, salario, edad) no se marca,
    // pero su estado guardado se conserva por si la regla cambia.
    cb.checked = state.e === 'potable' && !cb.disabled;
    const label = cb.closest('label');
    if (!label) return;
    label.classList.toggle('entity-state-no', state.e === 'no_potable');
    label.classList.toggle('entity-has-comment', Boolean(String(state.c || '').trim()));
    label.dataset.state = state.e;
    const comment = String(state.c || '').trim();
    // El motivo de bloqueo por ciudad usa su propio tooltip (data-reason).
    if (comment && !label.dataset.reason) label.title = `${FC_ENTITY_STATE_LABEL[state.e]}: ${comment}`;
    else label.removeAttribute('title');
  });
}

/* ── Sugerencia automática (Guía Operativa del menú Referencias) ─────────────── */
// Salario mínimo legal vigente en Paraguay (Gs.). Actualizar cuando cambie.
const FC_SALARIO_MINIMO = 2899048;
const FC_POLICE_MILITARY_RE = /POLIC|MILITAR|FUERZAS?\s+ARMADAS|EJ[EÉ]RCITO|ARMADA\s+NACIONAL|FUERZA\s+A[EÉ]REA|DEFENSA\s+NACIONAL|COMANDO/i;
const FC_PUBLIC_EMPLOYER_RE = /MINISTERIO|MUNICIPALIDAD|GOBERNACI[OÓ]N|SECRETAR[IÍ]A|CONTRALOR|MINISTERIO\s+P[UÚ]BLICO|PODER\s+JUDICIAL|C[AÁ]MARA\s+DE|ANDE\b|ESSAP|COPACO|UNIVERSIDAD\s+NACIONAL|PREVISI[OÓ]N/i;

function fcMonthsSince(yyyymm) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(yyyymm || ''));
  if (!match) return null;
  const now = new Date();
  return (now.getFullYear() * 12 + now.getMonth() + 1) - (Number(match[1]) * 12 + Number(match[2]));
}

// Datos del cliente que usan las reglas, a partir del formulario.
function fcEntityContext(data = formRead()) {
  const profile = fcParseLookupProfile(data['fc-ipsresumen']);
  const age = getAgeInfoFromDate(data['fc-fechanac']);
  const city = data['fc-ciudad-p'] || '';
  const company = `${data['fc-empresa'] || ''}`;
  const cargo = `${data['fc-cargo'] || ''}`;
  const ips = profile.ips === undefined ? undefined : profile.ips; // undefined = no consultado
  const nomina = profile.nomina === undefined ? undefined : profile.nomina;
  return {
    ageMonths: age ? age.years * 12 + age.months : null,
    salary: parseSalaryToNumber(data['fc-salario']),
    central: Boolean(city) && (cityMatchesDepartment(city, ['ASUNCIÓN', 'CENTRAL']) || cityBelongsToCentralOrAsuncion(city)),
    cde: Boolean(city) && cityMatchesAny(city, [normalizeForCompare('Ciudad del Este')]),
    city,
    funcionario: Boolean(nomina),
    // Sin búsqueda en nómina: se infiere por el nombre del empleador.
    posibleFuncionario: !nomina && FC_PUBLIC_EMPLOYER_RE.test(company),
    policiaMilitar: FC_POLICE_MILITARY_RE.test(`${company} ${cargo} ${nomina?.entidad || ''} ${nomina?.cargo || ''}`),
    abogado: /ABOGAD/i.test(`${cargo} ${nomina?.cargo || ''}`),
    ipsChecked: ips !== undefined,
    ips: ips || null,
    ipsRecent: Boolean(ips?.activo) && (fcMonthsSince(ips.ultimo) ?? 99) <= 3,
    // El portal público no informa el conteo de aportes: null = activo pero sin dato.
    aportes: ips?.activo ? (ips.aportes == null ? null : Number(ips.aportes)) : 0,
    cityStatus: typeof fcEntityCityStatus === 'function' ? fcEntityCityStatus() : null,
    hasCity: Boolean(String(city).trim())
  };
}

/**
 * Evalúa una entidad. Devuelve { verdict: 'potable'|'no_potable'|'revisar', reasons: [] }.
 * Regla general: cualquier motivo «no» gana; si no hay «no» pero falta un dato o
 * algo requiere revisión manual, es «revisar»; si todo se cumple, «potable».
 */
function fcSuggestEntity(entity, ctx = fcEntityContext()) {
  const no = [];
  const check = [];
  const ok = [];
  const years = ctx.ageMonths === null ? null : ctx.ageMonths / 12;
  const minAge = (months, label) => {
    if (ctx.ageMonths === null) check.push('falta la fecha de nacimiento');
    else if (ctx.ageMonths < months) no.push(`edad menor a ${label}`);
  };
  const minSalary = (amount, label) => {
    if (ctx.salary === null) check.push('falta el salario');
    else if (ctx.salary < amount) no.push(`salario menor a ${label}`);
  };
  const needCity = () => { if (!ctx.hasCity) check.push('falta la ciudad'); };
  // IPS con al menos `n` aportes en el empleador activo; el funcionario de la
  // nómina puede presentar liquidaciones en su lugar (si la entidad lo acepta).
  const needAportes = (n, { funcionarioOk = true } = {}) => {
    if (ctx.funcionario && funcionarioOk) { ok.push('funcionario en nómina (adjuntar liquidaciones)'); return; }
    if (!ctx.ipsChecked) { check.push(ctx.posibleFuncionario ? 'posible funcionario público: buscar en nómina/IPS' : 'falta buscar en IPS (SYNC IPS)'); return; }
    if (!ctx.ips) { no.push('no figura en IPS'); return; }
    if (!ctx.ips.activo) { no.push('sin cotización activa en IPS'); return; }
    // El portal nuevo no da el conteo: con IPS activo pero aportes desconocidos se
    // deja a revisión manual (el print detallado del IPS muestra los aportes).
    if (ctx.aportes == null) check.push(`IPS activo; aportes no informados (pide ${n}): verificar en el print del IPS`);
    else if (ctx.aportes < n) no.push(`${ctx.aportes} aportes en el empleador activo (pide ${n})`);
    else ok.push(`${ctx.aportes} aportes en el empleador activo`);
    if (ctx.aportes != null && !ctx.ipsRecent) check.push('último aporte hace más de 3 meses');
  };

  switch (entity) {
    case 'TU_FINANCIERA':
      // Hasta 19 años y 6 meses; IPS activo hasta 3 meses aunque tenga 0 aportes;
      // acepta salario menor al mínimo con IPS (se declara el mínimo), no funcionarios.
      minAge(19 * 12 + 6, '19 años y 6 meses');
      if (ctx.funcionario) {
        if (ctx.salary !== null && ctx.salary < FC_SALARIO_MINIMO) no.push('funcionario con salario menor al mínimo');
        else ok.push('funcionario en nómina');
      } else if (!ctx.ipsChecked) check.push('falta buscar en IPS (SYNC IPS)');
      else if (!ctx.ips) no.push('no figura en IPS');
      else if (ctx.ipsRecent) {
        ok.push('IPS activo con aporte en los últimos 3 meses');
        if (ctx.salary !== null && ctx.salary < FC_SALARIO_MINIMO) check.push('salario menor al mínimo: se declara el mínimo');
      } else no.push('sin IPS activo en los últimos 3 meses');
      break;

    case 'SOLAR':
      // Desde 6 aportes, mayores de 20, todo el país, faja hasta M (no se ve aquí).
      minAge(20 * 12, '20 años');
      if (!ctx.funcionario && ctx.ips?.activo && ctx.aportes >= 3 && ctx.aportes < 6) {
        check.push(`${ctx.aportes} aportes: sólo con continuidad laboral de otro trabajo (print detallado)`);
      } else needAportes(6);
      break;

    case 'SOLUCION':
      // 6 aportes, mayores de 20, salario promedio ≥ mínimo; Central y CDE (interior
      // sólo funcionarios); no policías ni militares.
      if (ctx.policiaMilitar) no.push('no califican policías ni militares');
      minAge(20 * 12, '20 años');
      needCity();
      if (ctx.hasCity && !ctx.central && !ctx.cde && !ctx.funcionario) no.push('fuera de Central / Ciudad del Este y no es funcionario');
      needAportes(6);
      if (!ctx.funcionario && ctx.salary !== null && ctx.salary < FC_SALARIO_MINIMO) no.push('salario promedio menor al mínimo');
      break;

    case 'JAPONESA':
      // Todo el país (salvo ciudades restringidas), 6 aportes, salario ≥ mínimo.
      if (ctx.cityStatus?.japonesa?.restricted) no.push(ctx.cityStatus.japonesa.reason || 'ciudad restringida');
      needAportes(6);
      if (ctx.salary !== null && ctx.salary < FC_SALARIO_MINIMO) no.push('salario menor al mínimo (no declarar mínimo)');
      check.push('verificar faja (no M) y CRC');
      break;

    case 'TKING':
      // 4 aportes; salario mínimo 1,7 M; todo el país.
      minSalary(1700000, '1,7 millones');
      needAportes(4);
      break;

    case 'SERFIN':
      // Sólo Central; debe tener IPS (no evalúa aportes); 3 liquidaciones + factura.
      needCity();
      if (ctx.hasCity && !ctx.central) no.push('sólo Central');
      if (!ctx.funcionario) {
        if (!ctx.ipsChecked) check.push('falta buscar en IPS (SYNC IPS)');
        else if (!ctx.ips) no.push('debe figurar en IPS');
      }
      check.push('3 últimas liquidaciones y factura a su nombre con dirección');
      break;

    case 'MARKET': {
      // Sólo Central (y ciudades del interior habilitadas); desde 17 años.
      minAge(17 * 12, '17 años');
      needCity();
      if (ctx.hasCity && ctx.cityStatus && typeof fcMarketCityAllowed === 'function' && !fcMarketCityAllowed(ctx.cityStatus)) {
        no.push(ctx.cityStatus.market?.reason || 'ciudad no habilitada para Market');
      }
      if (ctx.funcionario || ctx.ipsRecent) ok.push(ctx.funcionario ? 'funcionario en nómina' : 'IPS activo reciente');
      else if (!ctx.ipsChecked) check.push('falta buscar en IPS (SYNC IPS)');
      else check.push('sin IPS activo reciente: validar calificación');
      break;
    }

    case 'FINANCORP':
      // Salario ≥ 5 M, Central, edad ≥ 22, 6 aportes; no policías, militares ni abogados.
      if (ctx.policiaMilitar) no.push('no entran policías ni militares');
      if (ctx.abogado) no.push('no entran abogados');
      minAge(22 * 12, '22 años');
      minSalary(5000000, '5 millones');
      needCity();
      if (ctx.hasCity && !ctx.central) no.push('sólo Central');
      needAportes(6);
      check.push('faja hasta K');
      break;

    case 'CARSA':
      needCity();
      if (ctx.hasCity && !ctx.central) no.push('sólo Central');
      check.push('consultar en el sistema Carsa (si aparece como nuevo, consultar en grupo)');
      break;

    default:
      check.push('sin criterios cargados en Referencias para esta entidad');
  }

  if (years !== null && entity !== 'MARKET' && years < 18) no.push('menor de edad');
  const verdict = no.length ? 'no_potable' : check.length ? 'revisar' : 'potable';
  const reasons = [...no.map(r => `✗ ${r}`), ...check.map(r => `• ${r}`), ...ok.map(r => `✓ ${r}`)];
  return { verdict, reasons: [...new Set(reasons)] };
}

/* ── Modal ──────────────────────────────────────────────────────────────────── */
(function initEntityStatusModal() {
  const dialog = document.getElementById('entity-status-dialog');
  if (!dialog) return;
  const $ = id => document.getElementById(id);
  let currentEntity = '';
  let currentSuggestion = null;

  function entityName(cb) {
    return cb.closest('label')?.querySelector('.entity-check-name')?.textContent.trim() || cb.value;
  }

  function selectState(state) {
    dialog.querySelectorAll('input[name="esd-state"]').forEach(radio => { radio.checked = radio.value === state; });
    dialog.querySelectorAll('.esd-state').forEach(label => label.classList.toggle('is-selected', label.dataset.state === state));
  }

  function open(cb) {
    currentEntity = cb.value;
    const label = cb.closest('label');
    const state = fcReadEntityStates()[currentEntity] || { e: 'sin', c: '', t: '' };
    $('esd-title').textContent = entityName(cb);

    // Avisos de las reglas automáticas (ciudad, salario, edad) que ya marcan el botón.
    const warnings = [];
    if (label?.dataset.reason) warnings.push(label.dataset.reason);
    if (cb.disabled) warnings.push('Las reglas de ciudad/salario/edad la deshabilitan: aunque la marques potable no se incluirá en el texto.');
    $('esd-warning').hidden = !warnings.length;
    $('esd-warning').textContent = warnings.join(' · ');

    currentSuggestion = fcSuggestEntity(currentEntity);
    const box = $('esd-suggestion');
    box.dataset.verdict = currentSuggestion.verdict;
    $('esd-verdict').textContent = currentSuggestion.verdict === 'revisar' ? 'Revisar' : FC_ENTITY_STATE_LABEL[currentSuggestion.verdict];
    $('esd-reasons').replaceChildren(...currentSuggestion.reasons.map(text => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }));
    $('esd-apply').hidden = currentSuggestion.verdict === 'revisar';

    selectState(state.e);
    $('esd-comment').value = state.c || '';
    $('esd-meta').textContent = state.t ? `Último cambio: ${new Date(state.t).toLocaleString('es-PY')}` : '';
    dialog.dataset.entity = currentEntity;
    dialog.dispatchEvent(new CustomEvent('esd-open', { detail: { entity: currentEntity } })); // autorizaciones
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    dialog.querySelector('input[name="esd-state"]:checked')?.focus();
  }

  function close() {
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.removeAttribute('open');
    currentEntity = '';
  }

  function save() {
    if (!currentEntity) return;
    const value = dialog.querySelector('input[name="esd-state"]:checked')?.value || 'sin';
    const comment = $('esd-comment').value.trim();
    const states = fcReadEntityStates();
    const before = states[currentEntity] || { e: 'sin', c: '' };
    const entity = currentEntity;
    close();
    if (before.e === value && String(before.c || '') === comment) return; // sin cambios

    fcCaptureUndoSnapshot();
    states[entity] = { e: value, c: comment, t: new Date().toISOString() };
    fcWriteEntityStates(states);
    fcRenderEntityStates();
    // Mismo circuito que antes al marcar una casilla: texto, reglas y guardado local.
    fcSaveData();
    syncUpperCopyButtonLabel();
    applyEntityAvailabilityRules();
    fcFlushAutoSave();
    fcCommitUndoSnapshot();

    // Enviar el cliente al servidor (el autoguardado sólo guarda local).
    const activeId = window.TufiFormContact?.getActiveClientId?.();
    const client = activeId ? clientById(activeId) : null;
    const label = `${entity.replace('_', ' ')}: ${FC_ENTITY_STATE_LABEL[value]}`;
    if (client && window.RemoteSync?.loadConfig?.()?.enabled) {
      window.RemoteSync.queueClient(client);
    } else if (!client) {
      showToast(`✓ ${label} (se guardará con el cliente al completar sus datos)`, 4000);
    } else {
      showToast(`✓ ${label}`, 3000);
    }
  }

  // Pulsar el botón de la entidad abre el modal en lugar de marcar/desmarcar.
  // El botón ℹ conserva su tooltip (detiene el clic antes de llegar aquí).
  document.querySelectorAll('input[name="entidad"]').forEach(cb => {
    const label = cb.closest('label');
    if (!label) return;
    label.addEventListener('click', event => {
      if (event.target.closest('.entity-info-btn')) return;
      event.preventDefault();
      open(cb);
    });
    label.tabIndex = 0;
    label.setAttribute('role', 'button');
    label.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(cb); }
    });
  });

  dialog.querySelectorAll('input[name="esd-state"]').forEach(radio => {
    radio.addEventListener('change', () => selectState(radio.value));
  });
  dialog.querySelectorAll('[data-esd-cancel]').forEach(button => button.addEventListener('click', close));
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); }); // Esc
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); }); // clic fuera
  $('esd-save').addEventListener('click', save);
  $('esd-comment').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(); }
  });
  $('esd-apply').addEventListener('click', () => {
    if (!currentSuggestion || currentSuggestion.verdict === 'revisar') return;
    selectState(currentSuggestion.verdict);
    const comment = $('esd-comment');
    if (!comment.value.trim()) {
      comment.value = currentSuggestion.reasons.filter(r => r.startsWith('✗') || r.startsWith('✓')).map(r => r.slice(2)).join('; ').slice(0, 500);
    }
  });

  // Estado inicial (borrador cargado antes de que existiera este script).
  fcRenderEntityStates();
})();
