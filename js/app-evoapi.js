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
    actualizarLead: (leadId, cambios) => evoFetch('/evoapi/lead/' + encodeURIComponent(leadId), { method: 'POST', body: { cambios } }),
    enviarMensaje: (leadId, texto, responder = null) => evoFetch('/evoapi/mensaje/' + encodeURIComponent(leadId), { method: 'POST', body: responder ? { texto, responder } : { texto } }),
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

  function ensureEvochatView() {
    if (document.getElementById('view-evochat')) return;
    const main = document.getElementById('mainContent');
    if (!main) return;
    const view = document.createElement('section');
    view.className = 'view'; view.id = 'view-evochat';
    view.innerHTML = `
      <div class="view-header"><div>
        <h1 class="view-title">EVOCHAT</h1>
        <p class="view-subtitle">Clientes sin responder — respondé desde acá</p>
      </div></div>
      <div class="evochat-wrap" style="display:flex;gap:14px;align-items:flex-start;min-height:60vh">
        <div class="evochat-list" style="width:300px;flex:none;border:1px solid #e0e0e0;border-radius:8px;overflow:hidden;background:#fff">
          <div style="display:flex;gap:6px;padding:8px;border-bottom:1px solid #eee">
            <input id="evochat-q" type="text" placeholder="Filtrar…" style="flex:1;padding:6px;border:1px solid #ccc;border-radius:4px">
            <button id="evochat-refresh" class="btn btn-sm btn-secondary" type="button">↻</button>
          </div>
          <div id="evochat-items" style="max-height:70vh;overflow:auto"></div>
        </div>
        <div class="evochat-chat" style="flex:1;border:1px solid #e0e0e0;border-radius:8px;background:#fff;display:flex;flex-direction:column;min-height:60vh">
          <div id="evochat-chat-head" style="padding:10px;border-bottom:1px solid #eee;font-weight:600">Elegí un cliente de la izquierda</div>
          <div id="evochat-msgs" style="flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:6px;background:#f7f7f7"></div>
          <div style="display:flex;gap:8px;padding:10px;border-top:1px solid #eee">
            <textarea id="evochat-text" rows="2" placeholder="Escribí una respuesta…" style="flex:1;padding:8px;border:1px solid #ccc;border-radius:4px;resize:vertical"></textarea>
            <button id="evochat-send" class="btn btn-primary" type="button" disabled>Enviar</button>
          </div>
        </div>
      </div>`;
    main.appendChild(view);
    document.getElementById('evochat-refresh').addEventListener('click', loadPendientes);
    document.getElementById('evochat-q').addEventListener('input', renderEvochatItems);
    document.getElementById('evochat-send').addEventListener('click', sendReply);
  }

  let pendientesCache = [];
  function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  async function loadPendientes() {
    const box = document.getElementById('evochat-items');
    if (box) box.innerHTML = '<div style="padding:12px;color:#888">Cargando…</div>';
    try {
      const r = await EvoApi.pendientes({ actividad: 'sin_respuesta' });
      pendientesCache = Array.isArray(r?.conversaciones) ? r.conversaciones : [];
      renderEvochatItems();
    } catch (e) {
      if (box) box.innerHTML = `<div style="padding:12px;color:#c0392b">No se pudo cargar: ${esc(e?.data?.message || e.message)}</div>`;
    }
  }

  function convName(c) { return c.nombre || c.nombre_cliente || c.telefono || c.wa_id || ('lead ' + (c.id || c.leadId || '')); }
  function convText(c) { return c.ultimo_texto || c.ultimoMensajeTexto || c.preview || ''; }
  function convId(c) { return c.id || c.leadId || c.lead_id; }

  function renderEvochatItems() {
    const box = document.getElementById('evochat-items');
    if (!box) return;
    const q = (document.getElementById('evochat-q')?.value || '').toLowerCase().trim();
    const items = pendientesCache.filter(c => !q || `${convName(c)} ${convText(c)}`.toLowerCase().includes(q));
    if (!items.length) { box.innerHTML = '<div style="padding:12px;color:#888">Sin clientes sin responder.</div>'; return; }
    box.innerHTML = items.map(c => {
      const id = convId(c);
      return `<div class="evochat-item" data-id="${esc(id)}" style="padding:10px;border-bottom:1px solid #f0f0f0;cursor:pointer">
        <div style="font-weight:600;font-size:13px">${esc(convName(c))}</div>
        <div style="font-size:12px;color:#777;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(convText(c))}</div>
        ${c.etapa ? `<span style="font-size:11px;color:#999">${esc(c.etapa)}</span>` : ''}
      </div>`;
    }).join('');
    box.querySelectorAll('.evochat-item').forEach(el => el.addEventListener('click', () => openChat(el.dataset.id)));
  }

  async function openChat(leadId) {
    evochatCurrent = String(leadId);
    const head = document.getElementById('evochat-chat-head');
    const msgs = document.getElementById('evochat-msgs');
    const sendBtn = document.getElementById('evochat-send');
    if (msgs) msgs.innerHTML = '<div style="color:#888">Cargando chat…</div>';
    try {
      const r = await EvoApi.chat(leadId);
      const lead = r?.lead || {};
      if (head) head.textContent = `${lead.nombre || lead.telefono || ('lead ' + leadId)}${lead.telefono ? ' · ' + lead.telefono : ''}`;
      const list = Array.isArray(r?.mensajes) ? r.mensajes.slice(-40) : [];
      if (msgs) msgs.innerHTML = list.map(m => {
        const out = (m.dir || m.direccion) === 'out';
        return `<div style="align-self:${out ? 'flex-end' : 'flex-start'};max-width:75%;background:${out ? '#d1f0d1' : '#fff'};border:1px solid #e3e3e3;border-radius:8px;padding:6px 9px;font-size:13px">
          <div>${esc(m.texto || m.text || '')}</div>
          <div style="font-size:10px;color:#999;text-align:right">${esc((m.fecha || '').toString().replace('T', ' ').slice(0, 16))}</div>
        </div>`;
      }).join('') || '<div style="color:#888">Sin mensajes.</div>';
      if (msgs) msgs.scrollTop = msgs.scrollHeight;
      if (sendBtn) sendBtn.disabled = false;
    } catch (e) {
      if (msgs) msgs.innerHTML = `<div style="color:#c0392b">No se pudo abrir: ${esc(e?.data?.message || e.message)}</div>`;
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

  // ── arranque ────────────────────────────────────────────────────────────────
  function wireNav() {
    const btn = document.getElementById('evochat_button');
    if (btn && !btn._evoWired) {
      btn._evoWired = true;
      btn.addEventListener('click', () => { ensureEvochatView(); activateView('evochat'); loadPendientes(); });
    }
  }

  function boot() {
    ensureLoginPanel();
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

  console.log('[Tufi] EvoApi loaded');
})();
