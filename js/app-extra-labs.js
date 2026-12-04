/* ============================================================
   TUFI TOOLS — app-extra-labs.js
   Trabajos adicionales en «Datos Laborales» (clientes con 2 o 3 trabajos).

   El botón «+ Añadir otro trabajo» (#add-extra-lab) crea, debajo de Línea baja,
   un bloque con los mismos campos que el trabajo principal: empresa, cargo,
   salario, ciudad, barrio, dirección y línea baja, con las mismas ayudas
   (autocompletado de empresa y ciudad, salario sin puntos, formato de teléfono,
   deshacer y autoguardado).

   Persistencia: los bloques se serializan en el campo oculto #fc-laborales-extra
   (JSON: [{ empresa, cargo, salario, ciudad, barrio, direccion, lineabaja }, …]),
   que está en FC_FIELD_IDS: se guarda con el cliente en localStorage y en el
   servidor, y formWrite/formClear lo vuelven a dibujar con fcRenderExtraLabs().
   El texto para copiar los incluye (fcExtraLabsTextLines en app-formcontact.js).
   ============================================================ */
'use strict';

// [clave, etiqueta, placeholder, clase extra del contenedor] — igual que el HTML principal.
const FC_EXTRA_LAB_FIELDS = [
  ['empresa', 'Empresa', 'Nombre de la empresa', ''],
  ['cargo', 'Cargo / nombre laboral', 'Cargo del funcionario', ''],
  ['salario', 'Salario', 'Ej: 2.500.000 Gs.', ''],
  ['ciudad', 'Ciudad', 'Escribí para buscar…', 'ac-wrap'],
  ['barrio', 'Barrio', 'Ej: Villa Morra', ''],
  ['direccion', 'Dirección', 'Dirección de la empresa', 'field-full'],
  ['lineabaja', 'Línea baja', 'Ej: 0800 xxx xxx', '']
];
const FC_EXTRA_LABS_MAX = 5; // trabajo principal + 5 adicionales
let fcExtraLabSeq = 0;       // sólo para ids únicos de los inputs

function fcParseExtraLabs(value) {
  try {
    const jobs = JSON.parse(value || '[]');
    return Array.isArray(jobs) ? jobs.filter(job => job && typeof job === 'object') : [];
  } catch {
    return [];
  }
}

// Lee los bloques del DOM. Incluye los vacíos: un bloque recién añadido debe
// sobrevivir a un formWrite mientras se completa.
function fcReadExtraLabsFromDom() {
  return [...document.querySelectorAll('#fc-extra-labs .extra-lab')].map(block => {
    const job = {};
    FC_EXTRA_LAB_FIELDS.forEach(([key]) => {
      job[key] = block.querySelector(`[data-xlab="${key}"]`)?.value.trim() || '';
    });
    return job;
  });
}

function fcExtraLabsJson(jobs) {
  return jobs.length ? JSON.stringify(jobs) : '';
}

// DOM → campo oculto.
function fcStoreExtraLabs() {
  const hidden = document.getElementById('fc-laborales-extra');
  if (hidden) hidden.value = fcExtraLabsJson(fcReadExtraLabsFromDom());
  fcUpdateExtraLabsUi();
}

function fcUpdateExtraLabsUi() {
  const blocks = document.querySelectorAll('#fc-extra-labs .extra-lab');
  blocks.forEach((block, index) => {
    const title = block.querySelector('.extra-lab-title');
    if (title) title.textContent = `Trabajo ${index + 2}`;
  });
  const add = document.getElementById('add-extra-lab');
  if (add) {
    add.disabled = blocks.length >= FC_EXTRA_LABS_MAX;
    add.title = add.disabled ? `Máximo ${FC_EXTRA_LABS_MAX} trabajos adicionales` : '';
  }
}

function fcExtraLabChanged() {
  fcStoreExtraLabs();
  fcSaveData();
}

function fcCreateExtraLabBlock(job = {}) {
  const seq = ++fcExtraLabSeq;
  const block = document.createElement('div');
  block.className = 'extra-lab';

  const head = document.createElement('div');
  head.className = 'extra-lab-head';
  const title = document.createElement('div');
  title.className = 'section-label extra-lab-title';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn btn-ghost small extra-lab-remove';
  remove.textContent = '🗑 Eliminar';
  remove.title = 'Eliminar este trabajo';
  head.append(title, remove);

  const grid = document.createElement('div');
  grid.className = 'form-grid';
  const inputs = {};
  FC_EXTRA_LAB_FIELDS.forEach(([key, labelText, placeholder, extraClass]) => {
    const field = document.createElement('div');
    field.className = `field${extraClass ? ` ${extraClass}` : ''}`;
    const id = `fc-xlab-${seq}-${key}`;
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = labelText;
    const input = document.createElement('input');
    input.type = 'text';
    input.id = id;
    input.dataset.xlab = key;
    input.placeholder = placeholder;
    input.value = String(job[key] || '');
    if (key === 'ciudad') input.autocomplete = 'off';
    field.append(label, input);
    grid.appendChild(field);
    inputs[key] = input;
  });
  block.append(head, grid);

  // Mismas transformaciones que los campos principales.
  inputs.salario.addEventListener('input', () => {
    inputs.salario.value = inputs.salario.value.replace(/[.\s]/g, '');
  });
  inputs.lineabaja.addEventListener('input', () => {
    const pos = inputs.lineabaja.selectionStart;
    inputs.lineabaja.value = normalizePhoneValue(inputs.lineabaja.value);
    try { inputs.lineabaja.setSelectionRange(pos, pos); } catch (e) { /* ignore */ }
  });
  Object.values(inputs).forEach(input => {
    input.addEventListener('input', fcExtraLabChanged);
    input.addEventListener('focus', fcCaptureUndoSnapshot);
    input.addEventListener('change', fcCommitUndoSnapshot);
    input.addEventListener('blur', () => { fcCommitUndoSnapshot(); fcFlushAutoSave(); });
  });

  // Autocompletados: ciudad (departamentos) y empresa (clientes guardados).
  createCityAutocomplete(inputs.ciudad);
  createCompanyAutocomplete(inputs.empresa, {
    ciudad: inputs.ciudad,
    barrio: inputs.barrio,
    direccion: inputs.direccion,
    linea: inputs.lineabaja,
    onSelect: fcExtraLabChanged
  });

  remove.addEventListener('click', () => {
    fcCaptureUndoSnapshot();
    block.remove();
    fcExtraLabChanged();
    fcCommitUndoSnapshot();
    fcFlushAutoSave();
  });
  return block;
}

