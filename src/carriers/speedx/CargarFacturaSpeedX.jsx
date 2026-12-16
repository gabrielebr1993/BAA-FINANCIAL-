// ============================================================================
// SPEEDX · CARGAR FACTURA — la pantalla de importación del módulo SpeedX.
//
// Mismo flujo que Gofo (subir → verificar → tarifas → guardar) pero con el
// algoritmo de SpeedX: 1 solo archivo .xlsx (5 hojas). Lo que SPEEDX NOS PAGA
// sale de la propia factura (CONFIRM RATE: por peso + stops). Lo que NOSOTROS
// le pagamos al chofer es una TARIFA FIJA POR PAQUETE (todos los paquetes
// valen lo mismo, sin importar peso ni stop). Claims SIEMPRE con método M2
// (se le cobra al chofer lo que SpeedX nos cobró) y control de FONDO
// (SpeedX paga la semana ~2–3 semanas después).
//
// Guarda EXACTAMENTE las mismas colecciones que Gofo (invoices, claims,
// drivers, driverStats) con `carrier: 'speedx'`, así todas las pantallas
// (Dashboard, Financiero, Pagos, portal del chofer…) funcionan sin cambios.
// ============================================================================
import { useState, useRef, useMemo, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { collection, addDoc, serverTimestamp, writeBatch, doc, updateDoc, query, where, getDocs } from 'firebase/firestore'
import { db } from '../../firebase'
import { useAuth } from '../../AuthContext'
import { useData } from '../../DataContext'
import { procesarArchivoSpeedX } from './parser'
import { construirResumenSpeedX } from './resumen'
import { corregirCiudadesSpeedX, necesitaCorreccion } from './corregirCiudades'
import { CARRIERS } from '../index'
import { buscarDriver, calcularPagos, promediosFlota, calificarChofer, TODAS, normNombre } from '../../utils/calc'
import { registrarAuditoria } from '../../utils/auditoria'
import { eliminarFacturaCascada } from '../../utils/borrado'
import { guardarCiudadesEmpresa } from '../../utils/empresaSettings'
import { money, num } from '../../utils/format'
import { Upload, Zap, Package, DollarSign, Truck, AlertTriangle, Save, CheckCircle2, X, PiggyBank, CalendarClock, FileSpreadsheet, Layers, MapPin, Trash2 } from 'lucide-react'
import { Card, KPI, PageTitle, Boton, Tabla, Aviso, Badge, Input, Spinner } from '../../components/ui'
import { useLang } from '../../i18n'

const keyDe = (n) => normNombre(n) // canónico: sin acentos, espacios colapsados, minúsculas
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100

// ISO 'aaaa-mm-dd' → Date local (mediodía, para que no salte de día por zona horaria).
const deISO = (iso) => {
  if (!iso) return null
  const [y, m, d] = String(iso).split('-').map(Number)
  // año fuera de rango humano (serial de Excel mal leído) → null, nunca una
  // fecha imposible que Firestore rechace al guardar
  if (!y || y < 2000 || y > 2100) return null
  const dt = new Date(y, (m || 1) - 1, d || 1, 12)
  return isNaN(dt.getTime()) ? null : dt
}
const aISO = (dt) => (dt ? `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}` : '')
// Semana en el formato de Gofo (dd_mm_aaaa-dd_mm_aaaa) para que parsearPeriodo
// y todos los filtros por rango la entiendan sin cambios.
const semanaGofo = (iniISO, finISO) => {
  const f = (iso) => { const [y, m, d] = String(iso).split('-'); return `${d}_${m}_${y}` }
  return iniISO && finISO ? `${f(iniISO)}-${f(finISO)}` : ''
}

export default function CargarFacturaSpeedX() {
  const { t } = useLang()
  const { perfil } = useAuth()
  const navigate = useNavigate()
  const { invoices, drivers, activeCompanyId, empresaActiva, ciudadesEmpresa, provisionales, reloadInvoices, reloadDrivers, reloadClaims, reloadAjustes, setSelectedInvoiceId, setSelectedCity } = useData()

  const [procesando, setProcesando] = useState(false)
  const [guardando, setGuardando] = useState(false)
  const [guardado, setGuardado] = useState(false)
  const [proc, setProc] = useState(null) // { ...parser, resumen }
  const [errores, setErrores] = useState([])
  const [avisos, setAvisos] = useState([])
  const [tarifas, setTarifas] = useState({}) // key → { ind, dob } (individual · doble/stop)
  const [bulk, setBulk] = useState({ ind: '', dob: '' })
  const [fechaCobro, setFechaCobro] = useState('') // ISO editable (fondo)
  const [reemplazando, setReemplazando] = useState(false)
  const [verifProv, setVerifProv] = useState(null) // resultado de conciliar un provisional
  const [dragOver, setDragOver] = useState(false)
  // Corrección de ciudad en facturas ya guardadas (ATL del hub → ciudad real del fleet).
  const [corrigiendo, setCorrigiendo] = useState(false)
  const [progresoCorr, setProgresoCorr] = useState(null) // { hechas, total }
  const [resCorr, setResCorr] = useState(null)
  const inputRef = useRef(null)

  const diasFondo = CARRIERS.speedx?.diasFondo || 19

  // GUARDIA DE ARRASTRE: si el archivo se suelta fuera del recuadro, el
  // navegador lo ABRE en otra pestaña. En esta pantalla, soltar el .xlsx en
  // CUALQUIER parte lo procesa, y nunca navega fuera.
  const manejarRef = useRef(null)
  useEffect(() => {
    const over = (e) => e.preventDefault()
    const drop = (e) => {
      e.preventDefault()
      if (e.dataTransfer?.files?.length) manejarRef.current?.(e.dataTransfer.files)
    }
    window.addEventListener('dragover', over)
    window.addEventListener('drop', drop)
    return () => { window.removeEventListener('dragover', over); window.removeEventListener('drop', drop) }
  }, [])

  // ── 1) Procesar el archivo ────────────────────────────────────────────────
  const manejarArchivo = async (fileList) => {
    const f = Array.from(fileList || []).find((x) => /\.xlsx?$/i.test(x.name))
    if (!f) return setErrores([t('La factura de SpeedX debe ser un archivo .xlsx.')])
    setProcesando(true)
    setErrores([])
    setAvisos([])
    setGuardado(false)
    try {
      const buf = await f.arrayBuffer()
      const p = procesarArchivoSpeedX(buf, f.name)
      const resumen = construirResumenSpeedX(p)
      setProc({ ...p, resumen })
      setAvisos([...(p.avisos || []), ...(resumen.avisos || [])])
      // Tarifas: precargar las del perfil de cada chofer. MISMOS campos que
      // Gofo: individual = primer paquete de la parada · doble = paquete
      // adicional de la misma parada (si pagas igual, escribe el mismo número).
      const tf = {}
      for (const ch of resumen.resumenChoferes) {
        const d = buscarDriver(drivers, ch.nombre)
        tf[keyDe(ch.nombre)] = {
          ind: d && Number(d.precioIndividual) > 0 ? String(d.precioIndividual) : '',
          dob: d && Number(d.precioDoble) > 0 ? String(d.precioDoble) : '',
        }
      }
      // REPORTE MANUAL PENDIENTE de la misma ciudad/fechas: SUS tarifas mandan
      // (son las que YA se usaron para pagar); el perfil queda de respaldo.
      const provPend = (provisionales || []).find((pr) => {
        if (pr.estado === 'verificado' || pr.companyId !== activeCompanyId) return false
        const normC = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '')
        const cProv = normC(pr.ciudad)
        const okCiudad = cProv && (cProv === normC(p.ciudad) || normC(p.fleet || '').startsWith(cProv) || normC(p.fleet || '').includes(cProv))
        if (!okCiudad) return false
        const aD = (x) => (x?.toDate ? x.toDate() : x instanceof Date ? x : null)
        const pi = aD(pr.fechaInicio), pf = aD(pr.fechaFin)
        const ii = deISO(p.fechaInicioISO), ff = deISO(p.fechaFinISO)
        if (!pi || !pf || !ii || !ff) return false
        return pi <= ff && pf >= ii
      })
      if (provPend) {
        for (const f of provPend.filas || []) {
          const k = keyDe(f.nombre)
          if (!tf[k]) continue
          if (Number(f.tInd) > 0) tf[k].ind = String(f.tInd)
          if (Number(f.tDob) > 0) tf[k].dob = String(f.tDob)
        }
        setAvisos((a) => [...a, `${t('Encontré el reporte manual PENDIENTE de esta ciudad y fechas (semana')} ${provPend.semana}): ${t('usé sus tarifas tal cual. Al guardar, la comparación también respetará sus descuentos y bonus (lo ya pagado se queda como está).')}`])
      }
      setTarifas(tf)
      // Fondo: fecha esperada de cobro = fin de semana + días de fondo (editable).
      const fin = deISO(p.fechaFinISO)
      if (fin) { const est = new Date(fin); est.setDate(est.getDate() + diasFondo); setFechaCobro(aISO(est)) }
      else setFechaCobro('')
    } catch (e) {
      setProc(null)
      setErrores([t('No se pudo leer la factura:') + ' ' + e.message])
    } finally {
      setProcesando(false)
    }
  }
  // La guardia global usa siempre la versión vigente de manejarArchivo.
  manejarRef.current = manejarArchivo

  const semana = proc ? semanaGofo(proc.fechaInicioISO, proc.fechaFinISO) || proc.semana : ''
  // CANDADO anti-doble procesamiento: misma semana ya importada en SpeedX
  // (las `invoices` de useData ya vienen filtradas al carrier activo).
  const duplicada = useMemo(() => {
    if (!proc || !semana) return null
    const normC = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    return (invoices || []).find((inv) =>
      inv.companyId === activeCompanyId &&
      normC(inv.ciudad) === normC(proc.ciudad) &&
      (inv.semana === semana || (proc.semana && inv.semanaSpeedX === proc.semana))
    ) || null
  }, [invoices, proc, semana, activeCompanyId])

  // ── 2) Tarifas y estimación de pago ──────────────────────────────────────
  const setTarifa = (nombre, campo, valor) => setTarifas((tf) => ({ ...tf, [keyDe(nombre)]: { ...tf[keyDe(nombre)], [campo]: valor } }))
  const aplicarBulk = () => {
    if (!proc) return
    setTarifas((tf) => {
      const nx = { ...tf }
      for (const ch of proc.resumen.resumenChoferes) {
        const k = keyDe(ch.nombre)
        nx[k] = {
          ind: bulk.ind !== '' ? bulk.ind : nx[k]?.ind || '',
          dob: bulk.dob !== '' ? bulk.dob : nx[k]?.dob || '',
        }
      }
      return nx
    })
  }

  // Claims (M2) por chofer, para la estimación en pantalla.
  const claimsPorChofer = useMemo(() => {
    const m = {}
    for (const c of proc?.claims || []) m[keyDe(c.courier)] = (m[keyDe(c.courier)] || 0) + Math.abs(c.montoGofo)
    return m
  }, [proc])

  // Claims HUÉRFANOS: su "Driver" no coincide con ningún chofer del detalle de la
  // semana (nombre escrito distinto, o chofer sin entregas). No se le descuentan a
  // nadie hasta corregir el nombre; se avisan para que no se escape el descuento.
  const claimsHuerfanos = useMemo(() => {
    if (!proc) return []
    const nombresCh = new Set((proc.resumen?.resumenChoferes || []).map((ch) => keyDe(ch.nombre)))
    const m = {}
    for (const c of proc.claims || []) {
      const k = keyDe(c.courier)
      if (!nombresCh.has(k)) { (m[k] = m[k] || { nombre: c.courier || '(sin nombre)', n: 0, total: 0 }).n++; m[k].total += Math.abs(c.montoGofo || 0) }
    }
    return Object.values(m).sort((a, b) => b.total - a.total)
  }, [proc])

  const filas = useMemo(() => {
    if (!proc) return []
    return proc.resumen.resumenChoferes.map((ch) => {
      const k = keyDe(ch.nombre)
      // individual = primer paquete de la parada · doble = paquete adicional
      // de la misma parada. El peso NO cambia lo que le pagas al chofer.
      const tInd = Number(tarifas[k]?.ind) || 0
      const tDob = Number(tarifas[k]?.dob) || 0
      const paquetes = ch.individuales + ch.dobles
      const pago = ch.individuales * tInd + ch.dobles * tDob
      const claims = claimsPorChofer[k] || 0
      const existente = buscarDriver(drivers, ch.nombre)
      return { ...ch, _key: k, tInd, tDob, paquetes, pago: r2(pago), claimsMonto: r2(claims), total: r2(pago - claims), nuevo: !existente, listo: tInd > 0 && tDob > 0 }
    }).sort((a, b) => b.ingreso - a.ingreso)
  }, [proc, tarifas, claimsPorChofer, drivers])

  const totalPagoChoferes = r2(filas.reduce((a, f) => a + f.total, 0))
  const choferesSinTarifa = filas.filter((f) => !f.listo)

  const montoCobro = proc ? r2(proc.oficial?.totalPago ?? proc.verificacion.totalCalculado) : 0

  // ── 3) Guardar ────────────────────────────────────────────────────────────
  const motivoBloqueo = (() => {
    if (!proc) return t('Sube la factura de SpeedX (.xlsx).')
    if (guardando) return t('Guardando…')
    if (!activeCompanyId) return t('No hay una empresa activa.')
    if (!semana) return t('No se pudo detectar la semana de la factura (columna NOTE).')
    if (duplicada) return t('Esta semana ya existe en SpeedX: usa «Reemplazar la anterior» o «Rechazar» (candado anti-duplicados).')
    if (reemplazando) return t('Eliminando la factura anterior…')
    if (choferesSinTarifa.length) return `${t('Faltan')} ${choferesSinTarifa.length} ${t('chofer(es) con tarifa (individual y doble > 0)')}: ${choferesSinTarifa.slice(0, 4).map((f) => f.nombre).join(', ')}${choferesSinTarifa.length > 4 ? '…' : ''}.`
    return null
  })()

  // REEMPLAZAR la factura anterior: la borra en cascada (claims, pagos, stats;
  // si había conciliado un reporte manual, ese provisional vuelve a pendiente)
  // y deja el candado abierto para guardar la nueva. Es la ÚNICA forma de
  // guardar sobre una semana ya importada: o reemplazas, o rechazas.
  const reemplazarAnterior = async () => {
    if (!duplicada || reemplazando) return
    if (!window.confirm(`${t('¿Eliminar la factura anterior')} (${duplicada.archivoNombre || duplicada.semana}) ${t('y quedarte con esta? Se borran también sus claims y pagos asociados. Esta acción no se puede deshacer.')}`)) return
    setReemplazando(true)
    setErrores([])
    try {
      const borrada = duplicada
      await eliminarFacturaCascada(activeCompanyId, borrada.id)
      registrarAuditoria(activeCompanyId, {
        accion: 'factura_borrada',
        usuario: perfil?.email || perfil?.nombre || 'usuario',
        rol: perfil?.role || '',
        entidad: `SpeedX · ${borrada.ciudadNombre || borrada.ciudad || ''}`,
        detalle: `Factura ${borrada.archivoNombre || borrada.semana || ''} reemplazada al re-subir la semana`,
        ciudad: borrada.ciudad || '',
        semana: borrada.semana || '',
        monto: Number(borrada.ingresoTotal) || 0,
      })
      await reloadInvoices()
      await reloadClaims()
      setAvisos((a) => [...a, t('Factura anterior eliminada. Ya puedes guardar esta sin duplicar nada.')])
    } catch (e) {
      setErrores([t('No se pudo eliminar la factura anterior:') + ' ' + e.message])
    } finally {
      setReemplazando(false)
    }
  }

  const guardar = async () => {
    if (motivoBloqueo) return
    setGuardando(true)
    setErrores([])
    try {
      const chunk = 400
      const { resumen } = proc

      // a) Choferes: crear los nuevos (con carrier) y actualizar tarifas de los
      // existentes. MISMOS campos que Gofo: precioIndividual (primer paquete
      // de la parada) y precioDoble (paquete adicional de la misma parada).
      const nuevosPayload = []
      const updates = {}
      for (const f of filas) {
        const d = buscarDriver(drivers, f.nombre)
        if (d) {
          if (Number(d.precioIndividual) !== f.tInd || Number(d.precioDoble) !== f.tDob || d.activo === false) {
            updates[d.id] = { precioIndividual: f.tInd, precioDoble: f.tDob, activo: true }
          }
        } else {
          nuevosPayload.push({
            nombre: f.nombre,
            precioIndividual: f.tInd,
            precioDoble: f.tDob,
            activo: true,
            companyId: activeCompanyId,
            carrier: 'speedx',
            creadoEn: serverTimestamp(),
          })
        }
      }
      for (let i = 0; i < nuevosPayload.length; i += chunk) {
        const batch = writeBatch(db)
        nuevosPayload.slice(i, i + chunk).forEach((p) => batch.set(doc(collection(db, 'drivers')), p))
        await batch.commit()
      }
      const upIds = Object.keys(updates)
      for (let i = 0; i < upIds.length; i += chunk) {
        const batch = writeBatch(db)
        upIds.slice(i, i + chunk).forEach((id) => batch.update(doc(db, 'drivers', id), updates[id]))
        await batch.commit()
      }
      if (nuevosPayload.length || upIds.length) await reloadDrivers()

      // b) La factura. Misma estructura que Gofo + los campos propios de SpeedX
      // (fondo, oficial del DSP Summary y auditoría de importación embebida).
      const { verificacion, avisos: _av, ...resumenSinVerif } = resumen
      const periodoIni = deISO(proc.fechaInicioISO)
      const periodoFin = deISO(proc.fechaFinISO)
      const invoicePayload = {
        companyId: activeCompanyId,
        carrier: 'speedx',
        semana,
        semanaSpeedX: proc.semana, // formato original de SpeedX ("0829-0904")
        archivoNombre: proc.nombreArchivo,
        fechaCarga: serverTimestamp(),
        fechaInicio: periodoIni,
        fechaFin: periodoFin,
        ciudad: proc.ciudad,
        ciudadNombre: proc.ciudad,
        ciudadesMap: proc.ciudad ? { [proc.ciudad]: proc.ciudad } : {},
        fleet: proc.fleet || '',
        modoConfig: 'estandar',
        totalFallidos: 0,
        fallidosPorChofer: {},
        ...resumenSinVerif,
        verificacion,
        oficialSpeedX: proc.oficial || null,
        // REEMBOLSOS (formato nuevo): plata que SpeedX devuelve de claims previos.
        // Ya está incluida en el total a cobrar (NET). Se guarda para verla por chofer.
        refundsData: (proc.refunds || []).map((rf) => ({ waybill: rf.waybill, courier: rf.courier, monto: Math.abs(rf.montoGofo), ciudad: rf.ciudad, claimType: rf.claimType, ruta: rf.ruta })),
        totalRefunds: r2((proc.refunds || []).reduce((a, rf) => a + Math.abs(rf.montoGofo), 0)),
        // FONDO: SpeedX paga la semana con retraso. Control de cobro editable.
        fechaEsperadaCobro: deISO(fechaCobro) || null,
        estadoCobro: 'pendiente',
        fechaCobro: null,
        montoCobrado: null,
        montoACobrar: montoCobro,
        gastosTemporales: [],
        // Auditoría de importación (quién, cuándo, cuántos registros, estado).
        importAudit: {
          carrier: 'speedx',
          archivo: proc.nombreArchivo,
          fecha: new Date().toISOString(),
          usuario: perfil?.email || perfil?.nombre || 'usuario',
          filas: resumen.totalPaquetes,
          aceptados: resumen.totalPaquetes,
          rechazados: 0,
          duplicados: (proc.avisos || []).some((a) => a.includes('repetidos')) ? Number((proc.avisos.find((a) => a.includes('repetidos')) || '0').match(/\d+/)?.[0] || 0) : 0,
          claims: proc.claims.length,
          total: montoCobro,
          cuadra: verificacion.cuadra === true,
          estado: 'completado',
        },
      }
      const ref = await addDoc(collection(db, 'invoices'), invoicePayload)
      registrarAuditoria(activeCompanyId, {
        accion: 'factura_subida',
        usuario: perfil?.email || perfil?.nombre || 'usuario',
        rol: perfil?.role || '',
        entidad: `SpeedX · ${proc.ciudad}`,
        detalle: `Factura SpeedX ${proc.semana} cargada (${num(resumen.totalPaquetes)} paquetes)`,
        ciudad: proc.ciudad || '',
        semana,
        monto: montoCobro,
      })

      // Ciudad de SpeedX: se registra UNA sola vez en el catálogo propio de
      // SpeedX (separado del de Gofo). Si otra factura trae la misma ciudad,
      // se reutiliza la existente — nunca se crea duplicada.
      try {
        const cod = String(proc.ciudad || '').trim()
        const yaExiste = (ciudadesEmpresa || []).some((c) => String(c.codigo || '').toUpperCase() === cod.toUpperCase())
        if (cod && !yaExiste) {
          await guardarCiudadesEmpresa(activeCompanyId, [...(ciudadesEmpresa || []), { codigo: cod, nombre: cod }], 'speedx')
          await reloadAjustes()
        }
      } catch { /* si falla el registro de ciudad no se bloquea el guardado */ }

      // c) Claims — SIEMPRE M2 en SpeedX: se le cobra al chofer exactamente lo
      // que SpeedX nos descontó. Anti-doble-cobro: un tracking ya cobrado en
      // otra factura SpeedX se perdona automáticamente.
      const normWb = (w) => (w || '').trim().toUpperCase()
      const activosPrev = new Set()
      for (const inv of invoices || []) {
        if (inv.companyId !== activeCompanyId) continue
        for (const cc of inv.claimsData || []) {
          if (cc.perdonado === true || (cc.estadoRevision || 'aprobado') === 'anulado') continue
          const w = normWb(cc.waybill)
          if (w) activosPrev.add(w)
        }
      }
      let autoPerdonN = 0
      const claimDocsEmbed = []
      const detPorWaybill = {}
      for (const d of proc.detalles) if (d.waybill && !detPorWaybill[d.waybill]) detPorWaybill[d.waybill] = d
      for (let i = 0; i < proc.claims.length; i += chunk) {
        const batch = writeBatch(db)
        for (const c of proc.claims.slice(i, i + chunk)) {
          const cref = doc(collection(db, 'claims'))
          const autoDup = activosPrev.has(normWb(c.waybill))
          if (autoDup) autoPerdonN++
          const det = detPorWaybill[(c.waybill || '').trim()] || null
          const payload = {
            companyId: activeCompanyId,
            carrier: 'speedx',
            invoiceId: ref.id,
            semana,
            waybill: c.waybill,
            courier: c.courier,
            date: c.date,
            postalCode: c.postalCode,
            claimType: c.claimType,
            categoria: c.categoria,
            metodo: 'M2', // cobramos lo que SpeedX cobra (decisión del dueño)
            montoGofo: c.montoGofo, // negativo: lo que SpeedX nos descontó
            valorPaquete: c.valor,
            feeEntrega: c.delFee,
            ciudad: c.ciudad || '',
            ruta: det?.ruta || c.ruta || '',
            peso: det?.peso ?? null,
            rangoPeso: det?.rangoPeso || '',
            montoEntrega: det?.monto ?? null,
            estadoRevision: 'aprobado',
            esRepetido: false,
            revisadoPor: '',
            revisadoEn: null,
            perdonado: autoDup,
            motivo: autoDup ? `Tracking duplicado ${c.waybill} — ya se cobra en otra factura (auto)` : '',
            perdonadoPor: autoDup ? 'Sistema · anti-duplicado' : '',
            perdonadoEn: autoDup ? new Date().toISOString() : null,
          }
          batch.set(cref, payload)
          claimDocsEmbed.push(payload)
        }
        await batch.commit()
      }
      if (claimDocsEmbed.length && claimDocsEmbed.length <= 1500) {
        await updateDoc(doc(db, 'invoices', ref.id), { claimsData: claimDocsEmbed })
      }

      // RECONCILIACIÓN de PENDING CLAIMS: un tracking que estaba como "pendiente"
      // (cargado del archivo aparte) y ahora llega FINALIZADO en esta factura se
      // elimina del pendiente (ya se cobra aquí con el monto confirmado). Así no
      // queda doble ni se cobra lo no confirmado.
      try {
        const wbFinalizados = new Set(proc.claims.map((c) => normWb(c.waybill)).filter(Boolean))
        if (wbFinalizados.size) {
          const qp = query(collection(db, 'claims'), where('companyId', '==', activeCompanyId), where('esPendiente', '==', true))
          const snap = await getDocs(qp)
          const aBorrar = snap.docs.filter((d) => wbFinalizados.has(normWb(d.data().waybill)))
          for (let i = 0; i < aBorrar.length; i += chunk) {
            const batch = writeBatch(db)
            aBorrar.slice(i, i + chunk).forEach((d) => batch.delete(d.ref))
            await batch.commit()
          }
        }
      } catch { /* la reconciliación de pendientes nunca bloquea el guardado de la factura */ }

      // d) driverStats para el portal del chofer: MISMO motor de Gofo
      // (calcularPagos ya suma stops × tarifaStop) + calificación vs. la flota.
      const driversFinal = drivers.map((d) => {
        const f = filas.find((x) => keyDe(x.nombre) === keyDe(d.nombre))
        return f ? { ...d, precioIndividual: f.tInd, precioDoble: f.tDob } : d
      })
      for (const f of filas) {
        if (!buscarDriver(driversFinal, f.nombre)) {
          driversFinal.push({ id: `nuevo_${f._key}`, nombre: f.nombre, precioIndividual: f.tInd, precioDoble: f.tDob, activo: true })
        }
      }
      const claimsCalc = claimDocsEmbed.map((c) => ({ ...c }))
      const invCalc = { ...resumenSinVerif, verificacion, modoConfig: 'estandar' }
      const pagosFinal = calcularPagos(invCalc, claimsCalc, driversFinal, TODAS)
      const prom = promediosFlota(pagosFinal)
      const fechaInicioISO = periodoIni ? periodoIni.toISOString() : ''
      const infoPorChofer = {}
      for (const ch of resumen.resumenChoferes) infoPorChofer[keyDe(ch.nombre)] = { men1: ch.menor1Lb || 0, may1: ch.mayor1Lb || 0, temu: ch.temu || 0 }
      for (let i = 0; i < pagosFinal.length; i += chunk) {
        const batch = writeBatch(db)
        for (const p of pagosFinal.slice(i, i + chunk)) {
          const key = keyDe(p.nombre)
          const extra = infoPorChofer[key] || { men1: 0, may1: 0, temu: 0 }
          const paquetes = (p.individuales || 0) + (p.dobles || 0)
          const calif = calificarChofer({ ...p, paquetes }, prom)
          const sref = doc(db, 'driverStats', `${ref.id}__${key.replace(/[^a-z0-9]+/g, '_').slice(0, 80)}`)
          batch.set(sref, {
            companyId: activeCompanyId,
            carrier: 'speedx',
            invoiceId: ref.id,
            semana,
            fechaInicioISO,
            driverNombre: p.nombre,
            driverKey: key,
            ciudad: p.ciudad || '',
            individuales: p.individuales,
            dobles: p.dobles,
            menor1Lb: extra.men1,
            mayor1Lb: extra.may1,
            temu: extra.temu,
            paquetes,
            fallidos: 0,
            ingreso: p.ingreso,
            tarifaInd: p.tarifaInd,
            tarifaDoble: p.tarifaDoble,
            claimsTotales: p.claimsTotales,
            claimsActivos: p.claimsActivos,
            claimsPerdonados: p.claimsPerdonados,
            descuentoClaims: p.descuentoClaims,
            descontadoGofo: p.descontadoGofo,
            totalPagar: p.totalPagar,
            ganancia: p.ganancia,
            calificacion: { puntaje: calif.puntaje, estrellas: calif.estrellas, nivel: calif.nivel, etiqueta: calif.etiqueta, desglose: calif.desglose },
          })
        }
        await batch.commit()
      }

      // e) CONCILIACIÓN con un pago PROVISIONAL pendiente (Reporte manual):
      // misma ciudad y fechas que se tocan → comparar chofer a chofer lo que
      // se pagó provisionalmente vs lo que salió en la factura oficial.
      try {
        const aDate = (x) => (x?.toDate ? x.toDate() : x instanceof Date ? x : null)
        const prov = (provisionales || []).find((pr) => {
          if (pr.estado === 'verificado' || pr.companyId !== activeCompanyId) return false
          const normC = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '')
          const cProv = normC(pr.ciudad)
          const coincideCiudad = cProv && (cProv === normC(proc.ciudad) || normC(proc.fleet || '').startsWith(cProv) || normC(proc.fleet || '').includes(cProv))
          if (!coincideCiudad) return false
          const pi = aDate(pr.fechaInicio), pf = aDate(pr.fechaFin)
          if (!pi || !pf || !periodoIni || !periodoFin) return false
          return pi <= periodoFin && pf >= periodoIni // rangos que se tocan
        })
        if (prov) {
          const ofiPorCh = {}
          for (const pg of pagosFinal) {
            const k = keyDe(pg.nombre)
            ofiPorCh[k] = { nombre: pg.nombre, total: r2((ofiPorCh[k]?.total || 0) + pg.totalPagar) }
          }
          const nombres = new Set([...(prov.filas || []).map((f) => keyDe(f.nombre)), ...Object.keys(ofiPorCh)])
          const porChofer = [...nombres].map((k) => {
            const pf2 = (prov.filas || []).find((f) => keyDe(f.nombre) === k)
            const provTot = r2(pf2?.total || 0)
            const descu = r2(pf2?.descuento || 0)
            const bono = r2(pf2?.bono || 0)
            // Lo "correcto" respeta lo YA aplicado al pagar: los mismos
            // descuentos y bonus del reporte manual sobre el pago oficial.
            const ofi = r2((ofiPorCh[k]?.total || 0) - descu + bono)
            return { nombre: pf2?.nombre || ofiPorCh[k]?.nombre || k, provisional: provTot, oficial: ofi, descuento: descu, bono, diferencia: r2(provTot - ofi) }
          }).sort((a, b) => Math.abs(b.diferencia) - Math.abs(a.diferencia))
          const comparacion = {
            totalProvisional: r2(porChofer.reduce((a, c) => a + c.provisional, 0)),
            totalOficial: r2(porChofer.reduce((a, c) => a + c.oficial, 0)),
            diferencia: r2(porChofer.reduce((a, c) => a + c.diferencia, 0)),
            porChofer,
          }
          await updateDoc(doc(db, 'invoices', prov.id), {
            estado: 'verificado',
            invoiceOficialId: ref.id,
            verificadoEn: new Date().toISOString(),
            comparacion,
          })
          setVerifProv({ semana: prov.semana, ...comparacion })
        } else {
          setVerifProv(null)
        }
      } catch { /* la conciliación nunca bloquea el guardado */ }

      await reloadInvoices()
      await reloadClaims()
      setSelectedInvoiceId(ref.id)
      setGuardado(true)
      setProc(null)
      setTarifas({})
      if (autoPerdonN > 0) setAvisos([`${autoPerdonN} claim(s) se perdonaron automáticamente: ese tracking ya se cobra en otra factura.`])
      else setAvisos([])
    } catch (e) {
      setErrores([t('Error al guardar:') + ' ' + e.message])
    } finally {
      setGuardando(false)
    }
  }

  const v = proc?.verificacion
  const res = proc?.resumen

  // Facturas SpeedX guardadas cuya ciudad NO coincide con su ciudad real (del
  // fleet o, si falta, de la ciudad registrada de sus choferes).
  const porCorregir = (invoices || []).filter((i) => necesitaCorreccion(i, drivers))
  // Facturas SpeedX que siguen en un hub (ATL/SPX) pero SIN forma de deducir la
  // ciudad real: habría que volver a subirlas.
  const speedxTotal = (invoices || []).filter((i) => i.carrier === 'speedx' && !i.provisional)
  const enHubSinDato = speedxTotal.filter((i) => ['ATL', 'SPX', ''].includes(String(i.ciudad || '').toUpperCase()) && !porCorregir.includes(i))

  const corregirCiudades = async () => {
    if (corrigiendo) return
    setCorrigiendo(true); setResCorr(null); setErrores([])
    setProgresoCorr({ hechas: 0, total: porCorregir.length })
    try {
      const r = await corregirCiudadesSpeedX(activeCompanyId, invoices, drivers, (hechas, total) => setProgresoCorr({ hechas, total }))
      // Registrar las ciudades corregidas en el catálogo de la empresa (SpeedX)
      // para que aparezcan en el selector de ciudad y no queden "ocultas".
      try {
        const faltantes = (r.ciudades || []).filter((cod) => !(ciudadesEmpresa || []).some((c) => String(c.codigo || '').toUpperCase() === cod))
        if (faltantes.length) {
          await guardarCiudadesEmpresa(activeCompanyId, [...(ciudadesEmpresa || []), ...faltantes.map((cod) => ({ codigo: cod, nombre: cod }))], 'speedx')
        }
      } catch { /* si falla el registro de ciudad no se bloquea */ }
      await reloadInvoices()
      await reloadClaims?.()
      await reloadAjustes?.()
      // Dejar el filtro en TODAS para que las facturas re-etiquetadas SE VEAN
      // (si el filtro estaba en ATL, ya no coincide con nada).
      setSelectedCity?.(TODAS)
      setResCorr(r)
    } catch (e) {
      setErrores([t('No se pudieron corregir las ciudades:') + ' ' + e.message])
    } finally {
      setCorrigiendo(false); setProgresoCorr(null)
    }
  }

  return (
    <div>
      <PageTitle right={empresaActiva && <span className="text-sm text-slate-500 dark:text-slate-400">{t('Empresa:')} <b className="text-brand-navy dark:text-slate-200">{empresaActiva.nombre}</b></span>}>
        <span className="inline-flex items-center gap-2">{t('Cargar Factura')} <Badge color="navy"><span className="inline-flex items-center gap-1"><Zap size={12} /> SpeedX</span></Badge></span>
      </PageTitle>

      {errores.map((e, i) => <Aviso key={i} tipo="error" className="mb-3">{e}</Aviso>)}
      {guardado && verifProv && (
        <Aviso tipo={Math.abs(verifProv.diferencia) < 0.01 ? 'ok' : 'warn'} className="mb-3">
          <div>
            <b>{t('Conciliación del pago provisional')} ({t('Semana')} {verifProv.semana}):</b>{' '}
            {t('pagaste')} <b>{money(verifProv.totalProvisional)}</b> · {t('lo correcto (factura oficial)')} <b>{money(verifProv.totalOficial)}</b> · {t('diferencia')}{' '}
            <b>{verifProv.diferencia > 0 ? '+' : ''}{money(verifProv.diferencia)}</b>{' '}
            {verifProv.diferencia > 0.009 ? t('(pagaste un poco de más — solo aviso: lo ya pagado se queda como está)') : verifProv.diferencia < -0.009 ? t('(pagaste un poco de menos — solo aviso: lo ya pagado se queda como está)') : t('(cuadró exacto)')}
            {' '}{t('La comparación ya respeta los descuentos y bonus que aplicaste en el reporte manual.')} {t('El detalle por chofer quedó guardado en «Reporte manual».')}
          </div>
        </Aviso>
      )}
      {guardado && (
        <Aviso tipo="ok" className="mb-3">
          <span className="inline-flex flex-wrap items-center gap-2">
            <CheckCircle2 size={16} /> {t('Factura SpeedX guardada. El cobro quedó registrado como pendiente en')} <button onClick={() => navigate('/cobros')} className="font-bold underline">{t('Cobros y fondo')}</button>.
          </span>
        </Aviso>
      )}
      {avisos.map((a, i) => <Aviso key={`a${i}`} tipo="warn" className="mb-3">{a}</Aviso>)}

      {/* Corregir ciudad de facturas viejas: ATL (hub) → ciudad real del fleet */}
      {(porCorregir.length > 0 || enHubSinDato.length > 0 || resCorr) && !proc && (
        <Card className="mb-4 border border-amber-200 dark:border-amber-500/30">
          <div className="flex flex-wrap items-center gap-3">
            <MapPin size={18} className="text-brand-gold" />
            <div className="flex-1">
              <div className="font-bold text-brand-navy dark:text-slate-100">{t('Corregir ciudad de facturas SpeedX')}</div>
              {resCorr ? (
                <div className="text-sm text-emerald-600 dark:text-emerald-400">
                  {t('Listo:')} {resCorr.corregidas} {t('factura(s) corregida(s)')}{resCorr.sinDato > 0 ? ` · ${resCorr.sinDato} ${t('sin forma de deducir la ciudad (vuelve a subirlas)')}` : ''}.
                </div>
              ) : (
                <div className="text-sm text-slate-500 dark:text-slate-400">
                  {porCorregir.length > 0
                    ? `${porCorregir.length} ${t('factura(s) tienen la ciudad del hub (p. ej. ATL) en vez de la real (CHS/MYR…). Las corrijo usando el fleet o la ciudad de sus choferes — sin volver a subir nada.')}`
                    : t('No pude deducir la ciudad real de estas facturas (no guardaron el fleet y sus choferes no tienen ciudad registrada). Dale ciudad a los choferes en Choferes, o vuelve a subir esas facturas.')}
                </div>
              )}
              {!resCorr && porCorregir.length === 0 && enHubSinDato.length > 0 && (
                <div className="mt-0.5 text-xs text-amber-600 dark:text-amber-400">{enHubSinDato.length} {t('factura(s) en ATL sin dato de ciudad.')}</div>
              )}
              {corrigiendo && progresoCorr && (
                <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">{t('Corrigiendo…')} {progresoCorr.hechas}/{progresoCorr.total}</div>
              )}
            </div>
            {!resCorr && porCorregir.length > 0 && (
              <Boton onClick={corregirCiudades} disabled={corrigiendo}>
                {corrigiendo ? <Spinner /> : <MapPin size={16} />} {t('Corregir ahora')}
              </Boton>
            )}
          </div>
        </Card>
      )}

      {/* 1) Subir el archivo (uno solo: la factura semanal trae las 5 hojas) */}
      {!proc && (
        <Card className="mb-4">
          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); manejarArchivo(e.dataTransfer.files) }}
            onClick={() => inputRef.current?.click()}
            className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-6 py-10 text-center transition ${dragOver ? 'border-brand-navy bg-brand-navy/5' : 'border-slate-300 hover:border-brand-navy/50 dark:border-slate-600'}`}
          >
            {procesando ? <Spinner /> : <Upload size={28} className="text-brand-navy dark:text-slate-300" />}
            <div className="font-semibold text-brand-navy dark:text-slate-200">{procesando ? t('Leyendo la factura…') : t('Arrastra aquí la factura semanal de SpeedX (.xlsx)')}</div>
            <div className="text-xs text-slate-500 dark:text-slate-400">{t('Un solo archivo con sus 5 hojas: PLD, Driver Summary, Claims, Claim Pivot y DSP Summary.')}</div>
            <input ref={inputRef} type="file" accept=".xlsx,.xls" className="hidden" onChange={(e) => { manejarArchivo(e.target.files); e.target.value = '' }} />
          </div>
        </Card>
      )}

      {proc && (
        <>
          {/* 2) Verificación del cuadre (como la de Gofo, con los totales del DSP) */}
          <Card className="mb-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 font-bold text-brand-navy dark:text-slate-100">
                <FileSpreadsheet size={17} /> {proc.nombreArchivo}
                <Badge color="slate">{t('Semana')} {proc.semana}</Badge>
                {proc.fleet && <Badge color="slate">{proc.fleet}</Badge>}
              </div>
              <div className="flex items-center gap-2">
                {v?.cuadra === true && <Badge color="green"><span className="inline-flex items-center gap-1"><CheckCircle2 size={13} /> {t('Cuadra con SpeedX')}</span></Badge>}
                {v?.cuadra === false && <Badge color="red"><span className="inline-flex items-center gap-1"><AlertTriangle size={13} /> {t('NO cuadra')} ({money(v.diferencia)})</span></Badge>}
                <Boton variant="ghost" onClick={() => { setProc(null); setErrores([]); setAvisos([]) }}><X size={15} /> {t('Descartar')}</Boton>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
              <KPI label={t('Paquetes')} value={num(res.totalPaquetes)} icon={Package} />
              <KPI label={t('Individuales')} value={num(res.totalIndividuales)} icon={Package} sub={t('primer paquete de la parada')} />
              <KPI label={t('Dobles')} value={num(res.totalDobles)} icon={Layers} sub={t('paquete extra en la misma parada')} />
              <KPI label={t('Ingreso (CONFIRM RATE)')} value={money(res.ingresoTotal)} icon={DollarSign} accent="gold" />
              <KPI label={`${t('Claims')} (${res.totalClaims})`} value={money(res.totalDescuentoGofo)} icon={AlertTriangle} accent="red" />
            </div>
            {claimsHuerfanos.length > 0 && (
              <Aviso tipo="warn" className="mt-3">
                <div className="space-y-1">
                  <div><b>⚠ {claimsHuerfanos.length} {t('claim(s) no coinciden con ningún chofer de la semana')}</b> — {t('no se le descuentan a nadie hasta corregir el nombre.')}</div>
                  <div className="text-xs">
                    {claimsHuerfanos.slice(0, 8).map((h) => `${h.nombre} (${h.n} · ${money(h.total)})`).join(' · ')}{claimsHuerfanos.length > 8 ? '…' : ''}
                  </div>
                  <div className="text-xs opacity-90">{t('Revisa que el nombre del chofer en SpeedX coincida con el de MilePay. Ya se ignoran acentos y espacios de más; si aún no cuadra, suele ser un nombre escrito distinto o un chofer sin entregas esa semana.')}</div>
                </div>
              </Aviso>
            )}
            {v?.speedx && (
              <div className="mt-3 rounded-xl bg-slate-50 p-3 text-sm dark:bg-slate-800/60">
                <span className="text-slate-500 dark:text-slate-400">{t('Total oficial de SpeedX (DSP Summary):')}</span>{' '}
                <b className="text-brand-navy dark:text-slate-100">{money(v.speedx.totalOficial)}</b>
                <span className="text-slate-400"> · {t('calculado')}: {money(v.totalCalculado)}{v.sumaRefunds > 0 ? ` · ${t('reembolsos')}: +${money(v.sumaRefunds)}` : ''} · {t('ajustes de la semana previa')}: {money((v.speedx.ajustePrevio || 0) + (v.speedx.claimPrevio || 0))}</span>
              </div>
            )}
            {/* DIAGNÓSTICO cuando NO cuadra: el desglose exacto de la diferencia
                y las causas típicas, para no quedarse con el misterio. */}
            {v?.cuadra === false && (
              <Aviso tipo="error" className="mt-3">
                <div className="space-y-1">
                  <div><b>{t('¿Por qué no cuadra?')}</b></div>
                  <div>
                    {t('Mi cálculo:')} {money(v.sumaDetalle)} {t('entregas')} − {money(Math.abs(v.sumaClaims || 0))} {t('claims')}{v.sumaRefunds > 0 ? ` + ${money(v.sumaRefunds)} ${t('reembolsos')}` : ''} + {money((v.speedx?.ajustePrevio || 0) + (v.speedx?.claimPrevio || 0))} {t('ajustes previos')} = <b>{money(v.totalCalculado)}</b>
                    {' '}· {t('Total oficial:')} <b>{money(v.speedx?.totalOficial || 0)}</b> · {t('Diferencia:')} <b>{money(v.difMonto || 0)}</b>
                  </div>
                  <div>
                    {t('Paquetes del detalle:')} {num(res.totalPaquetes)} · {t('PCS del archivo:')} {num(v.speedx?.pcs || 0)}
                  </div>
                  <div className="text-xs opacity-90">
                    {t('Causas típicas: (1) el archivo trae la columna de claims con monto pero NO la hoja «Claims» — la diferencia suele ser exactamente ese monto; (2) el PCS/TOTAL del archivo es del DEPÓSITO combinado de varias ciudades (el sistema ya detecta este caso solo); (3) trackings repetidos en el PLD. Si no logras ver la causa, mándale el archivo a tu asistente para revisarlo.')}
                  </div>
                </div>
              </Aviso>
            )}
          </Card>

          {/* REEMBOLSOS (Refunds) por chofer — solo formato nuevo de SpeedX */}
          {proc.refunds?.length > 0 && (() => {
            const porCh = {}
            for (const rf of proc.refunds) { const k = rf.courier || '—'; porCh[k] = porCh[k] || { n: 0, total: 0 }; porCh[k].n++; porCh[k].total += Math.abs(rf.montoGofo) }
            const filas = Object.entries(porCh).map(([courier, vv]) => ({ courier, ...vv })).sort((a, b) => b.total - a.total)
            const total = filas.reduce((a, f) => a + f.total, 0)
            return (
              <Card className="mb-4">
                <div className="mb-3 flex items-center gap-2">
                  <span className="grid h-9 w-9 place-items-center rounded-xl bg-emerald-600/10 text-emerald-600"><DollarSign size={17} /></span>
                  <div className="min-w-0">
                    <div className="font-bold text-brand-navy dark:text-slate-100">{t('Reembolsos (Refunds)')} <Badge color="green">{proc.refunds.length}</Badge></div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">{t('Plata que SpeedX te DEVUELVE de claims previos. Ya está sumada al total a cobrar.')}</div>
                  </div>
                  <span className="ml-auto text-lg font-bold text-emerald-600">+{money(total)}</span>
                </div>
                <div className="scroll-thin max-h-56 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700/60">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-slate-100 dark:bg-slate-800"><tr>
                      <th className="px-3 py-2 text-left font-semibold">{t('Chofer')}</th>
                      <th className="px-3 py-2 text-right font-semibold">{t('Reembolsos')}</th>
                      <th className="px-3 py-2 text-right font-semibold">{t('Monto')}</th>
                    </tr></thead>
                    <tbody>
                      {filas.map((f) => (
                        <tr key={f.courier} className="border-t border-slate-100 dark:border-slate-700/50">
                          <td className="px-3 py-1.5">{f.courier}</td>
                          <td className="px-3 py-1.5 text-right">{num(f.n)}</td>
                          <td className="px-3 py-1.5 text-right font-semibold text-emerald-600">+{money(f.total)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            )
          })()}

          {/* 3) FONDO: cuándo nos paga SpeedX esta semana (editable) */}
          <Card className="mb-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-brand-navy text-brand-gold"><PiggyBank size={19} /></span>
              <div className="min-w-0 flex-1">
                <div className="font-bold text-brand-navy dark:text-slate-100">{t('Cobro de esta semana (fondo)')}</div>
                <div className="text-xs text-slate-500 dark:text-slate-400">{t('SpeedX paga con ~2 semanas en fondo. Fecha estimada')} = {t('fin de semana')} + {diasFondo} {t('días. Puedes ajustarla; el control vive en «Cobros y fondo».')}</div>
              </div>
              <div className="flex items-center gap-2">
                <CalendarClock size={16} className="text-slate-400" />
                <Input type="date" className="w-40" value={fechaCobro} onChange={(e) => setFechaCobro(e.target.value)} />
                <Badge color="gold">{t('A cobrar:')} {money(montoCobro)}</Badge>
              </div>
            </div>
          </Card>

          {/* Candado anti-duplicados: NO se puede guardar una semana repetida.
              Las únicas salidas son REEMPLAZAR la anterior o RECHAZAR esta. */}
          {duplicada && (
            <Aviso tipo="error" className="mb-4">
              <div className="flex flex-col gap-3">
                <span><b>{t('Candado anti-duplicados:')}</b> {t('la semana')} <b>{proc.semana}</b> {t('ya fue importada en SpeedX')} ({duplicada.archivoNombre || t('factura previa')}). {t('Guardarla dos veces contaría los paquetes y claims DOBLE, así que el sistema no lo permite. Elige qué hacer:')}</span>
                <div className="flex flex-wrap items-center gap-2">
                  <Boton variant="danger" disabled={reemplazando} onClick={reemplazarAnterior}>
                    {reemplazando ? <Spinner /> : <Trash2 size={15} />} {reemplazando ? t('Eliminando la anterior…') : t('Reemplazar la anterior (borrarla y quedarme con esta)')}
                  </Boton>
                  <Boton variant="ghost" disabled={reemplazando} onClick={() => { setProc(null); setErrores([]); setAvisos([]) }}>
                    <X size={15} /> {t('Rechazar esta factura (no guardar nada)')}
                  </Boton>
                </div>
                <span className="text-xs opacity-80">{t('«Reemplazar» borra la factura vieja con sus claims y pagos; si había conciliado un reporte manual, ese reporte vuelve a PENDIENTE y se concilia de nuevo al guardar esta. Tus reportes manuales no se tocan.')}</span>
              </div>
            </Aviso>
          )}

          {/* 4) Tarifas por chofer (propias, no espejo de SpeedX) + estimación */}
          <Card className="mb-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 font-bold text-brand-navy dark:text-slate-100">
                <Truck size={17} /> {t('Tarifas por chofer')} <Badge color="slate">{filas.length}</Badge>
                {choferesSinTarifa.length > 0 && <Badge color="red">{choferesSinTarifa.length} {t('sin tarifa')}</Badge>}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-slate-500 dark:text-slate-400">{t('Rellenar a todos:')}</span>
                <Input type="number" step="0.01" min="0" placeholder={t('Individual')} className="w-28" value={bulk.ind} onChange={(e) => setBulk((b) => ({ ...b, ind: e.target.value }))} />
                <Input type="number" step="0.01" min="0" placeholder={t('Doble')} className="w-28" value={bulk.dob} onChange={(e) => setBulk((b) => ({ ...b, dob: e.target.value }))} />
                <Boton variant="ghost" onClick={aplicarBulk}>{t('Aplicar')}</Boton>
              </div>
            </div>
            <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
              {t('Igual que en Gofo: INDIVIDUAL = primer paquete de cada parada · DOBLE = paquete adicional en la misma parada (SpeedX te lo paga a ~$0.45). El peso NO cambia lo que le pagas al chofer; si pagas igual el doble, escribe la misma tarifa en ambas. Los claims se descuentan con el método M2: al chofer se le cobra exactamente lo que SpeedX te descontó.')}
            </p>
            <Tabla
              minWidth="min-w-[900px]"
              columns={[
                { key: 'nombre', label: t('Chofer') },
                { key: 'paquetes', label: t('Paquetes'), align: 'right' },
                { key: 'individuales', label: t('Individuales'), align: 'right' },
                { key: 'dobles', label: t('Dobles'), align: 'right' },
                { key: 'ingreso', label: t('SpeedX te paga'), align: 'right' },
                { key: 'ind', label: t('Tarifa individual'), align: 'center' },
                { key: 'dob', label: t('Tarifa doble'), align: 'center' },
                { key: 'claimsMonto', label: t('Claims (M2)'), align: 'right' },
                { key: 'total', label: t('Pago estimado'), align: 'right' },
              ]}
              rows={filas}
              renderCell={(row, key) => {
                if (key === 'nombre') return <span className="font-semibold text-brand-navy dark:text-slate-100">{row.nombre} {row.nuevo && <Badge color="gold">{t('nuevo')}</Badge>}</span>
                if (key === 'paquetes') return <b>{num(row.paquetes)}</b>
                if (key === 'individuales' || key === 'dobles') return num(row[key] || 0)
                if (key === 'ingreso') return money(row.ingreso)
                if (key === 'ind' || key === 'dob') {
                  const val = tarifas[row._key]?.[key] ?? ''
                  return <Input type="number" step="0.01" min="0" className={`w-24 text-right ${!(Number(val) > 0) ? 'border-rose-400' : ''}`} value={val} onChange={(e) => setTarifa(row.nombre, key, e.target.value)} />
                }
                if (key === 'claimsMonto') return row.claimsMonto ? <span className="text-rose-600 dark:text-rose-400">−{money(row.claimsMonto)}</span> : '—'
                if (key === 'total') return <b className={row.total >= 0 ? 'text-brand-navy dark:text-slate-100' : 'text-rose-600'}>{money(row.total)}</b>
                return row[key]
              }}
            />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 p-3 text-sm dark:bg-slate-800/60">
              <span className="text-slate-500 dark:text-slate-400">
                {t('Ingreso')}: <b className="text-brand-navy dark:text-slate-200">{money(res.ingresoTotal + res.totalDescuentoGofo)}</b> ({t('neto de claims')}) · {t('Pago a choferes (estimado)')}: <b className="text-brand-navy dark:text-slate-200">{money(totalPagoChoferes)}</b> · {t('Margen estimado')}: <b className="text-brand-gold">{money(r2(res.ingresoTotal + res.totalDescuentoGofo - totalPagoChoferes))}</b>
              </span>
              <div className="flex items-center gap-3">
                {motivoBloqueo && <span className="text-xs font-semibold text-amber-600">{motivoBloqueo}</span>}
                <Boton onClick={guardar} disabled={!!motivoBloqueo}>
                  {guardando ? <Spinner /> : <Save size={16} />} {t('Guardar factura SpeedX')}
                </Boton>
              </div>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
