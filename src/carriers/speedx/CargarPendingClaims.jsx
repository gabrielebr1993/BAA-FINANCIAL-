// ============================================================================
// SPEEDX · PENDING CLAIMS — archivo APARTE que SpeedX manda a veces, con los
// claims que AÚN no finaliza (monto inicial, sin confirmar). Se cargan como
// INFORMATIVOS (no descuentan a nadie) hasta que lleguen finalizados en la
// factura: ahí la versión finalizada cobra y el pendiente se reconcilia solo.
// Dedup por tracking: si un waybill ya está cobrado (en una factura) o ya
// registrado como pendiente, no se vuelve a cargar.
// ============================================================================
import { useState, useRef, useMemo, useEffect } from 'react'
import { collection, query, where, getDocs, writeBatch, doc, serverTimestamp, deleteDoc } from 'firebase/firestore'
import { db } from '../../firebase'
import { useData } from '../../DataContext'
import { useAuth } from '../../AuthContext'
import { procesarPendingClaimsSpeedX } from './parser'
import { buscarDriver } from '../../utils/calc'
import { money, num } from '../../utils/format'
import { Card, KPI, Boton, Aviso, Badge, Spinner } from '../../components/ui'
import { Upload, FolderOpen, AlertTriangle, CheckCircle2, Trash2, Clock, Users } from 'lucide-react'
import { useLang } from '../../i18n'

const wbKey = (w) => String(w || '').trim().toUpperCase()

