// =========================================================================
// MiCo POS - Módulo Unificado de Punto de Venta, Mesas, Caja e Inventario
// =========================================================================

(function () {
    const defaultPosState = {
        config: {
            negocio: 'Mi Negocio',
            direccion: '',
            telefono: '',
            mensajeFinal: '¡Gracias por su preferencia!',
            folioSeq: 1
        },
        inventario: {}, // { CLAVE: { stock: 0, minStock: 1, unidad: 'kg' } }
        productos: [
            { id: 'prod_1', nombre: 'Crepa Clásica', categoria: 'Crepas', precio: 55, baseGroupId: 'grp_harina_crepas', activo: true }
        ],
        extras: [
            { id: 'ext_1', nombre: 'Extra Mantequilla', grupo: 'Toppings', precio: 10, claveInsumo: 'MANTEQUILLA', cantidad: 15, unidad: 'g' }
        ],
        cuentasAbiertas: [],
        cuentaActivaId: null,
        ventas: [],
        caja: {
            abierta: false,
            fechaApertura: null,
            fondoInicial: 0,
            movimientos: [],
            historialCortes: []
        },
        clientes: []
    };

    let posSubTab = 'venta'; // 'venta' | 'catalogo' | 'inventario' | 'config'
    let posCatFilter = 'Todas';
    let posExtraGroupFilter = 'Todos';
    let posSelectedItemUid = null;

    // ---------------------------------------------------------------------
    // 1. INTEGRACIÓN CON EL ESTADO Y CICLO DE VIDA DE MiCo
    // ---------------------------------------------------------------------
    function ensurePosState() {
        if (!appState.pos) {
            appState.pos = JSON.parse(JSON.stringify(defaultPosState));
        } else {
            appState.pos.config = { ...defaultPosState.config, ...(appState.pos.config || {}) };
            appState.pos.inventario = appState.pos.inventario || {};
            appState.pos.productos = Array.isArray(appState.pos.productos) ? appState.pos.productos : [...defaultPosState.productos];
            appState.pos.extras = Array.isArray(appState.pos.extras) ? appState.pos.extras : [...defaultPosState.extras];
            appState.pos.cuentasAbiertas = Array.isArray(appState.pos.cuentasAbiertas) ? appState.pos.cuentasAbiertas : [];
            appState.pos.ventas = Array.isArray(appState.pos.ventas) ? appState.pos.ventas : [];
            appState.pos.caja = { ...defaultPosState.caja, ...(appState.pos.caja || {}) };
            appState.pos.clientes = Array.isArray(appState.pos.clientes) ? appState.pos.clientes : [];
        }
        syncInventarioClavesFromBD();
        if (appState.pos.cuentasAbiertas.length === 0) {
            createNewAccount('Cuenta 1', false);
        } else if (!appState.pos.cuentasAbiertas.some(c => c.id === appState.pos.cuentaActivaId)) {
            appState.pos.cuentaActivaId = appState.pos.cuentasAbiertas[0].id;
        }
    }

    function syncInventarioClavesFromBD() {
        const inv = appState.pos.inventario;
        (appState.insumos || []).forEach(ins => {
            const k = (ins.clave || '').trim().toUpperCase();
            if (!k) return;
            if (!inv[k]) {
                const { baseUnit } = getBaseUnitInfo(ins.unidad);
                inv[k] = { stock: 0, minStock: 1, unidad: baseUnit };
            }
        });
    }

    // Envolver funciones globales de MiCo sin romper nada
    const _origHydrate = window.hydrateState;
    window.hydrateState = function (parsed) {
        _origHydrate(parsed);
        appState.pos = parsed && parsed.pos ? parsed.pos : null;
        ensurePosState();
    };

    const _origSwitchTab = window.switchTab;
    window.switchTab = function (tabName) {
        _origSwitchTab(tabName);
        if (tabName === 'pos') renderPosTab();
        if (tabName === 'caja') renderCajaTab();
        if (tabName === 'creditos') renderCreditosTab();
    };

    const _origRefresh = window.refreshAllViews;
    window.refreshAllViews = function () {
        ensurePosState();
        _origRefresh();
        renderPosTab();
        renderCajaTab();
        renderCreditosTab();
    };

    // ---------------------------------------------------------------------
    // 2. UTILIDADES DE INVENTARIO, RECETAS Y CUENTAS
    // ---------------------------------------------------------------------
    function convertQtyBetweenUnits(qty, fromUnit, toUnit) {
        const f = getBaseUnitInfo(fromUnit);
        const t = getBaseUnitInfo(toUnit);
        if (f.baseUnit !== t.baseUnit) return qty;
        return (qty * f.factorToBase) / t.factorToBase;
    }

    function getProductIngredientsPerUnit(prod) {
        if (!prod || !prod.baseGroupId) return [];
        const grp = (appState.baseGroups || []).find(g => g.id === prod.baseGroupId);
        if (!grp || !grp.items) return [];
        const rend = Math.max(1, parseFloat(grp.rendimiento) || 1);
        return grp.items.map(it => ({
            clave: (it.clave || '').trim().toUpperCase(),
            cantidad: (parseFloat(it.cantidad) || 0) / rend,
            unidad: it.unidad
        }));
    }

    function getProductUnitCost(prod) {
        if (!prod || !prod.baseGroupId) return 0;
        const grp = (appState.baseGroups || []).find(g => g.id === prod.baseGroupId);
        return grp ? getGroupStats(grp).unitCost : 0;
    }

    function checkStockDeficit(reqs) {
        const deficits = [];
        reqs.forEach(r => {
            if (!r.clave) return;
            const entry = appState.pos.inventario[r.clave];
            if (!entry) return;
            const needed = convertQtyBetweenUnits(r.cantidad, r.unidad, entry.unidad);
            if (entry.stock - needed < 0) {
                deficits.push(`${r.clave} (Stock: ${entry.stock.toFixed(2)} ${entry.unidad}, Requiere: ${needed.toFixed(2)} ${entry.unidad})`);
            }
        });
        return deficits;
    }

    function applyInventoryDelta(reqs, multiplier = -1) {
        reqs.forEach(r => {
            if (!r.clave) return;
            const entry = appState.pos.inventario[r.clave];
            if (!entry) return;
            const delta = convertQtyBetweenUnits(r.cantidad, r.unidad, entry.unidad) * multiplier;
            entry.stock = Number((entry.stock + delta).toFixed(4));
        });
    }

    function getActiveAccount() {
        return appState.pos.cuentasAbiertas.find(c => c.id === appState.pos.cuentaActivaId) || null;
    }

    function getItemUnitTotal(item) {
        const extSum = (item.extras || []).reduce((s, e) => s + (parseFloat(e.precio) || 0), 0);
        return (parseFloat(item.precioBase) || 0) + extSum;
    }

    function getAccountTotals(acc) {
        if (!acc) return { total: 0, pagado: 0, pendiente: 0 };
        const total = acc.items.reduce((s, it) => s + getItemUnitTotal(it) * it.cantidad, 0);
        const pagado = acc.pagos.reduce((s, p) => s + (parseFloat(p.monto) || 0), 0);
        return { total, pagado, pendiente: Math.max(0, Number((total - pagado).toFixed(2))) };
    }

    function createNewAccount(customName, shouldRender = true) {
        const num = appState.pos.cuentasAbiertas.length + 1;
        const acc = {
            id: 'acc_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
            nombre: customName || `Mesa ${num}`,
            creadaEn: new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }),
            items: [],
            pagos: []
        };
        appState.pos.cuentasAbiertas.push(acc);
        appState.pos.cuentaActivaId = acc.id;
        posSelectedItemUid = null;
        if (shouldRender) {
            persistState(false);
            renderPosTab();
        }
    }

    // ---------------------------------------------------------------------
    // 3. PESTAÑA PRINCIPAL: POS (VENTA, CATÁLOGO, INVENTARIO, CONFIG)
    // ---------------------------------------------------------------------
    window.setPosSubTab = function (st) {
        posSubTab = st;
        renderPosTab();
    };

    window.renderPosTab = function () {
        ensurePosState();
        const root = document.getElementById('tab-pos');
        if (!root) return;

        const lowStockCount = Object.values(appState.pos.inventario).filter(v => v.stock <= v.minStock).length;

        root.innerHTML = `
            <!-- Sub-navegación POS -->
            <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-2.5 flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap gap-1.5">
                    <button onclick="setPosSubTab('venta')" class="px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${posSubTab === 'venta' ? 'bg-slate-900 text-amber-400' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
                        <i class="fa-solid fa-cash-register"></i> Punto de Venta
                    </button>
                    <button onclick="setPosSubTab('catalogo')" class="px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${posSubTab === 'catalogo' ? 'bg-slate-900 text-amber-400' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
                        <i class="fa-solid fa-tags"></i> Productos y Extras
                    </button>
                    <button onclick="setPosSubTab('inventario')" class="px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${posSubTab === 'inventario' ? 'bg-slate-900 text-amber-400' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
                        <i class="fa-solid fa-boxes-stacked"></i> Inventario Stock
                        ${lowStockCount > 0 ? `<span class="bg-red-500 text-white text-[10px] px-1.5 py-0.5 rounded-full">${lowStockCount}</span>` : ''}
                    </button>
                    <button onclick="setPosSubTab('config')" class="px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${posSubTab === 'config' ? 'bg-slate-900 text-amber-400' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
                        <i class="fa-solid fa-receipt"></i> Config. Ticket
                    </button>
                </div>
                <div class="text-xs font-semibold px-2 ${appState.pos.caja.abierta ? 'text-emerald-700' : 'text-amber-700'}">
                    <i class="fa-solid fa-circle text-[8px] mr-1"></i>
                    ${appState.pos.caja.abierta ? 'Caja Abierta' : 'Caja Cerrada (abre en pestaña Caja)'}
                </div>
            </div>

            <div id="posSubContent"></div>
        `;

        const sub = document.getElementById('posSubContent');
        if (posSubTab === 'venta') renderPosVentaView(sub);
        if (posSubTab === 'catalogo') renderPosCatalogoView(sub);
        if (posSubTab === 'inventario') renderPosInventarioView(sub);
        if (posSubTab === 'config') renderPosConfigView(sub);
    };

    // --- 3A. VISTA DE COBRO Y MESAS ABIERTAS ---
    function renderPosVentaView(container) {
        const acc = getActiveAccount();
        const totals = getAccountTotals(acc);
        const categorias = ['Todas', ...new Set(appState.pos.productos.filter(p => p.activo).map(p => p.categoria || 'General'))];
        const extraGrupos = ['Todos', ...new Set(appState.pos.extras.map(e => e.grupo || 'Extras'))];

        const filteredProds = appState.pos.productos.filter(p => p.activo && (posCatFilter === 'Todas' || (p.categoria || 'General') === posCatFilter));
        const filteredExtras = appState.pos.extras.filter(e => posExtraGroupFilter === 'Todos' || (e.grupo || 'Extras') === posExtraGroupFilter);

        container.innerHTML = `
            <!-- Barra de Cuentas Abiertas / Mesas -->
            <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-3 mb-4 flex items-center gap-2 overflow-x-auto no-scrollbar">
                <span class="text-[11px] font-bold uppercase text-slate-400 flex-shrink-0 mr-1"><i class="fa-solid fa-utensils mr-1"></i>Cuentas:</span>
                ${appState.pos.cuentasAbiertas.map(c => {
                    const t = getAccountTotals(c);
                    const active = c.id === acc?.id;
                    return `
                        <button onclick="posSelectAccount('${c.id}')" class="flex-shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold border transition flex items-center gap-2 ${active ? 'bg-amber-500 text-slate-900 border-amber-500 shadow-sm' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'}">
                            <span>${escapeHtml(c.nombre)}</span>
                            <span class="text-[10px] px-1.5 py-0.5 rounded-md ${active ? 'bg-slate-900 text-amber-400' : 'bg-slate-200 text-slate-700'}">${formatMoney(t.pendiente)}</span>
                        </button>
                    `;
                }).join('')}
                <button onclick="posPromptNewAccount()" class="flex-shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 transition flex items-center gap-1">
                    <i class="fa-solid fa-plus"></i> Nueva Cuenta / Mesa
                </button>
            </div>

            <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
                <!-- Columna Izquierda: Productos y Extras -->
                <div class="lg:col-span-7 space-y-4">
                    <!-- Productos -->
                    <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-4">
                        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
                            <h3 class="text-sm font-extrabold text-slate-800 uppercase tracking-wide">Productos</h3>
                            <div class="flex flex-wrap gap-1.5">
                                ${categorias.map(cat => `
                                    <button onclick="posSetCat('${escapeHtml(cat)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${posCatFilter === cat ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">${escapeHtml(cat)}</button>
                                `).join('')}
                            </div>
                        </div>
                        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                            ${filteredProds.length === 0 ? `<div class="col-span-full text-center py-6 text-xs text-slate-400">Agrega productos en "Productos y Extras".</div>` : filteredProds.map(p => `
                                <button onclick="posAddProduct('${p.id}')" class="text-left p-3 rounded-xl border border-slate-200 hover:border-amber-400 hover:bg-amber-50/40 transition bg-slate-50 flex flex-col justify-between min-h-[76px]">
                                    <div class="text-xs font-bold text-slate-900 leading-snug">${escapeHtml(p.nombre)}</div>
                                    <div class="flex items-center justify-between mt-2">
                                        <span class="text-[10px] text-slate-500">${escapeHtml(p.categoria || 'General')}</span>
                                        <span class="text-sm font-extrabold text-emerald-700">${formatMoney(p.precio)}</span>
                                    </div>
                                </button>
                            `).join('')}
                        </div>
                    </div>

                    <!-- Pestañas Independientes de Ingredientes Extra -->
                    <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-4">
                        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
                            <div>
                                <h3 class="text-sm font-extrabold text-indigo-900 uppercase tracking-wide">Ingredientes Extra / Toppings</h3>
                                <p class="text-[11px] text-slate-500">Se agregan al producto seleccionado en el ticket (o al último agregado)</p>
                            </div>
                            <div class="flex flex-wrap gap-1.5">
                                ${extraGrupos.map(g => `
                                    <button onclick="posSetExtraGroup('${escapeHtml(g)}')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${posExtraGroupFilter === g ? 'bg-indigo-600 text-white' : 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100'}">${escapeHtml(g)}</button>
                                `).join('')}
                            </div>
                        </div>
                        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            ${filteredExtras.length === 0 ? `<div class="col-span-full text-center py-4 text-xs text-slate-400">Sin extras registrados.</div>` : filteredExtras.map(ex => `
                                <button onclick="posAddExtra('${ex.id}')" class="text-left px-3 py-2 rounded-xl border border-indigo-200 bg-indigo-50/40 hover:bg-indigo-100/70 transition flex items-center justify-between gap-2">
                                    <div class="min-w-0">
                                        <div class="text-xs font-bold text-indigo-950 truncate">+ ${escapeHtml(ex.nombre)}</div>
                                        <div class="text-[10px] text-indigo-600">${escapeHtml(ex.grupo || 'Extras')}</div>
                                    </div>
                                    <span class="text-xs font-extrabold text-indigo-700 flex-shrink-0">+${formatMoney(ex.precio)}</span>
                                </button>
                            `).join('')}
                        </div>
                    </div>
                </div>

                <!-- Columna Derecha: Ticket Activo -->
                <div class="lg:col-span-5 bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden flex flex-col">
                    <div class="bg-slate-900 text-white p-4 flex items-center justify-between">
                        <div>
                            <div class="flex items-center gap-2">
                                <h3 class="text-base font-extrabold">${escapeHtml(acc?.nombre || 'Cuenta')}</h3>
                                <button onclick="posRenameAccount()" class="text-slate-400 hover:text-amber-400 text-xs" title="Renombrar cuenta"><i class="fa-solid fa-pen"></i></button>
                            </div>
                            <div class="text-[11px] text-slate-400">Abierta: ${acc?.creadaEn || '--'} · Precios con IVA incluido</div>
                        </div>
                        ${appState.pos.cuentasAbiertas.length > 1 && acc?.pagos.length === 0 ? `
                            <button onclick="posDeleteAccount('${acc.id}')" class="text-xs bg-slate-800 hover:bg-red-600 text-slate-300 hover:text-white px-2.5 py-1.5 rounded-lg transition" title="Eliminar cuenta vacía">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        ` : ''}
                    </div>

                    <!-- Lista de artículos -->
                    <div class="p-3 space-y-2 max-h-[340px] overflow-y-auto custom-scrollbar">
                        ${!acc || acc.items.length === 0 ? `
                            <div class="py-10 text-center text-slate-400 text-xs">
                                <i class="fa-solid fa-receipt text-2xl mb-2 block text-slate-300"></i>
                                Toca un producto para agregarlo a <strong>${escapeHtml(acc?.nombre || '')}</strong>.
                            </div>
                        ` : acc.items.map(it => {
                            const unitTot = getItemUnitTotal(it);
                            const isSel = posSelectedItemUid === it.uid;
                            const fullyPaid = (it.pagadosQty || 0) >= it.cantidad;
                            return `
                                <div onclick="posSelectItem('${it.uid}')" class="p-2.5 rounded-xl border cursor-pointer transition ${fullyPaid ? 'bg-emerald-50/50 border-emerald-200' : isSel ? 'bg-amber-50 border-amber-400 ring-1 ring-amber-300' : 'bg-slate-50 border-slate-200 hover:bg-slate-100'}">
                                    <div class="flex items-start justify-between gap-2">
                                        <div class="min-w-0 flex-1">
                                            <div class="flex items-center gap-1.5">
                                                <span class="text-xs font-extrabold text-slate-900">${it.cantidad}x ${escapeHtml(it.nombre)}</span>
                                                ${fullyPaid ? `<span class="text-[9px] font-bold bg-emerald-600 text-white px-1.5 py-0.5 rounded">PAGADO</span>` : it.pagadosQty > 0 ? `<span class="text-[9px] font-bold bg-amber-500 text-slate-900 px-1.5 py-0.5 rounded">${it.pagadosQty}/${it.cantidad} pag.</span>` : ''}
                                            </div>
                                            ${(it.extras || []).length > 0 ? `
                                                <div class="mt-1 space-y-0.5">
                                                    ${it.extras.map((ex, idx) => `
                                                        <div class="text-[11px] text-indigo-700 flex items-center justify-between">
                                                            <span>+ ${escapeHtml(ex.nombre)} (${formatMoney(ex.precio)})</span>
                                                            ${!fullyPaid ? `<button onclick="event.stopPropagation(); posRemoveExtraFromItem('${it.uid}', ${idx})" class="text-red-400 hover:text-red-600 px-1"><i class="fa-solid fa-xmark"></i></button>` : ''}
                                                        </div>
                                                    `).join('')}
                                                </div>
                                            ` : ''}
                                        </div>
                                        <div class="text-right flex-shrink-0">
                                            <div class="text-xs font-extrabold text-slate-900">${formatMoney(unitTot * it.cantidad)}</div>
                                            ${!fullyPaid ? `
                                                <div class="flex items-center justify-end gap-1 mt-1">
                                                    <button onclick="event.stopPropagation(); posChangeItemQty('${it.uid}', -1)" class="w-6 h-6 rounded bg-white border border-slate-300 text-xs font-bold hover:bg-slate-200">-</button>
                                                    <button onclick="event.stopPropagation(); posChangeItemQty('${it.uid}', 1)" class="w-6 h-6 rounded bg-white border border-slate-300 text-xs font-bold hover:bg-slate-200">+</button>
                                                </div>
                                            ` : ''}
                                        </div>
                                    </div>
                                </div>
                            `;
                        }).join('')}
                    </div>

                    <!-- Historial de abonos de esta cuenta -->
                    ${acc && acc.pagos.length > 0 ? `
                        <div class="px-4 py-2 bg-emerald-50 border-t border-emerald-200 text-xs space-y-1">
                            <div class="font-bold text-emerald-800 text-[10px] uppercase">Pagos / Abonos registrados:</div>
                            ${acc.pagos.map(p => `
                                <div class="flex justify-between text-emerald-900">
                                    <span>${p.metodo} (${p.fecha})</span>
                                    <strong>${formatMoney(p.monto)}</strong>
                                </div>
                            `).join('')}
                        </div>
                    ` : ''}

                    <!-- Totales y Acciones de Cobro -->
                    <div class="p-4 bg-slate-50 border-t border-slate-200 space-y-3">
                        <div class="space-y-1 text-xs">
                            <div class="flex justify-between text-slate-600"><span>Total Cuenta:</span><strong>${formatMoney(totals.total)}</strong></div>
                            ${totals.pagado > 0 ? `<div class="flex justify-between text-emerald-700"><span>Abonado:</span><strong>-${formatMoney(totals.pagado)}</strong></div>` : ''}
                            <div class="flex justify-between text-base font-extrabold text-slate-900 pt-1 border-t border-slate-200">
                                <span>Pendiente:</span>
                                <span class="text-emerald-700">${formatMoney(totals.pendiente)}</span>
                            </div>
                        </div>

                        <div class="grid grid-cols-2 gap-2">
                            <button onclick="posOpenPayModal()" ${!acc || acc.items.length === 0 ? 'disabled' : ''} class="col-span-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-extrabold py-3 rounded-xl shadow-sm transition flex items-center justify-center gap-2 text-sm">
                                <i class="fa-solid fa-money-bill-wave"></i> Cobrar / Dividir Cuenta
                            </button>
                            <button onclick="posPrintCurrentAccount()" ${!acc || acc.items.length === 0 ? 'disabled' : ''} class="bg-slate-800 hover:bg-slate-900 disabled:opacity-40 text-white text-xs font-bold py-2.5 rounded-xl transition flex items-center justify-center gap-1.5">
                                <i class="fa-solid fa-print"></i> Ticket 58mm
                            </button>
                            <button onclick="posWhatsAppCurrentAccount()" ${!acc || acc.items.length === 0 ? 'disabled' : ''} class="bg-emerald-100 hover:bg-emerald-200 disabled:opacity-40 text-emerald-800 text-xs font-bold py-2.5 rounded-xl transition flex items-center justify-center gap-1.5">
                                <i class="fa-brands fa-whatsapp text-sm"></i> Digital
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        `;
    }

    // Acciones de Cuentas y Carrito
    window.posSelectAccount = function (id) {
        appState.pos.cuentaActivaId = id;
        posSelectedItemUid = null;
        renderPosTab();
    };
    window.posPromptNewAccount = function () {
        const name = prompt('Nombre de la cuenta o mesa:', `Mesa ${appState.pos.cuentasAbiertas.length + 1}`);
        if (name && name.trim()) createNewAccount(name.trim(), true);
    };
    window.posRenameAccount = function () {
        const acc = getActiveAccount();
        if (!acc) return;
        const name = prompt('Nuevo nombre para la cuenta:', acc.nombre);
        if (name && name.trim()) {
            acc.nombre = name.trim();
            persistState(false);
            renderPosTab();
        }
    };
    window.posDeleteAccount = function (id) {
        appState.pos.cuentasAbiertas = appState.pos.cuentasAbiertas.filter(c => c.id !== id);
        if (appState.pos.cuentasAbiertas.length === 0) createNewAccount('Cuenta 1', false);
        else appState.pos.cuentaActivaId = appState.pos.cuentasAbiertas[0].id;
        persistState(false);
        renderPosTab();
    };
    window.posSetCat = function (cat) { posCatFilter = cat; renderPosTab(); };
    window.posSetExtraGroup = function (g) { posExtraGroupFilter = g; renderPosTab(); };
    window.posSelectItem = function (uid) { posSelectedItemUid = uid; renderPosTab(); };

    window.posAddProduct = function (prodId) {
        const acc = getActiveAccount();
        const prod = appState.pos.productos.find(p => p.id === prodId);
        if (!acc || !prod) return;

        const doAdd = () => {
            const existing = acc.items.find(it => it.prodId === prod.id && (!it.extras || it.extras.length === 0) && (it.pagadosQty || 0) === 0);
            if (existing) {
                existing.cantidad++;
                posSelectedItemUid = existing.uid;
            } else {
                const uid = 'it_' + Date.now() + '_' + Math.floor(Math.random() * 999);
                acc.items.push({
                    uid,
                    prodId: prod.id,
                    nombre: prod.nombre,
                    precioBase: parseFloat(prod.precio) || 0,
                    cantidad: 1,
                    pagadosQty: 0,
                    extras: [],
                    inventarioDescontado: false
                });
                posSelectedItemUid = uid;
            }
            persistState(false);
            renderPosTab();
        };

        const reqs = getProductIngredientsPerUnit(prod);
        const deficits = checkStockDeficit(reqs);
        if (deficits.length > 0) {
            openConfirmModal(
                'Stock insuficiente / en cero',
                `Faltan insumos para "${prod.nombre}": ${deficits.join(', ')}. ¿Permitir la venta en saldo negativo?`,
                doAdd
            );
        } else {
            doAdd();
        }
    };

    window.posAddExtra = function (extId) {
        const acc = getActiveAccount();
        const ext = appState.pos.extras.find(e => e.id === extId);
        if (!acc || !ext) return;
        if (acc.items.length === 0) {
            showToast('Primero agrega un producto al ticket', 'warning');
            return;
        }
        let target = acc.items.find(i => i.uid === posSelectedItemUid && (i.pagadosQty || 0) < i.cantidad);
        if (!target) target = [...acc.items].reverse().find(i => (i.pagadosQty || 0) < i.cantidad);
        if (!target) {
            showToast('Todos los productos ya están pagados', 'warning');
            return;
        }

        const doAdd = () => {
            target.extras.push({ ...ext });
            persistState(false);
            renderPosTab();
        };

        const deficits = ext.claveInsumo ? checkStockDeficit([{ clave: ext.claveInsumo, cantidad: (parseFloat(ext.cantidad) || 0) * target.cantidad, unidad: ext.unidad }]) : [];
        if (deficits.length > 0) {
            openConfirmModal('Stock insuficiente en Extra', `Insumo bajo o en cero: ${deficits.join(', ')}. ¿Continuar en negativo?`, doAdd);
        } else {
            doAdd();
        }
    };

    window.posRemoveExtraFromItem = function (uid, idx) {
        const acc = getActiveAccount();
        const it = acc?.items.find(i => i.uid === uid);
        if (!it) return;
        it.extras.splice(idx, 1);
        persistState(false);
        renderPosTab();
    };

    window.posChangeItemQty = function (uid, delta) {
        const acc = getActiveAccount();
        const it = acc?.items.find(i => i.uid === uid);
        if (!it) return;
        const next = it.cantidad + delta;
        if (next <= 0) {
            if ((it.pagadosQty || 0) > 0) {
                showToast('No puedes eliminar un artículo con unidades pagadas', 'warning');
                return;
            }
            acc.items = acc.items.filter(i => i.uid !== uid);
        } else if (next >= (it.pagadosQty || 0)) {
            it.cantidad = next;
        }
        persistState(false);
        renderPosTab();
    };

    // ---------------------------------------------------------------------
    // 4. MODAL DE COBRO DIVIDIDO POR PRODUCTO O ABONO LIBRE
    // ---------------------------------------------------------------------
    window.posOpenPayModal = function () {
        const acc = getActiveAccount();
        if (!acc || acc.items.length === 0) return;
        const totals = getAccountTotals(acc);
        const root = document.getElementById('posModalsRoot');

        root.innerHTML = `
            <div id="posPayModal" class="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
                <div class="bg-white rounded-2xl shadow-2xl max-w-lg w-full p-5 max-h-[92vh] overflow-y-auto animate-fade-in">
                    <div class="flex items-center justify-between mb-3">
                        <div>
                            <h3 class="text-base font-extrabold text-slate-900">Cobrar: ${escapeHtml(acc.nombre)}</h3>
                            <p class="text-xs text-slate-500">Pendiente total: <strong class="text-emerald-700">${formatMoney(totals.pendiente)}</strong></p>
                        </div>
                        <button onclick="posCloseModals()" class="text-slate-400 hover:text-slate-600"><i class="fa-solid fa-xmark text-lg"></i></button>
                    </div>

                    <!-- Modo de cobro -->
                    <div class="grid grid-cols-2 gap-2 mb-4">
                        <button type="button" id="payModeItemsBtn" onclick="posSwitchPayMode('items')" class="py-2 rounded-xl text-xs font-bold bg-slate-900 text-amber-400">Seleccionar Productos</button>
                        <button type="button" id="payModeFreeBtn" onclick="posSwitchPayMode('free')" class="py-2 rounded-xl text-xs font-bold bg-slate-100 text-slate-600">Abono Libre / Total</button>
                    </div>

                    <!-- Selección por producto -->
                    <div id="payItemsBox" class="space-y-2 mb-4 max-h-48 overflow-y-auto custom-scrollbar pr-1">
                        ${acc.items.map(it => {
                            const rem = it.cantidad - (it.pagadosQty || 0);
                            if (rem <= 0) return '';
                            const uPrice = getItemUnitTotal(it);
                            return `
                                <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-slate-200 bg-slate-50 text-xs">
                                    <label class="flex items-center gap-2 cursor-pointer flex-1">
                                        <input type="checkbox" class="pay-item-chk w-4 h-4 rounded text-emerald-600" data-uid="${it.uid}" data-price="${uPrice}" checked onchange="posRecalcPayAmount()">
                                        <span class="font-bold text-slate-800">${escapeHtml(it.nombre)} <span class="text-slate-500 font-normal">(${formatMoney(uPrice)} c/u)</span></span>
                                    </label>
                                    <div class="flex items-center gap-1">
                                        <span class="text-[10px] text-slate-500">Cant:</span>
                                        <input type="number" min="1" max="${rem}" value="${rem}" data-uid="${it.uid}" class="pay-item-qty w-12 px-1.5 py-1 rounded-lg border border-slate-300 text-center font-bold bg-white" oninput="posRecalcPayAmount()">
                                    </div>
                                </div>
                            `;
                        }).join('')}
                    </div>

                    <!-- Abono libre -->
                    <div id="payFreeBox" class="hidden mb-4">
                        <label class="block text-xs font-bold text-slate-600 mb-1">Monto a abonar ($)</label>
                        <input type="number" id="payFreeAmount" step="0.01" min="0.01" max="${totals.pendiente}" value="${totals.pendiente.toFixed(2)}" oninput="posRecalcChange()" class="w-full px-3.5 py-2.5 rounded-xl border-2 border-emerald-400 text-lg font-extrabold text-emerald-900">
                    </div>

                    <!-- Resumen de monto + Método de pago -->
                    <div class="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-3 mb-4">
                        <div class="flex justify-between items-center">
                            <span class="text-xs font-bold text-slate-600 uppercase">Monto de este pago:</span>
                            <span id="payFinalAmountText" class="text-xl font-extrabold text-emerald-700">${formatMoney(totals.pendiente)}</span>
                        </div>
                        <div>
                            <label class="block text-xs font-bold text-slate-600 mb-1">Método de Pago</label>
                            <select id="payMethodSelect" onchange="posOnPayMethodChange()" class="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold">
                                <option value="Efectivo">Efectivo</option>
                                <option value="Tarjeta Débito">Tarjeta Débito</option>
                                <option value="Tarjeta Crédito">Tarjeta Crédito</option>
                                <option value="Transferencia">Transferencia</option>
                                <option value="Crédito">Venta a Crédito (Fiado)</option>
                            </select>
                        </div>
                        <div id="payCashBox" class="grid grid-cols-2 gap-2">
                            <div>
                                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Recibido ($)</label>
                                <input type="number" id="payCashReceived" step="1" min="0" oninput="posRecalcChange()" placeholder="0.00" class="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold">
                            </div>
                            <div class="bg-white border border-slate-200 rounded-xl p-2 text-right">
                                <div class="text-[10px] text-slate-400 font-bold uppercase">Cambio</div>
                                <div id="payCashChange" class="text-sm font-extrabold text-slate-900">$0.00</div>
                            </div>
                        </div>
                        <div id="payClientBox" class="hidden">
                            <label class="block text-[11px] font-semibold text-slate-600 mb-1">Seleccionar Cliente (Crédito)</label>
                            <select id="payClientSelect" class="w-full px-3 py-2 rounded-xl border border-amber-300 bg-amber-50 text-xs font-bold">
                                ${appState.pos.clientes.length === 0 ? `<option value="">-- Crea un cliente en pestaña Créditos --</option>` : appState.pos.clientes.map(cl => `<option value="${cl.id}">${escapeHtml(cl.nombre)} (Adeudo: ${formatMoney(cl.adeudo)})</option>`).join('')}
                            </select>
                        </div>
                    </div>

                    <div class="flex justify-end gap-2">
                        <button onclick="posCloseModals()" class="px-4 py-2.5 rounded-xl text-xs font-semibold bg-slate-100 text-slate-600">Cancelar</button>
                        <button onclick="posConfirmPayment()" class="px-5 py-2.5 rounded-xl text-xs font-extrabold bg-emerald-600 hover:bg-emerald-700 text-white shadow">Registrar Pago</button>
                    </div>
                </div>
            </div>
        `;
        window._posPayMode = 'items';
        posRecalcPayAmount();
    };

    window.posCloseModals = function () {
        document.getElementById('posModalsRoot').innerHTML = '';
    };

    window.posSwitchPayMode = function (mode) {
        window._posPayMode = mode;
        document.getElementById('payItemsBox').classList.toggle('hidden', mode !== 'items');
        document.getElementById('payFreeBox').classList.toggle('hidden', mode !== 'free');
        document.getElementById('payModeItemsBtn').className = mode === 'items' ? 'py-2 rounded-xl text-xs font-bold bg-slate-900 text-amber-400' : 'py-2 rounded-xl text-xs font-bold bg-slate-100 text-slate-600';
        document.getElementById('payModeFreeBtn').className = mode === 'free' ? 'py-2 rounded-xl text-xs font-bold bg-slate-900 text-amber-400' : 'py-2 rounded-xl text-xs font-bold bg-slate-100 text-slate-600';
        posRecalcPayAmount();
    };

    window.posOnPayMethodChange = function () {
        const m = document.getElementById('payMethodSelect').value;
        document.getElementById('payCashBox').classList.toggle('hidden', m !== 'Efectivo');
        document.getElementById('payClientBox').classList.toggle('hidden', m !== 'Crédito');
    };

    function getCalculatedPayAmount() {
        const acc = getActiveAccount();
        const totals = getAccountTotals(acc);
        if (window._posPayMode === 'free') {
            return Math.min(totals.pendiente, Math.max(0, parseFloat(document.getElementById('payFreeAmount')?.value) || 0));
        }
        let sum = 0;
        document.querySelectorAll('.pay-item-chk:checked').forEach(chk => {
            const uid = chk.dataset.uid;
            const price = parseFloat(chk.dataset.price) || 0;
            const qtyInput = document.querySelector(`.pay-item-qty[data-uid="${uid}"]`);
            const qty = Math.max(1, parseInt(qtyInput?.value) || 1);
            sum += price * qty;
        });
        return Math.min(totals.pendiente, Number(sum.toFixed(2)));
    }

    window.posRecalcPayAmount = function () {
        const amt = getCalculatedPayAmount();
        const el = document.getElementById('payFinalAmountText');
        if (el) el.textContent = formatMoney(amt);
        posRecalcChange();
    };

    window.posRecalcChange = function () {
        const amt = getCalculatedPayAmount();
        const rec = parseFloat(document.getElementById('payCashReceived')?.value) || 0;
        const ch = Math.max(0, rec - amt);
        const el = document.getElementById('payCashChange');
        if (el) el.textContent = formatMoney(ch);
    };

    function deductAccountInventoryOnce(acc) {
        acc.items.forEach(it => {
            if (it.inventarioDescontado) return;
            const prod = appState.pos.productos.find(p => p.id === it.prodId);
            if (prod) {
                const reqs = getProductIngredientsPerUnit(prod).map(r => ({ ...r, cantidad: r.cantidad * it.cantidad }));
                applyInventoryDelta(reqs, -1);
            }
            (it.extras || []).forEach(ex => {
                if (ex.claveInsumo) {
                    applyInventoryDelta([{ clave: ex.claveInsumo, cantidad: (parseFloat(ex.cantidad) || 0) * it.cantidad, unidad: ex.unidad }], -1);
                }
            });
            it.inventarioDescontado = true;
        });
    }

    window.posConfirmPayment = function () {
        const acc = getActiveAccount();
        if (!acc) return;
        const amt = getCalculatedPayAmount();
        if (amt <= 0) {
            showToast('El monto a cobrar debe ser mayor a $0', 'warning');
            return;
        }
        const metodo = document.getElementById('payMethodSelect').value;
        let clienteId = null;
        if (metodo === 'Crédito') {
            clienteId = document.getElementById('payClientSelect').value;
            if (!clienteId) {
                showToast('Selecciona o crea un cliente primero en la pestaña Créditos', 'warning');
                return;
            }
        }

        // Descontar inventario una sola vez por artículo
        deductAccountInventoryOnce(acc);

        // Marcar unidades pagadas si fue por selección
        const detalleItems = [];
        if (window._posPayMode === 'items') {
            document.querySelectorAll('.pay-item-chk:checked').forEach(chk => {
                const uid = chk.dataset.uid;
                const qtyInput = document.querySelector(`.pay-item-qty[data-uid="${uid}"]`);
                const qty = Math.max(1, parseInt(qtyInput?.value) || 1);
                const it = acc.items.find(i => i.uid === uid);
                if (it) {
                    const rem = it.cantidad - (it.pagadosQty || 0);
                    const applied = Math.min(rem, qty);
                    it.pagadosQty = (it.pagadosQty || 0) + applied;
                    detalleItems.push(`${applied}x ${it.nombre}`);
                }
            });
        }

        const pago = {
            id: 'pag_' + Date.now(),
            fecha: new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }),
            timestamp: Date.now(),
            monto: amt,
            metodo,
            clienteId,
            detalle: detalleItems.join(', ') || 'Abono a cuenta'
        };
        acc.pagos.push(pago);

        // Si es crédito, sumar al adeudo del cliente
        if (metodo === 'Crédito' && clienteId) {
            const cl = appState.pos.clientes.find(c => c.id === clienteId);
            if (cl) {
                cl.adeudo = Number((cl.adeudo + amt).toFixed(2));
                cl.historial.unshift({
                    id: 'ch_' + Date.now(),
                    fecha: `${getTodayDate()} ${pago.fecha}`,
                    tipo: 'cargo',
                    monto: amt,
                    metodo: 'Crédito',
                    nota: `${acc.nombre}: ${pago.detalle}`
                });
            }
        }

        const totals = getAccountTotals(acc);
        let closedSale = null;

        if (totals.pendiente <= 0.01) {
            const folio = 'T-' + String(appState.pos.config.folioSeq++).padStart(4, '0');
            const costoTotal = acc.items.reduce((s, it) => {
                const prod = appState.pos.productos.find(p => p.id === it.prodId);
                return s + getProductUnitCost(prod) * it.cantidad;
            }, 0);
            closedSale = {
                ...acc,
                folio,
                fecha: getTodayDate(),
                cerradaEn: new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }),
                total: totals.total,
                costoTotal,
                cancelada: false
            };
            appState.pos.ventas.unshift(closedSale);
            appState.pos.cuentasAbiertas = appState.pos.cuentasAbiertas.filter(c => c.id !== acc.id);
            if (appState.pos.cuentasAbiertas.length === 0) createNewAccount('Cuenta 1', false);
            else appState.pos.cuentaActivaId = appState.pos.cuentasAbiertas[0].id;
            showToast(`Cuenta liquidada (${folio})`, 'success');
        } else {
            showToast(`Abono de ${formatMoney(amt)} registrado. Restan ${formatMoney(totals.pendiente)}`, 'success');
        }

        persistState(false);
        posCloseModals();
        renderPosTab();

        // Mostrar opciones rápidas de ticket tras cobrar
        posShowPostPayTicketModal(closedSale || acc, pago);
    };

    function posShowPostPayTicketModal(ticketObj, pago) {
        const root = document.getElementById('posModalsRoot');
        root.innerHTML = `
            <div class="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
                <div class="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-5 text-center space-y-4 animate-fade-in">
                    <div class="w-12 h-12 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center text-2xl mx-auto">
                        <i class="fa-solid fa-check"></i>
                    </div>
                    <div>
                        <h3 class="text-base font-extrabold text-slate-900">Pago Registrado: ${formatMoney(pago.monto)}</h3>
                        <p class="text-xs text-slate-500 mt-0.5">${pago.metodo} · ${ticketObj.folio || ticketObj.nombre}</p>
                    </div>
                    <div class="grid grid-cols-2 gap-2">
                        <button onclick='posPrintTicketObj(${JSON.stringify(ticketObj).replace(/'/g, "&#39;")})' class="bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold py-2.5 rounded-xl flex items-center justify-center gap-1.5">
                            <i class="fa-solid fa-print"></i> Imprimir 58mm
                        </button>
                        <button onclick='posSendWhatsAppObj(${JSON.stringify(ticketObj).replace(/'/g, "&#39;")})' class="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold py-2.5 rounded-xl flex items-center justify-center gap-1.5">
                            <i class="fa-brands fa-whatsapp"></i> WhatsApp
                        </button>
                    </div>
                    <button onclick="posCloseModals()" class="w-full py-2 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-slate-200">Cerrar</button>
                </div>
            </div>
        `;
    }

    // ---------------------------------------------------------------------
    // 5. TICKET TÉRMICO 58mm Y DIGITAL (WHATSAPP)
    // ---------------------------------------------------------------------
    function buildTicketPlainText(t) {
        const cfg = appState.pos.config;
        const totals = getAccountTotals(t);
        const lines = [
            `*${cfg.negocio}*`,
            cfg.direccion ? cfg.direccion : null,
            cfg.telefono ? `Tel: ${cfg.telefono}` : null,
            `--------------------------------`,
            `Folio/Cuenta: ${t.folio || t.nombre}`,
            `Fecha: ${t.fecha || getTodayDate()} ${t.cerradaEn || t.creadaEn || ''}`,
            `--------------------------------`
        ].filter(Boolean);

        t.items.forEach(it => {
            const sub = getItemUnitTotal(it) * it.cantidad;
            lines.push(`${it.cantidad}x ${it.nombre}  ${formatMoney(sub)}`);
            (it.extras || []).forEach(ex => lines.push(`   + ${ex.nombre} (${formatMoney(ex.precio)})`));
        });

        lines.push(`--------------------------------`);
        lines.push(`*TOTAL (IVA inc.): ${formatMoney(totals.total)}*`);
        if (t.pagos && t.pagos.length > 0) {
            lines.push(`Pagos:`);
            t.pagos.forEach(p => lines.push(` - ${p.metodo}: ${formatMoney(p.monto)}`));
        }
        if (totals.pendiente > 0.01) lines.push(`*PENDIENTE: ${formatMoney(totals.pendiente)}*`);
        lines.push(`--------------------------------`);
        if (cfg.mensajeFinal) lines.push(cfg.mensajeFinal);
        return lines.join('\n');
    }

    window.posPrintTicketObj = function (t) {
        const cfg = appState.pos.config;
        const totals = getAccountTotals(t);
        const area = document.getElementById('posPrintArea');
        area.innerHTML = `
            <div style="text-align:center; font-weight:bold; font-size:13px;">${escapeHtml(cfg.negocio)}</div>
            ${cfg.direccion ? `<div style="text-align:center;">${escapeHtml(cfg.direccion)}</div>` : ''}
            ${cfg.telefono ? `<div style="text-align:center;">Tel: ${escapeHtml(cfg.telefono)}</div>` : ''}
            <div style="border-top:1px dashed #000; margin:4px 0;"></div>
            <div>Cuenta: ${escapeHtml(t.folio || t.nombre)}</div>
            <div>Fecha: ${t.fecha || getTodayDate()} ${t.cerradaEn || t.creadaEn || ''}</div>
            <div style="border-top:1px dashed #000; margin:4px 0;"></div>
            ${t.items.map(it => `
                <div style="display:flex; justify-content:space-between;">
                    <span>${it.cantidad}x ${escapeHtml(it.nombre)}</span>
                    <span>${formatMoney(getItemUnitTotal(it) * it.cantidad)}</span>
                </div>
                ${(it.extras || []).map(ex => `<div style="padding-left:8px; font-size:10px;">+ ${escapeHtml(ex.nombre)} (${formatMoney(ex.precio)})</div>`).join('')}
            `).join('')}
            <div style="border-top:1px dashed #000; margin:4px 0;"></div>
            <div style="display:flex; justify-content:space-between; font-weight:bold; font-size:12px;">
                <span>TOTAL (IVA inc.):</span><span>${formatMoney(totals.total)}</span>
            </div>
            ${(t.pagos || []).map(p => `<div style="display:flex; justify-content:space-between; font-size:10px;"><span>${escapeHtml(p.metodo)}</span><span>${formatMoney(p.monto)}</span></div>`).join('')}
            ${totals.pendiente > 0.01 ? `<div style="display:flex; justify-content:space-between; font-weight:bold;"><span>PENDIENTE:</span><span>${formatMoney(totals.pendiente)}</span></div>` : ''}
            <div style="border-top:1px dashed #000; margin:6px 0 4px;"></div>
            <div style="text-align:center; font-size:10px;">${escapeHtml(cfg.mensajeFinal || '')}</div>
        `;
        window.print();
    };

    window.posSendWhatsAppObj = function (t) {
        const text = buildTicketPlainText(t);
        copyTextToClipboard(text, 'Ticket copiado al portapapeles');
        window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
    };

    window.posPrintCurrentAccount = function () { const acc = getActiveAccount(); if (acc) posPrintTicketObj(acc); };
    window.posWhatsAppCurrentAccount = function () { const acc = getActiveAccount(); if (acc) posSendWhatsAppObj(acc); };

    // ---------------------------------------------------------------------
    // 6. SUB-VISTAS: CATÁLOGO, INVENTARIO Y CONFIGURACIÓN
    // ---------------------------------------------------------------------
    function renderPosCatalogoView(container) {
        const claves = Object.keys(appState.pos.inventario).sort();
        container.innerHTML = `
            <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <!-- Productos POS -->
                <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-4">
                    <h3 class="text-base font-bold text-slate-800">Catálogo de Productos (Vinculados a Análisis Base)</h3>
                    <form onsubmit="posSaveProduct(event)" class="grid grid-cols-2 gap-2.5 bg-slate-50 p-3.5 rounded-xl border border-slate-200 text-xs">
                        <input type="text" id="pNombre" required placeholder="Nombre producto *" class="col-span-2 px-3 py-2 rounded-lg border border-slate-300 bg-white">
                        <input type="text" id="pCat" placeholder="Categoría (Ej. Crepas)" class="px-3 py-2 rounded-lg border border-slate-300 bg-white">
                        <input type="number" id="pPrecio" step="0.5" min="0" required placeholder="Precio venta ($) *" class="px-3 py-2 rounded-lg border border-slate-300 bg-white font-bold">
                        <select id="pBaseGroup" class="col-span-2 px-3 py-2 rounded-lg border border-slate-300 bg-white">
                            <option value="">Sin receta vinculada (no descuenta stock)</option>
                            ${(appState.baseGroups || []).map(g => `<option value="${g.id}">Receta: ${escapeHtml(g.nombre)} (Costo: ${formatMoney(getGroupStats(g).unitCost)})</option>`).join('')}
                        </select>
                        <button type="submit" class="col-span-2 bg-slate-900 hover:bg-slate-800 text-amber-400 font-bold py-2 rounded-lg">Agregar Producto</button>
                    </form>
                    <div class="space-y-2 max-h-72 overflow-y-auto custom-scrollbar">
                        ${appState.pos.productos.map(p => `
                            <div class="flex items-center justify-between p-2.5 rounded-xl border border-slate-200 text-xs">
                                <div>
                                    <div class="font-bold text-slate-900">${escapeHtml(p.nombre)} <span class="text-emerald-700">${formatMoney(p.precio)}</span></div>
                                    <div class="text-[10px] text-slate-500">${escapeHtml(p.categoria || 'General')} · Costo receta: ${formatMoney(getProductUnitCost(p))}</div>
                                </div>
                                <button onclick="posDeleteProduct('${p.id}')" class="text-red-500 hover:bg-red-50 p-1.5 rounded-lg"><i class="fa-solid fa-trash"></i></button>
                            </div>
                        `).join('')}
                    </div>
                </div>

                <!-- Ingredientes Extra -->
                <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-4">
                    <h3 class="text-base font-bold text-indigo-900">Ingredientes Extra / Toppings</h3>
                    <form onsubmit="posSaveExtra(event)" class="grid grid-cols-2 gap-2.5 bg-indigo-50/50 p-3.5 rounded-xl border border-indigo-200 text-xs">
                        <input type="text" id="eNombre" required placeholder="Nombre extra (Ej. Nutella) *" class="col-span-2 px-3 py-2 rounded-lg border border-indigo-200 bg-white">
                        <input type="text" id="eGrupo" placeholder="Agrupador (Ej. Toppings)" class="px-3 py-2 rounded-lg border border-indigo-200 bg-white">
                        <input type="number" id="ePrecio" step="0.5" min="0" required placeholder="Precio extra ($) *" class="px-3 py-2 rounded-lg border border-indigo-200 bg-white font-bold">
                        <select id="eClave" class="col-span-2 px-3 py-2 rounded-lg border border-indigo-200 bg-white">
                            <option value="">Sin insumo vinculado</option>
                            ${claves.map(k => `<option value="${escapeHtml(k)}">Descontar de: ${escapeHtml(k)}</option>`).join('')}
                        </select>
                        <input type="number" id="eCant" step="0.01" min="0" placeholder="Porción a descontar" class="px-3 py-2 rounded-lg border border-indigo-200 bg-white">
                        <select id="eUnidad" class="px-3 py-2 rounded-lg border border-indigo-200 bg-white">
                            <option value="g">g</option><option value="kg">kg</option><option value="ml">ml</option><option value="L">L</option><option value="pz">pz</option>
                        </select>
                        <button type="submit" class="col-span-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">Agregar Extra</button>
                    </form>
                    <div class="space-y-2 max-h-72 overflow-y-auto custom-scrollbar">
                        ${appState.pos.extras.map(ex => `
                            <div class="flex items-center justify-between p-2.5 rounded-xl border border-indigo-100 bg-indigo-50/30 text-xs">
                                <div>
                                    <div class="font-bold text-indigo-950">${escapeHtml(ex.nombre)} <span class="text-indigo-700">+${formatMoney(ex.precio)}</span></div>
                                    <div class="text-[10px] text-slate-500">${escapeHtml(ex.grupo || 'Extras')} ${ex.claveInsumo ? `· Descuenta ${ex.cantidad}${ex.unidad} de ${ex.claveInsumo}` : ''}</div>
                                </div>
                                <button onclick="posDeleteExtra('${ex.id}')" class="text-red-500 hover:bg-red-50 p-1.5 rounded-lg"><i class="fa-solid fa-trash"></i></button>
                            </div>
                        `).join('')}
                    </div>
                </div>
            </div>
        `;
    }

    window.posSaveProduct = function (e) {
        e.preventDefault();
        appState.pos.productos.push({
            id: 'prod_' + Date.now(),
            nombre: document.getElementById('pNombre').value.trim(),
            categoria: document.getElementById('pCat').value.trim() || 'General',
            precio: parseFloat(document.getElementById('pPrecio').value) || 0,
            baseGroupId: document.getElementById('pBaseGroup').value || '',
            activo: true
        });
        persistState(false);
        renderPosTab();
        showToast('Producto agregado al POS', 'success');
    };
    window.posDeleteProduct = function (id) {
        appState.pos.productos = appState.pos.productos.filter(p => p.id !== id);
        persistState(false);
        renderPosTab();
    };
    window.posSaveExtra = function (e) {
        e.preventDefault();
        appState.pos.extras.push({
            id: 'ext_' + Date.now(),
            nombre: document.getElementById('eNombre').value.trim(),
            grupo: document.getElementById('eGrupo').value.trim() || 'Extras',
            precio: parseFloat(document.getElementById('ePrecio').value) || 0,
            claveInsumo: document.getElementById('eClave').value || '',
            cantidad: parseFloat(document.getElementById('eCant').value) || 0,
            unidad: document.getElementById('eUnidad').value
        });
        persistState(false);
        renderPosTab();
        showToast('Ingrediente extra agregado', 'success');
    };
    window.posDeleteExtra = function (id) {
        appState.pos.extras = appState.pos.extras.filter(e => e.id !== id);
        persistState(false);
        renderPosTab();
    };

    function renderPosInventarioView(container) {
        const keys = Object.keys(appState.pos.inventario).sort();
        container.innerHTML = `
            <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-4">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h3 class="text-base font-bold text-slate-800">Inventario de Insumos (Conectado a BD Insumos)</h3>
                        <p class="text-xs text-slate-500">Se descuenta automáticamente al cobrar cada receta y extra</p>
                    </div>
                    <button onclick="posSendLowStockToShopping()" class="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-3.5 py-2 rounded-xl flex items-center gap-1.5">
                        <i class="fa-solid fa-cart-plus"></i> Enviar Stock Bajo a "Ir de Compras"
                    </button>
                </div>
                <div class="overflow-x-auto">
                    <table class="w-full text-left text-xs border-collapse">
                        <thead>
                            <tr class="bg-slate-50 border-b border-slate-200 text-[11px] uppercase text-slate-500 font-bold">
                                <th class="py-2.5 px-3">Clave Insumo</th>
                                <th class="py-2.5 px-3 text-right">Stock Actual</th>
                                <th class="py-2.5 px-3 text-right">Stock Mínimo</th>
                                <th class="py-2.5 px-3">Unidad</th>
                                <th class="py-2.5 px-3 text-center">Estado</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-slate-100">
                            ${keys.map(k => {
                                const inv = appState.pos.inventario[k];
                                const low = inv.stock <= inv.minStock;
                                return `
                                    <tr class="${low ? 'bg-red-50/60' : ''}">
                                        <td class="py-2.5 px-3 font-bold text-slate-900">${escapeHtml(k)}</td>
                                        <td class="py-2.5 px-3 text-right">
                                            <input type="number" step="0.01" value="${inv.stock}" onchange="posUpdateInv('${escapeHtml(k)}', 'stock', this.value)" class="w-24 px-2 py-1 rounded-lg border border-slate-300 text-right font-bold bg-white">
                                        </td>
                                        <td class="py-2.5 px-3 text-right">
                                            <input type="number" step="0.01" value="${inv.minStock}" onchange="posUpdateInv('${escapeHtml(k)}', 'minStock', this.value)" class="w-20 px-2 py-1 rounded-lg border border-slate-300 text-right bg-white">
                                        </td>
                                        <td class="py-2.5 px-3 font-semibold text-slate-600">${escapeHtml(inv.unidad)}</td>
                                        <td class="py-2.5 px-3 text-center">
                                            ${inv.stock <= 0 ? `<span class="bg-red-600 text-white text-[10px] font-bold px-2 py-0.5 rounded-full">AGOTADO</span>` : low ? `<span class="bg-amber-500 text-slate-900 text-[10px] font-bold px-2 py-0.5 rounded-full">BAJO</span>` : `<span class="bg-emerald-100 text-emerald-800 text-[10px] font-bold px-2 py-0.5 rounded-full">OK</span>`}
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    }

    window.posUpdateInv = function (clave, field, val) {
        if (!appState.pos.inventario[clave]) return;
        appState.pos.inventario[clave][field] = parseFloat(val) || 0;
        persistState(false);
        renderPosTab();
    };

    window.posSendLowStockToShopping = function () {
        let added = 0;
        Object.entries(appState.pos.inventario).forEach(([clave, inv]) => {
            if (inv.stock <= inv.minStock && !appState.shoppingList.some(s => s.clave === clave && !s.checked)) {
                const best = findBestInsumoByClave(clave);
                appState.shoppingList.unshift({
                    id: 'shop_' + Date.now() + '_' + added,
                    clave,
                    descripcion: best ? best.item.descripcion : clave,
                    cantidad: 1,
                    checked: false,
                    selectedInsumoId: best ? best.item.id : null,
                    manualPrice: 0,
                    showOptions: false
                });
                added++;
            }
        });
        persistState(false);
        renderShoppingList();
        showToast(added > 0 ? `${added} insumos enviados a Ir de Compras` : 'No hay insumos nuevos con stock bajo', added > 0 ? 'success' : 'info');
    };

    function renderPosConfigView(container) {
        const cfg = appState.pos.config;
        container.innerHTML = `
            <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 max-w-lg">
                <h3 class="text-base font-bold text-slate-800 mb-4">Datos del Negocio (Encabezado Ticket 58mm)</h3>
                <form onsubmit="posSaveConfig(event)" class="space-y-3 text-xs">
                    <div><label class="block font-bold text-slate-600 mb-1">Nombre del Negocio</label><input type="text" id="cfgNegocio" value="${escapeHtml(cfg.negocio)}" required class="w-full px-3 py-2 rounded-xl border border-slate-300"></div>
                    <div><label class="block font-bold text-slate-600 mb-1">Dirección</label><input type="text" id="cfgDir" value="${escapeHtml(cfg.direccion)}" class="w-full px-3 py-2 rounded-xl border border-slate-300"></div>
                    <div><label class="block font-bold text-slate-600 mb-1">Teléfono / WhatsApp</label><input type="text" id="cfgTel" value="${escapeHtml(cfg.telefono)}" class="w-full px-3 py-2 rounded-xl border border-slate-300"></div>
                    <div><label class="block font-bold text-slate-600 mb-1">Mensaje al pie del ticket</label><input type="text" id="cfgMsg" value="${escapeHtml(cfg.mensajeFinal)}" class="w-full px-3 py-2 rounded-xl border border-slate-300"></div>
                    <button type="submit" class="bg-slate-900 hover:bg-slate-800 text-amber-400 font-bold px-5 py-2.5 rounded-xl">Guardar Configuración</button>
                </form>
            </div>
        `;
    }

    window.posSaveConfig = function (e) {
        e.preventDefault();
        appState.pos.config.negocio = document.getElementById('cfgNegocio').value.trim();
        appState.pos.config.direccion = document.getElementById('cfgDir').value.trim();
        appState.pos.config.telefono = document.getElementById('cfgTel').value.trim();
        appState.pos.config.mensajeFinal = document.getElementById('cfgMsg').value.trim();
        persistState(false);
        showToast('Configuración de ticket guardada', 'success');
    };

    // ---------------------------------------------------------------------
    // 7. PESTAÑA CAJA Y TRANSACCIONES
    // ---------------------------------------------------------------------
    function getCajaSummary() {
        const caja = appState.pos.caja;
        const since = caja.fechaApertura || 0;
        const byMethod = { 'Efectivo': 0, 'Tarjeta Débito': 0, 'Tarjeta Crédito': 0, 'Transferencia': 0 };

        // Sumar pagos de ventas cerradas + cuentas abiertas + abonos de clientes desde apertura
        const allPayments = [];
        appState.pos.ventas.filter(v => !v.cancelada).forEach(v => (v.pagos || []).forEach(p => allPayments.push(p)));
        appState.pos.cuentasAbiertas.forEach(c => (c.pagos || []).forEach(p => allPayments.push(p)));
        appState.pos.clientes.forEach(cl => (cl.historial || []).filter(h => h.tipo === 'abono').forEach(h => allPayments.push(h)));

        allPayments.forEach(p => {
            if ((p.timestamp || 0) >= since && byMethod[p.metodo] !== undefined) {
                byMethod[p.metodo] += parseFloat(p.monto) || 0;
            }
        });

        const entradas = caja.movimientos.filter(m => m.tipo === 'entrada').reduce((s, m) => s + m.monto, 0);
        const salidas = caja.movimientos.filter(m => m.tipo === 'salida').reduce((s, m) => s + m.monto, 0);
        const efectivoEsperado = (parseFloat(caja.fondoInicial) || 0) + byMethod['Efectivo'] + entradas - salidas;

        return { byMethod, entradas, salidas, efectivoEsperado };
    }

    window.renderCajaTab = function () {
        ensurePosState();
        const root = document.getElementById('tab-caja');
        if (!root) return;
        const caja = appState.pos.caja;
        const sum = getCajaSummary();

        root.innerHTML = `
            <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <!-- Control de Caja -->
                <div class="lg:col-span-5 bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-4">
                    <div class="flex items-center justify-between">
                        <h2 class="text-lg font-bold text-slate-800">Control y Corte de Caja</h2>
                        <span class="text-xs font-bold px-2.5 py-1 rounded-full ${caja.abierta ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'}">${caja.abierta ? 'ABIERTA' : 'CERRADA'}</span>
                    </div>

                    ${!caja.abierta ? `
                        <form onsubmit="posOpenCaja(event)" class="space-y-3 bg-slate-50 p-4 rounded-xl border border-slate-200 text-xs">
                            <label class="block font-bold text-slate-700">Fondo Inicial en Efectivo ($)</label>
                            <input type="number" id="cajaFondoInput" step="0.01" min="0" value="500" required class="w-full px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-base font-extrabold">
                            <button type="submit" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 rounded-xl">Abrir Caja del Día</button>
                        </form>
                    ` : `
                        <div class="grid grid-cols-2 gap-2.5 text-xs">
                            <div class="p-3 rounded-xl bg-slate-50 border border-slate-200"><div class="text-slate-500">Fondo Inicial</div><div class="text-base font-extrabold">${formatMoney(caja.fondoInicial)}</div></div>
                            <div class="p-3 rounded-xl bg-emerald-50 border border-emerald-200"><div class="text-emerald-700 font-bold">Efectivo Esperado</div><div class="text-base font-extrabold text-emerald-900">${formatMoney(sum.efectivoEsperado)}</div></div>
                            <div class="p-2.5 rounded-xl bg-slate-50 border">Efectivo Ventas: <strong>${formatMoney(sum.byMethod['Efectivo'])}</strong></div>
                            <div class="p-2.5 rounded-xl bg-slate-50 border">Débito: <strong>${formatMoney(sum.byMethod['Tarjeta Débito'])}</strong></div>
                            <div class="p-2.5 rounded-xl bg-slate-50 border">Crédito: <strong>${formatMoney(sum.byMethod['Tarjeta Crédito'])}</strong></div>
                            <div class="p-2.5 rounded-xl bg-slate-50 border">Transferencia: <strong>${formatMoney(sum.byMethod['Transferencia'])}</strong></div>
                        </div>

                        <!-- Registrar Entrada / Salida -->
                        <form onsubmit="posAddCajaMov(event)" class="bg-slate-50 p-3.5 rounded-xl border border-slate-200 space-y-2 text-xs">
                            <div class="font-bold text-slate-700">Registrar Entrada o Salida de Efectivo</div>
                            <div class="grid grid-cols-2 gap-2">
                                <select id="movTipo" class="px-2.5 py-2 rounded-lg border border-slate-300 bg-white font-bold">
                                    <option value="salida">Salida (Gasto/Retiro)</option>
                                    <option value="entrada">Entrada (Ingreso)</option>
                                </select>
                                <input type="number" id="movMonto" step="0.01" min="0.01" required placeholder="Monto ($)" class="px-2.5 py-2 rounded-lg border border-slate-300 bg-white font-bold">
                            </div>
                            <input type="text" id="movMotivo" required placeholder="Motivo (Ej. Compra hielo, retiro)" class="w-full px-2.5 py-2 rounded-lg border border-slate-300 bg-white">
                            <button type="submit" class="w-full bg-slate-900 text-white font-bold py-2 rounded-lg">Registrar Movimiento</button>
                        </form>

                        <!-- Cierre de Caja -->
                        <form onsubmit="posCloseCaja(event)" class="bg-amber-50 p-3.5 rounded-xl border border-amber-200 space-y-2 text-xs">
                            <div class="font-bold text-amber-900">Realizar Corte y Cerrar Caja</div>
                            <input type="number" id="cajaConteoFisico" step="0.01" min="0" required placeholder="Efectivo contado físicamente ($)" class="w-full px-3 py-2 rounded-lg border border-amber-300 bg-white font-bold">
                            <button type="submit" class="w-full bg-amber-500 hover:bg-amber-600 text-slate-900 font-extrabold py-2 rounded-lg">Cerrar Caja y Guardar Corte</button>
                        </form>
                    `}
                </div>

                <!-- Historial de Ventas y Movimientos -->
                <div class="lg:col-span-7 bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-4">
                    <h2 class="text-lg font-bold text-slate-800">Historial de Ventas (Tickets Cerrados)</h2>
                    <div class="space-y-2 max-h-[420px] overflow-y-auto custom-scrollbar">
                        ${appState.pos.ventas.length === 0 ? `<div class="py-8 text-center text-xs text-slate-400">Aún no hay ventas cerradas.</div>` : appState.pos.ventas.map(v => `
                            <div class="p-3 rounded-xl border ${v.cancelada ? 'bg-red-50/50 border-red-200 opacity-70' : 'bg-slate-50 border-slate-200'} flex items-center justify-between gap-2 text-xs">
                                <div>
                                    <div class="font-extrabold text-slate-900">${escapeHtml(v.folio)} · ${escapeHtml(v.nombre)} ${v.cancelada ? '<span class="text-red-600">(CANCELADA)</span>' : ''}</div>
                                    <div class="text-[11px] text-slate-500">${v.fecha} ${v.cerradaEn} · Utilidad est.: <strong class="text-emerald-700">${formatMoney(v.total - (v.costoTotal || 0))}</strong></div>
                                </div>
                                <div class="flex items-center gap-2">
                                    <span class="text-sm font-extrabold text-slate-900">${formatMoney(v.total)}</span>
                                    <button onclick='posPrintTicketObj(${JSON.stringify(v).replace(/'/g, "&#39;")})' class="p-2 rounded-lg bg-slate-200 hover:bg-slate-300" title="Reimprimir"><i class="fa-solid fa-print"></i></button>
                                    ${!v.cancelada ? `<button onclick="posCancelSale('${v.folio}')" class="p-2 rounded-lg bg-red-100 hover:bg-red-200 text-red-600" title="Cancelar venta"><i class="fa-solid fa-ban"></i></button>` : ''}
                                </div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            </div>
        `;
    };

    window.posOpenCaja = function (e) {
        e.preventDefault();
        appState.pos.caja.abierta = true;
        appState.pos.caja.fechaApertura = Date.now();
        appState.pos.caja.fondoInicial = parseFloat(document.getElementById('cajaFondoInput').value) || 0;
        appState.pos.caja.movimientos = [];
        persistState(false);
        renderCajaTab();
        showToast('Caja abierta correctamente', 'success');
    };

    window.posAddCajaMov = function (e) {
        e.preventDefault();
        appState.pos.caja.movimientos.unshift({
            id: 'mov_' + Date.now(),
            fecha: new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }),
            tipo: document.getElementById('movTipo').value,
            monto: parseFloat(document.getElementById('movMonto').value) || 0,
            motivo: document.getElementById('movMotivo').value.trim()
        });
        persistState(false);
        renderCajaTab();
        showToast('Movimiento registrado en caja', 'success');
    };

    window.posCloseCaja = function (e) {
        e.preventDefault();
        const conteo = parseFloat(document.getElementById('cajaConteoFisico').value) || 0;
        const sum = getCajaSummary();
        const diff = Number((conteo - sum.efectivoEsperado).toFixed(2));
        appState.pos.caja.historialCortes.unshift({
            fecha: getTodayDate(),
            esperado: sum.efectivoEsperado,
            contado: conteo,
            diferencia: diff,
            byMethod: sum.byMethod
        });
        appState.pos.caja.abierta = false;
        persistState(false);
        renderCajaTab();
        showToast(`Corte guardado. Diferencia: ${formatMoney(diff)}`, diff === 0 ? 'success' : 'warning');
    };

    window.posCancelSale = function (folio) {
        const v = appState.pos.ventas.find(x => x.folio === folio);
        if (!v || v.cancelada) return;
        openConfirmModal('Cancelar Venta', `¿Cancelar ${folio}? Se reintegrarán los insumos al inventario.`, () => {
            v.cancelada = true;
            v.items.forEach(it => {
                const prod = appState.pos.productos.find(p => p.id === it.prodId);
                if (prod) applyInventoryDelta(getProductIngredientsPerUnit(prod).map(r => ({ ...r, cantidad: r.cantidad * it.cantidad })), 1);
                (it.extras || []).forEach(ex => {
                    if (ex.claveInsumo) applyInventoryDelta([{ clave: ex.claveInsumo, cantidad: (parseFloat(ex.cantidad) || 0) * it.cantidad, unidad: ex.unidad }], 1);
                });
            });
            persistState(false);
            renderCajaTab();
            showToast(`Venta ${folio} cancelada e inventario reintegrado`, 'info');
        });
    };

    // ---------------------------------------------------------------------
    // 8. PESTAÑA CLIENTES Y CRÉDITOS
    // ---------------------------------------------------------------------
    window.renderCreditosTab = function () {
        ensurePosState();
        const root = document.getElementById('tab-creditos');
        if (!root) return;

        root.innerHTML = `
            <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div class="lg:col-span-4 bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-4">
                    <h2 class="text-lg font-bold text-slate-800">Nuevo Cliente</h2>
                    <form onsubmit="posAddClient(event)" class="space-y-3 text-xs">
                        <input type="text" id="clNombre" required placeholder="Nombre completo *" class="w-full px-3 py-2.5 rounded-xl border border-slate-300">
                        <input type="text" id="clTel" placeholder="Teléfono / WhatsApp" class="w-full px-3 py-2.5 rounded-xl border border-slate-300">
                        <button type="submit" class="w-full bg-slate-900 hover:bg-slate-800 text-amber-400 font-bold py-2.5 rounded-xl">Registrar Cliente</button>
                    </form>
                </div>

                <div class="lg:col-span-8 bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-3">
                    <h2 class="text-lg font-bold text-slate-800">Directorio de Créditos y Abonos</h2>
                    ${appState.pos.clientes.length === 0 ? `<div class="py-8 text-center text-xs text-slate-400">No hay clientes registrados.</div>` : appState.pos.clientes.map(cl => `
                        <div class="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-2 text-xs">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                    <div class="text-sm font-extrabold text-slate-900">${escapeHtml(cl.nombre)}</div>
                                    <div class="text-slate-500">${escapeHtml(cl.telefono || 'Sin teléfono')}</div>
                                </div>
                                <div class="flex items-center gap-3">
                                    <div class="text-right">
                                        <div class="text-[10px] uppercase font-bold text-slate-400">Adeudo Actual</div>
                                        <div class="text-base font-extrabold ${cl.adeudo > 0 ? 'text-red-600' : 'text-emerald-700'}">${formatMoney(cl.adeudo)}</div>
                                    </div>
                                    ${cl.adeudo > 0 ? `<button onclick="posAbonarCliente('${cl.id}')" class="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-3 py-2 rounded-xl">Registrar Abono</button>` : ''}
                                </div>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>
        `;
    };

    window.posAddClient = function (e) {
        e.preventDefault();
        appState.pos.clientes.unshift({
            id: 'cl_' + Date.now(),
            nombre: document.getElementById('clNombre').value.trim(),
            telefono: document.getElementById('clTel').value.trim(),
            adeudo: 0,
            historial: []
        });
        persistState(false);
        renderCreditosTab();
        showToast('Cliente registrado', 'success');
    };

    window.posAbonarCliente = function (clId) {
        const cl = appState.pos.clientes.find(c => c.id === clId);
        if (!cl) return;
        const montoStr = prompt(`Abono para ${cl.nombre} (Adeudo: ${formatMoney(cl.adeudo)}):`, cl.adeudo.toFixed(2));
        const monto = parseFloat(montoStr);
        if (!monto || monto <= 0) return;
        const metodo = prompt('Método de pago (Efectivo, Tarjeta Débito, Tarjeta Crédito, Transferencia):', 'Efectivo') || 'Efectivo';

        cl.adeudo = Math.max(0, Number((cl.adeudo - monto).toFixed(2)));
        cl.historial.unshift({
            id: 'ab_' + Date.now(),
            fecha: getTodayDate(),
            timestamp: Date.now(),
            tipo: 'abono',
            monto,
            metodo
        });
        persistState(false);
        renderCreditosTab();
        showToast(`Abono de ${formatMoney(monto)} registrado en caja (${metodo})`, 'success');
    };
})();
