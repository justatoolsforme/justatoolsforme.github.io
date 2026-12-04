/* ============================================================
   TUFI TOOLS — app-auth-templates.js
   Mensajes de autorización por entidad, en el modal de cada botón (TUFI, FIC…).

   COPY_AUTO copia el mensaje con los datos del formulario:
     {NOMBRE}  nombres + apellidos      {CI}      cédula
     {FECHA}   fecha de hoy DD/MM/AAAA  {ENTIDAD} nombre del botón
   EDIT_AUTO permite cambiar el texto (las políticas cambian con el tiempo).
   Si una entidad tiene varios mensajes se separan con una línea «---» y cada
   uno tiene su botón de copiar. Lo editado se guarda en este navegador
   (localStorage); «Restaurar original» vuelve al texto de fábrica.
   ============================================================ */
'use strict';

const FC_AUTH_STORE_KEY = 'tufi_auth_templates_v1';
const FC_AUTH_SEPARATOR = /\n\s*-{3,}\s*\n/;

const FC_AUTH_GENERIC = 'Sr/a. {NOMBRE}, CI {CI}, según lo conversado solicito su autorización para procesar su solicitud de crédito en {ENTIDAD}, pudiendo así consultar a cualquier institución prestadora de servicios de datos confidenciales, su información financiera y/o datos personales, según lo expuesto en la Ley 6534/20 artículo 6 y la Resolución Nº 00032/2020 BCP.';

const FC_AUTH_DEFAULTS = {
  FIC: [
    'Sr {NOMBRE}, CI {CI}, según lo conversado solicito autorización para procesar su solicitud de (CRÉDITO) en FINANCIERA FIC SAECA, pudiendo así consultar a cualquier institución prestadora de servicios de datos confidenciales, su información financiera y/o datos personales, según lo expuesto en la Ley 6534/20 articulo 6 y la Resolución Nº 00032/2020 BCP.',
    'Muy buenos días Sr {NOMBRE} ci nro {CI}, le saludamos de la Financiera FIC, solicito por este medio autorización para procesar su solicitud de crédito en FINANCIERA FIC SAECA, pudiendo así consultar a cualquier institución prestadora de servicios de datos confidenciales, su información financiera y/o datos personales.'
  ].join('\n---\n'),
  TU_FINANCIERA: 'Sr/a. {NOMBRE}, de acuerdo a lo conversado, solicito su autorización formal para procesar su solicitud de Crédito y/o Tarjeta en TU FINANCIERA SAECA. \nDicha autorización es requerida en cumplimiento a las normativas de la SEDECO (Portal No Molestar), y así mismo, nos facultará a consultar sus datos e información confidencial, a cualquier institución prestadora de este tipo servicios, conforme a la Ley 6534/20 articulo 6, y a la Resolución Nº 00032/2020 del BCP.\nFavor responder SI o NO para dar su consentimiento e iniciar los trámites.',
  SOLAR: 'Para el procesamiento de su solicitud de crédito ingresada en SOLAR BANCO S.A.E. con fecha {FECHA}, requerimos su autorización expresa para consultar, verificar y tratar sus datos personales, financieros, patrimoniales y crediticios, incluyendo información de carácter confidencial, conforme a la Ley Nº 6534/2020, la Resolución Nº 32/2020 del BCP y demás normativas aplicables. Dicha autorización permitirá al Banco evaluar su solicitud y, en su caso, definir el monto y condiciones del crédito. La misma no implica aprobación automática ni obligación de otorgamiento por parte del Banco.\nPor favor, responda “AUTORIZO” para continuar.'
};

