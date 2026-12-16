import { useState, useMemo, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { collection, query, where, getDocs, deleteDoc, doc } from 'firebase/firestore'
import { db } from '../firebase'
import { useAuth } from '../AuthContext'
import { useData } from '../DataContext'
import { useCarrier } from '../carriers/CarrierContext'
import { perdonarClaim, quitarPerdon, decidirClaimRepetido, perdonarVarios, quitarPerdonVarios, cambiarMetodoClaim, cambiarMetodoVarios } from '../utils/claims'
import { porCiudad, claimsDeCiudad, claimsValidos, detectarClaimsRepetidos, detectarTrackingDuplicado, feeDeClaim, metodoDe, categoriaClaim, etiquetaCategoria, TODAS } from '../utils/calc'
import { nombreCiudad } from '../constants'
import { money, num } from '../utils/format'
import { exportarExcel, exportarPDF } from '../utils/exportar'
import { AlertTriangle, Handshake, Ban, Percent, TrendingDown, Copy, Check, X, FileSpreadsheet, FileText, DollarSign, ChevronDown, Clock, Trash2 } from 'lucide-react'
import { Card, KPI, PageTitle, Boton, Tabla, Badge, Input, Select, Cargando, EstadoVacio } from '../components/ui'
import { useLang } from '../i18n'
import { conCarrier } from '../utils/carrierTexto'

export default function Claims() {
  const { t } = useLang()
  const { perfil, esSuperAdmin } = useAuth()
  // Solo owner/admin/superadmin ven la info financiera de Gofo (igual que el resto de la
  // app). Al MANAGER se le ocultan la columna Categoría·Método y Monto Gofo, y las tarjetas
  // de "Descuento a choferes" y "Te descontó Gofo".
  const verGofo = esSuperAdmin || perfil?.role === 'owner' || perfil?.role === 'admin'
  const ocultarGofo = !verGofo
  const { claims, facturaRango: selectedInvoice, selectedCity, invoicesRango, reloadClaims, cargando } = useData()
  const [verRefunds, setVerRefunds] = useState(false)
  const [fCourier, setFCourier] = useState('')
  const [fTipo, setFTipo] = useState('')
  const [fEstado, setFEstado] = useState('')
  const [perdonandoId, setPerdonandoId] = useState(null)
  const [motivo, setMotivo] = useState('')
  const [ocupado, setOcupado] = useState(false)
  // multiselección
  const [sel, setSel] = useState(() => new Set())
  const [lote, setLote] = useState(false) // true = capturando motivo del lote
  const [motivoLote, setMotivoLote] = useState('')

  const base = useMemo(() => claimsDeCiudad(claims, selectedCity, selectedInvoice), [claims, selectedCity, selectedInvoice])
  // REEMBOLSOS (Refunds de SpeedX, formato nuevo): plata que SpeedX DEVUELVE. Se
  // guardan en cada factura (refundsData); aquí se juntan del rango y se agrupan por
  // chofer. No se "cobran" a nadie: solo se muestran para tener la cuenta clara.
  const refunds = useMemo(() => {
    const out = []
    for (const inv of (invoicesRango || [])) {
      for (const rf of (inv.refundsData || [])) {
        if (selectedCity && selectedCity !== TODAS && (rf.ciudad || inv.ciudad) !== selectedCity) continue
        out.push({ ...rf, semana: inv.semana })
      }
    }
    return out
  }, [invoicesRango, selectedCity])
  const refundsPorChofer = useMemo(() => {
    const m = {}
    for (const rf of refunds) { const k = rf.courier || '—'; m[k] = m[k] || { n: 0, total: 0 }; m[k].n++; m[k].total += Math.abs(rf.monto || 0) }
    return Object.entries(m).map(([courier, vv]) => ({ courier, ...vv })).sort((a, b) => b.total - a.total)
  }, [refunds])
  const totalRefunds = useMemo(() => refunds.reduce((a, rf) => a + Math.abs(rf.monto || 0), 0), [refunds])
  const couriers = useMemo(() => [...new Set(base.map((c) => c.courier))].sort(), [base])
  const tipos = useMemo(() => [...new Set(base.map((c) => c.claimType).filter(Boolean))].sort(), [base])

  // Casos de claim repetido (mismo waybill) y su estado de revisión por waybill.
  const casosRepetidos = useMemo(() => detectarClaimsRepetidos(base), [base])
  const estadoPorWaybill = useMemo(() => {
    const m = {}
    for (const g of casosRepetidos) m[g.waybill] = g.estado
    return m
  }, [casosRepetidos])
  const pendientesRepetidos = casosRepetidos.filter((g) => (g.estado || 'pendiente') === 'pendiente')

  // Tracking DUPLICADO: el mismo número cobrado en 2+ claims activos (otra ciudad o
  // el mismo chofer). Se detecta sobre TODOS los claims del rango (todas las
  // ciudades), no solo la ciudad filtrada, para no perder el cruce entre ciudades.
  const trackingDuplicados = useMemo(() => detectarTrackingDuplicado(claims), [claims])

  const resolverRepetido = async (caso, decision) => {
    setOcupado(true)
    await decidirClaimRepetido(caso.claims, decision, perfil)
    await reloadClaims()
    setOcupado(false)
  }

  // Solución: deja UN solo cobro por tracking. Conserva el más antiguo y perdona los
  // demás claims activos del mismo waybill, con un motivo claro y auditable.
  const resolverDuplicado = async (caso) => {
    const activos = caso.claims.filter((c) => !c.perdonado)
    const conservar = activos[0]
    const sobrantes = activos.slice(1)
    if (!sobrantes.length) return
    setOcupado(true)
    const motivo = `${t('Tracking duplicado')} ${caso.waybill} — ${t('ya se cobra en')} ${nombreCiudad(conservar?.ciudad) || conservar?.courier || '—'}`
    await perdonarVarios(sobrantes, motivo, perfil)
    await reloadClaims()
    setOcupado(false)
  }

  const filtrados = base.filter((c) => {
    if (fCourier && c.courier !== fCourier) return false
    if (fTipo && c.claimType !== fTipo) return false
    if (fEstado === 'perdonado' && !c.perdonado) return false
    if (fEstado === 'activo' && c.perdonado) return false
    return true
  })

  const validos = useMemo(() => claimsValidos(base), [base])
  const totalClaims = validos.length
  const perdonados = validos.filter((c) => c.perdonado).length
  const activos = totalClaims - perdonados
  // Descuento a choferes = suma de la multa de cada claim activo, según su tipo/modo
  // (general, reducida para tracking interruption/lost, o "real" = lo de Gofo).
  // ANTI DOBLE-COBRO: un mismo tracking se cobra UNA vez por chofer aunque esté en
  // varias ciudades (igual que en el pago real).
  const _trackVisto = new Set()
  const descuentoChoferes = validos.filter((c) => !c.perdonado).reduce((a, c) => {
    const wb = (c.waybill || '').trim()
    const k = `${(c.courier || '').trim().toLowerCase()}||${wb.toUpperCase()}`
    if (wb && _trackVisto.has(k)) return a // duplicado de otra ciudad → no se recobra
    if (wb) _trackVisto.add(k)
    return a + feeDeClaim(selectedInvoice, c.ciudad, c)
  }, 0)
  const descuentoGofo = base.reduce((a, c) => a + (c.montoGofo || 0), 0)

  // ---- multiselección (respeta los filtros activos) ----
  const idsFiltrados = filtrados.map((c) => c.id)
  const todosSel = idsFiltrados.length > 0 && idsFiltrados.every((id) => sel.has(id))
  const toggleUno = (id) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  const toggleTodos = () => setSel((s) => {
    const n = new Set(s)
    if (todosSel) idsFiltrados.forEach((id) => n.delete(id))
    else idsFiltrados.forEach((id) => n.add(id))
    return n
  })
  const seleccionados = filtrados.filter((c) => sel.has(c.id))
  const selPorPerdonar = seleccionados.filter((c) => !c.perdonado)
  const selPorRestaurar = seleccionados.filter((c) => c.perdonado)
  const limpiarSel = () => { setSel(new Set()); setLote(false); setMotivoLote('') }

  const confirmarLote = async () => {
    setOcupado(true)
    await perdonarVarios(selPorPerdonar, motivoLote, perfil)
    await reloadClaims()
    limpiarSel()
    setOcupado(false)
  }
  const quitarPerdonLote = async () => {
    setOcupado(true)
    await quitarPerdonVarios(selPorRestaurar)
    await reloadClaims()
    limpiarSel()
    setOcupado(false)
  }

  const confirmarPerdon = async (claim) => {
    setOcupado(true)
    await perdonarClaim(claim, motivo, perfil)
    await reloadClaims()
    setPerdonandoId(null)
    setMotivo('')
    setOcupado(false)
  }
  const restaurar = async (claim) => {
    setOcupado(true)
    await quitarPerdon(claim)
    await reloadClaims()
    setOcupado(false)
  }

  // Construye las filas a exportar desde los claims FILTRADOS (respeta ocultarGofo:
  // al manager no se le exportan monto/método de Gofo, igual que en pantalla).
  const filasExport = () => filtrados.map((c) => {
    const fila = {
      Waybill: c.waybill || '',
      Chofer: c.courier || '',
      Fecha: c.date || '',
      Tipo: c.claimType || '',
      Ciudad: nombreCiudad(c.ciudad),
      Estado: c.perdonado ? t('Perdonado') : t('Activo'),
      Motivo: c.motivo || '',
    }
    if (!ocultarGofo) {
      fila['Categoría'] = etiquetaCategoria(c.categoria || categoriaClaim(c.claimType))
      fila['Método'] = (c.metodo === 'M1' || c.metodo === 'M2' || c.metodo === 'M3') ? c.metodo : 'Auto'
      fila['Monto Gofo'] = Number(c.montoGofo) || 0
      fila['Multa chofer'] = c.perdonado ? 0 : feeDeClaim(selectedInvoice, c.ciudad, c)
    }
    return fila
  })
  const nombreBase = () => `claims_${(selectedCity || 'todos')}_${String(selectedInvoice || '').replace(/[^\w-]+/g, '')}`.replace(/_+$/,'')
  const subtitulo = `${selectedCity ? nombreCiudad(selectedCity) : t('Todas las ciudades')} · ${selectedInvoice || '—'} · ${filtrados.length} ${t('claim(s)')}`

  const exportarAExcel = () => {
    const rows = filasExport()
    if (!rows.length) { window.alert(t('Sin claims con estos filtros.')); return }
    exportarExcel(nombreBase(), [{ nombre: 'Claims', rows }])
  }
  const exportarAPDF = async () => {
    const rows = filasExport()
    if (!rows.length) { window.alert(t('Sin claims con estos filtros.')); return }
    const head = Object.keys(rows[0])
    const body = rows.map((r) => head.map((k) => (typeof r[k] === 'number' ? money(r[k]) : r[k])))
    await exportarPDF(nombreBase(), t('Claims'), subtitulo, [{ titulo: null, head, body }])
  }

  // Cambiar el método (M1/M2/M3 o 'auto') de UN claim.
  const cambiarMetodo = async (claim, metodo) => {
    setOcupado(true)
    await cambiarMetodoClaim(claim, metodo === 'auto' ? null : metodo)
    await reloadClaims()
    setOcupado(false)
  }
  // Cambiar el método de los seleccionados.
  const cambiarMetodoLote = async (metodo) => {
    setOcupado(true)
    await cambiarMetodoVarios(seleccionados, metodo === 'auto' ? null : metodo)
    await reloadClaims()
    limpiarSel()
    setOcupado(false)
  }

  return (
    <div>
      <PageTitle>{t('Claims')}</PageTitle>

      {/* PENDING CLAIMS de SpeedX: informativos, aún no cobran. */}
      <PendientesSpeedXCard />

      {/* REEMBOLSOS (Refunds de SpeedX): plata que SpeedX DEVUELVE, por chofer. */}
      {refunds.length > 0 && (
        <Card className="mb-4 border border-emerald-200 p-4 dark:border-emerald-500/30">
          <button onClick={() => setVerRefunds((o) => !o)} className="flex w-full items-center gap-2 text-left">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-emerald-600/10 text-emerald-600"><DollarSign size={17} /></span>
            <div className="min-w-0">
              <div className="font-bold text-brand-navy dark:text-slate-100">{t('Reembolsos (Refunds)')} <Badge color="green">{refunds.length}</Badge></div>
              <div className="text-xs text-slate-500 dark:text-slate-400">{t('Plata que SpeedX te DEVUELVE de claims previos. Ya está incluida en lo que cobras; aquí la ves por chofer.')}</div>
            </div>
            <span className="ml-auto text-lg font-bold text-emerald-600">+{money(totalRefunds)}</span>
            <ChevronDown size={18} strokeWidth={2} className={`transition ${verRefunds ? 'rotate-180' : ''}`} />
          </button>
          {verRefunds && (
            <div className="scroll-thin mt-3 max-h-72 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700/60">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-100 dark:bg-slate-800"><tr>
                  <th className="px-3 py-2 text-left font-semibold">{t('Chofer')}</th>
                  <th className="px-3 py-2 text-right font-semibold">{t('Reembolsos')}</th>
                  <th className="px-3 py-2 text-right font-semibold">{t('Monto')}</th>
                </tr></thead>
                <tbody>
                  {refundsPorChofer.map((f) => (
                    <tr key={f.courier} className="border-t border-slate-100 dark:border-slate-700/50">
                      <td className="px-3 py-1.5">{f.courier}</td>
                      <td className="px-3 py-1.5 text-right">{num(f.n)}</td>
                      <td className="px-3 py-1.5 text-right font-semibold text-emerald-600">+{money(f.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {cargando ? (
        <Cargando texto={t('Cargando claims…')} />
      ) : (
        <>
          <div className="mb-5 flex flex-wrap gap-3">
            <KPI label={t('Total claims')} value={num(totalClaims)} icon={AlertTriangle} accent="navy" />
            <KPI label={t('Perdonados')} value={num(perdonados)} icon={Handshake} accent="green" />
            <KPI label={t('Activos')} value={num(activos)} icon={Ban} accent="red" />
            {!ocultarGofo && <KPI label={t('Descuento a choferes')} value={money(descuentoChoferes)} icon={Percent} accent="gold" sub={`${num(activos)} ${t('claim(s) activo(s)')}`} />}
            {!ocultarGofo && <KPI label={conCarrier(t('Te descontó Gofo'))} value={money(descuentoGofo)} icon={TrendingDown} accent="red" />}
          </div>

          {trackingDuplicados.length > 0 && (
            <Card className="mb-4 border-2 border-rose-400/80 p-4">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <AlertTriangle size={18} strokeWidth={1.9} className="text-rose-500" />
                <h3 className="m-0 text-base font-bold text-brand-navy dark:text-slate-100">{t('Tracking cobrado más de una vez')}</h3>
                <Badge color="red">{trackingDuplicados.length}</Badge>
              </div>
              <p className="mb-3 text-sm text-slate-500 dark:text-slate-400">
                {t('El mismo número de tracking aparece cobrado en más de un claim (otra ciudad, u otra vez al mismo chofer). Un tracking = un cobro: es injusto cobrarle dos veces al chofer. Deja un solo cobro (el más antiguo) y perdona el resto.')}
              </p>
              <div className="space-y-3">
                {trackingDuplicados.map((caso) => (
                  <div key={caso.waybill} className="rounded-xl border border-rose-200 p-3 dark:border-rose-500/30">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      <span className="font-mono text-sm font-semibold text-brand-navy dark:text-slate-100">{caso.waybill}</span>
                      {caso.mismoChofer
                        ? <Badge color="red">{t('mismo chofer')} · {caso.choferes[0]}</Badge>
                        : <span className="text-sm text-slate-500 dark:text-slate-400">{caso.choferes.join(' · ')}</span>}
                      <span className="text-xs font-semibold text-rose-600 dark:text-rose-400">{caso.cobrados} {t('cobros')}</span>
                      <Boton variant="gold" disabled={ocupado} onClick={() => resolverDuplicado(caso)} className="ml-auto px-3 py-1.5 text-xs"><Check size={14} strokeWidth={2} /> {t('Dejar un solo cobro')}</Boton>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {caso.claims.map((c, i) => (
                        <span key={i} className={`rounded-lg px-2 py-1 text-xs font-medium ${c.perdonado ? 'bg-slate-100 text-slate-400 line-through dark:bg-slate-800' : 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300'}`}>
                          {nombreCiudad(c.ciudad) || t('sin ciudad')} · {c.courier}{!ocultarGofo ? ` · ${money(feeDeClaim(selectedInvoice, c.ciudad, c))}` : ''}{c.perdonado ? ` (${t('perdonado')})` : ''}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}

          {pendientesRepetidos.length > 0 && (
            <Card className="mb-4 border-2 border-amber-400/70 p-4">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <Copy size={18} strokeWidth={1.8} className="text-amber-500" />
                <h3 className="m-0 text-base font-bold text-brand-navy dark:text-slate-100">{t('Claims repetidos pendientes de aprobación')}</h3>
                <Badge color="gold">{pendientesRepetidos.length}</Badge>
              </div>
              <p className="mb-3 text-sm text-slate-500 dark:text-slate-400">
                {conCarrier(t('Un mismo tracking aparece más de una vez (claim + reversión). Aprobar cuenta el claim y cobra $100 al chofer; anular no cuenta ni cobra. El neto de Gofo no cambia.'))}
              </p>
              <div className="space-y-3">
                {pendientesRepetidos.map((caso) => (
                  <div key={caso.waybill} className="rounded-xl border border-slate-200 p-3 dark:border-slate-700/60">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-mono text-sm font-semibold text-brand-navy dark:text-slate-100">{caso.waybill}</span>
                      <span className="text-sm text-slate-500 dark:text-slate-400">· {caso.courier}</span>
                      <div className="ml-auto flex gap-2">
                        <Boton variant="success" disabled={ocupado} onClick={() => resolverRepetido(caso, 'aprobado')} className="px-3 py-1.5 text-xs"><Check size={14} strokeWidth={2} /> {t('Aprobar')}</Boton>
                        <Boton variant="danger" disabled={ocupado} onClick={() => resolverRepetido(caso, 'anulado')} className="px-3 py-1.5 text-xs"><X size={14} strokeWidth={2} /> {t('Anular')}</Boton>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {caso.claims.map((c, i) => (
                        <span key={i} className={`rounded-lg px-2 py-1 text-xs font-medium ${Number(c.montoGofo) < 0 ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'}`}>
                          {ocultarGofo ? (c.claimType || t('sin tipo')) : <>{money(c.montoGofo)} · {c.claimType || t('sin tipo')}</>}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}

          {!selectedInvoice ? (
            <EstadoVacio texto={t('Cuando cargues una factura verás aquí todos los claims para perdonarlos o cobrarlos.')} />
          ) : (
            <>
              <Card className="mb-4 p-3">
                <div className="flex flex-wrap items-center gap-3">
                  <Select value={fCourier} onChange={(e) => setFCourier(e.target.value)}>
                    <option value="">{t('Todos los choferes')}</option>
                    {couriers.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </Select>
                  <Select value={fTipo} onChange={(e) => setFTipo(e.target.value)}>
                    <option value="">{t('Todos los tipos')}</option>
                    {tipos.map((tp) => (
                      <option key={tp} value={tp}>{tp}</option>
                    ))}
                  </Select>
                  <Select value={fEstado} onChange={(e) => setFEstado(e.target.value)}>
                    <option value="">{t('Todos los estados')}</option>
                    <option value="activo">{t('Solo activos')}</option>
                    <option value="perdonado">{t('Solo perdonados')}</option>
                  </Select>
                  <span className="ml-auto text-sm text-slate-500 dark:text-slate-400">{filtrados.length} {t('claim(s)')}</span>
                  <div className="flex gap-2">
                    <Boton variant="ghost" disabled={filtrados.length === 0} onClick={exportarAExcel} className="px-3 py-1.5 text-xs" title={t('Descargar los claims filtrados en Excel')}>
                      <FileSpreadsheet size={14} strokeWidth={1.8} /> {t('Excel')}
                    </Boton>
                    <Boton variant="ghost" disabled={filtrados.length === 0} onClick={exportarAPDF} className="px-3 py-1.5 text-xs" title={t('Descargar los claims filtrados en PDF')}>
                      <FileText size={14} strokeWidth={1.8} /> {t('PDF')}
                    </Boton>
                  </div>
                </div>
              </Card>

              {/* Barra de acciones en lote (multiselección) */}
              {seleccionados.length > 0 && (
                <Card className="mb-3 border-2 border-brand-gold/50 p-3">
                  {!lote ? (
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="text-sm font-semibold text-brand-navy dark:text-slate-100">{seleccionados.length} {t('seleccionado(s)')}</span>
                      <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-50 px-2 py-1 dark:bg-slate-800/60">
                        <span className="text-xs text-slate-500 dark:text-slate-400">{t('Método:')}</span>
                        {['M1', 'M2', 'M3', 'auto'].map((mm) => (
                          <Boton key={mm} variant="ghost" disabled={ocupado} onClick={() => cambiarMetodoLote(mm)} className="px-2 py-1 text-xs">{mm === 'auto' ? t('Auto') : mm}</Boton>
                        ))}
                      </div>
                      <div className="ml-auto flex flex-wrap gap-2">
                        <Boton variant="success" disabled={ocupado || selPorPerdonar.length === 0} onClick={() => setLote(true)} className="px-3 py-1.5 text-xs">
                          <Handshake size={14} strokeWidth={1.8} /> {t('Perdonar seleccionados')} ({selPorPerdonar.length})
                        </Boton>
                        <Boton variant="danger" disabled={ocupado || selPorRestaurar.length === 0} onClick={quitarPerdonLote} className="px-3 py-1.5 text-xs">
                          {t('Quitar perdón')} ({selPorRestaurar.length})
                        </Boton>
                        <Boton variant="ghost" onClick={limpiarSel} className="px-3 py-1.5 text-xs">{t('Limpiar')}</Boton>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input autoFocus className="w-64" placeholder={t('Motivo del perdón (uno para todos)…')} value={motivoLote} onChange={(e) => setMotivoLote(e.target.value)} />
                      <span className="text-sm text-slate-600 dark:text-slate-300">
                        {t('Vas a perdonar')} <b>{selPorPerdonar.length}</b> {t('claim(s)')}{motivoLote ? <> {t('con el motivo:')} “{motivoLote}”</> : null}. {conCarrier(t('Cada uno absorbe su propio monto de Gofo.'))}
                      </span>
                      <div className="ml-auto flex gap-2">
                        <Boton variant="success" disabled={ocupado} onClick={confirmarLote} className="px-3 py-1.5 text-xs">{t('Confirmar')}</Boton>
                        <Boton variant="ghost" onClick={() => { setLote(false); setMotivoLote('') }} className="px-3 py-1.5 text-xs">{t('Cancelar')}</Boton>
                      </div>
                    </div>
                  )}
                </Card>
              )}

              <Tabla
                columns={[
                  { key: 'sel', label: <input type="checkbox" aria-label={t('Seleccionar todos')} checked={todosSel} onChange={toggleTodos} />, align: 'center' },
                  { key: 'waybill', label: t('Waybill') },
                  { key: 'courier', label: t('Chofer') },
                  { key: 'date', label: t('Fecha') },
                  { key: 'claimType', label: t('Tipo') },
                  !ocultarGofo && { key: 'metodo', label: t('Categoría · Método'), align: 'center' },
                  { key: 'ciudad', label: t('Ciudad') },
                  !ocultarGofo && { key: 'montoGofo', label: conCarrier(t('Monto Gofo')), align: 'right' },
                  { key: 'revision', label: t('Revisión'), align: 'center' },
                  { key: 'estado', label: t('Estado'), align: 'center' },
                  { key: 'acciones', label: t('Acción'), align: 'right' },
                ].filter(Boolean)}
                rows={filtrados.map((c) => ({ ...c, _key: c.id }))}
                emptyText={t('Sin claims con estos filtros.')}
                renderCell={(row, key) => {
                  if (key === 'sel') return <input type="checkbox" aria-label={t('Seleccionar claim')} checked={sel.has(row.id)} onChange={() => toggleUno(row.id)} />
                  if (key === 'waybill') return <Link to={`/tracking/${encodeURIComponent(row.waybill)}`} className="font-medium text-brand-navy hover:underline dark:text-brand-gold">{row.waybill || '—'}</Link>
                  if (key === 'montoGofo') return money(row.montoGofo)
                  if (key === 'metodo') {
                    const cat = row.categoria || categoriaClaim(row.claimType)
                    const manual = row.metodo === 'M1' || row.metodo === 'M2' || row.metodo === 'M3'
                    // método que resolverían las reglas (ignorando el override manual)
                    const auto = metodoDe(selectedInvoice, row.ciudad, { ...row, metodo: undefined })
                    return (
                      <div className="flex flex-col items-center gap-1">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">{etiquetaCategoria(cat)}</span>
                        <Select className="w-40 py-1 text-xs" value={manual ? row.metodo : 'auto'} disabled={ocupado} onChange={(e) => cambiarMetodo(row, e.target.value)}>
                          <option value="auto">{t('Auto')} ({auto === 'M1' ? t('Manual') : auto === 'M2' ? 'Gofo' : t('Perdón')})</option>
                          <option value="M1">{t('Manual')}</option>
                          <option value="M2">{conCarrier(t('Lo que Gofo cobra'))}</option>
                          <option value="M3">{t('Perdón')}</option>
                        </Select>
                        {manual && <span className="text-[10px] font-semibold text-brand-gold">{t('manual')}</span>}
                      </div>
                    )
                  }
                  if (key === 'ciudad') return nombreCiudad(row.ciudad)
                  if (key === 'revision') {
                    const est = estadoPorWaybill[(row.waybill || '').trim()]
                    if (!est) return <span className="text-slate-300 dark:text-slate-600">—</span>
                    if (est === 'aprobado') return <Badge color="green">{t('Repetido · aprobado')}</Badge>
                    if (est === 'anulado') return <Badge color="slate">{t('Repetido · anulado')}</Badge>
                    return <Badge color="gold">{t('Repetido · pendiente')}</Badge>
                  }
                  if (key === 'estado')
                    return row.perdonado ? <Badge color="green">{t('Perdonado')}</Badge> : <Badge color="red">{t('Activo')}</Badge>
                  if (key === 'acciones') {
                    if (perdonandoId === row.id)
                      return (
                        <div className="flex items-center justify-end gap-1.5">
                          <Input autoFocus className="w-36" placeholder={t('Motivo…')} value={motivo} onChange={(e) => setMotivo(e.target.value)} />
                          <Boton variant="success" disabled={ocupado} onClick={() => confirmarPerdon(row)} className="px-2.5 py-1 text-xs">OK</Boton>
                          <Boton variant="ghost" onClick={() => { setPerdonandoId(null); setMotivo('') }} className="px-2.5 py-1 text-xs"><X size={13} strokeWidth={2.2} /></Boton>
                        </div>
                      )
                    return row.perdonado ? (
                      <div className="flex items-center justify-end gap-1.5">
                        {row.motivo && <span className="self-center text-xs text-slate-400" title={row.motivo}>“{row.motivo.slice(0, 18)}”</span>}
                        {!ocultarGofo && (
                          <span className="self-center text-xs font-semibold text-rose-600 dark:text-rose-400" title={conCarrier(t('Solo lo que Gofo te descontó por ESTE claim (los $100 son una multa que dejas de cobrar, no una pérdida)'))}>
                            {t('te costó')} {money(Math.abs(Number(row.montoGofo) || 0))}
                          </span>
                        )}
                        <Boton variant="ghost" disabled={ocupado} onClick={() => restaurar(row)} className="px-2.5 py-1 text-xs">{t('Quitar perdón')}</Boton>
                      </div>
                    ) : (
                      <Boton variant="ghost" onClick={() => { setPerdonandoId(row.id); setMotivo('') }} className="px-2.5 py-1 text-xs">{t('Perdonar')}</Boton>
                    )
                  }
                  return row[key] || '—'
                }}
              />
            </>
          )}
        </>
      )}
    </div>
  )
}

// ── PENDING CLAIMS (SpeedX) ──────────────────────────────────────────────────
// Claims que SpeedX aún no finaliza (cargados del archivo aparte). Son
// INFORMATIVOS: no descuentan a nadie hasta que lleguen finalizados en la
// factura. Solo lectura aquí; para cargar/gestionar se usa Cargar Factura →
// Pending Claims.
function PendientesSpeedXCard() {
  const { t } = useLang()
  const { activeCompanyId } = useData()
  const { carrier } = useCarrier()
  const [pend, setPend] = useState([])
  const [cargando, setCargando] = useState(true)
  const [abierto, setAbierto] = useState(false)

  const cargar = async () => {
    if (!activeCompanyId) { setPend([]); setCargando(false); return }
    setCargando(true)
    try {
      const snap = await getDocs(query(collection(db, 'claims'), where('companyId', '==', activeCompanyId), where('esPendiente', '==', true)))
      setPend(snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c) => !c.reconciliadoEn))
    } catch { setPend([]) } finally { setCargando(false) }
  }
  useEffect(() => { if (carrier === 'speedx') cargar() }, [activeCompanyId, carrier]) // eslint-disable-line

  const porChofer = useMemo(() => {
    const m = {}
    for (const c of pend) { const k = c.driverNombre || c.courier || '—'; (m[k] = m[k] || { nombre: k, n: 0, total: 0, items: [] }); m[k].n++; m[k].total += Math.abs(c.montoGofo || 0); m[k].items.push(c) }
    return Object.values(m).sort((a, b) => b.total - a.total)
  }, [pend])
  const total = pend.reduce((a, c) => a + Math.abs(c.montoGofo || 0), 0)

  const quitar = async (c) => {
    if (!window.confirm(`¿Quitar el claim pendiente ${c.waybill} (${c.driverNombre || c.courier})?`)) return
    try { await deleteDoc(doc(db, 'claims', c.id)); await cargar() } catch { /* noop */ }
  }

  if (carrier !== 'speedx') return null
  if (cargando || pend.length === 0) return null

  return (
    <Card className="mb-4 border border-amber-300/70 p-4 dark:border-amber-500/30">
      <button onClick={() => setAbierto((o) => !o)} className="flex w-full items-center gap-2 text-left">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-amber-500/10 text-amber-600"><Clock size={17} /></span>
        <div className="min-w-0 flex-1">
          <div className="font-bold text-brand-navy dark:text-slate-100">{t('Claims pendientes (SpeedX)')}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400">{t('Aún no finalizados — informativos, no descuentan todavía.')}</div>
        </div>
        <Badge color="gold">{num(pend.length)} · {money(total)}</Badge>
        <ChevronDown size={18} className={`text-slate-400 transition ${abierto ? 'rotate-180' : ''}`} />
      </button>
      {abierto && (
        <div className="mt-3 space-y-2">
          {porChofer.map((p) => (
            <div key={p.nombre} className="rounded-xl border border-slate-200 p-3 dark:border-slate-700/60">
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <span className="font-semibold text-brand-navy dark:text-slate-100">{p.nombre}</span>
                <Badge color="gold">{p.n} {t('pendiente(s)')}</Badge>
                <span className="ml-auto font-mono text-sm font-bold text-brand-navy dark:text-slate-100">{money(p.total)}</span>
              </div>
              <div className="space-y-1">
                {p.items.map((c) => (
                  <div key={c.id} className="flex flex-wrap items-center gap-2 border-t border-slate-50 py-1 text-xs dark:border-slate-800/60">
                    <span className="font-mono text-slate-500">{c.waybill}</span>
                    {c.claimType && <span className="text-slate-400">· {c.claimType}</span>}
                    {c.ciudad && <Badge color="slate">{c.ciudad}</Badge>}
                    <span className="ml-auto font-mono font-semibold">{money(Math.abs(c.montoGofo || 0))}</span>
                    <button onClick={() => quitar(c)} className="text-rose-400 hover:text-rose-600" title={t('Quitar')}><Trash2 size={13} /></button>
                  </div>
                ))}
              </div>
            </div>
          ))}
          <p className="text-[11px] text-slate-400">{t('Se eliminan solos cuando el mismo tracking llega finalizado en una factura. Para cargar más, ve a')} <Link to="/facturas" className="font-semibold text-brand-gold hover:underline">{t('Cargar Factura → Pending Claims')}</Link>.</p>
        </div>
      )}
    </Card>
  )
}
