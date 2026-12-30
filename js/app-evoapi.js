/* ============================================================
   TUFI TOOLS — app-evoapi.js
   Integración con el CRM de Evolución (EVOAPI / EVOCHAT) vía el servidor.
   - SYNC: iniciar sesión (usuario/clave + 2FA una vez). La sesión vive en pc-home.
   - Buscar cliente por número → rellena el formulario + guarda el lead_id.
   - AgendarEVOAPI: actualiza el lead (PATCH) con los datos del formulario.
   - searchevoci: trae IPS + nómina + RUC + nacimiento que ya calcula el CRM.
   - EVOCHAT: panel lateral con clientes sin responder; responder desde ahí.
   Reusa la configuración de RemoteSync (misma base + token de la API).
   ============================================================ */
'use strict';

(function initEvoApi() {
  // ── cliente HTTP contra el servidor (mismas credenciales que RemoteSync) ──
  function cfg() { try { return window.RemoteSync?.loadConfig?.() || {}; } catch { return {}; } }
  function baseUrl() {
    const c = cfg();
    if (!c.url) return null;
    if (/^https?:\/\//i.test(c.url)) return c.url.replace(/\/$/, '');
    const scheme = c.useHttps ? 'https' : 'http';
    const port = c.port ? `:${c.port}` : '';
    return `${scheme}://${c.url.replace(/\/$/, '')}${port}`;
  }

  async function evoFetch(path, { method = 'GET', body = null, timeoutMs = 75000 } = {}) {
    const base = baseUrl();
    if (!base) throw new Error('remote_not_configured');
    const headers = { 'Accept': 'application/json', 'Authorization': `Bearer ${cfg().token || ''}` };
    if (body != null) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(base + path, { method, headers, body: body != null ? JSON.stringify(body) : undefined, signal: controller.signal });
    } catch (e) {
      throw new Error(e?.name === 'AbortError' ? 'evo_timeout' : 'evo_network');
    } finally { clearTimeout(timer); }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) { const err = new Error('evo_error_' + res.status); err.status = res.status; err.data = data; throw err; }
    return data;
  }

  const EvoApi = {
    estado: () => evoFetch('/evoapi/estado', { timeoutMs: 75000 }),
    ocrIps: (image) => evoFetch('/evoapi/ocr-ips', { method: 'POST', body: { image }, timeoutMs: 120000 }),
    login: (usuario, clave) => evoFetch('/evoapi/login', { method: 'POST', body: { usuario, clave } }),
    loginCodigo: (pendiente, codigo, recordar = true) => evoFetch('/evoapi/login/codigo', { method: 'POST', body: { pendiente, codigo, recordar } }),
    logout: () => evoFetch('/evoapi/logout', { method: 'POST', body: {} }),
    cliente: (numero) => evoFetch('/evoapi/cliente/' + encodeURIComponent(numero)),
    chat: (leadId) => evoFetch('/evoapi/chat/' + encodeURIComponent(leadId)),
    leadCedula: (leadId) => evoFetch('/evoapi/lead/' + encodeURIComponent(leadId) + '/cedula'),
    pendientes: (opts = {}) => {
      const q = new URLSearchParams();
      if (opts.vista) q.set('vista', opts.vista);
      if (opts.actividad) q.set('actividad', opts.actividad);
      if (opts.q) q.set('q', opts.q);
      const qs = q.toString();
      return evoFetch('/evoapi/pendientes' + (qs ? '?' + qs : ''));
    },
    verificar: () => evoFetch('/evoapi/verificar', { timeoutMs: 75000 }),
    actualizarLead: (leadId, cambios) => evoFetch('/evoapi/lead/' + encodeURIComponent(leadId), { method: 'POST', body: { cambios } }),
    enviarMensaje: (leadId, texto, responder = null) => evoFetch('/evoapi/mensaje/' + encodeURIComponent(leadId), { method: 'POST', body: responder ? { texto, responder } : { texto } }),
    // Bot de seguimiento (Gemini) — control desde Sync
    bot: {
      estado: () => evoFetch('/evoapi/bot/estado', { timeoutMs: 75000 }),
      encender: () => evoFetch('/evoapi/bot/encender', { method: 'POST', body: {} }),
      apagar: () => evoFetch('/evoapi/bot/apagar', { method: 'POST', body: {} }),
      log: () => evoFetch('/evoapi/bot/log'),
      config: (cambios) => evoFetch('/evoapi/bot/config', { method: 'POST', body: cambios || {} }),
      ejecutar: () => evoFetch('/evoapi/bot/ejecutar', { method: 'POST', body: { confirmar: true } }),
    },
  };
  window.EvoApi = EvoApi;

  // ── estado de sesión compartido ──────────────────────────────────────────
  let sessionActive = false;
  let sessionUser = null;
  let pending2fa = null; // {pendiente}

  function notifySession() {
    window.dispatchEvent(new CustomEvent('tufi:evoapi-session', { detail: { active: sessionActive, user: sessionUser } }));
    const chatBtn = document.getElementById('evochat_button');
    if (chatBtn) chatBtn.style.display = sessionActive ? '' : 'none';
    updateFormButtons();
    renderLoginPanel();
  }

  async function refreshEstado() {
    try {
      const r = await EvoApi.estado();
      sessionActive = !!r?.activo;
      sessionUser = r?.usuario || null;
    } catch { sessionActive = false; sessionUser = null; }
    notifySession();
    return sessionActive;
  }

  // ── helpers de formulario ──────────────────────────────────────────────────
  function api() { return window.TufiFormContact || null; }
  function setField(id, value) {
    if (value == null || value === '') return;
    const el = document.getElementById(id);
    if (el) { el.value = String(value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
  }
  let activeLeadId = null;
  function setActiveLead(id) {
    activeLeadId = id != null ? String(id) : null;
    const hid = document.getElementById('fc-evo-leadid');
    if (hid) hid.value = activeLeadId || '';
    updateFormButtons();
  }

  // CRM etapa → etapa del formulario
  const CRM_TO_FORM_STAGE = {
    nuevo: 'NUEVOS', contactado: 'EN_PROCESO', seguimiento: 'OFERTA_REALIZADA',
    en_proceso: 'EN_PROCESO', aprobado: 'APROBADO', desembolsado: 'APROBADO',
    desistio: 'RECHAZADOS', rechazado: 'RECHAZADOS',
  };
  // etapa del formulario → CRM (sólo las seguras; las irreversibles se confirman aparte)
  const FORM_TO_CRM_STAGE = {
    EN_PROCESO: 'en_proceso', APROBADO: 'aprobado', OFERTA_REALIZADA: 'seguimiento', NUEVOS: 'nuevo',
    // RECHAZADOS → rechazado es irreversible en el CRM; se maneja con confirmación.
    RECHAZADOS: 'rechazado',
  };
  const IRREVERSIBLE_CRM = new Set(['rechazado', 'desembolsado', 'desistio']);

  function pick(obj, keys) {
    for (const k of keys) {
      const v = obj?.[k];
      if (v !== undefined && v !== null && String(v).trim() !== '') return v;
    }
    return '';
  }
  function digits(value) { return String(value || '').replace(/[^0-9]/g, ''); }

  // Rellena el formulario desde el objeto cliente del CRM (/clientes/:tel).
  // Tolerante al shape: busca las claves más probables.
  function fillFromCliente(cli) {
    if (!cli || typeof cli !== 'object') return false;
    const leadId = pick(cli, ['id', 'leadId', 'lead_id', 'caso', 'casoId']);
    if (leadId) setActiveLead(leadId);

    const nombres = pick(cli, ['nombres', 'nombre', 'firstName']);
    const apellidos = pick(cli, ['apellidos', 'apellido', 'lastName']);
    setField('fc-nombres', nombres);
    setField('fc-apellidos', apellidos);
    setField('fc-cedula', pick(cli, ['cedula', 'ci', 'documento']));
    setField('fc-celular', pick(cli, ['celular', 'telefono', 'whatsapp', 'wa_id', 'phone']));
    setField('fc-fechanac', (pick(cli, ['nacimiento', 'fecha_nacimiento', 'fechaNacimiento']) || '').toString().split('T')[0]);
    const etapaCrm = String(pick(cli, ['etapa']) || '').toLowerCase();
    if (etapaCrm && CRM_TO_FORM_STAGE[etapaCrm]) setField('fc-etapa', CRM_TO_FORM_STAGE[etapaCrm]);
    setField('fc-origen', pick(cli, ['origen', 'source']));
    // Entidades: si el CRM trae "Tu Financiera", copiar su monto aprobado tal cual.
    const ents = cli.entidades || cli._entidades;
    if (Array.isArray(ents)) {
      const tufi = ents.find(e => /tu\s*financiera|tufi/i.test(String(e?.entidad || e || '')));
      const aprobado = tufi && (tufi.aprobado || tufi.monto);
      if (aprobado) setField('fc-monto', aprobado);
    }
    return true;
  }

  // Autorrelleno del Form Contact al abrir un chat en EVOCHAT: si el lead YA tiene
  // cédula asignada, carga en el formulario la cédula, los datos y el número (en
  // segundo plano, sin cambiar de vista). Se hace una vez por lead.
  let lastAutoFilledLead = null;
  function autoFillFromLead(lead) {
    if (!lead || !String(lead.cedula || '').trim()) return;  // sólo si ya tiene cédula
    const id = lead.id || lead.lead_id || lead.leadId;
    if (id != null && String(id) === lastAutoFilledLead) return;  // ya rellenado para este lead
    lastAutoFilledLead = id != null ? String(id) : lastAutoFilledLead;
    const full = String(lead.nombre || lead.perfil || '').trim();
    const nombres = String(lead.cli_nombres || '').trim() || (full ? full.split(/\s+/)[0] : '');
    const apellidos = String(lead.cli_apellidos || '').trim() || (full ? full.split(/\s+/).slice(1).join(' ') : '');
    fillFromCliente({
      id,
      nombres,
      apellidos,
      cedula: lead.cedula,
      telefono: lead.telefono || lead.wa_id,
      etapa: lead.etapa,
      nacimiento: lead.cli_nacimiento,
      entidades: lead.entidades,
    });
    if (lead.cli_direccion) setField('fc-direccion', lead.cli_direccion);
    // No se guarda automáticamente: sólo se rellena. El operador revisa y usa
    // AgendarEVOAPI / Guardar cuando quiera.
    showToast('✓ Form Contact rellenado con los datos del cliente (cédula ' + esc(String(lead.cedula)) + ')', 3500);
  }

  // Rellena IPS/nómina/RUC/nacimiento desde /leads/:id/cedula (searchevoci).
  function fillFromCedulaInfo(info) {
    if (!info || typeof info !== 'object') return '';
    const notes = [];
    if (info.nacimiento) setField('fc-fechanac', String(info.nacimiento).split('T')[0]);
    const func = Array.isArray(info.funcionario) ? info.funcionario[0] : null;
    if (func) {
      setField('fc-empresa', func.institucion);
      setField('fc-cargo', func.cargo);
      if (func.monto) setField('fc-salario', new Intl.NumberFormat('es-PY').format(Number(func.monto)) + ' Gs.');
      notes.push(`🏛 Nómina: ${func.institucion || '—'} · ${func.cargo || '—'} · ${func.monto ? new Intl.NumberFormat('es-PY').format(func.monto) + ' Gs' : '—'} (${func.mes || func.anio || ''})`);
    }
    if (info.ips) {
      const est = info.ips.estado;
      const label = est === 'AC' ? 'activo cotizante' : est === 'IN' ? 'inactivo' : est === 'NO' ? 'sin IPS' : (info.ips.encontrado ? est : 'no figura');
      notes.push(`🩺 IPS: ${label}${info.ips.nombres ? ' · ' + info.ips.nombres : ''}`);
    }
    if (info.ruc && typeof info.ruc === 'object') {
      notes.push(`🧾 RUC ${info.ruc.ruc_completo || info.ruc.ruc || ''}: ${info.ruc.estado || ''}`);
    } else if (info.padron === false) {
      notes.push('🧾 RUC: no figura en el padrón');
    }
    return notes.join('\n');
  }

  // ── AgendarEVOAPI: arma los cambios y hace PATCH ───────────────────────────
  function buildCambios() {
    const api_ = api();
    const read = api_?.formRead ? api_.formRead() : {};
    const cambios = {};
    const nombres = (read['fc-nombres'] || '').trim();
    const apellidos = (read['fc-apellidos'] || '').trim();
    if (nombres) cambios.nombres = nombres;
    if (apellidos) cambios.apellidos = apellidos;
    const ci = digits(read['fc-cedula']);
    if (ci) cambios.cedula = ci;
    const formStage = read['fc-etapa'] || 'EN_PROCESO';
    const crmStage = FORM_TO_CRM_STAGE[formStage];
    if (crmStage) {
      cambios.etapa = crmStage;
      const montoDigits = digits(read['fc-monto']);
      if (crmStage === 'aprobado') {
        cambios.entidades = [{ entidad: 'Tu Financiera', aprobado: montoDigits || '', monto: '' }];
      }
    }
    return { cambios, crmStage, formStage };
  }

  async function agendar() {
    if (!activeLeadId) { showToast('⚠ Primero buscá el cliente por número (EVOAPI)'); return; }
    if (!sessionActive) { showToast('⚠ Iniciá sesión en EVOAPI (pestaña Sync)'); return; }
    const { cambios, crmStage } = buildCambios();
    if (!Object.keys(cambios).length) { showToast('⚠ No hay datos para enviar'); return; }
    const resumen = [
      cambios.nombres ? `Nombre: ${cambios.nombres} ${cambios.apellidos || ''}`.trim() : null,
      cambios.cedula ? `Cédula: ${cambios.cedula}` : null,
      cambios.etapa ? `Etapa: ${cambios.etapa}` : null,
      cambios.entidades ? `Entidad: Tu Financiera (aprobado ${cambios.entidades[0].aprobado || '—'})` : null,
    ].filter(Boolean).join('\n');
    let warn = '';
    if (crmStage && IRREVERSIBLE_CRM.has(crmStage)) warn = `\n\n⚠ La etapa "${crmStage}" es IRREVERSIBLE en el CRM.`;
    const ok = window.Swal
      ? await window.Swal.confirm(`AgendarEVOAPI — lead ${activeLeadId}\n\n${resumen}${warn}\n\n¿Enviar al CRM?`)
      : confirm(`AgendarEVOAPI — lead ${activeLeadId}\n${resumen}${warn}\n¿Enviar?`);
    if (!ok) return;
    try {
      await EvoApi.actualizarLead(activeLeadId, cambios);
      showToast('✓ Lead actualizado en el CRM');
    } catch (e) {
      if (e.status === 401) { sessionActive = false; notifySession(); showToast('⚠ Sesión del CRM vencida: iniciá sesión de nuevo'); }
      else showToast('⚠ No se pudo actualizar: ' + (e?.data?.message || e.message));
    }
  }

  async function searchEvoCi() {
    if (!activeLeadId) { showToast('⚠ Primero buscá el cliente por número (EVOAPI)'); return; }
    try {
      showToast('Consultando IPS/nómina/RUC del CRM…', 2500);
      const info = await EvoApi.leadCedula(activeLeadId);
      const notes = fillFromCedulaInfo(info);
      showToast('✓ Datos del CRM cargados' + (notes ? '\n' + notes : ''), 7000);
    } catch (e) {
      if (e.status === 401) { sessionActive = false; notifySession(); }
      showToast('⚠ No se pudo consultar: ' + (e?.data?.message || e.message));
    }
  }

  async function buscarPorNumero(numero) {
    const num = digits(numero);
    if (num.length < 4) { showToast('⚠ Ingresá un número válido'); return; }
    try {
      showToast('Buscando cliente en el CRM…', 2500);
      const r = await EvoApi.cliente(num);
      const cli = r?.cliente;
      if (!cli) { showToast('No hay cliente con ese número en el CRM'); return; }
      fillFromCliente(cli);
      try { const api_ = api(); if (api_?.saveCurrentClient) api_.saveCurrentClient({ silent: true }); } catch {}
      // Mostrar el JSON crudo para verificar el mapeo.
      const pre = document.getElementById('fc-lookup-json');
      const dlg = document.getElementById('fc-lookup-json-dialog');
      if (pre && dlg) { pre.textContent = JSON.stringify(cli, null, 2); }
      showToast('✓ Cliente cargado' + (activeLeadId ? ` (lead ${activeLeadId})` : ''));
      // Ir al formulario
      document.querySelector('.nav-btn[data-view="formcontact"]')?.click();
    } catch (e) {
      if (e.status === 401) { sessionActive = false; notifySession(); showToast('⚠ Iniciá sesión en EVOAPI'); }
      else showToast('⚠ No se pudo buscar: ' + (e?.data?.message || e.message));
    }
  }

  // ── UI: panel de login en SYNC ─────────────────────────────────────────────
  function ensureLoginPanel() {
    const view = document.getElementById('view-sync');
    if (!view || document.getElementById('evoapi-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'evoapi-panel';
    panel.className = 'sync-container';
    panel.style.cssText = 'margin-top:10px;padding:14px;border:1px solid #d8d8d8;border-radius:8px;background:#fafafa';
    panel.innerHTML = `
      <h3 style="margin:0 0 6px 0">EVOAPI — CRM Evolución</h3>
      <div id="evoapi-status" style="font-size:13px;color:#555;margin-bottom:10px">Sesión: sin comprobar</div>
      <div id="evoapi-login-form" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
        <input id="evoapi-user" type="text" autocomplete="username" placeholder="Usuario" style="flex:1;min-width:140px;padding:8px;border:1px solid #ccc;border-radius:4px">
        <input id="evoapi-pass" type="password" autocomplete="current-password" placeholder="Contraseña" style="flex:1;min-width:140px;padding:8px;border:1px solid #ccc;border-radius:4px">
        <input id="evoapi-2fa" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="Código 2FA" style="width:120px;padding:8px;border:1px solid #ccc;border-radius:4px;display:none">
        <button id="evoapi-login-btn" class="btn btn-primary" type="button">Iniciar sesión</button>
        <button id="evoapi-logout-btn" class="btn btn-ghost" type="button" style="display:none">Cerrar sesión</button>
      </div>
      <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <input id="evoapi-numero" type="text" inputmode="numeric" placeholder="Buscar cliente por número (ej: 595971116925)" style="flex:1;min-width:220px;padding:8px;border:1px solid #ccc;border-radius:4px">
        <button id="evoapi-buscar-btn" class="btn btn-secondary" type="button">Buscar y rellenar</button>
      </div>
      <div style="font-size:12px;color:#888;margin-top:6px">La sesión se guarda en pc-home; el 2FA se pide una sola vez (dispositivo de confianza ~30 días).</div>`;
    const header = view.querySelector('.view-header');
    if (header && header.parentNode) header.parentNode.insertBefore(panel, header.nextSibling);
    else view.appendChild(panel);

    document.getElementById('evoapi-login-btn').addEventListener('click', doLogin);
    document.getElementById('evoapi-logout-btn').addEventListener('click', async () => { try { await EvoApi.logout(); } catch {} pending2fa = null; await refreshEstado(); showToast('Sesión EVOAPI cerrada'); });
    document.getElementById('evoapi-buscar-btn').addEventListener('click', () => buscarPorNumero(document.getElementById('evoapi-numero').value));
    document.getElementById('evoapi-numero').addEventListener('keydown', e => { if (e.key === 'Enter') buscarPorNumero(e.target.value); });
  }

  function renderLoginPanel() {
    const status = document.getElementById('evoapi-status');
    if (status) status.textContent = sessionActive
      ? `Sesión: ✓ activa${sessionUser?.nombre ? ' (' + sessionUser.nombre + ')' : ''}`
      : (pending2fa ? 'Sesión: falta el código 2FA' : 'Sesión: sin iniciar');
    const twofa = document.getElementById('evoapi-2fa');
    const loginBtn = document.getElementById('evoapi-login-btn');
    const logoutBtn = document.getElementById('evoapi-logout-btn');
    if (twofa) twofa.style.display = pending2fa ? '' : 'none';
    if (loginBtn) loginBtn.textContent = pending2fa ? 'Confirmar código' : (sessionActive ? 'Re-login' : 'Iniciar sesión');
    if (logoutBtn) logoutBtn.style.display = sessionActive ? '' : 'none';
  }

  async function doLogin() {
    const user = document.getElementById('evoapi-user')?.value.trim();
    const pass = document.getElementById('evoapi-pass')?.value || '';
    const code = document.getElementById('evoapi-2fa')?.value.trim();
    try {
      if (pending2fa) {
        if (!code) { showToast('⚠ Ingresá el código 2FA'); return; }
        await EvoApi.loginCodigo(pending2fa.pendiente, code);
        pending2fa = null;
        showToast('✓ 2FA confirmado');
      } else {
        if (!user || !pass) { showToast('⚠ Usuario y contraseña'); return; }
        const r = await EvoApi.login(user, pass);
        if (r?.needs_2fa) { pending2fa = { pendiente: r.pendiente }; renderLoginPanel(); showToast('Ingresá el código de Google Authenticator'); return; }
        showToast('✓ Sesión iniciada');
      }
      const pf = document.getElementById('evoapi-pass'); if (pf) pf.value = '';
      await refreshEstado();
    } catch (e) {
      showToast('⚠ Login: ' + (e?.data?.message || e?.data?.error || e.message));
    }
  }

  // ── UI: panel del bot de seguimiento (Gemini) en Sync ─────────────────────
  const BOT_TEXTAREAS = [
    ['texto_saludo', 'Saludo (pide cédula)'],
    ['texto_saludo_recordatorio', 'Recordatorio del saludo'],
    ['texto_saludo_verifico', 'Saludo si ya dio la cédula (“…un momento te verifico”)'],
    ['texto_requisitos_tufi', 'Requisitos TU FINANCIERA (tras el monto)'],
    ['texto_requisitos_serfin', 'Requisitos SERFIN (tras el monto)'],
    ['texto_serfin_sin_liquidacion', 'SERFIN: aclaración si no hay liquidación'],
    ['texto_informal_factura', 'Informal (sin IPS/nómina/RUC): pregunta factura legal'],
    ['persona_bot', 'Persona / instrucciones del bot'],
    ['texto_autorizacion', 'Texto de autorización (usa [NOMBRE])'],
    ['texto_cierre', 'Mensaje de cierre'],
  ];
  const BOT_NUMS = [
    ['intervalo_seg', 'Intervalo (seg)'],
    ['saludo_max_reintentos', 'Máx. reintentos'],
    ['saludo_reintento_horas', 'Horas entre reintentos'],
    ['debounce_datos_seg', 'Espera datos antes de verificar (seg)'],
  ];

  function ensureBotPanel() {
    const view = document.getElementById('view-sync');
    if (!view || document.getElementById('evoapi-bot-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'evoapi-bot-panel';
    panel.className = 'sync-container';
    panel.style.cssText = 'margin-top:12px;padding:14px;border:1px solid #d8d8d8;border-radius:8px;background:#fafafa';
    panel.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <h3 style="margin:0">🤖 Bot de seguimiento (Gemini)</h3>
        <div style="display:flex;gap:8px">
          <button id="bot-toggle" class="btn btn-primary" type="button">Encender</button>
          <button id="bot-run" class="btn btn-secondary" type="button" title="Corre un ciclo ahora (envía mensajes reales)">Ejecutar ciclo</button>
        </div>
      </div>
      <div id="bot-status" style="font-size:13px;color:#555;margin:8px 0">Estado: sin comprobar</div>
      <details style="margin-top:6px">
        <summary style="cursor:pointer;font-size:13px;color:#444">Ajustes y textos</summary>
        <div id="bot-config" style="display:flex;flex-direction:column;gap:8px;margin-top:10px">
          <label style="display:flex;align-items:center;gap:8px;font-size:13px">
            <input type="checkbox" id="bot-solo_tufi"> Trabajar a fondo sólo clientes TU FINANCIERA
          </label>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${BOT_NUMS.map(([k, lbl]) => `<label style="font-size:12px;color:#666;display:flex;flex-direction:column;gap:2px">${lbl}
              <input type="number" id="bot-${k}" min="0" style="width:120px;padding:6px;border:1px solid #ccc;border-radius:4px"></label>`).join('')}
          </div>
          ${BOT_TEXTAREAS.map(([k, lbl]) => `<label style="font-size:12px;color:#666;display:flex;flex-direction:column;gap:2px">${lbl}
            <textarea id="bot-${k}" rows="3" style="padding:6px;border:1px solid #ccc;border-radius:4px;resize:vertical;font:inherit;font-size:12.5px"></textarea></label>`).join('')}
          <div style="display:flex;gap:8px">
            <button id="bot-save" class="btn btn-primary btn-sm" type="button">Guardar ajustes</button>
            <button id="bot-log-refresh" class="btn btn-secondary btn-sm" type="button">Ver actividad</button>
          </div>
          <div id="bot-log" style="font-size:12px;color:#555;max-height:200px;overflow:auto;border-top:1px dashed #ddd;padding-top:8px"></div>
        </div>
      </details>`;
    const after = document.getElementById('evoapi-panel');
    if (after && after.parentNode) after.parentNode.insertBefore(panel, after.nextSibling);
    else view.appendChild(panel);

    document.getElementById('bot-toggle').addEventListener('click', toggleBot);
    document.getElementById('bot-run').addEventListener('click', runBot);
    document.getElementById('bot-save').addEventListener('click', saveBotConfig);
    document.getElementById('bot-log-refresh').addEventListener('click', loadBotLog);
    loadBotEstado();
  }

  let botEnabled = false;
  function renderBotEstado(d) {
    botEnabled = !!d.enabled;
    const st = document.getElementById('bot-status');
    const btn = document.getElementById('bot-toggle');
    if (btn) { btn.textContent = botEnabled ? 'Apagar' : 'Encender'; btn.className = 'btn ' + (botEnabled ? 'btn-ghost' : 'btn-primary'); }
    if (st) {
      const g = d.gemini || {};
      const err = d.last_error ? ` · ⚠ ${esc(d.last_error)}` : '';
      st.innerHTML = `Estado: <b style="color:${botEnabled ? '#2e7d32' : '#b71c1c'}">${botEnabled ? 'ENCENDIDO' : 'apagado'}</b>`
        + ` · hilo: ${d.running ? 'activo' : 'detenido'}`
        + ` · tokens Gemini: ${g.disponibles ?? '?'}/${g.tokens ?? '?'}`
        + (d.stats ? ` · leads: ${d.stats.leads_tocados ?? 0}, mensajes: ${d.stats.mensajes_enviados ?? 0}` : '')
        + err;
    }
    const cfg = d.config || {};
    const tufi = document.getElementById('bot-solo_tufi'); if (tufi) tufi.checked = (cfg.solo_tufi === '1');
    [...BOT_NUMS, ...BOT_TEXTAREAS].forEach(([k]) => { const el = document.getElementById('bot-' + k); if (el && cfg[k] != null) el.value = cfg[k]; });
  }

  async function loadBotEstado() {
    try { renderBotEstado(await EvoApi.bot.estado()); }
    catch (e) { const st = document.getElementById('bot-status'); if (st) st.textContent = 'Estado: no disponible (' + (e?.data?.error || e.message) + ')'; }
  }

  async function toggleBot() {
    const btn = document.getElementById('bot-toggle'); if (btn) btn.disabled = true;
    try {
      const d = botEnabled ? await EvoApi.bot.apagar() : await EvoApi.bot.encender();
      renderBotEstado(d);
      showToast(botEnabled ? '🤖 Bot encendido — corriendo primer ciclo…' : '🤖 Bot apagado');
    } catch (e) { showToast('⚠ ' + (e?.data?.error || e.message)); }
    finally { if (btn) btn.disabled = false; }
  }

  async function runBot() {
    if (!confirm('Correr un ciclo del bot AHORA. Puede enviar mensajes reales a clientes en ventana gratis. ¿Seguir?')) return;
    const btn = document.getElementById('bot-run'); if (btn) { btn.disabled = true; btn.textContent = 'Ejecutando…'; }
    try {
      const r = await EvoApi.bot.ejecutar();
      const res = r.resumen || {};
      showToast(`✓ Ciclo: ${res.revisados ?? 0} revisados, ${res.acciones ?? 0} acciones`);
      if (r.estado) renderBotEstado(r.estado);
      loadBotLog();
    } catch (e) { showToast('⚠ ' + (e?.data?.message || e?.data?.error || e.message)); }
    finally { if (btn) { btn.disabled = false; btn.textContent = 'Ejecutar ciclo'; } }
  }

  async function saveBotConfig() {
    const cambios = {};
    const tufi = document.getElementById('bot-solo_tufi'); if (tufi) cambios.solo_tufi = tufi.checked ? '1' : '0';
    [...BOT_NUMS, ...BOT_TEXTAREAS].forEach(([k]) => { const el = document.getElementById('bot-' + k); if (el) cambios[k] = el.value; });
    try { await EvoApi.bot.config(cambios); showToast('✓ Ajustes guardados'); loadBotEstado(); }
    catch (e) { showToast('⚠ ' + (e?.data?.error || e.message)); }
  }

  async function loadBotLog() {
    const box = document.getElementById('bot-log'); if (!box) return;
    box.innerHTML = 'Cargando…';
    try {
      const r = await EvoApi.bot.log();
      const items = Array.isArray(r.log) ? r.log : [];
      box.innerHTML = items.length
        ? items.map(l => `<div>${esc(new Date((l.ts || 0) * 1000).toLocaleString())} · <b>${esc(l.accion)}</b>${l.lead_id ? ' · lead ' + esc(l.lead_id) : ''} ${esc(l.detalle || '')}</div>`).join('')
        : '<div style="color:#888">Sin actividad.</div>';
    } catch (e) { box.innerHTML = 'No se pudo cargar: ' + esc(e?.data?.error || e.message); }
  }

  // ── UI: botones AgendarEVOAPI / searchevoci en el formulario ───────────────
  function ensureFormButtons() {
    const footer = document.querySelector('#view-formcontact .form-footer .form-footer-right') || document.querySelector('.form-footer .form-footer-right');
    if (!footer || document.getElementById('fc-agendar-evoapi')) return;
    // hidden input para el lead activo
    if (!document.getElementById('fc-evo-leadid')) {
      const hid = document.createElement('input'); hid.type = 'hidden'; hid.id = 'fc-evo-leadid';
      footer.appendChild(hid);
    }
    const sc = document.createElement('button');
    sc.id = 'fc-search-evoci'; sc.type = 'button'; sc.className = 'btn btn-secondary'; sc.textContent = 'searchevoci';
    sc.title = 'Traer IPS + nómina + RUC + nacimiento del CRM para este lead';
    sc.style.display = 'none';
    sc.addEventListener('click', searchEvoCi);
    const ag = document.createElement('button');
    ag.id = 'fc-agendar-evoapi'; ag.type = 'button'; ag.className = 'btn btn-primary'; ag.textContent = 'AgendarEVOAPI';
    ag.title = 'Actualizar el lead del cliente en el CRM con estos datos';
    ag.style.display = 'none';
    ag.addEventListener('click', agendar);
    footer.appendChild(sc);
    footer.appendChild(ag);
  }

  function updateFormButtons() {
    const show = sessionActive;
    const ag = document.getElementById('fc-agendar-evoapi');
    const sc = document.getElementById('fc-search-evoci');
    if (ag) ag.style.display = (show && activeLeadId) ? '' : 'none';
    if (sc) sc.style.display = (show && activeLeadId) ? '' : 'none';
  }

  // ── UI: EVOCHAT (panel lateral + chat) ─────────────────────────────────────
  function activateView(name) {
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === name));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
    const main = document.getElementById('mainContent'); if (main) main.scrollTop = 0;
  }

  let evochatCurrent = null; // lead id abierto
  let evochatLead = null;    // datos del lead abierto (para cédula/seguimiento)

  // ── Seguimiento: conversaciones fijadas localmente, siguen en la lista de
  //    EVOCHAT aunque ya se haya respondido (persisten en localStorage). ─────
  const SEG_KEY = 'tufi_evochat_seguimiento';
  function segStore() {
    try { const o = JSON.parse(localStorage.getItem(SEG_KEY) || '{}'); return (o && typeof o === 'object') ? o : {}; }
    catch { return {}; }
  }
  function segSave(o) { try { localStorage.setItem(SEG_KEY, JSON.stringify(o)); } catch {} }
  function segHas(id) { return !!segStore()[String(id)]; }
  function segSet(conv) {
    const o = segStore(); const id = String(convId(conv));
    o[id] = { id, nombre: convName(conv), telefono: conv.telefono || conv.wa_id || '', etapa: conv.etapa || '' };
    segSave(o);
  }
  function segDel(id) { const o = segStore(); delete o[String(id)]; segSave(o); }

  // ── Respuestas automáticas: plantillas con /comando y campos [CI] [FNAME] [NAME] ──
  const RESP_KEY = 'tufi_evochat_respuestas';
  const RESP_DEFAULT = [
    { cmd: 'saludo', texto: 'Hola [FNAME]! 👋 Gracias por escribirnos. ¿En qué te puedo ayudar?' },
  ];
  function respStore() {
    try { const a = JSON.parse(localStorage.getItem(RESP_KEY) || 'null'); return Array.isArray(a) ? a : RESP_DEFAULT.slice(); }
    catch { return RESP_DEFAULT.slice(); }
  }
  function respSave(a) { try { localStorage.setItem(RESP_KEY, JSON.stringify(a)); } catch {} }
  function cleanCmd(s) { return String(s || '').trim().toLowerCase().replace(/^\//, '').replace(/[^a-z0-9_-]/g, ''); }

  // Reemplaza [CI] [FNAME] [NAME] con los datos del lead; si falta el dato,
  // deja el token visible para completarlo a mano.
  function fillTemplate(texto, lead) {
    const nombre = String(lead?.nombre || lead?.nombre_cliente || '').trim();
    const fname = nombre ? nombre.split(/\s+/)[0] : '';
    const ci = lead?.cedula || lead?.ci || '';
    return String(texto || '')
      .replace(/\[FNAME\]/gi, fname || '[FNAME]')
      .replace(/\[NAME\]/gi, nombre || '[NAME]')
      .replace(/\[CI\]/gi, ci ? String(ci) : '[CI]');
  }

  // La estructura (sección #view-evochat con lista/chat/ficha) vive estática en
  // index.html. Acá sólo cableamos los eventos una sola vez.
  function ensureEvochatView() {
    const view = document.getElementById('view-evochat');
    if (!view || view._evoWired) return;
    view._evoWired = true;
    document.getElementById('evochat-refresh')?.addEventListener('click', loadEvochat);
    document.getElementById('evochat-q')?.addEventListener('input', renderEvochatItems);
    document.getElementById('evochat-f-pendientes')?.addEventListener('click', () => setEvochatModo('pendientes'));
    document.getElementById('evochat-f-verificar')?.addEventListener('click', () => setEvochatModo('verificar'));
    document.getElementById('evochat-send')?.addEventListener('click', sendReply);
    document.getElementById('evochat-seguimiento')?.addEventListener('click', toggleSeguimiento);
    document.getElementById('evochat-rech-informal')?.addEventListener('click', rechInformal);
    const ta = document.getElementById('evochat-text');
    if (ta) {
      ta.addEventListener('input', onComposerInput);
      ta.addEventListener('keydown', onComposerKeydown);
      ta.addEventListener('blur', () => setTimeout(hideCmdMenu, 150));
    }
  }

  // ── Menú de comandos en el redactor ───────────────────────────────────────
  let cmdActive = -1, cmdMatches = [];
  function hideCmdMenu() { const m = document.getElementById('evochat-cmd-menu'); if (m) { m.hidden = true; m.innerHTML = ''; } cmdActive = -1; cmdMatches = []; }

  function onComposerInput(e) {
    const val = e.target.value;
    const m = /^\/([a-z0-9_-]*)$/i.exec(val.trim());
    if (!m) return hideCmdMenu();
    const q = cleanCmd(m[1]);
    cmdMatches = respStore().filter(r => !q || cleanCmd(r.cmd).startsWith(q));
    renderCmdMenu();
  }

  function renderCmdMenu() {
    const box = document.getElementById('evochat-cmd-menu');
    if (!box) return;
    if (!cmdMatches.length) { box.innerHTML = '<div class="evo-cmd-empty">Sin respuestas. Creá una en "Respuestas automáticas".</div>'; box.hidden = false; return; }
    if (cmdActive < 0 || cmdActive >= cmdMatches.length) cmdActive = 0;
    box.innerHTML = cmdMatches.map((r, i) => `
      <div class="evo-cmd-item${i === cmdActive ? ' active' : ''}" data-i="${i}">
        <div class="evo-cmd-item-cmd">/${esc(cleanCmd(r.cmd))}</div>
        <div class="evo-cmd-item-prev">${esc(fillTemplate(r.texto, evochatLead))}</div>
      </div>`).join('');
    box.hidden = false;
    box.querySelectorAll('.evo-cmd-item').forEach(el =>
      el.addEventListener('mousedown', ev => { ev.preventDefault(); pickCmd(Number(el.dataset.i)); }));
  }

  function pickCmd(i) {
    const r = cmdMatches[i];
    if (!r) return;
    const ta = document.getElementById('evochat-text');
    if (ta) { ta.value = fillTemplate(r.texto, evochatLead); ta.focus(); }
    hideCmdMenu();
  }

  function onComposerKeydown(e) {
    const menu = document.getElementById('evochat-cmd-menu');
    const open = menu && !menu.hidden && cmdMatches.length;
    if (open) {
      if (e.key === 'ArrowDown') { e.preventDefault(); cmdActive = (cmdActive + 1) % cmdMatches.length; renderCmdMenu(); return; }
      if (e.key === 'ArrowUp')   { e.preventDefault(); cmdActive = (cmdActive - 1 + cmdMatches.length) % cmdMatches.length; renderCmdMenu(); return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); pickCmd(cmdActive); return; }
      if (e.key === 'Escape') { e.preventDefault(); hideCmdMenu(); return; }
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendReply(); }
  }

  let pendientesCache = [];
  let evochatModo = 'pendientes'; // 'pendientes' | 'verificar'
  function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function initial(s) { const t = String(s ?? '').trim(); return t ? t[0] : '?'; }

  // Carga la lista según el modo activo (sin responder / verificar).
  async function loadEvochat() {
    const box = document.getElementById('evochat-items');
    if (box) box.innerHTML = '<div class="evo-empty">Cargando…</div>';
    try {
      const r = evochatModo === 'verificar'
        ? await EvoApi.verificar()
        : await EvoApi.pendientes({ actividad: 'sin_respuesta' });
      pendientesCache = Array.isArray(r?.conversaciones) ? r.conversaciones : [];
      renderEvochatItems();
    } catch (e) {
      if (box) box.innerHTML = `<div class="evo-empty" style="color:#c0392b">No se pudo cargar: ${esc(e?.data?.message || e.message)}</div>`;
    }
  }
  const loadPendientes = loadEvochat; // alias (compatibilidad)

  function setEvochatModo(modo) {
    evochatModo = (modo === 'verificar') ? 'verificar' : 'pendientes';
    document.querySelectorAll('.evo-filtro').forEach(b =>
      b.classList.toggle('active', b.dataset.modo === evochatModo));
    loadEvochat();
  }

  function convName(c) { return c.nombre || c.nombre_cliente || c.telefono || c.wa_id || ('lead ' + (c.id || c.leadId || '')); }
  function convText(c) { return c.ultimo_texto || c.ultimoMensajeTexto || c.preview || ''; }
  function convId(c) { return c.id || c.leadId || c.lead_id; }

  function renderEvochatItems() {
    const box = document.getElementById('evochat-items');
    if (!box) return;
    const q = (document.getElementById('evochat-q')?.value || '').toLowerCase().trim();
    const verificarMode = evochatModo === 'verificar';
    // En "sin responder" sumamos las conversaciones en seguimiento que no estén en la
    // lista; en "verificar" mostramos sólo las que devuelve el endpoint.
    let all = pendientesCache;
    if (!verificarMode) {
      const seg = segStore();
      const presentes = new Set(pendientesCache.map(c => String(convId(c))));
      const extra = Object.values(seg).filter(s => !presentes.has(String(s.id)));
      all = pendientesCache.concat(extra);
    }
    const items = all.filter(c => !q || `${convName(c)} ${convText(c)}`.toLowerCase().includes(q));
    if (!items.length) {
      box.innerHTML = `<div class="evo-empty">${verificarMode
        ? 'Nadie quedó esperando en “un momento te verifico”. 👌'
        : 'Sin clientes sin responder.'}</div>`;
      return;
    }
    box.innerHTML = items.map(c => {
      const id = convId(c);
      const name = convName(c);
      const enSeg = segHas(id);
      return `<div class="evo-item${String(id) === evochatCurrent ? ' active' : ''}" data-id="${esc(id)}">
        <div class="evo-avatar">${esc(initial(name))}</div>
        <div class="evo-item-main">
          <div class="evo-item-name">${enSeg ? '★ ' : ''}${esc(name)}</div>
          <div class="evo-item-text">${esc(convText(c))}</div>
          ${c.etapa ? `<span class="evo-item-etapa">${esc(c.etapa)}</span>` : ''}
          ${verificarMode ? '<span class="evo-chip evo-chip-verif">⏳ verificar</span>' : ''}
          ${enSeg ? '<span class="evo-chip evo-chip-seg">seguimiento</span>' : ''}
        </div>
      </div>`;
    }).join('');
    box.querySelectorAll('.evo-item').forEach(el => el.addEventListener('click', () => openChat(el.dataset.id)));
  }

  function renderFicha(lead) {
    const box = document.getElementById('evochat-ficha');
    if (!box) return;
    const rows = [
      ['Nombre', lead.nombre || lead.nombre_cliente],
      ['Teléfono', lead.telefono || lead.wa_id],
      ['Cédula', lead.cedula || lead.ci],
      ['Etapa', lead.etapa],
      ['Empresa', lead.empresa || lead.empleador],
    ].filter(([, v]) => v);
    box.innerHTML = `<div class="evo-ficha-head">Ficha</div>
      <div class="evo-ficha-body">${
        rows.length
          ? rows.map(([k, v]) => `<div class="evo-ficha-row"><span class="evo-ficha-k">${esc(k)}</span><span class="evo-ficha-v">${esc(v)}</span></div>`).join('')
          : '<div class="evo-ficha-empty">Sin datos del cliente</div>'
      }</div>`;
  }

  function updateChatActions() {
    const open = !!evochatCurrent;
    const seg = document.getElementById('evochat-seguimiento');
    const rech = document.getElementById('evochat-rech-informal');
    if (seg) { seg.disabled = !open; seg.classList.toggle('active', open && segHas(evochatCurrent)); seg.textContent = (open && segHas(evochatCurrent)) ? '★ En seguimiento' : '★ Seguimiento'; }
    if (rech) rech.disabled = !open;
  }

  async function openChat(leadId) {
    evochatCurrent = String(leadId);
    const head = document.getElementById('evochat-chat-head');
    const msgs = document.getElementById('evochat-msgs');
    const sendBtn = document.getElementById('evochat-send');
    document.querySelectorAll('#evochat-items .evo-item').forEach(el =>
      el.classList.toggle('active', el.dataset.id === evochatCurrent));
    if (msgs) msgs.innerHTML = '<div class="evo-msgs-center">Cargando chat…</div>';
    try {
      const r = await EvoApi.chat(leadId);
      const lead = r?.lead || {};
      evochatLead = lead;
      updateChatActions();
      const name = lead.nombre || lead.telefono || ('lead ' + leadId);
      if (head) head.innerHTML = `<div class="evo-avatar">${esc(initial(name))}</div>
        <div class="evo-chat-head-info">
          <span class="evo-chat-head-name">${esc(name)}</span>
          ${lead.telefono ? `<span class="evo-chat-head-sub">${esc(lead.telefono)}</span>` : ''}
        </div>`;
      renderFicha(lead);
      autoFillFromLead(lead);  // si el lead ya tiene cédula, rellena el Form Contact
      const list = Array.isArray(r?.mensajes) ? r.mensajes.slice(-40) : [];
      if (msgs) msgs.innerHTML = list.map(m => {
        const out = (m.dir || m.direccion) === 'out';
        return `<div class="evo-bubble ${out ? 'evo-bubble-out' : 'evo-bubble-in'}">
          <div>${esc(m.texto || m.text || '')}</div>
          <div class="evo-bubble-time">${esc((m.fecha || '').toString().replace('T', ' ').slice(0, 16))}</div>
        </div>`;
      }).join('') || '<div class="evo-msgs-center">Sin mensajes.</div>';
      if (msgs) msgs.scrollTop = msgs.scrollHeight;
      if (sendBtn) sendBtn.disabled = false;
    } catch (e) {
      if (msgs) msgs.innerHTML = `<div class="evo-msgs-center" style="color:#c0392b">No se pudo abrir: ${esc(e?.data?.message || e.message)}</div>`;
    }
  }

  async function sendReply() {
    const text = (document.getElementById('evochat-text')?.value || '').trim();
    if (!evochatCurrent) { showToast('⚠ Elegí un cliente'); return; }
    if (!text) { showToast('⚠ Escribí un mensaje'); return; }
    const btn = document.getElementById('evochat-send');
    if (btn) btn.disabled = true;
    try {
      await EvoApi.enviarMensaje(evochatCurrent, text);
      const ta = document.getElementById('evochat-text'); if (ta) ta.value = '';
      showToast('✓ Mensaje enviado');
      await openChat(evochatCurrent);
    } catch (e) {
      showToast('⚠ No se pudo enviar: ' + (e?.data?.message || e.message));
    } finally { if (btn) btn.disabled = false; }
  }

  // Fija/quita la conversación abierta del seguimiento (queda en la lista de
  // EVOCHAT aunque ya se haya respondido).
  function toggleSeguimiento() {
    if (!evochatCurrent) { showToast('⚠ Elegí un cliente'); return; }
    if (segHas(evochatCurrent)) {
      segDel(evochatCurrent);
      showToast('Quitado de seguimiento');
    } else {
      const base = evochatLead && convId(evochatLead) ? evochatLead : { id: evochatCurrent };
      segSet(base);
      showToast('★ En seguimiento — queda fijado en EVOCHAT');
    }
    updateChatActions();
    renderEvochatItems();
  }

  // Marca el lead abierto como Rechazado con motivo "Informal".
  async function rechInformal() {
    if (!evochatCurrent) { showToast('⚠ Elegí un cliente'); return; }
    if (!sessionActive) { showToast('⚠ Iniciá sesión en EVOAPI (pestaña Sync)'); return; }
    const nombre = (evochatLead && (evochatLead.nombre || evochatLead.telefono)) || ('lead ' + evochatCurrent);
    if (!confirm(`¿Marcar a "${nombre}" como RECHAZADO (motivo: Informal)?\nEsta acción no se puede deshacer en el CRM.`)) return;
    const btn = document.getElementById('evochat-rech-informal');
    if (btn) { btn.disabled = true; btn.textContent = 'Rechazando…'; }
    const cambios = { etapa: 'rechazado', entidades: [], motivo: 'Informal', motivo_nota: '' };
    const ced = evochatLead && (evochatLead.cedula || evochatLead.ci);
    if (ced) cambios.cedula = String(ced);
    try {
      await EvoApi.actualizarLead(evochatCurrent, cambios);
      showToast('✓ Lead marcado como Rechazado (Informal)');
      segDel(evochatCurrent);
      pendientesCache = pendientesCache.filter(c => String(convId(c)) !== String(evochatCurrent));
      renderEvochatItems();
    } catch (e) {
      if (e.status === 401) { sessionActive = false; notifySession(); showToast('⚠ Sesión del CRM vencida: iniciá sesión de nuevo'); }
      else showToast('⚠ No se pudo rechazar: ' + (e?.data?.message || e.message));
    } finally { if (btn) { btn.textContent = 'Rech informal'; } updateChatActions(); }
  }

  // ── Modal: administrar respuestas automáticas ────────────────────────────
  function openRespuestasModal() {
    let ov = document.getElementById('evochat-resp-modal');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'evochat-resp-modal'; ov.className = 'evo-modal-ov'; ov.hidden = true;
      document.body.appendChild(ov);
      ov.addEventListener('mousedown', e => { if (e.target === ov) ov.hidden = true; });
    }
    renderRespModal(ov);
    ov.hidden = false;
  }

  function renderRespModal(ov) {
    const list = respStore();
    ov.innerHTML = `
      <div class="evo-modal">
        <div class="evo-modal-head">
          <h3>💬 Respuestas automáticas</h3>
          <button type="button" class="evo-modal-x" data-x>×</button>
        </div>
        <div class="evo-modal-body">
          <div class="evo-modal-hint">En el chat tipeá <code>/comando</code> para elegir una respuesta. Campos que se completan solos con los datos del cliente: <code>[CI]</code> cédula · <code>[FNAME]</code> primer nombre · <code>[NAME]</code> nombre completo.</div>
          <div class="evo-rt-list">
            ${list.length ? list.map((r, i) => `
              <div class="evo-rt" data-i="${i}">
                <div class="evo-rt-top">
                  <span class="evo-rt-cmd">/${esc(cleanCmd(r.cmd))}</span>
                  <button type="button" class="evo-rt-del" data-del="${i}">Eliminar</button>
                </div>
                <textarea class="evo-rt-txt" data-txt="${i}">${esc(r.texto)}</textarea>
              </div>`).join('') : '<div class="evo-cmd-empty">Todavía no hay respuestas.</div>'}
          </div>
          <div class="evo-rt-new">
            <input type="text" class="evo-rt-new-cmd" placeholder="comando (ej: saludo)" maxlength="24">
            <input type="text" class="evo-rt-new-txt" placeholder="Mensaje con [FNAME], [NAME] o [CI]…">
            <button type="button" class="btn btn-primary btn-sm" data-add>Agregar</button>
          </div>
        </div>
      </div>`;

    ov.querySelector('[data-x]').addEventListener('click', () => { ov.hidden = true; });
    // Guardar ediciones de texto al perder foco
    ov.querySelectorAll('.evo-rt-txt').forEach(ta => ta.addEventListener('change', () => {
      const i = Number(ta.dataset.txt); const a = respStore();
      if (a[i]) { a[i].texto = ta.value; respSave(a); }
    }));
    ov.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => {
      const i = Number(b.dataset.del); const a = respStore(); a.splice(i, 1); respSave(a); renderRespModal(ov);
    }));
    ov.querySelector('[data-add]').addEventListener('click', () => {
      const cmd = cleanCmd(ov.querySelector('.evo-rt-new-cmd').value);
      const texto = ov.querySelector('.evo-rt-new-txt').value.trim();
      if (!cmd) { showToast('⚠ Poné un nombre de comando'); return; }
      if (!texto) { showToast('⚠ Poné el texto de la respuesta'); return; }
      const a = respStore();
      const ex = a.findIndex(r => cleanCmd(r.cmd) === cmd);
      if (ex >= 0) a[ex].texto = texto; else a.push({ cmd, texto });
      respSave(a); renderRespModal(ov);
    });
  }

  // ── arranque ────────────────────────────────────────────────────────────────
  function wireNav() {
    const btn = document.getElementById('evochat_button');
    if (btn && !btn._evoWired) {
      btn._evoWired = true;
      btn.addEventListener('click', () => { ensureEvochatView(); activateView('evochat'); loadPendientes(); });
    }
  }

  // Delegación robusta: el botón de respuestas abre el modal aunque el cableado
  // directo no se haya ejecutado (p. ej. por orden de carga o caché).
  document.addEventListener('click', e => {
    if (e.target.closest && e.target.closest('#evochat-respuestas')) {
      e.preventDefault();
      openRespuestasModal();
    }
  });

  function boot() {
    ensureLoginPanel();
    ensureBotPanel();
    ensureFormButtons();
    ensureEvochatView();
    wireNav();
    const cfgNow = cfg();
    if (cfgNow?.enabled && cfgNow?.token && baseUrl()) refreshEstado();
    else notifySession();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('tufi:remote-config-changed', () => { const c = cfg(); if (c?.enabled && c?.token) refreshEstado(); });
  window.addEventListener('tufi:remote-ping-status', e => { if (e.detail?.ok) refreshEstado(); });

  // ── Ctrl+V: pegar una captura del portal IPS → OCR local → rellenar form ──
  // Sólo actúa si el startup está encendido (RemoteSync configurado y habilitado).
  // El OCR corre en pc-home (gratis, offline); devuelve 4 campos y se disparan las
  // funciones ya existentes: código de empleador → ID, CECOT → URL boletas, etc.
  function ocrSetField(id, value, fire) {
    const el = document.getElementById(id);
    if (!el || value == null || value === '') return false;
    el.value = value;
    if (fire !== false) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }

  async function ocrImageToDataUrl(file, maxW = 1600) {
    try {
      const bmp = await createImageBitmap(file);
      let w = bmp.width, h = bmp.height;
      if (w > maxW) { h = Math.round(h * maxW / w); w = maxW; }
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
      if (bmp.close) bmp.close();
      return cv.toDataURL('image/png');
    } catch {
      return await new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result);
        fr.onerror = () => rej(new Error('read_error'));
        fr.readAsDataURL(file);
      });
    }
  }

  let ocrBusy = false;
  async function onPasteImage(ev) {
    const c = cfg();
    if (!c.enabled || !c.token || !baseUrl()) return;   // startup apagado → ignorar
    const items = (ev.clipboardData && ev.clipboardData.items) || [];
    let file = null;
    for (const it of items) {
      if (it.type && it.type.indexOf('image/') === 0) { file = it.getAsFile(); break; }
    }
    if (!file) return;
    ev.preventDefault();
    if (ocrBusy) return;
    ocrBusy = true;
    if (typeof showToast === 'function') showToast('🔎 Leyendo captura del IPS…', 60000);
    try {
      const dataUrl = await ocrImageToDataUrl(file);
      const resp = await EvoApi.ocrIps(dataUrl);
      const campos = (resp && resp.campos) || {};
      let n = 0;
      if (ocrSetField('fc-empresa', campos.nombre_empleador)) n++;
      if (ocrSetField('fc-cecot', campos.acecot)) n++;
      const fecha = (campos.fecha_nacimiento || '').replace(/-/g, '/');
      if (ocrSetField('fc-fechanac', fecha)) n++;
      // El código de empleador dispara el lookup existente → ID Empleador.
      if (ocrSetField('fc-codempleador', campos.ide_empleador)) n++;
      if (typeof showToast === 'function') {
        showToast(n ? `✓ Captura leída — ${n}/4 campos completados` : '⚠ No se reconocieron datos en la imagen', 6000);
      }
    } catch (e) {
      const msg = (e && e.data && e.data.error) || (e && e.message) || 'error';
      if (typeof showToast === 'function') showToast('⚠ No se pudo leer la captura (' + msg + ')', 7000);
    } finally {
      ocrBusy = false;
    }
  }
  document.addEventListener('paste', onPasteImage, true);

  console.log('[Tufi] EvoApi loaded');
})();