function fcAuthReadStore() {
  try {
    const data = JSON.parse(localStorage.getItem(FC_AUTH_STORE_KEY) || '{}');
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function fcAuthTemplate(entity) {
  const custom = fcAuthReadStore()[entity];
  return typeof custom === 'string' && custom.trim() ? custom : (FC_AUTH_DEFAULTS[entity] || FC_AUTH_GENERIC);
}

function fcAuthIsCustom(entity) {
  return typeof fcAuthReadStore()[entity] === 'string';
}

function fcAuthSaveTemplate(entity, text) {
  const store = fcAuthReadStore();
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean || clean === (FC_AUTH_DEFAULTS[entity] || FC_AUTH_GENERIC)) delete store[entity];
  else store[entity] = clean;
  localStorage.setItem(FC_AUTH_STORE_KEY, JSON.stringify(store));
}

function fcAuthVariants(entity) {
  return fcAuthTemplate(entity).split(FC_AUTH_SEPARATOR).map(part => part.trim()).filter(Boolean);
}

function fcAuthToday(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/** Rellena una plantilla. Devuelve { text, missing: ['nombre'|'cédula'] }. */
function fcAuthFill(template, { nombre, ci, entidad, fecha = fcAuthToday() }) {
  const missing = [];
  if (/\{NOMBRE\}/i.test(template) && !nombre) missing.push('nombre');
  if (/\{CI\}/i.test(template) && !ci) missing.push('cédula');
  const text = template
    .replace(/\{NOMBRE\}/gi, nombre || 'XXXXX')
    .replace(/\{CI\}/gi, ci || 'XXXX')
    .replace(/\{FECHA\}/gi, fecha)
    .replace(/\{ENTIDAD\}/gi, entidad || '');
  return { text, missing };
}

function fcAuthFormData(entityName) {
  const value = id => (document.getElementById(id)?.value || '').trim().replace(/\s+/g, ' ');
  return {
    nombre: [value('fc-nombres'), value('fc-apellidos')].filter(Boolean).join(' '),
    ci: value('fc-cedula').replace(/\D/g, ''),
    entidad: entityName
  };
}

function fcAuthCopy(text, okMessage) {
  const done = () => showToast(okMessage, 3500);
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(() => { fallbackCopy(text); done(); });
  } else {
    fallbackCopy(text);
    done();
  }
}

(function initAuthTemplates() {
  const dialog = document.getElementById('entity-status-dialog');
  const box = document.getElementById('esd-auth');
  if (!dialog || !box) return;
  const $ = id => document.getElementById(id);
  const copyRow = $('esd-auth-copy');
  const editor = $('esd-auth-editor');
  const textarea = $('esd-auth-text');

  const entity = () => dialog.dataset.entity || '';
  const entityName = () => $('esd-title')?.textContent.trim() || entity();

  function renderButtons() {
    const variants = fcAuthVariants(entity());
    const buttons = variants.map((variant, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn small esd-auth-copy';
      button.dataset.authIndex = String(index);
      button.textContent = variants.length > 1 ? `📋 COPY_AUTO ${index + 1}` : '📋 COPY_AUTO';
      button.title = variant.slice(0, 220) + (variant.length > 220 ? '…' : '');
      return button;
    });
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn btn-ghost small';
    edit.id = 'esd-auth-edit';
    edit.textContent = '✏ EDIT_AUTO';
    edit.title = 'Editar el mensaje de autorización de esta entidad';
    copyRow.replaceChildren(...buttons, edit);
    $('esd-auth-custom').hidden = !fcAuthIsCustom(entity());
  }

  function closeEditor() {
    editor.hidden = true;
    copyRow.hidden = false;
  }

  dialog.addEventListener('esd-open', () => { closeEditor(); renderButtons(); });

  copyRow.addEventListener('click', event => {
    if (event.target.closest('#esd-auth-edit')) {
      textarea.value = fcAuthTemplate(entity());
      copyRow.hidden = true;
      editor.hidden = false;
      textarea.focus();
      return;
    }
    const button = event.target.closest('[data-auth-index]');
    if (!button) return;
    const template = fcAuthVariants(entity())[Number(button.dataset.authIndex)] || '';
    const { text, missing } = fcAuthFill(template, fcAuthFormData(entityName()));
    fcAuthCopy(text, missing.length
      ? `⚠ Autorización copiada, pero falta ${missing.join(' y ')} en el formulario (quedó XXXX)`
      : `✓ Autorización ${entityName()} copiada`);
  });

  $('esd-auth-save').addEventListener('click', () => {
    fcAuthSaveTemplate(entity(), textarea.value);
    closeEditor();
    renderButtons();
    showToast(`✓ Mensaje de autorización de ${entityName()} guardado`, 3000);
  });
  $('esd-auth-reset').addEventListener('click', () => {
    if (!confirm(`¿Volver al mensaje original de ${entityName()}? Se pierde lo editado.`)) return;
    fcAuthSaveTemplate(entity(), '');
    textarea.value = fcAuthTemplate(entity());
    renderButtons();
    showToast('↺ Mensaje original restaurado', 3000);
  });
  $('esd-auth-cancel').addEventListener('click', closeEditor);
})();