/** Campo oculto → DOM. No redibuja si ya coincide (no corta lo que se escribe). */
function fcRenderExtraLabs() {
  const hidden = document.getElementById('fc-laborales-extra');
  const container = document.getElementById('fc-extra-labs');
  if (!hidden || !container) return;
  const wanted = fcParseExtraLabs(hidden.value);
  if (fcExtraLabsJson(wanted) === fcExtraLabsJson(fcReadExtraLabsFromDom())) {
    fcUpdateExtraLabsUi();
    return;
  }
  container.replaceChildren(...wanted.slice(0, FC_EXTRA_LABS_MAX).map(fcCreateExtraLabBlock));
  fcUpdateExtraLabsUi();
}

/* ── Autorrelleno desde nómina e IPS ─────────────────────────────────────── */
// Trabajos que no son el principal:
//   - nómina: cargos del último mes después del primero (2 cargos o 2 entidades);
//   - IPS: empleadores activos cuya razón social no es la del trabajo principal.
function fcNominaExtraJobs(record) {
  const cargos = Array.isArray(record?.cargos) ? record.cargos : [];
  return cargos.slice(1).map(item => ({
    empresa: String(item?.entidad || '').trim(),
    cargo: String(item?.cargo || '').trim(),
    salario: item?.devengado ? String(Math.round(Number(item.devengado))) : ''
  })).filter(job => job.empresa || job.cargo);
}

function fcIpsExtraJobs(record) {
  const employers = Array.isArray(record?.empleadores) ? record.empleadores : [];
  return employers.filter(item => item?.activo && String(item.nombre || '').trim())
    .map(item => ({ empresa: String(item.nombre).trim() }));
}

function fcSameEmpresa(a, b) {
  const ka = fcEmployerNameKey(a);
  const kb = fcEmployerNameKey(b);
  return Boolean(ka && kb) && (ka === kb || fcEmployerNamesMatch(a, b));
}

/**
 * Agrega a la lista (JSON) los trabajos candidatos que no estén ya: ni como
 * trabajo principal (main = { empresa, cargo }) ni como adicional. Nómina compara
 * empresa + cargo (dos cargos en la misma entidad son dos trabajos); IPS, que no
 * trae cargo, sólo la empresa. Puro: lo usa también la verificación masiva.
 * Devuelve { json, added }.
 */
function fcMergeExtraLabs(value, main, candidates) {
  const jobs = fcParseExtraLabs(value);
  const known = [{ empresa: main?.empresa || '', cargo: main?.cargo || '' }, ...jobs];
  let added = 0;
  (candidates || []).forEach(candidate => {
    if (jobs.length >= FC_EXTRA_LABS_MAX || !candidate.empresa) return;
    const exists = known.some(job => fcSameEmpresa(job.empresa, candidate.empresa)
      && (!candidate.cargo || !job.cargo || fcEmployerNameKey(job.cargo) === fcEmployerNameKey(candidate.cargo)));
    if (exists) return;
    const job = {};
    FC_EXTRA_LAB_FIELDS.forEach(([key]) => { job[key] = String(candidate[key] || ''); });
    jobs.push(job);
    known.push(job);
    added += 1;
  });
  return { json: fcExtraLabsJson(jobs), added };
}

// Formulario: completa los trabajos adicionales tras una búsqueda. Devuelve cuántos agregó.
function fcAutoFillExtraLabs(candidates) {
  const hidden = document.getElementById('fc-laborales-extra');
  if (!hidden || !candidates?.length) return 0;
  const main = {
    empresa: document.getElementById('fc-empresa')?.value || '',
    cargo: document.getElementById('fc-cargo')?.value || ''
  };
  const { json, added } = fcMergeExtraLabs(hidden.value, main, candidates);
  if (!added) return 0;
  hidden.value = json;
  fcRenderExtraLabs();
  fcSaveData();
  return added;
}

(function initExtraLabs() {
  const add = document.getElementById('add-extra-lab');
  if (!add) return;
  add.addEventListener('click', () => {
    const container = document.getElementById('fc-extra-labs');
    if (container.children.length >= FC_EXTRA_LABS_MAX) return;
    const block = fcCreateExtraLabBlock();
    container.appendChild(block);
    fcStoreExtraLabs();
    block.querySelector('[data-xlab="empresa"]')?.focus();
  });
  fcRenderExtraLabs(); // borrador cargado antes de este script
})();
