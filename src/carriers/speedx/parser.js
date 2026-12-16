// ============================================================================
// SPEEDX · PARSER de la factura semanal (.xlsx) — Mile Pay Multi-Company.
//
// Estructura REAL verificada con DFW_TTC_15.xlsx (5 hojas):
//   · PLD                      → detalle por paquete (la fuente de verdad)
//   · Driver Summary Version 2 → resumen por chofer (se usa para VERIFICAR)
//   · Claims                   → claims de la semana (Value + Del.Fee = Total)
//   · CLAIM PIVOT              → resumen de claims (solo verificación)
//   · DSP Summary              → totales oficiales (PCS, CONFIRM RATE, CLAIM,
//                                TOTAL PAYMENT, ajustes de la semana previa)
//
// MODELO DE PAGO de SpeedX (por paquete):
//   · Tarifa según peso: <1 lb → 1.75 · ≥1 lb → 1.90 (valores de esta factura).
//   · PAY-PER-STOP: los paquetes ADICIONALES de una misma parada se pagan a
//     0.45 (la columna "Pay per stop adj." trae −1.30/−1.45 y CONFIRM RATE
//     queda en 0.45). CONFIRM RATE = Rate + ajuste = lo que SpeedX paga.
//   · TEMU es solo un marcador del cliente: NO cambia la tarifa.
//
// La SEMANA sale del CONTENIDO (columna NOTE "0829-0904" + fechas), no del
// nombre del archivo (a diferencia de Gofo). Los claims vienen en POSITIVO y
// aquí se guardan en NEGATIVO (montoGofo) para reutilizar sin cambios el motor
// de claims M1/M2/M3 de Mile Pay.
// ============================================================================
import * as XLSX from 'xlsx'
import { filasMatriz, toNum } from '../../utils/excel'

// Encabezado normalizado (mismo criterio que el parser de Gofo).
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

// Código de CIUDAD a partir del nombre del fleet ("CHS - B&J Investment…" → "CHS",
// "MYR - …" → "MYR"). El fleet trae la ciudad REAL de reparto; POE es el hub de
// entrada (p. ej. ATL) y es el mismo para todo, por eso NO sirve para la ciudad.
const codigoFleet = (s) => (String(s ?? '').split('-')[0] || '').trim().toUpperCase()

// Busca una hoja por nombre normalizado (tolera espacios/mayúsculas).
function hoja(wb, nombre) {
  const n = norm(nombre)
  const real = wb.SheetNames.find((s) => norm(s) === n) || wb.SheetNames.find((s) => norm(s).includes(n))
  return real ? wb.Sheets[real] : null
}

// Índices de columnas por encabezado (exacto → contiene → posición de respaldo).
function indices(headerRow, defs) {
  const norms = (headerRow || []).map(norm)
  const out = {}
  for (const [clave, candidatos, fallback] of defs) {
    let idx = -1
    for (const c of candidatos) { const i = norms.indexOf(norm(c)); if (i >= 0) { idx = i; break } }
    if (idx < 0) for (const c of candidatos) { const i = norms.findIndex((h) => h && h.includes(norm(c))); if (i >= 0) { idx = i; break } }
    out[clave] = idx >= 0 ? idx : (fallback ?? -1)
  }
  return out
}

// Fecha de una celda de Excel → 'aaaa-mm-dd'. La columna puede venir como
// texto, como Date o como NÚMERO DE SERIE de Excel (45931 = 2025-10-01):
// sin esta conversión, el serial se leía como "año 45931" y Firestore
// rechazaba la factura ("Timestamp seconds out of range").
function fechaCelda(v) {
  if (v == null || v === '') return ''
  if (typeof v === 'number' && v > 20000 && v < 60000) {
    return new Date(Date.UTC(1899, 11, 30) + v * 86400000).toISOString().slice(0, 10)
  }
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10)
  return String(v).slice(0, 10)
}