export default function CargarPendingClaims() {
  const { t } = useLang()
  const { invoices, drivers, activeCompanyId } = useData()
  const { perfil } = useAuth()
  const [proc, setProc] = useState(null)
  const [procesando, setProcesando] = useState(false)
  const [guardando, setGuardando] = useState(false)
  const [errores, setErrores] = useState([])
  const [aviso, setAviso] = useState('')
  const [pendientes, setPendientes] = useState([])
  const [cargandoPend, setCargandoPend] = useState(true)
  const [dragOver, setDragOver] = useState(false)
  const inputRef = useRef(null)

  const cargarPendientes = async () => {
    if (!activeCompanyId) { setPendientes([]); setCargandoPend(false); return }
    setCargandoPend(true)
    try {
      const qy = query(collection(db, 'claims'), where('companyId', '==', activeCompanyId), where('esPendiente', '==', true))
      const snap = await getDocs(qy)
      setPendientes(snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c) => !c.reconciliadoEn))
    } catch (e) { setErrores((x) => [...x, 'No se pudieron cargar los pendientes: ' + e.message]) } finally { setCargandoPend(false) }
  }
  useEffect(() => { cargarPendientes() }, [activeCompanyId]) // eslint-disable-line

  // Waybills ya COBRADOS (en facturas) y ya PENDIENTES (para la dedup).
  const yaCobrados = useMemo(() => {
    const s = new Set()
    for (const inv of invoices || []) {
      if (inv.companyId !== activeCompanyId) continue
      for (const cc of inv.claimsData || []) {
        if (cc.perdonado === true || (cc.estadoRevision || 'aprobado') === 'anulado') continue
        const w = wbKey(cc.waybill); if (w) s.add(w)
      }
    }
    return s
  }, [invoices, activeCompanyId])
  const yaPendientes = useMemo(() => new Set(pendientes.map((c) => wbKey(c.waybill))), [pendientes])

  const clasificados = useMemo(() => {
    if (!proc) return null
    const nuevos = [], cobrados = [], repetidos = []
    for (const c of proc.claims) {
      const w = wbKey(c.waybill)
      const driver = buscarDriver(drivers, c.courier)
      const row = { ...c, driverNombre: driver?.nombre || c.courier, matched: !!driver }
      if (yaCobrados.has(w)) cobrados.push(row)
      else if (yaPendientes.has(w)) repetidos.push(row)
      else nuevos.push(row)
    }
    return { nuevos, cobrados, repetidos }
  }, [proc, drivers, yaCobrados, yaPendientes])

  const porChofer = useMemo(() => {
    if (!clasificados) return []
    const m = {}
    for (const c of clasificados.nuevos) { const k = c.driverNombre; (m[k] = m[k] || { nombre: k, n: 0, total: 0, matched: c.matched }); m[k].n++; m[k].total += c.valor }
    return Object.values(m).sort((a, b) => b.total - a.total)
  }, [clasificados])
  const sinMatch = useMemo(() => (clasificados ? clasificados.nuevos.filter((c) => !c.matched) : []), [clasificados])

  const manejar = async (fileList) => {
    const f = Array.from(fileList).find((x) => /\.xlsx?$/i.test(x.name)); if (!f) return setErrores(['El archivo debe ser un .xlsx.'])
    setProcesando(true); setErrores([]); setAviso('')
    try { const buf = await f.arrayBuffer(); setProc(procesarPendingClaimsSpeedX(buf, f.name)) }
    catch (e) { setErrores([e.message]); setProc(null) } finally { setProcesando(false) }
  }

  const guardar = async () => {
    if (!proc || !clasificados || !activeCompanyId) return
    if (!clasificados.nuevos.length) { setErrores(['No hay claims pendientes nuevos (todos ya están cobrados o registrados).']); return }
    setGuardando(true); setErrores([])
    try {
      const chunk = 400
      for (let i = 0; i < clasificados.nuevos.length; i += chunk) {
        const batch = writeBatch(db)
        for (const c of clasificados.nuevos.slice(i, i + chunk)) {
          batch.set(doc(collection(db, 'claims')), {
            companyId: activeCompanyId, carrier: 'speedx', esPendiente: true, invoiceId: null, estadoRevision: 'pendiente',
            waybill: c.waybill, courier: c.courier, driverNombre: c.driverNombre, date: c.date || '', postalCode: c.postalCode || '',
            claimType: c.claimType || '', categoria: c.categoria || 'otros', montoGofo: c.montoGofo, valorPaquete: c.valor,
            ciudad: c.ciudad || '', ruta: c.ruta || '', archivo: proc.nombreArchivo || '',
            creadoPor: perfil?.email || perfil?.nombre || '', creadoEn: serverTimestamp(),
          })
        }
        await batch.commit()
      }
      setAviso(`${clasificados.nuevos.length} claim(s) pendiente(s) guardado(s). NO se descuentan a nadie hasta que lleguen finalizados en la factura.`)
      setProc(null); if (inputRef.current) inputRef.current.value = ''
      await cargarPendientes()
    } catch (e) { setErrores(['No se pudo guardar: ' + e.message]) } finally { setGuardando(false) }
  }

  const borrarPendiente = async (c) => {
    if (!window.confirm(`¿Quitar el claim pendiente ${c.waybill} (${c.driverNombre || c.courier})?`)) return
    try { await deleteDoc(doc(db, 'claims', c.id)); await cargarPendientes() } catch (e) { setErrores(['No se pudo quitar: ' + e.message]) }
  }

  const pendPorChofer = useMemo(() => {
    const m = {}
    for (const c of pendientes) { const k = c.driverNombre || c.courier || '—'; (m[k] = m[k] || { nombre: k, n: 0, total: 0, items: [] }); m[k].n++; m[k].total += Math.abs(c.montoGofo || 0); m[k].items.push(c) }
    return Object.values(m).sort((a, b) => b.total - a.total)
  }, [pendientes])
  const totalPend = pendientes.reduce((a, c) => a + Math.abs(c.montoGofo || 0), 0)

  return (
    <div>
      <Aviso tipo="info" className="mb-3">
        <b>{t('Pending Claims')}</b> — {t('el archivo aparte de SpeedX con los claims que AÚN no finaliza. Se cargan como pendientes (informativos): NO se le descuentan a nadie. Cuando lleguen finalizados en la factura, esa versión cobra y el pendiente se reconcilia solo. Por tracking: si ya está cobrado o ya registrado, no se duplica.')}
      </Aviso>

      {!activeCompanyId && <Aviso tipo="warn">{t('No hay una empresa activa. Selecciona una antes de cargar.')}</Aviso>}

      {/* Dropzone */}
      <div
        onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); manejar(e.dataTransfer.files) }}
        onClick={() => inputRef.current?.click()}
        className={`mb-4 flex cursor-pointer flex-col items-center rounded-xl border-2 border-dashed p-8 text-center transition ${dragOver ? 'border-brand-gold bg-brand-gold/5' : proc ? 'border-emerald-400 bg-emerald-50/40 dark:border-emerald-600/60 dark:bg-emerald-500/5' : 'border-slate-300 bg-surface-card dark:border-slate-600 dark:bg-surface-dark-card'}`}
      >
        <Clock size={34} strokeWidth={1.5} className="text-brand-gold" />
        <div className="mt-2 font-bold text-brand-navy dark:text-slate-100">{t('Pending Claims (archivo aparte de SpeedX)')}</div>
        <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">{t('Un .xlsx con una sola hoja “Claims”. No es la factura.')}</div>
        {proc && <div className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400"><CheckCircle2 size={14} /> {proc.nombreArchivo} · {proc.claims.length} {t('claims')} · {money(proc.total)}</div>}
        <button type="button" onClick={(e) => { e.stopPropagation(); inputRef.current?.click() }} className="mt-3 inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-brand-navy px-4 py-2 text-sm font-semibold text-white">
          <FolderOpen size={16} /> {t('Seleccionar archivo')}
        </button>
        <input ref={inputRef} type="file" accept=".xlsx,.xls" className="hidden" onChange={(e) => manejar(e.target.files)} />
      </div>

      {procesando && <Aviso tipo="info"><span className="inline-flex items-center gap-2"><Spinner className="text-brand-gold" /> {t('Procesando…')}</span></Aviso>}
      {errores.map((e, i) => <Aviso key={i} tipo="error">{e}</Aviso>)}
      {aviso && <Aviso tipo="ok"><span className="inline-flex items-center gap-1.5"><CheckCircle2 size={15} /> {aviso}</span></Aviso>}

      {/* Vista previa del archivo cargado */}
      {clasificados && (
        <Card className="mb-4 p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-base font-bold text-brand-navy dark:text-slate-100">{t('Pendientes a registrar')}</h3>
            <Badge color="gold">{clasificados.nuevos.length} {t('nuevos')}</Badge>
            {clasificados.cobrados.length > 0 && <Badge color="green">{clasificados.cobrados.length} {t('ya cobrados (se omiten)')}</Badge>}
            {clasificados.repetidos.length > 0 && <Badge color="slate">{clasificados.repetidos.length} {t('ya pendientes (se omiten)')}</Badge>}
            <Boton variant="gold" className="ml-auto" disabled={guardando || !clasificados.nuevos.length} onClick={guardar}>
              {guardando ? <><Spinner /> {t('Guardando…')}</> : <><Clock size={15} /> {t('Guardar como pendientes')} ({clasificados.nuevos.length})</>}
            </Boton>
          </div>
          {sinMatch.length > 0 && (
            <Aviso tipo="warn" className="mb-3">
              <b>⚠ {sinMatch.length} {t('claim(s) sin chofer que coincida')}</b> — {t('el nombre del driver en SpeedX no está en MilePay. Se guardan igual como pendientes, pero revisa el nombre:')} {[...new Set(sinMatch.map((c) => c.courier))].slice(0, 6).join(', ')}{sinMatch.length > 6 ? '…' : ''}
            </Aviso>
          )}
          <div className="scroll-thin overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700/60">
            <table className="w-full min-w-[420px] border-collapse text-sm">
              <thead><tr className="bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <th className="px-3 py-2 text-left font-semibold">{t('Chofer')}</th>
                <th className="px-3 py-2 text-right font-semibold">{t('Claims')}</th>
                <th className="px-3 py-2 text-right font-semibold">{t('Monto (estimado)')}</th>
              </tr></thead>
              <tbody>
                {porChofer.map((p) => (
                  <tr key={p.nombre} className="border-t border-slate-100 dark:border-slate-700/50">
                    <td className="px-3 py-1.5">{p.matched ? p.nombre : <span className="text-amber-600 dark:text-amber-400">⚠ {p.nombre}</span>}</td>
                    <td className="px-3 py-1.5 text-right">{num(p.n)}</td>
                    <td className="px-3 py-1.5 text-right font-mono">{money(p.total)}</td>
                  </tr>
                ))}
                {porChofer.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-center text-slate-400">{t('Sin pendientes nuevos en este archivo.')}</td></tr>}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-slate-400">{t('El monto es el estimado inicial de SpeedX; el definitivo llega al finalizar en la factura. Estos pendientes NO afectan el pago del chofer todavía.')}</p>
        </Card>
      )}

      {/* Visor de pendientes existentes */}
      <Card className="p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Clock size={18} strokeWidth={1.8} className="text-brand-gold" />
          <h3 className="m-0 text-base font-bold text-brand-navy dark:text-slate-100">{t('Claims pendientes registrados')}</h3>
          {!cargandoPend && <Badge color="gold">{pendientes.length} {t('pendientes')} · {money(totalPend)}</Badge>}
        </div>
        {cargandoPend ? (
          <div className="py-4 text-center text-slate-400"><Spinner className="text-brand-gold" /> {t('Cargando…')}</div>
        ) : pendientes.length === 0 ? (
          <p className="py-4 text-center text-sm text-slate-400">{t('No hay claims pendientes. Cuando cargues un archivo de Pending Claims, aparecerán aquí hasta que se finalicen en la factura.')}</p>
        ) : (
          <div className="space-y-3">
            {pendPorChofer.map((p) => (
              <div key={p.nombre} className="rounded-xl border border-slate-200 p-3 dark:border-slate-700/60">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <Users size={15} className="text-slate-400" />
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
                      <button onClick={() => borrarPendiente(c)} className="text-rose-400 hover:text-rose-600" title={t('Quitar')}><Trash2 size={13} /></button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="mt-3 text-[11px] text-slate-400">{t('Estos pendientes se eliminan solos cuando el mismo tracking llega finalizado en una factura (ahí sí se cobra el monto confirmado). Puedes quitar uno a mano si SpeedX lo descartó.')}</p>
      </Card>
    </div>
  )
}