// "0829-0904" + fechas reales → { semana, fechaInicioISO, fechaFinISO }.
function semanaDeNota(nota, fechas) {
  const m = /^(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(String(nota || '').trim())
  // El AÑO sale de las fechas del detalle (la nota no lo trae). Años absurdos
  // (serial de Excel mal leído, celdas basura) se descartan.
  const anios = fechas.filter(Boolean).map((f) => new Date(f).getFullYear()).filter((y) => y > 2000 && y < 2100)
  const anio = anios.length ? Math.max(...anios) : new Date().getFullYear()
  if (!m) return { semana: String(nota || ''), fechaInicioISO: null, fechaFinISO: null }
  const [, m1, d1, m2, d2] = m
  // Si el periodo cruza el año (dic→ene), el inicio es del año anterior.
  const anioIni = Number(m1) > Number(m2) ? anio - 1 : anio
  const iso = (a, mm, dd) => `${a}-${mm}-${dd}`
  return { semana: `${m1}${d1}-${m2}${d2}`, fechaInicioISO: iso(anioIni, m1, d1), fechaFinISO: iso(anio, m2, d2) }
}

// Categoría de claim propia de SpeedX (tipos vistos en la factura real).
export function categoriaClaimSpeedX(claimType) {
  const t = norm(claimType)
  if (t.includes('failedloading') || t.includes('loadingscan')) return 'fallo_escaneo'
  if (t.includes('faileddelivery')) return 'fallo_entrega'
  if (t.includes('lost') || t.includes('missing')) return 'perdido'
  if (t.includes('damage')) return 'danado'
  return 'otros'
}
export const CATEGORIAS_SPEEDX = [
  { id: 'fallo_entrega', label: 'Fallo de entrega' },
  { id: 'fallo_escaneo', label: 'Fallo de escaneo' },
  { id: 'perdido', label: 'Perdido' },
  { id: 'danado', label: 'Dañado' },
  { id: 'otros', label: 'Otros' },
]

// ── Parser del FORMATO NUEVO (DFW TTC 2026+) ─────────────────────────────────
// Hojas: Settlement (totales clave-valor), Driver Summary (Driver/Stops/Packages/
// Delivery Pay), Driver Rate Pivot (desglose por tarifa + Compensation + Claim
// Deduction/Refund por chofer), Delivery Data (detalle por paquete SIN tarifas),
// Claims (deducciones) y Refunds (reembolsos). La plata es AUTORITATIVA en el
// Settlement/Driver Summary; el detalle por paquete sale de "Delivery Data" y los
// DOBLES se derivan por RUTA+DIRECCIÓN (igual que el reporte manual). Devuelve la
// MISMA forma que el parser viejo para no tocar nada río abajo.
function procesarSpeedXNuevo(wb, nombreArchivo = '') {
  const avisos = []
  const r2 = (n) => Math.round(n * 100) / 100

  // ── Settlement (totales oficiales, clave→valor) ──
  const settlement = {}
  const wsSet = hoja(wb, 'Settlement')
  if (wsSet) for (const f of filasMatriz(wsSet)) { const k = norm(f[0]); if (k) settlement[k] = f[1] }
  const period = String(settlement['period'] || '').trim()

  // ── Driver Rate Pivot: tarifas usadas + plata por chofer ──
  const pivot = {} // normNombre → { volumen, menor1, mayor1, temu, comp, claimDed, claimRef }
  const rateStats = {} // tarifa → { men, may }
  const wsPiv = hoja(wb, 'Driver Rate Pivot')
  if (wsPiv) {
    const mP = filasMatriz(wsPiv)
    let cur = null
    for (let r = 1; r < mP.length; r++) {
      const f = mP[r]; if (!f) continue
      const c0 = String(f[0] ?? '').trim(); if (!c0) continue
      const esTarifa = /^\$?\d+(\.\d+)?$/.test(c0.replace(/,/g, ''))
      if (!esTarifa) {
        if (/grand\s*total|^total$/i.test(c0)) { cur = null; continue }
        cur = { nombre: c0.replace(/\s+/g, ' '), volumen: toNum(f[1]), menor1: toNum(f[2]), mayor1: toNum(f[3]), temu: toNum(f[4]), comp: toNum(f[5]), claimDed: toNum(f[6]), claimRef: toNum(f[7]), rates: [] }
        pivot[norm(cur.nombre)] = cur
      } else if (cur) {
        const rt = toNum(c0)
        cur.rates.push({ rate: rt, vol: toNum(f[1]) }) // cantidad de paquetes a esa tarifa
        rateStats[rt] = rateStats[rt] || { men: 0, may: 0 }
        rateStats[rt].men += toNum(f[2]); rateStats[rt].may += toNum(f[3])
      }
    }
  }
  // Clasificar tarifas: la más baja = STOP adicional; de las demás, la que tiene
  // más volumen <1lb = tarifa de <1lb, la de más >1lb = tarifa de ≥1lb.
  const tarifas = Object.keys(rateStats).map(Number).sort((a, b) => a - b)
  const stopRate = tarifas.length ? tarifas[0] : 0.45 // la más baja (visual / inicial)
  // Tarifas de PESO (por paquete) = las DOS de mayor volumen; las demás (más
  // baratas) son STOP/doble. OJO: SpeedX agregó una 2a tarifa baja (p.ej. 0.25)
  // ADEMÁS de 0.45. Antes se asumía que SOLO la más baja era el stop, así que los
  // 0.45 (dobles reales) dejaban de contarse. Ahora todo lo que no es tarifa de
  // peso cuenta como doble.
  const volDe = (t) => (rateStats[t]?.men || 0) + (rateStats[t]?.may || 0)
  const pesoRates = [...tarifas].sort((a, b) => volDe(b) - volDe(a)).slice(0, 2)
  let menorRate = pesoRates.length ? Math.min(...pesoRates) : 1.75
  let mayorRate = pesoRates.length ? Math.max(...pesoRates) : 1.90
  if (pesoRates.length >= 2) {
    menorRate = [...pesoRates].sort((a, b) => rateStats[b].men - rateStats[a].men)[0]
    mayorRate = [...pesoRates].sort((a, b) => rateStats[b].may - rateStats[a].may)[0]
  }
  // Conjunto de tarifas que cuentan como DOBLE (stop adicional): todo lo que NO es
  // tarifa de peso (menor/mayor). Cubre una o varias tarifas de stop (0.25, 0.45…).
  const ratesStop = new Set(tarifas.filter((t) => t !== menorRate && t !== mayorRate))
  const esRateStop = (rt) => ratesStop.has(rt)

  // ── Delivery Data: detalle por paquete (dobles por ruta+dirección) ──
  const wsDD = hoja(wb, 'Delivery Data')
  if (!wsDD) throw new Error('El archivo nuevo no trae la hoja "Delivery Data".')
  const m = filasMatriz(wsDD)
  const H = (m[0] || []).map((h) => String(h ?? ''))
  const col = (n) => H.findIndex((h) => norm(h) === norm(n))
  const i = {
    poe: col('POE'), ruta: col('Route'), dir: col('Address'), unit: col('Unit'), zip: col('ZipCode'),
    track: col('TrackingNo'), status: col('FinalStatus'), status2: col('Status'), completado: col('CompleteTime'),
    peso: col('Weight'), fleet: col('FleeName'), driver: col('DriverName'),
  }
  if (i.track < 0 || i.driver < 0) throw new Error('La hoja "Delivery Data" no trae TrackingNo / DriverName.')
  const normD = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const vistos = new Set(), grupos = new Set()
  const detalles = []
  let duplicados = 0
  const excluidos = {}
  for (let r = 1; r < m.length; r++) {
    const f = m[r]; if (!f || !f[i.track]) continue
    const track = String(f[i.track]).trim()
    if (vistos.has(track)) { duplicados++; continue }
    vistos.add(track)
    const estado = String(f[i.status] ?? f[i.status2] ?? '').trim()
    if (estado && norm(estado) !== 'delivered') { const k = estado || 'SIN ESTADO'; excluidos[k] = (excluidos[k] || 0) + 1; continue }
    const peso = toNum(f[i.peso])
    const kParada = `${f[i.ruta]}||${normD(f[i.dir])}${normD(f[i.unit])}`
    const esDoble = grupos.has(kParada); grupos.add(kParada)
    const esMenor1 = peso < 1
    const monto = esDoble ? stopRate : (esMenor1 ? menorRate : mayorRate)
    detalles.push({
      waybill: track,
      courier: String(f[i.driver] ?? '').trim().replace(/\s+/g, ' '),
      ruta: String(f[i.ruta] ?? '').trim() || 'Sin ruta',
      ciudad: codigoFleet(f[i.fleet]) || String(f[i.poe] ?? '').trim().toUpperCase() || 'SPX',
      zip: String(f[i.zip] ?? '').trim(),
      peso,
      rangoPeso: esMenor1 ? '<1 lbs' : '1-10 lbs',
      esMenor1Lb: esMenor1,
      temu: false,
      rate: monto, adj: esDoble ? -(menorRate - stopRate) : 0, monto,
      esStopAdicional: esDoble,
      fecha: fechaCelda(f[i.completado]),
      nota: '',
      estado: estado || 'DELIVERED',
    })
  }
  if (!detalles.length) throw new Error('La hoja "Delivery Data" no trae paquetes entregados.')
  if (duplicados) avisos.push(`${duplicados} tracking(s) repetidos: se contaron una sola vez.`)
  const nExcl = Object.values(excluidos).reduce((a, n) => a + n, 0)
  if (nExcl) avisos.push(`${nExcl} paquete(s) NO entregados quedan fuera: ${Object.entries(excluidos).map(([k, n]) => `${k} (${n})`).join(', ')}.`)

  // MONTO EXACTO por paquete: se asignan las tarifas del pivot (cantidades por
  // tarifa de cada chofer) a SUS paquetes, para que la suma por chofer = su
  // Delivery Pay autoritativo. Los paquetes se ordenan para que los más baratos
  // (stop adicional, luego los más livianos) reciban las tarifas más bajas; así el
  // doble (0.45) queda alineado con la definición de SpeedX.
  const porChoferPk = {}
  for (const d of detalles) (porChoferPk[norm(d.courier)] = porChoferPk[norm(d.courier)] || []).push(d)
  for (const [k, pks] of Object.entries(porChoferPk)) {
    const pv = pivot[k]
    if (!pv || !pv.rates || !pv.rates.length) continue
    const tramos = [...pv.rates].sort((a, b) => a.rate - b.rate)
    const ord = [...pks].sort((a, b) => (Number(b.esStopAdicional) - Number(a.esStopAdicional)) || (a.peso - b.peso))
    let idx = 0
    for (const tr of tramos) {
      for (let n = 0; n < tr.vol && idx < ord.length; n++, idx++) {
        ord[idx].rate = tr.rate; ord[idx].monto = tr.rate; ord[idx].esStopAdicional = esRateStop(tr.rate)
      }
    }
    for (; idx < ord.length; idx++) { ord[idx].rate = mayorRate; ord[idx].monto = mayorRate; ord[idx].esStopAdicional = false }
  }

  // Ciudad representativa + ciudad por chofer (para atribuir claims).
  const conteoCiudad = {}, porChoferCiudad = {}
  for (const d of detalles) {
    conteoCiudad[d.ciudad] = (conteoCiudad[d.ciudad] || 0) + 1
    const k = norm(d.courier); porChoferCiudad[k] = porChoferCiudad[k] || {}
    porChoferCiudad[k][d.ciudad] = (porChoferCiudad[k][d.ciudad] || 0) + 1
  }
  const ciudadDeCourier = {}
  for (const k of Object.keys(porChoferCiudad)) ciudadDeCourier[k] = Object.keys(porChoferCiudad[k]).sort((a, b) => porChoferCiudad[k][b] - porChoferCiudad[k][a])[0]
  const ciudad = Object.keys(conteoCiudad).sort((a, b) => conteoCiudad[b] - conteoCiudad[a])[0] || 'SPX'
  const fleet = String(settlement['dsp'] || (m[1] || [])[i.fleet] || '').trim()

  // Semana del "Period" (DFW 1010-1016) + año de las fechas del detalle.
  const mp = period.match(/(\d{4})-(\d{4})/)
  const mmdd = mp ? `${mp[1]}-${mp[2]}` : ''
  const { semana, fechaInicioISO, fechaFinISO } = semanaDeNota(mmdd, detalles.map((d) => d.fecha))

  // ── Claims (deducciones) y Refunds (reembolsos) ──
  const leerCR = (nombreHoja, esRefund) => {
    const ws = hoja(wb, nombreHoja); if (!ws) return []
    const mc = filasMatriz(ws)
    // Detecta la fila de ENCABEZADO (tolera filas de título vacías o de banner
    // arriba de la tabla): la primera fila que trae "Tracking…" y algo de "Claim".
    let hr = 0
    for (let i = 0; i < Math.min(10, mc.length); i++) {
      const row = (mc[i] || []).map(norm)
      const tieneTrack = row.some((c) => c.includes('trackingnumber') || c === 'trackingno' || c === 'tracking')
      const tieneClaim = row.some((c) => c.includes('claim') || c.includes('value') || c.includes('amount'))
      if (tieneTrack && tieneClaim) { hr = i; break }
    }
    // El valor del claim prioriza el monto CONFIRMADO por la región (lo que de
    // verdad se cobra); si no, el inicial de HQ; si no, el formato viejo
    // "Claim Value ($)". El tipo prioriza "[Regional] Claim Type".
    const ix = indices(mc[hr], [
      ['track', ['Tracking Number', 'TrackingNo', 'Tracking'], 0],
      ['driver', ['Driver', 'Courier', 'Driver Name'], 10],
      ['valor', ['[Regional] Confirmed Claim Amount ($)', 'Confirmed Claim Amount ($)', 'Confirmed Claim Amount', '[HQ] Initial Claim Amount ($)', 'Initial Claim Amount ($)', 'Claim Value ($)', 'Claim Value', 'Claim Amount ($)', 'Claim Amount', 'Value ($)'], 13],
      ['tipo', ['[Regional] Claim Type', 'Claim Type', 'Claim Category'], 12],
      ['ruta', ['Last Physical Delivery Route Name', 'Route Name', 'Route'], 11],
      ['zip', ['Zip Code', 'Zipcode', 'Postal Code'], 6],
      ['periodo', ['Week Filed (Fin. Wk)', 'Week Filed', 'Week'], 3],
    ])
    const out = []
    for (let r = hr + 1; r < mc.length; r++) {
      const f = mc[r]; if (!f || !f[ix.track]) continue
      const val = Math.abs(toNum(f[ix.valor]))
      const courier = String(f[ix.driver] ?? '').trim().replace(/\s+/g, ' ')
      const tipo = String(f[ix.tipo] ?? '').trim()
      out.push({
        waybill: String(f[ix.track]).trim(), courier, date: String(f[ix.periodo] ?? '').trim(),
        postalCode: String(f[ix.zip] ?? '').trim(), claimType: tipo, categoria: categoriaClaimSpeedX(tipo),
        montoGofo: esRefund ? val : -val, valor: val, delFee: 0, ruta: String(f[ix.ruta] ?? '').trim(),
        ciudad: ciudadDeCourier[norm(courier)] || ciudad, esRefund: !!esRefund,
      })
    }
    return out
  }
  const claims = leerCR('Claims', false)
  const refunds = leerCR('Refunds', true)

  // ── Driver Summary (plata AUTORITATIVA por chofer) ──
  const driverSummary = []
  const wsDs = hoja(wb, 'Driver Summary')
  if (wsDs) {
    const mDs = filasMatriz(wsDs)
    const iD = indices(mDs[0], [['nombre', ['Driver'], 0], ['stops', ['Stops'], 1], ['packages', ['Packages'], 2], ['pay', ['Delivery Pay'], 3]])
    for (let r = 1; r < mDs.length; r++) {
      const f = mDs[r]; if (!f) continue
      const nombre = String(f[iD.nombre] ?? '').trim()
      if (!nombre || /^total$/i.test(nombre) || /grand\s*total/i.test(nombre)) continue
      const pv = pivot[norm(nombre)] || {}
      driverSummary.push({
        courier: nombre.replace(/\s+/g, ' '),
        volumen: toNum(f[iD.packages]) || pv.volumen || 0,
        menor1: pv.menor1 || 0,
        mayor1: pv.mayor1 || 0,
        temu: pv.temu || 0,
        stops: toNum(f[iD.stops]),
        compensacionCarrier: toNum(f[iD.pay]) || pv.comp || 0,
        claimDeduction: pv.claimDed || 0,
        claimRefund: pv.claimRef || 0,
      })
    }
  }

  // ── Totales oficiales desde el Settlement ──
  const deliveryPay = toNum(settlement['deliverypay'])
  const claimDeductions = toNum(settlement['claimdeductions'])
  const claimRefunds = toNum(settlement['claimrefunds'])
  const net = settlement['netsettlement'] != null && settlement['netsettlement'] !== ''
    ? toNum(settlement['netsettlement'])
    : r2(deliveryPay - claimDeductions + claimRefunds)
  const packagesOficial = toNum(settlement['packages'])
  const oficial = {
    brn: '', fleet, vendorId: '',
    pcs: packagesOficial || detalles.length,
    confirmRate: deliveryPay,
    ajustePrevio: 0, claimPrevio: 0,
    claim: claimDeductions,
    claimRefund: claimRefunds,
    totalPago: net,
    pagoCombinado: false, totalDeposito: null, referenciaPago: period,
  }

  // ── Verificación (el "cuadra") ──
  const sumaDetalle = r2(detalles.reduce((a, d) => a + d.monto, 0))
  const sumaClaims = r2(claims.reduce((a, c) => a + Math.abs(c.montoGofo), 0))
  const sumaRefunds = r2(refunds.reduce((a, c) => a + Math.abs(c.montoGofo), 0))
  // El total oficial de SpeedX ya es NET = DeliveryPay − deducciones + reembolsos.
  const totalCalculado = r2(deliveryPay - claimDeductions + claimRefunds)
  const difPaquetes = packagesOficial ? detalles.length - packagesOficial : null
  const verificacion = {
    paquetes: detalles.length,
    sumaDetalle,
    sumaClaims,
    sumaRefunds,
    claimsSinDetalle: 0,
    totalCalculado,
    speedx: { pcs: oficial.pcs, confirmRate: deliveryPay, claim: claimDeductions, claimRefund: claimRefunds, ajustePrevio: 0, claimPrevio: 0, totalOficial: net },
    difPaquetes,
    difMonto: r2(totalCalculado - net),
    cuadra: Math.abs(totalCalculado - net) < 0.01 && (difPaquetes == null || Math.abs(difPaquetes) === 0),
  }
  if (difPaquetes) avisos.push(`El detalle trae ${detalles.length} paquetes entregados y el Settlement dice ${packagesOficial}. La diferencia suele ser paquetes no entregados (que SpeedX no paga).`)

  return {
    carrier: 'speedx',
    formatoNuevo: true,
    nombreArchivo,
    fleet,
    ciudad,
    semana, fechaInicioISO, fechaFinISO,
    detalles, claims, refunds, driverSummary, oficial,
    verificacion, avisos,
  }
}

// ── Pending Claims (archivo APARTE de SpeedX) ────────────────────────────────
// SpeedX a veces manda un archivo suelto "Pending Claims" (una sola hoja "Claims",
// sin Delivery Data ni Settlement). Son claims que AÚN no finaliza: trae el monto
// INICIAL (HQ) pero el Confirmado y la decisión de cobro van vacíos. Se cargan como
// informativos (no descuentan) hasta que lleguen finalizados en la factura.
export function procesarPendingClaimsSpeedX(arrayBuffer, nombreArchivo = '') {
  const wb = XLSX.read(arrayBuffer, { type: 'array', raw: true })
  const ws = hoja(wb, 'Claims') || hoja(wb, 'Pending Claims')
  if (!ws) throw new Error('El archivo no trae la hoja "Claims". ¿Es el archivo de Pending Claims de SpeedX?')
  const mc = filasMatriz(ws)
  // Detecta la fila de encabezado (tolera filas de título arriba).
  let hr = 0
  for (let i = 0; i < Math.min(10, mc.length); i++) {
    const row = (mc[i] || []).map(norm)
    if (row.some((c) => c.includes('trackingnumber') || c === 'trackingno' || c === 'tracking') && row.some((c) => c.includes('claim') || c.includes('value') || c.includes('amount') || c.includes('driver'))) { hr = i; break }
  }
  const ix = indices(mc[hr], [
    ['track', ['Tracking Number', 'TrackingNo', 'Tracking'], 0],
    ['driver', ['Driver', 'Courier', 'Driver Name'], 12],
    // El monto se toma por FILA: Confirmado si tiene valor; si está vacío (típico en
    // pendientes), el Inicial de HQ; y como respaldo el formato viejo "Claim Value".
    ['confirmado', ['[Regional] Confirmed Claim Amount ($)', 'Confirmed Claim Amount ($)'], 21],
    ['inicial', ['[HQ] Initial Claim Amount ($)', 'Initial Claim Amount ($)'], 20],
    ['valorLegacy', ['Claim Value ($)', 'Claim Value', 'Claim Amount ($)', 'Claim Amount'], -1],
    ['tipo', ['[Regional] Claim Type', 'Claim Type', 'Claim Category'], 19],
    ['ruta', ['Last Physical Delivery Route Name', 'Route Name', 'Route'], 13],
    ['zip', ['Zip Code', 'Zipcode', 'Postal Code'], 6],
    ['periodo', ['Week Filed (Fin. Wk)', 'Week Filed', 'Week'], 3],
    ['fleet', ['Fleet Name', 'DSP Name'], 9],
    ['sc', ['SC', 'Service Center'], 5],
    ['decision', ['[Regional] Charge Decision', 'Charge Decision'], 22],
  ])
  const montoFila = (f) => {
    const conf = ix.confirmado >= 0 ? Math.abs(toNum(f[ix.confirmado])) : 0
    if (conf > 0) return conf
    const ini = ix.inicial >= 0 ? Math.abs(toNum(f[ix.inicial])) : 0
    if (ini > 0) return ini
    return ix.valorLegacy >= 0 ? Math.abs(toNum(f[ix.valorLegacy])) : 0
  }
  const claims = []
  let sinMonto = 0
  for (let r = hr + 1; r < mc.length; r++) {
    const f = mc[r]; if (!f || !f[ix.track]) continue
    const val = montoFila(f)
    if (!(val > 0)) sinMonto++
    const courier = String(f[ix.driver] ?? '').trim().replace(/\s+/g, ' ')
    const fleet = String(f[ix.fleet] ?? '').trim()
    const ciudad = codigoFleet(fleet) || String(f[ix.sc] ?? '').trim() || 'SPX'
    claims.push({
      waybill: String(f[ix.track]).trim(), courier, date: String(f[ix.periodo] ?? '').trim(),
      postalCode: String(f[ix.zip] ?? '').trim(), claimType: String(f[ix.tipo] ?? '').trim(), categoria: categoriaClaimSpeedX(f[ix.tipo]),
      montoGofo: -val, valor: val, delFee: 0, ruta: String(f[ix.ruta] ?? '').trim(),
      chargeDecision: String(f[ix.decision] ?? '').trim(), ciudad, esPendiente: true,
    })
  }
  const fleet = claims.length ? (() => { const ws2 = hoja(wb, 'Claims'); const m2 = filasMatriz(ws2); const i2 = indices(m2[hr], [['fleet', ['Fleet Name', 'DSP Name'], 9]]); return String((m2[hr + 1] || [])[i2.fleet] || '').trim() })() : ''
  const ciudad = claims.length ? claims[0].ciudad : 'SPX'
  const total = Math.round(claims.reduce((a, c) => a + c.valor, 0) * 100) / 100
  return { carrier: 'speedx', esPending: true, nombreArchivo, claims, ciudad, fleet, total, sinMonto }
}

// ── Parser principal ─────────────────────────────────────────────────────────
// arrayBuffer → { detalles, claims, driverSummary, oficial, semana, fechas,
//                 ciudad, fleet, verificacion, avisos }
export function procesarArchivoSpeedX(arrayBuffer, nombreArchivo = '') {
  const wb = XLSX.read(arrayBuffer, { type: 'array', raw: true })
  // FORMATO NUEVO (DFW TTC 2026+): hojas "Delivery Data" + "Settlement" /
  // "Driver Rate Pivot". El viejo trae "PLD" + "DSP Summary". Se detecta por las
  // hojas y se usa el parser correspondiente (las otras ciudades que aún no hayan
  // actualizado siguen usando el formato viejo sin cambios).
  const tieneHoja = (n) => wb.SheetNames.some((s) => norm(s) === norm(n) || norm(s).includes(norm(n)))
  if (tieneHoja('Delivery Data') && (tieneHoja('Settlement') || tieneHoja('Driver Rate Pivot'))) {
    return procesarSpeedXNuevo(wb, nombreArchivo)
  }
  const avisos = []

  // ── 1) PLD: detalle por paquete ──────────────────────────────────────────
  const wsPld = hoja(wb, 'PLD')
  if (!wsPld) throw new Error('El archivo no trae la hoja "PLD" (detalle por paquete). ¿Es la factura de SpeedX? (tampoco es el formato nuevo con "Delivery Data").')
  const mPld = filasMatriz(wsPld)
  const iP = indices(mPld[0], [
    ['poe', ['POE'], 0],
    ['ruta', ['Route (Clean)', 'Route'], 1],
    ['zip', ['ZipCode'], 5],
    ['track', ['TrackingNo', 'Tracking Number'], 6],
    ['status', ['FinalStatus', 'Status'], 10],
    ['fechaEntrega', ['CompleteTime'], 11],
    ['peso', ['Weight'], 12],
    ['driver', ['DriverName'], 17],
    ['fleet', ['FleeName', 'Fleet Name'], 16],
    ['fecha', ['Date'], 31],
    ['rate', ['Rate'], 32],
    ['adj', ['Pay per stop adj.', 'Pay per stop'], 34],
    ['cat', ['Weight Category'], 35],
    ['temu', ['TEMU'], 39],
    ['monto', ['CONFIRM RATE'], 42],
    ['nota', ['NOTE'], 41],
  ])
  const detalles = []
  const vistos = new Set()
  let duplicadosInternos = 0
  for (let r = 1; r < mPld.length; r++) {
    const f = mPld[r]
    if (!f || f.every((v) => v === null || v === undefined || v === '')) continue
    const track = String(f[iP.track] ?? '').trim()
    if (!track) continue
    if (vistos.has(track)) { duplicadosInternos++; continue } // mismo tracking repetido: se cuenta 1 vez
    vistos.add(track)
    const rate = toNum(f[iP.rate])
    const adj = toNum(f[iP.adj])
    const monto = toNum(f[iP.monto])
    const catRaw = String(f[iP.cat] ?? '').trim()
    const esMenor1 = norm(catRaw) === norm('<1 lbs') || norm(catRaw).startsWith('1lbs') === false && /^<1/.test(catRaw)
    detalles.push({
      waybill: track,
      courier: String(f[iP.driver] ?? '').trim().replace(/\s+/g, ' '),
      ruta: String(f[iP.ruta] ?? '').trim() || 'Sin ruta',
      ciudad: codigoFleet(f[iP.fleet]) || String(f[iP.poe] ?? '').trim().toUpperCase() || 'SPX',
      zip: String(f[iP.zip] ?? '').trim(),
      peso: toNum(f[iP.peso]),
      rangoPeso: catRaw || (toNum(f[iP.peso]) < 1 ? '<1 lbs' : '1-10 lbs'),
      esMenor1Lb: /^<\s*1/.test(catRaw) || (!catRaw && toNum(f[iP.peso]) < 1),
      temu: toNum(f[iP.temu]) === 1,
      rate, adj, monto,
      // Paquete ADICIONAL de la parada: SpeedX lo baja a la tarifa de stop (0.45).
      esStopAdicional: adj < 0,
      fecha: fechaCelda(f[iP.fecha] ?? f[iP.fechaEntrega]),
      nota: String(f[iP.nota] ?? '').trim(),
      estado: String(f[iP.status] ?? '').trim(),
    })
  }
  if (!detalles.length) throw new Error('La hoja PLD no trae paquetes. Revisa el archivo.')
  if (duplicadosInternos) avisos.push(`${duplicadosInternos} tracking(s) repetidos dentro del PLD: se contaron una sola vez.`)
  const noEntregados = detalles.filter((d) => d.estado && norm(d.estado) !== 'delivered').length
  if (noEntregados) avisos.push(`${noEntregados} paquete(s) con estado distinto de DELIVERED (se incluyen igual: SpeedX los facturó).`)

  // Semana y fechas (del contenido).
  const notas = {}
  for (const d of detalles) if (d.nota) notas[d.nota] = (notas[d.nota] || 0) + 1
  const notaTop = Object.keys(notas).sort((a, b) => notas[b] - notas[a])[0] || ''
  const { semana, fechaInicioISO, fechaFinISO } = semanaDeNota(notaTop, detalles.map((d) => d.fecha))
  if (Object.keys(notas).length > 1) avisos.push(`El PLD mezcla ${Object.keys(notas).length} periodos (NOTE); se usa el más frecuente: ${notaTop}.`)

  // Ciudad REPRESENTATIVA de la factura = la que más paquetes tiene (una factura
  // puede traer varias ciudades, p. ej. CHS y MYR). Y mapa chofer → su ciudad para
  // atribuir cada claim a la ciudad correcta (los claims no traen fleet).
  const conteoCiudad = {}, porChoferCiudad = {}
  for (const d of detalles) {
    conteoCiudad[d.ciudad] = (conteoCiudad[d.ciudad] || 0) + 1
    const k = norm(d.courier)
    porChoferCiudad[k] = porChoferCiudad[k] || {}
    porChoferCiudad[k][d.ciudad] = (porChoferCiudad[k][d.ciudad] || 0) + 1
  }
  const ciudadDeCourier = {}
  for (const k of Object.keys(porChoferCiudad)) {
    ciudadDeCourier[k] = Object.keys(porChoferCiudad[k]).sort((a, b) => porChoferCiudad[k][b] - porChoferCiudad[k][a])[0]
  }
  const ciudad = Object.keys(conteoCiudad).sort((a, b) => conteoCiudad[b] - conteoCiudad[a])[0] || 'SPX'
  const fleet = String((mPld[1] || [])[iP.fleet] ?? '').trim()

  // ── 2) Claims ────────────────────────────────────────────────────────────
  const wsCl = hoja(wb, 'Claims')
  const claims = []
  if (wsCl) {
    const mCl = filasMatriz(wsCl)
    // OJO: hay DOS formatos de hoja Claims. El viejo trae Value + Del. Fee +
    // "Total Claim (Value,Del)"; el nuevo (DFW TTC 19) trae solo "Claim Value ($)"
    // y en la posición 6 tiene el ZIP CODE. Por eso los montos se buscan SOLO por
    // encabezado (-1), nunca por posición: el fallback posicional sumaba zips
    // como si fueran dólares (126 claims ≈ $9.4 millones).
    const iC = indices(mCl[0], [
      ['track', ['Tracking Number', 'TrackingNo'], 2],
      ['valor', ['Claim Value ($)', 'Claim Value', 'Value'], -1],
      ['delFee', ['Del. Fee', 'Del Fee'], -1],
      ['total', ['Total Claim (Value,Del)', 'Total Claim'], -1],
      ['driver', ['Last delivery driver', 'Driver'], 8],
      ['periodo', ['Claim Period', 'Week Filed'], -1],
      ['ruta', ['Last Physical Delivery Route', 'Route'], 10],
      ['zip', ['Zip Code', 'ZipCode'], 11],
      ['tipo', ['Claim Type'], 12],
    ])
    if (iC.valor < 0 && iC.total < 0) {
      avisos.push('No se encontró la columna del MONTO en la hoja "Claims" (ni "Claim Value" ni "Total Claim"): los claims se importan en $0. Mándale el archivo a tu asistente.')
    }
    const nCl = (k) => (iC[k] >= 0 ? (f) => toNum(f[iC[k]]) : () => 0)
    const vValor = nCl('valor'), vDelFee = nCl('delFee'), vTotal = nCl('total')
    for (let r = 1; r < mCl.length; r++) {
      const f = mCl[r]
      if (!f || !f[iC.track]) continue
      const total = vTotal(f) || (vValor(f) + vDelFee(f))
      const tipo = String(f[iC.tipo] ?? '').trim()
      const courierClaim = String(f[iC.driver] ?? '').trim().replace(/\s+/g, ' ')
      claims.push({
        waybill: String(f[iC.track]).trim(),
        courier: courierClaim,
        date: String(f[iC.periodo] ?? '').trim(),
        postalCode: String(f[iC.zip] ?? '').trim(),
        claimType: tipo,
        categoria: categoriaClaimSpeedX(tipo),
        // NEGATIVO para reutilizar el motor M1/M2/M3 tal cual (M2 = |montoGofo|).
        montoGofo: -Math.abs(total),
        valor: vValor(f) || total,
        delFee: vDelFee(f),
        ruta: String(f[iC.ruta] ?? '').trim(),
        // Ciudad del claim = la del chofer que lo generó (fallback: la principal).
        ciudad: ciudadDeCourier[norm(courierClaim)] || ciudad,
      })
    }
  } else avisos.push('El archivo no trae hoja "Claims": se asume semana sin claims.')

  // ── 3) Driver Summary (verificación) ─────────────────────────────────────
  const wsDs = hoja(wb, 'Driver Summary Version 2') || hoja(wb, 'Driver Summary')
  const driverSummary = []
  if (wsDs) {
    const mDs = filasMatriz(wsDs)
    const iD = indices(mDs[0], [
      ['nombre', ['Driver Name'], 0],
      ['volumen', ['Volume'], 1],
      ['temu', ['Volume TEMU'], 4],
      ['comp', ['Compensation'], 5],
      ['claimDed', ['Claim Deduction: $', 'Claim Deduction'], 6],
    ])
    // "<1 lbs" y ">1 lbs" se distinguen por el SÍMBOLO (la normalización lo
    // borra): se buscan sobre el encabezado crudo.
    const crudos = (mDs[0] || []).map((h) => String(h ?? ''))
    iD.men1 = crudos.findIndex((h) => /<\s*1/.test(h)); if (iD.men1 < 0) iD.men1 = 2
    iD.may1 = crudos.findIndex((h) => />\s*1/.test(h)); if (iD.may1 < 0) iD.may1 = 3
    for (let r = 1; r < mDs.length; r++) {
      const f = mDs[r]
      if (!f || f[iD.nombre] === null || f[iD.nombre] === undefined) continue
      const nombre = String(f[iD.nombre]).trim()
      // Sub-filas por tarifa (0.45/1.75/1.9) y la fila Grand Total se saltan.
      if (!nombre || !isNaN(Number(nombre)) || /grand\s*total/i.test(nombre)) continue
      driverSummary.push({
        courier: nombre.replace(/\s+/g, ' '),
        volumen: toNum(f[iD.volumen]),
        menor1: toNum(f[iD.men1]),
        mayor1: toNum(f[iD.may1]),
        temu: toNum(f[iD.temu]),
        compensacionCarrier: toNum(f[iD.comp]),
        claimDeduction: toNum(f[iD.claimDed]),
      })
    }
  }

  // ── 4) DSP Summary: totales oficiales ────────────────────────────────────
  const wsDsp = hoja(wb, 'DSP Summary')
  let oficial = null
  if (wsDsp) {
    const mD = filasMatriz(wsDsp)
    const iO = indices(mD[0], [
      ['brn', ['BRN'], 0],
      ['fleet', ['FLEET NAME'], 1],
      ['vendor', ['VENDOR ID'], 2],
      ['pcs', ['PCS'], 3],
      // La compensación de ESTA ciudad: "CONFIRM RATE" o "COMPENSATION".
      ['confirm', ['CONFIRM RATE', 'COMPENSATION'], 4],
      // Ajustes de la semana previa: SOLO si la columna existe de verdad (sin
      // respaldo por posición: en los formatos cortos esa posición es otra
      // cosa — p. ej. el TOTAL PAYMENT — y descuadraba todo).
      ['pmtAdjPrev', ['PMT ADJ'], -1],
      ['claimPrev', ['LAX CLAIM'], -1],
      ['total', ['TOTAL PAYMENT'], -1],
    ])
    // "CLAIM MMDD-MMDD" (semana actual): la columna que EMPIEZA con "claim"
    // (no "lax claim" ni "pmt adj"). Con candidatos normalizados chocaría con
    // "LAX CLAIM ...".
    const crudosD = (mD[0] || []).map((h) => norm(h))
    iO.claim = crudosD.findIndex((h) => h.startsWith('claim')); if (iO.claim < 0) iO.claim = 7
    // La fila de datos es la primera no vacía después del encabezado.
    const fila = mD.slice(1).find((f) => f && f.some((v) => v !== null && v !== ''))
    if (fila) {
      const confirmRate = toNum(fila[iO.confirm])
      const ajustePrevio = iO.pmtAdjPrev >= 0 ? toNum(fila[iO.pmtAdjPrev]) : 0
      const claimPrevio = iO.claimPrev >= 0 ? toNum(fila[iO.claimPrev]) : 0
      const claimCol = toNum(fila[iO.claim])
      // La fila puede venir TRUNCADA (encabezado de 7 columnas pero la fila
      // trae 5): un TOTAL PAYMENT vacío NO es cero — simplemente no viene.
      const celdaTotal = iO.total >= 0 ? fila[iO.total] : undefined
      const tieneTotal = celdaTotal !== undefined && celdaTotal !== null && celdaTotal !== ''
      const totalArchivo = tieneTotal ? toNum(celdaTotal) : 0
      // TOTAL propio de ESTA ciudad según sus columnas.
      const rr = (n) => Math.round(n * 100) / 100
      const totalCiudad = rr(confirmRate - Math.abs(claimCol) + ajustePrevio + claimPrevio)
      // PAGO COMBINADO: en algunos archivos el "TOTAL PAYMENT" (y el PCS) son
      // del DEPÓSITO COMPLETO (varias ciudades juntas), no de esta ciudad.
      const pagoCombinado = tieneTotal && totalArchivo - totalCiudad > 0.01
      oficial = {
        brn: String(fila[iO.brn] ?? '').trim(),
        fleet: String(fila[iO.fleet] ?? '').trim(),
        vendorId: String(fila[iO.vendor] ?? '').trim(),
        pcs: toNum(fila[iO.pcs]),
        confirmRate,
        ajustePrevio,
        claimPrevio,
        claim: claimCol,
        // Para todo el sistema (cuadre, Cobros, conciliación) manda el total
        // de ESTA ciudad; el total del depósito queda aparte como referencia.
        totalPago: pagoCombinado || !tieneTotal ? totalCiudad : totalArchivo,
        pagoCombinado,
        totalDeposito: pagoCombinado ? totalArchivo : null,
        referenciaPago: String(fila[(iO.total >= 0 ? iO.total : iO.claim) + 1] ?? '').trim() || '',
      }
      if (pagoCombinado) {
        avisos.push(`El TOTAL PAYMENT del archivo ($${totalArchivo.toFixed(2)}${oficial.referenciaPago ? `, ref ${oficial.referenciaPago}` : ''}) es el PAGO COMBINADO de varias ciudades. Para ESTA ciudad se usa su total propio: $${totalCiudad.toFixed(2)}. En «Cobros y fondo» verás el total de la ciudad; el analizador de pagos te cuadra el depósito completo sumando las ciudades.`)
      }
      if (!tieneTotal) {
        avisos.push(`El DSP Summary viene incompleto (sin TOTAL PAYMENT): se usa el total propio de la ciudad, $${totalCiudad.toFixed(2)} (CONFIRM RATE − claims + ajustes).`)
      }
      if (oficial.pcs > detalles.length) {
        oficial.pcsDeposito = true
        avisos.push(`El PCS del archivo (${oficial.pcs}) abarca el depósito de varias ciudades; esta ciudad trae ${detalles.length} paquetes.`)
      }
    }
  }
  if (!oficial) avisos.push('El archivo no trae "DSP Summary": la verificación oficial queda incompleta.')

  // ── 5) Verificación cruzada (el "cuadra" de SpeedX) ──────────────────────
  const r2 = (n) => Math.round(n * 100) / 100
  const sumaDetalle = r2(detalles.reduce((a, d) => a + d.monto, 0))
  const sumaClaims = r2(claims.reduce((a, c) => a + Math.abs(c.montoGofo), 0))
  // CLAIMS SIN DETALLE: el DSP descuenta claims pero el archivo no trae la
  // hoja "Claims" (o trae menos detalle que lo descontado). El descuento es
  // real y oficial, así que el cuadre lo usa; lo que falta es el reparto por
  // chofer, y eso se avisa claro (nadie aparece asociado porque SpeedX no
  // mandó el detalle, no porque la app lo haya perdido).
  const claimOficial = r2(Math.abs(oficial?.claim || 0))
  let claimsSinDetalle = 0
  if (claimOficial > 0.009 && claims.length === 0) {
    claimsSinDetalle = claimOficial
    // El aviso genérico de "sin claims" se sustituye por este, más preciso.
    const iAviso = avisos.indexOf('El archivo no trae hoja "Claims": se asume semana sin claims.')
    if (iAviso >= 0) avisos.splice(iAviso, 1)
    avisos.push(`SpeedX descontó $${claimOficial.toFixed(2)} de claims esta semana (columna CLAIMS del resumen), pero el archivo NO trae la hoja "Claims" con el detalle por chofer: ese monto queda SIN asociar a ningún chofer. El total a cobrar ya lo descuenta. Si quieres repartirlo entre los choferes, pídele a SpeedX el reporte con la hoja "Claims" y vuelve a subirlo.`)
  } else if (claimOficial > 0.009 && r2(claimOficial - sumaClaims) > 0.009) {
    claimsSinDetalle = r2(claimOficial - sumaClaims)
    avisos.push(`SpeedX descontó $${claimOficial.toFixed(2)} de claims, pero la hoja "Claims" solo detalla $${sumaClaims.toFixed(2)}: hay $${claimsSinDetalle.toFixed(2)} SIN detalle por chofer (ese resto no se asocia a nadie; el total a cobrar ya lo descuenta).`)
  }
  const totalCalculado = r2(sumaDetalle - sumaClaims - claimsSinDetalle + (oficial?.ajustePrevio || 0) + (oficial?.claimPrevio || 0))
  const verificacion = {
    paquetes: detalles.length,
    sumaDetalle,
    sumaClaims,
    claimsSinDetalle,
    totalCalculado,
    speedx: oficial ? {
      pcs: oficial.pcs, confirmRate: oficial.confirmRate, claim: oficial.claim,
      ajustePrevio: oficial.ajustePrevio, claimPrevio: oficial.claimPrevio, totalOficial: oficial.totalPago,
    } : null,
    difPaquetes: oficial ? (oficial.pagoCombinado || oficial.pcsDeposito ? null : detalles.length - oficial.pcs) : null,
    difMonto: oficial ? r2(totalCalculado - oficial.totalPago) : null,
    cuadra: oficial
      ? (Math.abs(totalCalculado - oficial.totalPago) < 0.01 && (oficial.pagoCombinado || oficial.pcsDeposito || Math.abs(detalles.length - oficial.pcs) === 0))
      : false,
  }

  return {
    carrier: 'speedx',
    nombreArchivo,
    fleet: oficial?.fleet || fleet,
    ciudad,
    semana, fechaInicioISO, fechaFinISO,
    detalles, claims, driverSummary, oficial,
    verificacion, avisos,
  }
}

// ── Parser del REPORTE MANUAL (route_parcel_info) ───────────────────────────
// El reporte que el dueño puede descargar cuando la factura oficial tarda:
// UNA hoja ("result") con un paquete por fila (POE, Route, Sequence, Address,
// TrackingNo, Status/FinalStatus, Weight, FleeName, DriverName, fechas…).
// NO trae tarifas, ni "Pay per stop adj.", ni claims. Los DOBLES se derivan
// agrupando por RUTA + DIRECCIÓN (la ruta ya trae el día): el primer paquete
// de la parada es individual y los demás son dobles — regla VERIFICADA contra
// la factura oficial real (97% de coincidencia paquete a paquete; la
// conciliación con la factura oficial ajusta después cualquier diferencia).
// Solo los paquetes ENTREGADOS (DELIVERED) cuentan para el pago provisional.
export function procesarReporteRutasSpeedX(arrayBuffer, nombreArchivo = '') {
  const wb = XLSX.read(arrayBuffer, { type: 'array', raw: true })
  const ws = wb.Sheets[wb.SheetNames.find((s) => norm(s) === 'result')] || wb.Sheets[wb.SheetNames[0]]
  const m = filasMatriz(ws)
  const H = (m[0] || []).map((h) => String(h ?? ''))
  const col = (n) => H.findIndex((h) => norm(h) === norm(n))
  const i = {
    poe: col('POE'), ruta: col('Route'), seq: col('Sequence'), dir: col('Address'), unit: col('Unit'),
    zip: col('ZipCode'), track: col('TrackingNo'), status: col('FinalStatus'), status2: col('Status'),
    completado: col('CompleteTime'), peso: col('Weight'), fleet: col('FleeName'), driver: col('DriverName'),
    cuenta: col('customerAccountCode'), plan: col('planDeliveryDate'),
  }
  if (i.track < 0 || i.driver < 0 || i.ruta < 0 || i.dir < 0) {
    throw new Error('Este archivo no parece el reporte de rutas de SpeedX (faltan las columnas TrackingNo / DriverName / Route / Address).')
  }
  const avisos = []
  const normD = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const vistos = new Set()
  const grupos = new Set() // ruta||dirección ya vista → los siguientes son DOBLES
  const detalles = []
  const excluidos = {}
  let duplicados = 0
  for (let r = 1; r < m.length; r++) {
    const f = m[r]
    if (!f || !f[i.track]) continue
    const track = String(f[i.track]).trim()
    if (vistos.has(track)) { duplicados++; continue }
    vistos.add(track)
    const estado = String(f[i.status] ?? f[i.status2] ?? '').trim()
    // Solo lo ENTREGADO se paga en el provisional (lo demás se cuenta y avisa).
    if (norm(estado) !== 'delivered') {
      const k = estado || 'SIN ESTADO'
      excluidos[k] = (excluidos[k] || 0) + 1
      continue
    }
    const peso = toNum(f[i.peso])
    const kParada = `${f[i.ruta]}||${normD(f[i.dir])}${normD(f[i.unit])}`
    const esDoble = grupos.has(kParada)
    grupos.add(kParada)
    detalles.push({
      waybill: track,
      courier: String(f[i.driver] ?? '').trim().replace(/\s+/g, ' '),
      ruta: String(f[i.ruta] ?? '').trim() || 'Sin ruta',
      ciudad: codigoFleet(f[i.fleet]) || String(f[i.poe] ?? '').trim().toUpperCase() || 'SPX',
      zip: String(f[i.zip] ?? '').trim(),
      peso,
      rangoPeso: peso < 1 ? '<1 lbs' : '1-10 lbs',
      esMenor1Lb: peso < 1,
      temu: /^temu/i.test(String(f[i.cuenta] ?? '')),
      rate: 0, adj: 0, monto: 0,
      esStopAdicional: esDoble,
      fecha: fechaCelda(f[i.plan] ?? f[i.completado]),
      nota: '',
      estado,
    })
  }
  if (!detalles.length) throw new Error('El reporte no trae paquetes ENTREGADOS (DELIVERED).')
  if (duplicados) avisos.push(`${duplicados} tracking(s) repetidos: se contaron una sola vez.`)
  const nExcl = Object.values(excluidos).reduce((a, n) => a + n, 0)
  if (nExcl) avisos.push(`${nExcl} paquete(s) NO entregados quedan fuera del pago provisional: ${Object.entries(excluidos).map(([k, n]) => `${k} (${n})`).join(', ')}.`)

  // Ciudad REPRESENTATIVA del reporte = la que más paquetes tiene (cada paquete
  // ya quedó con la ciudad de SU fleet, así un reporte puede traer CHS y MYR).
  const conteoCiudad = {}
  for (const d of detalles) conteoCiudad[d.ciudad] = (conteoCiudad[d.ciudad] || 0) + 1
  const ciudad = Object.keys(conteoCiudad).sort((a, b) => conteoCiudad[b] - conteoCiudad[a])[0] || 'SPX'
  const fleet = String((m[1] || [])[i.fleet] ?? '').trim()

  // Periodo = rango de fechas del contenido (el reporte puede cubrir varios días).
  const fechas = [...new Set(detalles.map((d) => d.fecha).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)))].sort()
  const fechaInicioISO = fechas[0] || null
  const fechaFinISO = fechas[fechas.length - 1] || null
  const mmdd = (iso) => (iso ? iso.slice(5, 7) + iso.slice(8, 10) : '')
  const semana = fechaInicioISO ? `${mmdd(fechaInicioISO)}-${mmdd(fechaFinISO)}` : ''

  const sumaDetalle = 0
  return {
    carrier: 'speedx',
    esReporteRutas: true,
    nombreArchivo,
    fleet,
    ciudad,
    semana, fechaInicioISO, fechaFinISO,
    detalles,
    claims: [],
    driverSummary: [],
    oficial: null,
    verificacion: { paquetes: detalles.length, sumaDetalle, sumaClaims: 0, totalCalculado: 0, speedx: null, difPaquetes: null, difMonto: null, cuadra: null },
    avisos,
    excluidos,
  }
}
