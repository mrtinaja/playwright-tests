// tests/recorrido-completo.spec.ts
// ============================================================================
// Versión estable + FIX fuerte de Telefonía (ID → rutas directas)
// - En /servicios/telefonia: toma el ID del primer servicio (p.ej. “ATI - 73401”)
//   y navega DIRECTO a:
//     • /servicios/telefonia/consumos/{id}  → período visible + Ver Período + Exportar CSV
//     • /servicios/telefonia/adicionales/{id} → pausa visible
//     • /servicios/telefonia/configuracion/{id} → pausa visible
//     • https://metrotel.com.ar/metrotel/ivoz-global/recargas/  → pausa visible
//   (sin “rebotar” varias veces por /servicios/telefonia).
// - Si no logra detectar el ID, cae a un fallback (antiguo) con los 4 botones.
// - Resto del flujo igual: Mis datos (ordenado), Facturación (scroll+descarga tolerante),
//   Atención (flujo diferido si corresponde), Manuales, Speedtest.
// ============================================================================

import { test, expect, Page, Locator } from '@playwright/test'

/* ===================== Config de entorno y ritmo ===================== */
test.describe.configure({ mode: 'serial' }) // 1 sola pestaña/worker

// ⚠️ Podés apuntar a prod/dev seteando METROTEL_ROOT. Por defecto: QA
const ROOT     = process.env.METROTEL_ROOT     ?? 'https://autogestion-qa.metrotel.com.ar/'
const USERNAME = process.env.METROTEL_USERNAME ?? 'bancomac'
const PASSWORD = process.env.METROTEL_PASSWORD ?? '5086'

const VIEW_PAUSE_MS = 1400               // Pausa “presentación” más corta
const SAFE_MODE = true                   // Tolerar fallas y seguir
const DISABLE_RECLAMO_SUBMIT =
  (process.env.DISABLE_RECLAMO_SUBMIT ?? 'true').toLowerCase() === 'true'

// Autocomplete/material timings
const AC_DELAY_SMALL = 120
const AC_DELAY_MED   = 200
const AC_DELAY_LARGE = 320

/* ===================== Telemetría ===================== */
const T0 = Date.now()
function tstamp(msg: string) {
  const t = ((Date.now() - T0) / 1000).toFixed(1) + 's'
  console.log(`[${t}] ${msg}`)
  try { test.info().annotations.push({ type: 'time', description: `[${t}] ${msg}` }) } catch {}
}

/* ===================== Helpers base ===================== */
const sleep  = (ms:number)=> new Promise(r=>setTimeout(r,ms))
const jitter = (ms:number)=> Math.max(30, Math.round(ms*(0.95+Math.random()*0.15)))
const hold   = (ms:number)=> sleep(jitter(ms))
const viewPause = () => hold(VIEW_PAUSE_MS)

const byAny = (...locs: Locator[]) => locs.slice(1).reduce((acc, l) => acc.or(l), locs[0])
const textOf = async (l: Locator) => ((await l.innerText().catch(()=>''))||'').trim()

const sidebar = (p: Page) =>
  p.locator('.sidebar-menu, nav[role="navigation"], aside .menu, .mat-drawer-content').first()

const safeVisible = async (loc: Locator, timeout = 1000) => {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    try { if (await loc.isVisible()) return true } catch {}
    await sleep(50)
  }
  return false
}

const safeClick = async (loc: Locator, timeout = 900) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const can = await loc.click({ trial: true }).then(() => true).catch(() => false)
      if (can) { await loc.click({ timeout: 300 }); return true }
      await loc.click({ force: true, timeout: 160 }).then(() => true).catch(() => false)
      return true
    } catch {}
    await sleep(60)
  }
  return false
}

const safeCount = async (loc: Locator) => { try { return await loc.count() } catch { return 0 } }

async function noPinches<T>(label: string, run: () => Promise<T>, fallback?: T): Promise<T|undefined> {
  try { return await run() }
  catch (e: any) {
    if (SAFE_MODE) {
      test.info().annotations.push({ type: 'soft', description: `${label}: ${e?.message || e}` })
      return fallback
    }
    throw e
  }
}

// Escribir en inputs disparando validaciones
async function dispatchInput(page: Page, input: Locator, value: string) {
  const h = await input.elementHandle().catch(() => null)
  if (!h) return
  await h.evaluate((el, v) => {
    const e = el as HTMLInputElement
    e.value = v
    e.dispatchEvent(new Event('input',  { bubbles: true }))
    e.dispatchEvent(new Event('change', { bubbles: true }))
    e.dispatchEvent(new Event('blur',   { bubbles: true }))
  }, value)
  await page.waitForTimeout(100).catch(() => {})
}

async function focusViaJS(_page: Page, loc: Locator) {
  const h = await loc.elementHandle().catch(() => null)
  if (!h) return false
  await h.evaluate((el) => (el as HTMLElement)?.focus?.()).catch(()=>{})
  return true
}

async function cerrarPanelesSelect(page: Page) {
  for (let i = 0; i < 2; i++) { await page.keyboard.press('Escape').catch(()=>{}); await hold(40) }
  const backdrop = page.locator('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing').last()
  if (await backdrop.isVisible().catch(()=>false)) { await backdrop.click({ force: true }).catch(()=>{}); await hold(40) }
  await page.evaluate(() => { try { (document.activeElement as HTMLElement)?.blur?.() } catch {} }).catch(()=>{})
}

async function cleanupOverlaysAndTop(page: Page) {
  await cerrarPanelesSelect(page)
  await page.keyboard.press('Escape').catch(()=>{})
  await page.evaluate(() => { try { window.scrollTo(0, 0) } catch {} }).catch(()=>{})
  await hold(60)
}

async function ensureSidebarOpen(page: Page) {
  await cleanupOverlaysAndTop(page)
  const togglers = page.locator(
    [
      'button[aria-label*="menú" i]',
      '#menu-toggle',
      '.gs-menu-toggle',
      '[data-testid="menu-toggle"]',
      '[aria-label*="menu" i]'
    ].join(', ')
  ).first()

  for (let i = 0; i < 2; i++) {
    if (await togglers.isVisible().catch(()=>false)) {
      await togglers.click().catch(()=>{})
      await hold(120)
      const anyNav = page.getByRole('link', { name: /servicios|cuenta|facturaci[oó]n|atenci[oó]n|informaci[oó]n/i }).first()
      if (await anyNav.isVisible().catch(()=>false)) return
    } else break
  }
}

async function waitForRoute(page: Page, expected: string | string[], timeout=9000) {
  const rutas = Array.isArray(expected)? expected : [expected]
  try {
    await page.waitForURL(u => rutas.some(r => u.toString().toLowerCase().includes(r.toLowerCase())), { timeout })
    return true
  } catch { return false }
}

// Scroll visible
async function humanScroll(page: Page, totalPx=1600, step=500) {
  if (page.isClosed()) return
  await page.evaluate(async ({ totalPx, step }) => {
    let y = 0
    const sleep = (ms:number)=>new Promise(r=>setTimeout(r,ms))
    while (y < totalPx) {
      window.scrollBy(0, step)
      y += step
      await sleep(80 + Math.random()*60)
    }
  }, { totalPx, step }).catch(()=>{})
}

async function fastScrollToTop(page: Page) {
  if (page.isClosed()) return
  await page.evaluate(() => { try { window.scrollTo({ top: 0, behavior: 'auto' }) } catch {} }).catch(()=>{})
}
async function fastScrollToBottom(page: Page) {
  if (page.isClosed()) return
  await page.evaluate(() => { try {
    const h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)
    window.scrollTo({ top: h, behavior: 'auto' })
  } catch {} }).catch(()=>{})
}

async function scrollToReveal(
  page: Page,
  target: Locator,
  opts: { maxJumps?: number; step?: number; padding?: number } = {}
) {
  const maxJumps = opts.maxJumps ?? 8
  const step     = opts.step     ?? 520
  const padding  = opts.padding  ?? 12
  const startT   = Date.now()
  const hardLimitMs = 2500

  const isInViewport = async () => {
    try {
      return await target.evaluate((el, pad) => {
        const r = el.getBoundingClientRect()
        const vw = window.innerWidth  || document.documentElement.clientWidth
        const vh = window.innerHeight || document.documentElement.clientHeight
        return r.width > 0 && r.height > 0 &&
               r.top    >= pad &&
               r.left   >= 0 &&
               r.bottom <= vh - pad &&
               r.right  <= vw
      }, padding)
    } catch { return false }
  }

  if (await isInViewport()) return true

  try {
    await target.scrollIntoViewIfNeeded()
    await page.waitForTimeout(60).catch(()=>{})
    if (await isInViewport()) return true
  } catch {}

  for (let i = 0; i < maxJumps; i++) {
    if (Date.now() - startT > hardLimitMs || page.isClosed()) break
    try { await page.evaluate(y => window.scrollBy(0, y), step) } catch {}
    await page.waitForTimeout(80).catch(()=>{})
    if (await isInViewport()) return true
  }

  try {
    const h = await target.elementHandle().catch(() => null)
    if (h) {
      await h.evaluate((el: Element) => (el as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' }))
      await page.waitForTimeout(60).catch(()=>{})
      return await isInViewport()
    }
  } catch {}

  await fastScrollToBottom(page)
  await page.waitForTimeout(60).catch(()=>{})
  return await isInViewport()
}

/* ===================== “Humanización” de tipeo ===================== */
const randInt   = (a:number,b:number)=>Math.floor(a+Math.random()*(b-a+1))
const humanHold = async (min:number, max:number)=>{ await sleep(randInt(min, max)) }
async function humanTypeInto(input: Locator, value: string) {
  await input.fill('')
  for (const ch of value.split('')) {
    await input.type(ch)
    await sleep(randInt(18, 42))
  }
}

async function smartFillText(page: Page, input: Locator, labelGuess='Dato') {
  try {
    const v = (await input.inputValue().catch(()=>''))?.trim()
    if (v) return
  } catch {}
  const kind = await classifyInputKind(input)
  if (kind === 'phone') { await typeDigits(page, input, PHONE_DEFAULT); return }
  if (kind === 'email') { await humanTypeInto(input, 'qa.demo@metrotel.com.ar'); return }
  const name = (await input.getAttribute('name').catch(()=>''))?.toLowerCase() || ''
  const placeholder = (await input.getAttribute('placeholder').catch(()=>''))?.toLowerCase() || ''
  const base = /descr|detalle/.test(name+placeholder) ? 'Prueba QA automática. Ignorar.' : `${labelGuess} QA`
  await humanTypeInto(input, base)
}

/* ===================== Teléfono ===================== */
const PHONE_DEFAULT = '1111111111'
const toDigits = (s: string) => (s || '').replace(/\D+/g, '')

async function classifyInputKind(input: Locator): Promise<'phone'|'email'|'other'> {
  try {
    const kind = await input.evaluate((el) => {
      const get = (a:string)=> (el.getAttribute(a)||'').toLowerCase()
      const t   = get('type')
      const im  = get('inputmode')
      const nm  = (get('name') + ' ' + get('id') + ' ' + get('formcontrolname')).toLowerCase().trim()
      const ph  = ((get('placeholder') || (el.getAttribute('aria-label')||''))).toLowerCase()
      const ac  = get('autocomplete')
      const lab = el.id ? (document.querySelector(`label[for="${el.id}"]`)?.textContent||'') : ''
      const txt = `${ph} ${lab}`.toLowerCase()

      const telHints = /(tel[eé]fono|telefono|tel\b|cel\b|celular|m[óo]vil|movil|whatsapp|contacto.*tel|telefonocontacto)/i
      const isPhone = t === 'tel'
        || ['tel','numeric','number','decimal'].includes(im)
        || telHints.test(nm) || telHints.test(txt)
        || ac.startsWith('tel')

      const mailHints = /(mail|email|correo)/i
      const isEmail = t === 'email' || mailHints.test(nm) || mailHints.test(txt) || ac === 'email'

      return isPhone ? 'phone' : (isEmail ? 'email' : 'other')
    })
    return (kind === 'phone' || kind === 'email') ? kind : 'other'
  } catch { return 'other' }
}

async function typeDigits(page: Page, input: Locator, value: string) {
  const digits = toDigits(value)
  if (!digits) return
  try {
    await input.scrollIntoViewIfNeeded().catch(() => {})
    await input.click({ force: true }).catch(() => {})
    await input.fill('')
    await input.type(digits, { delay: randInt(22, 40) })
    await page.waitForTimeout(AC_DELAY_SMALL)
    const val = await input.inputValue().catch(()=> '')
    if (toDigits(val) === digits) {
      await input.blur().catch(()=>{})
      await page.waitForTimeout(AC_DELAY_SMALL)
      return
    }
  } catch {}

  try {
    const h = await input.elementHandle().catch(() => null)
    if (!h) return
    await h.evaluate((el, v) => {
      const e = el as HTMLInputElement
      e.value = v
      e.dispatchEvent(new Event('input',  { bubbles: true }))
      e.dispatchEvent(new Event('change', { bubbles: true }))
      e.dispatchEvent(new Event('blur',   { bubbles: true }))
    }, digits)
    await page.waitForTimeout(AC_DELAY_SMALL)
  } catch {}
}

async function fillPhoneIfExists(page: Page, candidates: Locator[], value = PHONE_DEFAULT) {
  for (const loc of candidates) {
    if (await loc.isVisible().catch(() => false)) {
      tstamp('Teléfono: campo visible → ingresar sólo dígitos')
      await typeDigits(page, loc, value)
      return true
    }
  }
  return false
}

/* ===================== Tabs/Popups ===================== */
async function forceSingleTab(page: Page) {
  await page.addInitScript(() => {
    // @ts-ignore
    window.open = (url?: string) => { if (url) location.href = url; return null }
    document.addEventListener('click', (ev) => {
      const a = (ev.target as HTMLElement)?.closest?.('a[target="_blank"]')
      if (a) (a as HTMLAnchorElement).target = '_self'
    }, true)
  })
  page.on('popup', async (p) => { const url = p.url(); await p.close().catch(()=>{}); if (url) await (page as any).goto(url).catch(()=>{}) })
}

/* ===================== Mock reclamo ===================== */
async function setupDisableCrearReclamo(page: Page) {
  if (!DISABLE_RECLAMO_SUBMIT) return
  const ctx = page.context()
  const PATTERNS = [
    '**://clientes.metrotel.com.ar/case/generaReclamo_xapi.php**',
    '**/reclamo**','**/reclamos**',
  ]
  for (const p of PATTERNS) {
    await ctx.route(p, async (route) => {
      const req = route.request()
      if (req.method() === 'OPTIONS') {
        const origin = req.headers()['origin'] || '*'
        const reqHeaders = req.headers()['access-control-request-headers'] || 'content-type, authorization'
        const reqMethod  = req.headers()['access-control-request-method']  || 'POST'
        await route.fulfill({
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': reqMethod,
            'Access-Control-Allow-Headers': reqHeaders,
            'Access-Control-Allow-Credentials': 'true',
            'Vary': 'Origin',
          },
          body: '',
        })
        return
      }
      if (req.method() !== 'POST') { await route.continue(); return }
      const origin = req.headers()['origin'] || '*'
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', 'Vary': 'Origin' },
        body: JSON.stringify({
          success: true,
          caseId: `DEMO-${Date.now()}`,
          message: 'Simulado por Playwright: reclamo NO creado en backend',
        }),
      })
    })
  }
}

/* ===================== Servicios (home + orden fijo) ===================== */
async function irAServiciosHome(page: Page) {
  await cleanupOverlaysAndTop(page)
  await ensureSidebarOpen(page)

  const servicios = byAny(
    page.getByRole('link',   { name: /servicios/i }),
    page.getByRole('button', { name: /servicios/i }),
    page.locator('[data-testid="nav-servicios"]'),
    page.locator('a:has-text("Servicios")')
  ).first()

  if (!(await safeClick(servicios, 900))) {
    await page.goto(`${ROOT.replace(/\/+$/,'')}/servicios`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
  }

  await Promise.race([
    waitForRoute(page, ['/servicios'], 8000),
    page.waitForLoadState('networkidle', { timeout: 8000 }).then(()=>true).catch(()=>false)
  ])

  await viewPause()
}

const SERVICE_PATHS = [
  '/servicios/datos',
  '/servicios/telefonia',
  '/servicios/internet/datacenter',
  '/servicios/otros',
  '/servicios/lan%20to%20lan',
]

/* ===================== Telefonía (ID → rutas directas) ===================== */

async function obtenerIdPrimerServicioTelefonia(page: Page): Promise<string | null> {
  const row = byAny(page.locator('table tbody tr').first(), page.locator('mat-row').first()).first()
  if (!(await row.isVisible().catch(()=>false))) return null
  let texto = await row.innerText().catch(()=> '')
  if (!texto) texto = await row.locator('td, mat-cell').first().innerText().catch(()=> '')
  const m = texto.match(/\b(\d{4,})\b/)
  const id = m?.[1] ?? null
  tstamp(`Telefonía: ID detectado="${id ?? 'N/D'}" (texto fila="${(texto||'').slice(0,80)}…")`)
  return id
}

async function visitarTelefoniaAcciones(page: Page) {
  const base = ROOT.replace(/\/+$/,'')
  if (!/\/servicios\/telefonia($|[?#/])/.test(page.url())) {
    await page.goto(`${base}/servicios/telefonia`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
    await Promise.race([
      waitForRoute(page, ['/servicios/telefonia'], 5000),
      page.waitForLoadState('networkidle', { timeout: 5000 }).then(()=>true).catch(()=>false)
    ])
  }

  if (await seccionVaciaRapido(page, 1400)) { tstamp('Telefonía: sin datos → salir rápido'); return }

  await viewPause()
  const id = await obtenerIdPrimerServicioTelefonia(page)

  if (id) {
    tstamp(`Telefonía: ir a Consumos/${id}`)
    await page.goto(`${base}/servicios/telefonia/consumos/${id}`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
    await Promise.race([
      waitForRoute(page, [`/servicios/telefonia/consumos/${id}`], 5000),
      page.waitForLoadState('networkidle', { timeout: 5000 }).then(()=>true).catch(()=>false)
    ])
    await viewPause()
    await trabajarConsumos_yExportarCSV(page)

    tstamp(`Telefonía: ir a Adicionales/${id}`)
    await page.goto(`${base}/servicios/telefonia/adicionales/${id}`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
    await Promise.race([
      waitForRoute(page, [`/servicios/telefonia/adicionales/${id}`], 5000),
      page.waitForLoadState('networkidle', { timeout: 5000 }).then(()=>true).catch(()=>false)
    ])
    await viewPause()

    tstamp(`Telefonía: ir a Configuración/${id}`)
    await page.goto(`${base}/servicios/telefonia/configuracion/${id}`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
    await Promise.race([
      waitForRoute(page, [`/servicios/telefonia/configuracion/${id}`], 5000),
      page.waitForLoadState('networkidle', { timeout: 5000 }).then(()=>true).catch(()=>false)
    ])
    await viewPause()

    tstamp('Telefonía: ir a Recarga/Pago (externo)')
    await page.goto('https://metrotel.com.ar/metrotel/ivoz-global/recargas/', { waitUntil: 'domcontentloaded' }).catch(()=>{})
    await viewPause()

    await page.goto(`${base}/servicios/telefonia`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
    await Promise.race([
      waitForRoute(page, ['/servicios/telefonia'], 4000),
      page.waitForLoadState('networkidle', { timeout: 4000 }).then(()=>true).catch(()=>false)
    ])
    await viewPause()
    return
  }

  // Fallback (sin ID): botones de fila + regreso rápido
  tstamp('Telefonía: no se pudo detectar ID → intento rápido de fallback')
  const row = byAny(
    page.locator('table tbody tr').first(),
    page.locator('mat-row').first(),
    page.locator('[class*=row]:has(img[alt])').first()
  ).first()

  const rowVisible = await row.isVisible({ timeout: 1200 }).catch(()=>false)
  if (!rowVisible || await seccionVaciaRapido(page, 800)) {
    tstamp('Telefonía (fallback): sin filas → salir rápido')
    return
  }

  // …(dejá tu bloque de fallback como lo tenías, no hace falta tocarlo)…
}




async function recorrerServiciosEnOrden(page: Page, { includeDatos=false } = {}) {
  const base = ROOT.replace(/\/+$/,'')
  const list = includeDatos ? SERVICE_PATHS : SERVICE_PATHS.slice(1)

  for (const path of list) {
    await noPinches(`Servicios→${path}`, async () => {
      await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
      await Promise.race([
        waitForRoute(page, [path], 7000),
        page.waitForLoadState('networkidle', { timeout: 7000 }).then(()=>true).catch(()=>false),
      ])

      if (/\/servicios\/telefonia($|[?#/])/.test(page.url())) {
        tstamp('Servicios→Telefonía: ejecutar ACCIONES DIRECTAS con ID')
        await visitarTelefoniaAcciones(page)     // ← clave del “rutas directas”
      } else {
        await humanScroll(page, 1400, 500)
        await viewPause()
      }
    })
  }
  await cleanupOverlaysAndTop(page)
}

/* ===================== Reclamo (Datos → fallback diferido) ===================== */
function extraerIdServicio(text: string): string | null {
  const m1 = text.match(/-\s*(\d{3,})\s*-/); if (m1?.[1]) return m1[1]
  const m2 = text.match(/\b(\d{4,})\b/); return m2?.[1] ?? null
}

async function abrirMenuFila1YObtenerId(page: Page) {
  const menuBtn = page.locator(
    'td.mat-column-menu button.mat-mdc-menu-trigger, ' +
    'td.cdk-column-menu button.mat-mdc-menu-trigger, ' +
    'button.mat-mdc-menu-trigger[aria-haspopup="menu"]'
  ).first()

  await expect(menuBtn).toBeVisible({ timeout: 4000 })
  const row = menuBtn.locator('xpath=ancestor-or-self::tr[1]').first()

  let textoFila = ''
  if (await row.isVisible().catch(()=>false)) {
    textoFila = await row.innerText().catch(()=> '')
  }
  const id = extraerIdServicio(textoFila || '')

  await menuBtn.click().catch(async ()=>{ await menuBtn.click({ force: true }) })

  const overlay = page.locator('.cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane .mat-menu-panel').last()
  await expect(overlay).toBeVisible({ timeout: 3000 })

 // === BLOQUE: "Especificaciones" antes de Crear Reclamo =====================
const especificaciones = overlay
  .locator('button[role="menuitem"], .mat-mdc-menu-item')
  .filter({ hasText: /especificaciones/i })
  .first()

if (await especificaciones.isVisible({ timeout: 1000 }).catch(() => false)) {
  tstamp('Menú fila: ejecutar "Especificaciones" (prueba previa)')
  await especificaciones.click().catch(async () => {
    await especificaciones.click({ force: true }).catch(() => {})
  })

  // 👇 Espera dura de 1.5s para poder verificar
  await page.waitForTimeout(1500).catch(() => {})

  // Si abrió un diálogo, cerrarlo; si navegó, volver
  const dialog = page.locator('.cdk-overlay-pane .mat-dialog-container, .mat-mdc-dialog-container').last()
  if (await dialog.isVisible().catch(() => false)) {
    const closeBtn = dialog.getByRole('button', { name: /cerrar|x|ok|aceptar/i }).first()
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click().catch(() => {})
    } else {
      await page.keyboard.press('Escape').catch(() => {})
    }
    await page.waitForTimeout(400).catch(() => {})
  } else if (!/\/servicios\/datos/i.test(page.url())) {
    await page.goBack({ timeout: 3000 }).catch(() => {})
    await page.waitForLoadState('domcontentloaded').catch(() => {})
  }

  // Reabrir el menú para poder hacer "Crear reclamo"
  await menuBtn.click().catch(async () => { await menuBtn.click({ force: true }) })
  await expect(overlay).toBeVisible({ timeout: 3000 })
}
// === FIN BLOQUE ============================================================


  const crear = overlay
    .locator('button[role="menuitem"], .mat-mdc-menu-item')
    .filter({ hasText: /crear\s+reclamo/i })
    .first()
  await expect(crear).toBeVisible({ timeout: 3000 })

  await Promise.all([
    crear.click().catch(async()=>{ await crear.click({force:true}) }),
    page.waitForURL(/\/atencion\/nuevo-reclamo/, { timeout: 6000 }).catch(()=>{})
  ])

  return id
}

async function asegurarNuevoReclamo(page: Page, id: string | null) {
  const target = id
    ? `${ROOT.replace(/\/+$/,'')}/atencion/nuevo-reclamo/${id}`
    : `${ROOT.replace(/\/+$/,'')}/atencion/nuevo-reclamo`

  if (!page.url().includes('/atencion/nuevo-reclamo')) {
    await page.goto(target, { waitUntil: 'domcontentloaded' }).catch(()=>{})
  }
  await Promise.race([
    waitForRoute(page, ['/atencion/nuevo-reclamo'], 9000),
    page.waitForLoadState('networkidle', { timeout: 9000 }).then(()=>true).catch(()=>false)
  ])
}

async function waitSpinnerGone(page: Page) {
  await page.waitForLoadState('domcontentloaded').catch(()=>{})
  await page.waitForLoadState('networkidle').catch(()=>{})
}

async function ensureNuevoReclamoReady(page: Page, idFila: string | null) {
  await waitSpinnerGone(page)
  const camposAny = [
    'mat-select[formcontrolname="tipoServicio"]',
    'mat-select[formcontrolname="tipoProblema"]',
    'mat-radio-group input[type="radio"]',
    'textarea[formcontrolname="descripcion"]',
    'textarea',
  ].join(',')
  if (await page.locator(camposAny).first().isVisible().catch(()=>false)) return

  await page.reload({ waitUntil: 'domcontentloaded' }).catch(()=>{})
  await waitSpinnerGone(page)
  if (idFila) {
    await page.goto(`${ROOT.replace(/\/+$/,'')}/atencion/nuevo-reclamo/${idFila}`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
    await waitForRoute(page, [`/atencion/nuevo-reclamo/${idFila}`], 8000)
  }
  await page.locator(camposAny).first().waitFor({ state: 'visible', timeout: 8000 }).catch(()=>{})
}

// === Reemplazo 1: openMatSelect (abre sí o sí el panel) ======================
async function openMatSelect(page: Page, select: Locator, timeout = 1800) {
  const trigger = select.locator('.mat-mdc-select-trigger,[role="combobox"]').first()
  await trigger.scrollIntoViewIfNeeded().catch(()=>{})
  await trigger.click({ timeout: 700 }).catch(async () => {
    await focusViaJS(page, trigger)
    await page.keyboard.press('Alt+ArrowDown').catch(()=>{})
  })
  const panel = page.locator('.cdk-overlay-pane .mat-mdc-select-panel, .mat-select-panel, [role="listbox"]').last()
  await panel.waitFor({ state: 'visible', timeout }).catch(()=>{})
  return panel
}
async function selectFirstDifferentOption(page: Page, field: Locator, panel: Locator): Promise<string> {
  const valueNode = field.locator('.mat-mdc-select-value-text .mat-mdc-select-min-line')
  const before = ((await valueNode.textContent().catch(()=>''))||'').trim()
  const opts = panel.locator('mat-option:not([aria-disabled="true"]), [role="option"]:not([aria-disabled="true"])')
  const n = await opts.count().catch(()=>0)
  if (!n) return before
  let ix = 0
  for (let i=0; i<n; i++) {
    const txt = ((await opts.nth(i).innerText().catch(()=>''))||'').trim()
    if (txt && txt !== before) { ix = i; break }
  }
  const target = opts.nth(ix)
  await target.scrollIntoViewIfNeeded().catch(()=>{})
  for (let k=0;k<2;k++){
    await target.click({ timeout: 700 }).catch(async ()=>{ await target.click({ force: true }).catch(()=>{}) })
    await page.waitForTimeout(120).catch(()=>{})
    const after = ((await valueNode.textContent().catch(()=>''))||'').trim()
    if (after && after !== before) return after
  }
  await page.keyboard.press('Home').catch(()=>{})
  await page.keyboard.press('ArrowDown').catch(()=>{})
  await page.keyboard.press('Enter').catch(()=>{})
  await page.waitForTimeout(150).catch(()=>{})
  const afterKb = ((await valueNode.textContent().catch(()=>''))||'').trim()
  return afterKb || before
}


/** Consumos: select “A Facturar” → Ver Período → Exportar CSV (robusto) */
async function trabajarConsumos_yExportarCSV(page: Page) {
  const T = { panel:1400, opts:2800, afterSelect:140, spinnerAppear:900, spinnerHide:4500, tableOrEmpty:5200, exportTimeout:6500, retryGap:400 } as const

  // Helpers locales
  const isDisabledBtn = async (btn: Locator) => {
    const [d1, d2] = await Promise.all([
      btn.getAttribute('disabled').then(v => v != null).catch(()=>false),
      btn.getAttribute('aria-disabled').then(v => v === 'true').catch(()=>false),
    ])
    const hasCls = await btn.evaluate((el) => {
      const c = (el as HTMLElement).className || ''
      return /\bmdc-button--disabled\b|\bmat-mdc-button-disabled\b/.test(c)
    }).catch(()=>false)
    return d1 || d2 || hasCls
  }

  const waitVisibleEnabled = async (btn: Locator, timeout = 4000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const vis = await btn.isVisible().catch(()=>false)
      if (vis && !(await isDisabledBtn(btn))) return true
      await page.waitForTimeout(90)
    }
    return false
  }

  // ---------- 1) Select “A Facturar” ----------
  const field  = page.locator('mat-form-field:has(mat-label:has-text("A Facturar"))').first()
  await expect(field).toBeVisible({ timeout: 4000 }).catch(()=>{})
  const select = field.locator('mat-select').first()

  const selDisabled =
    await select.getAttribute('aria-disabled').then(v => v === 'true').catch(()=>false) ||
    await field.locator('.mat-mdc-select-disabled').isVisible().catch(()=>false)

  if (selDisabled) {
    tstamp('Consumos: “A Facturar” deshabilitado → sin períodos, salto Ver Período/Exportar')
    return
  }

  // === Abrir el select UNA sola vez (sin reintentos) + elegir opción ===
  const trigger = select.locator('.mat-mdc-select-trigger,[role="combobox"]').first()
  const shownVal = ((await field.locator('.mat-mdc-select-value-text').textContent().catch(()=>'')) || '').trim()
  if (shownVal && !/seleccione|elija|tipos?\.{0,3}$/i.test(shownVal)) {
    tstamp(`Consumos: período ya visible="${shownVal}" → salto apertura`)
  } else {
    // … resto del bloque que te pasé …
  }


  // ---------- 2) Ver Período (1 solo click, sin rebotes) ----------
  const verPeriodo = byAny(
    page.getByRole('button', { name: /^\s*ver\s+per[ií]odo\s*$/i }),
    page.locator('button:has-text("Ver Período")'),
    page.locator('button:has-text("Ver Periodo")')
  ).first()

  if (await verPeriodo.isVisible().catch(()=>false)) {
    if (await isDisabledBtn(verPeriodo)) {
      tstamp('Consumos: “Ver Período” deshabilitado → no hay datos para listar')
      return
    }
    await scrollToReveal(page, verPeriodo)
    await safeClick(verPeriodo, 1200) // ← un solo intento

    // Espera: spinner o tabla/vacío (sin reintentar click)
    const spinner = page.locator('.mat-mdc-progress-spinner,.mat-progress-spinner,.mat-progress-bar').first()
    await spinner.waitFor({ state: 'visible', timeout: T.spinnerAppear }).catch(()=>{})
    if (await spinner.isVisible().catch(()=>false)) {
      await spinner.waitFor({ state: 'hidden', timeout: T.spinnerHide }).catch(()=>{})
    }

    const rows      = byAny(page.locator('table tbody tr'), page.locator('mat-row'))
    const emptyHint = byAny(page.locator('.mat-mdc-no-data-row'), page.getByText(/sin\s+datos|no\s+hay\s+datos|no\s+posee/i)).first()
    const until = Date.now() + T.tableOrEmpty
    while (Date.now() < until) {
      const hasRows = (await rows.count().catch(()=>0)) > 0
      const empty   = await emptyHint.isVisible().catch(()=>false)
      if (hasRows || empty) break
      await page.waitForTimeout(90)
    }
    tstamp('Consumos: período listo (tabla o vacío)')
  } else {
    tstamp('Consumos: botón “Ver Período” no visible → continuo')
  }

  // ---------- 3) Exportar a CSV (espera dura + click JS fallback + dwell) ----------
  const exportBtn = byAny(
    page.getByRole('button', { name: /^\s*exportar\s+a\s*csv\s*$/i }),
    page.locator('button.mdc-button:has(.mdc-button__label:has-text("Exportar a CSV"))'),
    page.locator('button.mat-mdc-button-base:has-text("Exportar a CSV")')
  ).first()

  if (!(await exportBtn.isVisible().catch(()=>false))) {
    tstamp('Consumos: no se ve “Exportar a CSV” → continuo')
    return
  }

  const ready = await waitVisibleEnabled(exportBtn, 4000)

  const intentarExport = async (forceJS = false) => {
    const pDownload = page.waitForEvent('download', { timeout: T.exportTimeout }).catch(()=>null)
    const pRespCsv  = page.waitForResponse(r => {
      const ct  = (r.headers()['content-type'] || '').toLowerCase()
      const url = r.url().toLowerCase()
      return /(csv|text\/plain|octet-stream)/.test(ct) && /(csv|export|descarga)/.test(url)
    }, { timeout: T.exportTimeout }).catch(()=>null)

    await scrollToReveal(page, exportBtn)
    if (forceJS) {
      await exportBtn.evaluate((el: HTMLElement) => el.click()).catch(()=>{})
    } else {
      await safeClick(exportBtn, 1200)
    }
    await page.waitForTimeout(220).catch(()=>{})

    const [dl, resp] = await Promise.race([
      Promise.all([pDownload, pRespCsv]),
      page.waitForTimeout(1600).then(()=>[null, null] as const)
    ])
    return dl || resp
  }

  let ok = false
  if (ready) ok = !!(await intentarExport(false))
  if (!ok) { await page.waitForTimeout(T.retryGap).catch(()=>{}); ok = !!(await intentarExport(true)) }

  tstamp(ok ? 'Consumos: CSV disparado correctamente' : 'Consumos: no se detectó descarga/respuesta CSV (continuo)')
  // Dwell para no cortar descarga al navegar
  await page.waitForTimeout(800).catch(()=>{})
}




async function waitOptions(panel: Locator, min = 1, timeout = 6000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const spinner = await panel.page().locator('.mat-mdc-progress-spinner,.mat-progress-spinner').first().isVisible().catch(()=>false)
    const count   = await panel.locator('mat-option:not([aria-disabled="true"])').count().catch(()=>0)
    if (!spinner && count >= min) return count
    await panel.page().waitForTimeout(80)
  }
  return 0
}

async function pickFirstOption(panel: Locator) {
  const first = panel.locator('mat-option:not([aria-disabled="true"])').first()
  const txt = await textOf(first)
  await first.click({ timeout: 800 }).catch(async()=>{ await first.click({ force: true }).catch(()=>{}) })
  return (txt || '').trim()
}

async function ensureMatSelectValue(select: Locator, expectedLike?: RegExp) {
  const valueNode = select.locator('.mat-mdc-select-value-text')
  const placeholder = /tipos?\.{0,3}$|seleccione|elija/i
  const deadline = Date.now() + 2200
  while (Date.now() < deadline) {
    const v = ((await valueNode.textContent().catch(()=>''))||'').trim()
    if (v && !placeholder.test(v) && (!expectedLike || expectedLike.test(v))) return v
    await select.page().waitForTimeout(80)
  }
  return ((await valueNode.textContent().catch(()=>''))||'').trim()
}

/** Selecciona Tipo de Servicio (1ra opción) y devuelve texto+id */
async function seleccionarTipoServicioGenerico(page: Page) {
  tstamp('Reclamo: abrir select de Tipo de Servicio')
  const sel = page.locator('mat-select[formcontrolname="tipoServicio"]').first()
  await sel.waitFor({ state: 'visible', timeout: 6000 }).catch(()=>{})
  const panel = await openMatSelect(page, sel, 1500)
  await waitOptions(panel, 1, 6000)
  const chosenText = await pickFirstOption(panel)
  await cerrarPanelesSelect(page)
  const id = extraerIdServicio(chosenText)
  tstamp(`Reclamo(genérico): tipoServicio="${chosenText}" (id=${id ?? 'N/D'})`)
  await ensureMatSelectValue(sel)
  return { chosenText, id }
}

/** Selecciona un radio al azar (o “Administrativo” si existe) y loguea */
async function seleccionarRadioSegunServicio(page: Page) {
  const admin = page.getByLabel(/administrativo/i).first()
  let elegido = 'Administrativo'
  if (await admin.isVisible().catch(()=>false)) {
    await admin.check().catch(()=>{})
  } else {
    const radios = page.getByRole('radio')
    const n = await radios.count().catch(()=>0)
    if (n > 0) {
      const ix = Math.floor(Math.random() * n)
      const r = radios.nth(ix)
      elegido = (await r.getAttribute('value').catch(()=>'')) || `#${ix+1}`
      await r.check().catch(()=>{})
    }
  }
  tstamp(`Reclamo: radio seleccionado="${elegido}"`)
}

/** Selección robusta de Tipo de Problema (rápida + verificación visual) */
async function seleccionarTipoProblemaRobusto(page: Page, prefers: RegExp[] = []) {
  const select = page.locator('mat-select[formcontrolname="tipoProblema"]').first()

  // Esperar a que deje de estar disabled (sin dormir de más)
  const deadline = Date.now() + 2500
  while (Date.now() < deadline) {
    const disabled = await select.locator('..').locator('.mat-mdc-select-disabled').isVisible().catch(()=>false)
    if (!disabled) break
    await page.waitForTimeout(60)
  }

  // Hasta dos intentos “completos”: abrir → elegir → verificar
  for (let attempt = 0; attempt < 2; attempt++) {
    await cerrarPanelesSelect(page)
    const panel = await openMatSelect(page, select, 1200)

    // Espera corta a opciones
    const opts = panel.locator('mat-option:not([aria-disabled="true"]), [role="option"]:not([aria-disabled="true"])')
    const ok = await opts.first().isVisible({ timeout: 1600 }).catch(()=>false)
    if (!ok) continue

    // Elegir opción:
    // 1) primera que matchee prefers
    // 2) si no, la primera disponible
    let targetIx = 0
    if (prefers.length) {
      const n = await opts.count().catch(()=>0)
      for (let i=0;i<n;i++){
        const txt = ((await opts.nth(i).innerText().catch(()=>''))||'').trim()
        if (prefers.some(rx => rx.test(txt))) { targetIx = i; break }
      }
    }
    const target = opts.nth(targetIx)
    const targetText = ((await target.innerText().catch(()=>''))||'').trim()

    // Click con hover (mejora fiabilidad durante animación) + retry corto
    await target.scrollIntoViewIfNeeded().catch(()=>{})
    await target.hover().catch(()=>{})
    await target.click({ timeout: 500 }).catch(async ()=>{ await target.click({ force: true }).catch(()=>{}) })

    // Si no se cerró el panel o no cambió el valor, probamos Enter de teclado
    await page.waitForTimeout(80).catch(()=>{})
    const v1 = await ensureMatSelectValue(select)
    if (!v1 || /seleccione|elija|tipos?\.{0,3}$/i.test(v1)) {
      await page.keyboard.press('Enter').catch(()=>{})
      await page.waitForTimeout(80).catch(()=>{})
    }

    // Cerrar y leer valor definitivo
    await cerrarPanelesSelect(page)
    const val = await getMatSelectDisplayValue(select)
    if (val && (!prefers.length || prefers.some(rx => rx.test(val)))) {
      // Verificación fuerte: reabrir y confirmar el ✓
      const panel2 = await openMatSelect(page, select, 1000)
      const checked = matOptionSelectedLocator(panel2, val)
      const seen = await checked.isVisible({ timeout: 800 }).catch(()=>false)
      await cerrarPanelesSelect(page)
      if (seen) {
        tstamp(`Reclamo: tipoProblema="${val}" (✓ verificado)`)
        return val
      }
    }
    // Si llegamos acá, reintentamos ciclo
  }

  // Fallback ultra-rápido por teclado
  const trigger = select.locator('.mat-mdc-select-trigger,[role="combobox"]').first()
  await focusViaJS(page, trigger)
  await page.keyboard.press('Alt+ArrowDown').catch(()=>{})
  await page.keyboard.press('Home').catch(()=>{})
  await page.keyboard.press('Enter').catch(()=>{})
  await cerrarPanelesSelect(page)
  const val2 = await ensureMatSelectValue(select)
  tstamp(`Reclamo: tipoProblema fallback="${val2}"`)
  return val2
}

/* ——— Helpers usados por la función (pégalos si no los tenés) ——— */
function matOptionSelectedLocator(panel: Locator, text: string) {
  return panel.locator(
    `mat-option[aria-selected="true"]:has-text("${text}"), ` +
    `[role="option"][aria-selected="true"]:has-text("${text}"), ` +
    `.mdc-list-item--selected:has-text("${text}")`
  )
}
async function getMatSelectDisplayValue(selOrField: Locator) {
  const v = await selOrField
    .locator('.mat-mdc-select-value-text, .mat-select-value')
    .first()
    .textContent()
    .catch(()=> '')
  return (v || '').trim()
}

/* ====== Gate del submit ====== */
async function armSubmitGate(page: Page) {
  await page.evaluate(() => {
    (window as any).__qaBlockSubmit = true
    const btns = Array.from(document.querySelectorAll('button'))
      .filter(b => /enviar|guardar|continuar/i.test((b.textContent || '').trim()))
    for (const b of btns) {
      (b as any).__qaGateHandler?.()
      const handler = (e: Event) => {
        if ((window as any).__qaBlockSubmit) {
          e.stopImmediatePropagation()
          e.preventDefault()
        }
      }
      b.addEventListener('click', handler, true)
      ;(b as any).__qaGateHandler = () => b.removeEventListener('click', handler, true)
    }
  }).catch(()=>{})
  tstamp('Gate: submit bloqueado (armado)')
}
async function releaseSubmitGate(page: Page) {
  await page.evaluate(() => { (window as any).__qaBlockSubmit = false }).catch(()=>{})
  tstamp('Gate: submit liberado')
}

/* ====== Identificador de campos Provincia/Localidad ====== */
async function isProvinciaLocalidadField(loc: Locator): Promise<boolean> {
  try {
    return await loc.evaluate((el) => {
      const low = (s:string)=> (s||'').toLowerCase()
      const get = (a:string)=> low(el.getAttribute(a)||'')
      const wrapText = (node: Element|null|undefined) => low(node?.textContent||'')
      const nm = [get('name'), get('id'), get('formcontrolname'), get('placeholder'), get('aria-label')]
        .filter(Boolean).join(' ')
      const lblFor = el.id ? document.querySelector(`label[for="${el.id}"]`) : null
      const matField = el.closest('mat-form-field')
      const lblText = wrapText(lblFor) + ' ' + wrapText(matField?.querySelector('label, mat-label'))
      const all = nm + ' ' + lblText
      return /(provincia|localidad)\b/i.test(all)
    })
  } catch { return false }
}

/* ====== Validaciones & autocompletado genérico ====== */
async function reforzarValidacionDeFormulario(
  page: Page,
  formSelector: string,
  submitSelector: string,
  mensaje = 'Campo obligatorio'
) {
  await page.waitForSelector(formSelector, { state: 'attached' }).catch(()=>{})
  await page.addScriptTag({ content: `
    (function(){
      const form = document.querySelector(${JSON.stringify(formSelector)});
      const btn  = document.querySelector(${JSON.stringify(submitSelector)});
      if(!form || !btn) return;
      function mark(input){
        const id = 'fv-msg-' + (input.name || input.id || Math.random().toString(36).slice(2));
        let hint = input.parentElement?.querySelector('#'+id);
        if(!hint){
          hint = document.createElement('small');
          hint.id = id;
          hint.style.color = '#c00';
          hint.style.display = 'block';
          hint.style.marginTop = '4px';
          input.parentElement?.appendChild(hint);
        }
        hint.textContent = ${JSON.stringify(mensaje)};
        hint.hidden = !!(input as HTMLInputElement).value?.trim();
      }
      function validar(){
        const req = form.querySelectorAll('[required]');
        let ok = true;
        req.forEach((inp) => {
          const v = (inp as HTMLInputElement).value?.trim();
          if(!v) ok = false;
          mark(inp as HTMLInputElement);
        });
        btn.toggleAttribute('disabled', !ok);
        return ok;
      }
      form.addEventListener('input', validar, { passive: true });
      form.addEventListener('change', validar, { passive: true });
      btn.addEventListener('click', function(ev){
        const ok = validar();
        if(!ok){ ev.preventDefault(); ev.stopImmediatePropagation(); }
      }, true);
      form.addEventListener('submit', function(ev){
        const ok = validar();
        if(!ok){ ev.preventDefault(); ev.stopImmediatePropagation(); }
      }, true);
      validar();
    })();
  `}).catch(()=>{})
  tstamp('Validación: script de refuerzo inyectado')
}

/** Completa inputs/selects requeridos visibles con valores por defecto */
async function completarRequeridosVisibles(page: Page, opts: { skipEmail?: boolean } = {}) {
  const { skipEmail = false } = opts

  const reqInputs = page.locator(
    [
      'form input[required]:not([disabled])',
      'form textarea[required]:not([disabled])',
    ].join(', ')
  )

  const n = await reqInputs.count().catch(()=>0)
  tstamp(`Formulario: completar requeridos visibles (inputs/textarea=${n}, skipEmail=${skipEmail})`)

  for (let i=0;i<n;i++){
    const el = reqInputs.nth(i)
    if (!(await el.isVisible().catch(()=>false))) continue
    if (await isProvinciaLocalidadField(el)) continue

    if (skipEmail) {
      const kind = await classifyInputKind(el)
      if (kind === 'email') continue
    }

    const current = (await el.inputValue().catch(()=>''))?.trim()
    if (current) continue

    await el.scrollIntoViewIfNeeded().catch(()=>{})
    await humanHold(40, 110)
    await smartFillText(page, el, 'Dato')
    await humanHold(50, 100)
  }

  const reqSelects = page.locator('mat-select[required]:not(.mat-mdc-select-disabled)')
  const m = await reqSelects.count().catch(()=>0)
  if (m) tstamp(`Formulario: completar mat-select requeridos (n=${m})`)
  const placeholder = /tipos?\.{0,3}$|seleccione|elija/i

  for (let i=0;i<m;i++){
    const sel = reqSelects.nth(i)
    if (!(await sel.isVisible().catch(()=>false))) continue
    if (await isProvinciaLocalidadField(sel)) continue

    const valueNode = sel.locator('.mat-mdc-select-value-text')
    const v = ((await valueNode.textContent().catch(()=>''))||'').trim()
    if (v && !placeholder.test(v)) continue

    const panel = await openMatSelect(page, sel, 1200)
    await waitOptions(panel, 1, 3000)
    await pickFirstOption(panel)
    await cerrarPanelesSelect(page)
    await ensureMatSelectValue(sel)
    await humanHold(40,100)
  }
}

/* ====== Autocomplete ====== */
async function pickFirstAutocompleteIfOpen(page: Page) {
  const panel = page.locator('.mat-mdc-autocomplete-panel.mdc-menu-surface--open').last()
  if (await panel.isVisible().catch(()=>false)) {
    const opt = panel.locator('mat-option:not([aria-disabled="true"])').first()
    if (await opt.isVisible().catch(()=>false)) {
      await opt.click().catch(()=>{})
      await page.waitForTimeout(AC_DELAY_SMALL)
    }
  }
}

/* ====== Helpers de teléfono en pasos específicos ====== */
async function completarUltimoCampoYListo(page: Page) {
  const tel = byAny(
    page.getByPlaceholder(/tel[eé]fono/i),
    page.getByLabel(/tel[eé]fono/i),
    page.locator('input[formcontrolname*="tel" i]'),
    page.locator('input[name*="tel" i]')
  ).first()

  if (await tel.isVisible().catch(()=>false)) {
    await typeDigits(page, tel, PHONE_DEFAULT)
    await pickFirstAutocompleteIfOpen(page)
  }
}

/* ====== Campos de contacto en reclamo ====== */
async function completarCamposContactoEnNuevoReclamo(page: Page) {
  const nombre = byAny(
    page.getByLabel(/nombre\s+de\s+contacto|nombre/i),
    page.getByPlaceholder(/nombre/i),
    page.locator('input[formcontrolname*="nom" i]'),
    page.locator('input[name*="nom" i]')
  ).first()
  if (await nombre.isVisible().catch(()=>false)) {
    await nombre.scrollIntoViewIfNeeded().catch(()=>{})
    await humanHold(40,120)
    await dispatchInput(page, nombre, 'QA Demo')
    await page.waitForTimeout(AC_DELAY_SMALL)
  }

  const email = byAny(
    page.getByLabel(/email\s+de\s+contacto|correo/i),
    page.getByPlaceholder(/email|correo/i),
    page.locator('input[formcontrolname*="mail" i], input[formcontrolname*="email" i]'),
    page.locator('input[name*="mail" i], input[name*="email" i]')
  ).first()
  if (await email.isVisible().catch(()=>false)) {
    await email.scrollIntoViewIfNeeded().catch(()=>{})
    await humanHold(40,120)
    await humanTypeInto(email, 'qa.demo@metrotel.com.ar')
    await page.waitForTimeout(AC_DELAY_MED)
  }

  const tel = byAny(
    page.getByLabel(/tel[eé]fono\s+de\s+contacto|tel[eé]fono/i),
    page.getByPlaceholder(/tel[eé]fono/i),
    page.locator('input[formcontrolname*="tel" i]'),
    page.locator('input[name*="tel" i]')
  ).first()
  if (await tel.isVisible().catch(()=>false)) {
    await tel.scrollIntoViewIfNeeded().catch(()=>{})
    await humanHold(40,120)
    await typeDigits(page, tel, PHONE_DEFAULT)
    await page.waitForTimeout(AC_DELAY_SMALL)
  }

  const desc = byAny(
    page.getByPlaceholder(/describ/i),
    page.locator('textarea[formcontrolname="descripcion"]'),
    page.locator('textarea[name*="descr" i]'),
    page.locator('textarea')
  ).first()
  if (await desc.isVisible().catch(()=>false)) {
    await desc.scrollIntoViewIfNeeded().catch(()=>{})
    await humanHold(40,120)
    await humanTypeInto(desc, 'Prueba QA automática. Ignorar.')
    await page.waitForTimeout(AC_DELAY_SMALL)
  }
}

/* ====== Provincia (random universal SIN repetir la actual si hay alternativas) ====== */
async function seleccionarProvinciaAleatoria(page: Page): Promise<string> {
  const sel = byAny(
    page.locator('mat-select[formcontrolname="provincia"]').first(),
    page.getByLabel(/^provincia\b/i).locator('..').locator('mat-select').first()
  ).first()

  await sel.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  const current = await getMatSelectDisplayValue(sel).catch(()=> '') || ''

  const panel = await openMatSelect(page, sel, 2200)

  // Traer todas las opciones habilitadas
  const opts = panel.locator('mat-option:not([aria-disabled="true"])')
  const n = await opts.count().catch(() => 0)
  if (!n) {
    await cerrarPanelesSelect(page)
    return current
  }

  // Construir lista de índices candidatos (evitando repetir la actual si hay más de una)
  const indices: number[] = []
  const texts: string[] = []
  for (let i = 0; i < n; i++) {
    const t = ((await opts.nth(i).innerText().catch(() => '')) || '').trim()
    texts.push(t)
    if (!t) continue
  }

  // Candidatos que NO son la actual (case-insensitive)
  const noRepeat = texts
    .map((t, i) => ({ t, i }))
    .filter(x => x.t && x.t.toLowerCase() !== current.toLowerCase())

  let pickIx: number
  if (noRepeat.length >= 1) {
    pickIx = noRepeat[Math.floor(Math.random() * noRepeat.length)].i
  } else {
    // Si no hay alternativa distinta, caer a cualquiera (incluso igual)
    pickIx = Math.floor(Math.random() * n)
  }

  const target = opts.nth(pickIx)
  const txtPick = (texts[pickIx] || '').trim()

  await target.scrollIntoViewIfNeeded().catch(() => {})
  // dos intentos de click
  await target.click({ timeout: 800 }).catch(async () => {
    await target.click({ force: true }).catch(() => {})
  })

  await cerrarPanelesSelect(page)
  // Verificamos valor mostrado
  const after = await ensureMatSelectValue(sel)
  tstamp(`Domicilio: provincia elegida (random)="${after || txtPick || 'N/D'}" (antes="${current || 'N/D'}")`)

  return after || txtPick || current
}

/* ====== Localidad (random dependiente de provincia, evitando repetir si hay alternativas) ====== */
async function seleccionarLocalidadSegunProvincia(page: Page): Promise<boolean> {
  const input = byAny(
    page.locator('input[formcontrolname="localidad"]').first(),
    page.getByLabel(/^localidad\b/i).first(),
    page.getByPlaceholder(/localidad/i).first()
  ).first()

  await input.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  await input.scrollIntoViewIfNeeded().catch(() => {})

  const current = (await input.inputValue().catch(() => '')).trim()

  // Limpio y trato de abrir el panel
  await input.click({ force: true }).catch(() => {})
  await input.fill('')

  const panelSel = '.mat-mdc-autocomplete-panel.mdc-menu-surface--open'
  const panel = () => page.locator(panelSel).last()

  // Intentos para abrir sin tipear
  const tryOpenNoType = async () => {
    for (const step of [
      async () => { await input.press('ArrowDown').catch(() => {}) },
      async () => { await input.press('Alt+ArrowDown').catch(() => {}) },
      async () => {
        const h = await input.elementHandle().catch(() => null)
        if (h) await h.evaluate(el => el.dispatchEvent(new Event('input', { bubbles: true }))).catch(() => {})
      },
      async () => { await input.press('Enter').catch(() => {}) },
    ]) {
      await step()
      if (await panel().isVisible({ timeout: 600 }).catch(() => false)) return true
    }
    return false
  }

  let opened = await tryOpenNoType()

  // Si no abre, tipeamos 1–2 letras aleatorias para disparar el backend segun provincia
  if (!opened) {
    const abc = 'abcdefghijklmnñopqrstuvwxyz'
    const rnd = () => abc[Math.floor(Math.random() * abc.length)]
    for (const probe of [rnd(), rnd() + rnd()]) {
      await input.fill('')
      await humanTypeInto(input, probe)
      await page.waitForTimeout(AC_DELAY_MED)
      if (await panel().isVisible({ timeout: 900 }).catch(() => false)) { opened = true; break }
    }
  }

  if (!opened) {
    tstamp('Domicilio: no se abrió el autocomplete de Localidad → continuo')
    return false
  }

  const opts = panel().locator('mat-option:not([aria-disabled="true"])')
  const n = await opts.count().catch(() => 0)
  if (!n) {
    tstamp('Domicilio: autocomplete Localidad sin opciones')
    return false
  }

  // Leer textos
  const texts: string[] = []
  for (let i = 0; i < n; i++) {
    const t = ((await opts.nth(i).innerText().catch(() => '')) || '').trim()
    texts.push(t)
  }

  // Evitar repetir la actual si hay alternativas
  const noRepeat = texts.map((t, i) => ({ t, i }))
    .filter(x => x.t && x.t.toLowerCase() !== current.toLowerCase())

  let pickIx: number
  if (noRepeat.length >= 1) {
    pickIx = noRepeat[Math.floor(Math.random() * noRepeat.length)].i
  } else {
    pickIx = Math.floor(Math.random() * n)
  }

  const chosen = opts.nth(pickIx)
  await chosen.scrollIntoViewIfNeeded().catch(() => {})
  await chosen.click({ timeout: 800 }).catch(async () => { await chosen.click({ force: true }).catch(() => {}) })
  await page.waitForTimeout(AC_DELAY_SMALL)

  const after = (await input.inputValue().catch(() => '')).trim()
  tstamp(`Domicilio: localidad elegida (random dep.)="${after || texts[pickIx] || 'N/D'}" (antes="${current || 'N/D'}")`)
  return true
}


async function completarDomicilioFacturacion(page: Page) {
  const provincia = await seleccionarProvinciaAleatoria(page)
  tstamp(`Domicilio: provincia seleccionada="${provincia || 'N/D'}"`)

  await seleccionarLocalidadSegunProvincia(page)
  tstamp('Domicilio: localidad seleccionada (autocomplete)')

  const ultimoCampo = byAny(
    page.getByLabel(/direcci[oó]n|calle/i).first(),
    page.getByPlaceholder(/direcci[oó]n|calle/i).first(),
    page.locator('input[formcontrolname*="dir" i], input[formcontrolname="calle"]').first()
  ).first()

  if (await ultimoCampo.isVisible().catch(()=>false)) {
    tstamp('Domicilio: forzando validación negativa (dirección vacía)')
    await ultimoCampo.fill('')
    await ultimoCampo.blur().catch(()=>{})

    const guardarBtn = findGuardarBtn(page)
    if (await guardarBtn.isVisible().catch(()=>false)) {
      await guardarBtn.click().catch(()=>{})
      const neg = page.locator('.mat-error, .mat-mdc-form-field-error').first()
      if (await neg.isVisible().catch(()=>false)) {
        tstamp('Domicilio: validación negativa visible (OK)')
      }
    }

    await ultimoCampo.scrollIntoViewIfNeeded().catch(()=>{})
    await humanTypeInto(ultimoCampo, 'ESMERALDA')
    await page.waitForTimeout(AC_DELAY_MED)
    tstamp('Domicilio: dirección completada')
  }
}

async function validarYEnviarReclamoConNegativoYExito(page: Page) {
  const btn = page.getByRole('button', { name: /enviar/i }).first()

  const email = byAny(
    page.getByLabel(/email|correo/i).first(),
    page.getByPlaceholder(/email|correo/i).first(),
    page.locator('input[formcontrolname*="mail" i], input[formcontrolname*="email" i]').first()
  ).first()

  if (await email.isVisible().catch(()=>false)) {
    tstamp('Reclamo: forzando validación negativa (email vacío)')
    await email.fill('')
    await email.blur().catch(()=>{})
    await btn.click().catch(()=>{})

    const neg = page.locator('.mat-error, .mat-mdc-form-field-error').first()
    if (await neg.isVisible().catch(()=>false)) {
      tstamp('Reclamo: validación negativa visible (OK)')
    }
  }

  await completarRequeridosVisibles(page, { skipEmail: true })

  if (await email.isVisible().catch(()=>false)) {
    await email.scrollIntoViewIfNeeded().catch(()=>{})
    await humanTypeInto(email, 'qa.demo@metrotel.com.ar')
    await page.waitForTimeout(AC_DELAY_MED)
  }

  tstamp('Reclamo: completando email y reintento')
  await btn.click().catch(()=>{})
  const snack = page.locator('.mat-mdc-snack-bar-container, .toast-success, .alert-success').first()
  await snack.waitFor({ state: 'visible', timeout: 6000 }).catch(()=>{})
  tstamp('Reclamo: éxito (snackbar visible o asumido)')
}

async function enviarReclamo(page: Page) {
  await noPinches('Reclamo: enviar', async () => {
    const btn = page.getByRole('button', { name: /enviar/i }).or(page.locator('.btn-save-all')).first()
    if (!(await safeVisible(btn, 8000))) return
    await btn.scrollIntoViewIfNeeded().catch(()=>{})
    tstamp('Reclamo: click en Enviar')
    await safeClick(btn, 1800)
    const snack = page.locator(
      '.mat-mdc-snack-bar-container, .mat-snack-bar-container, .toast-success, .alert-success, .ngx-toastr, [role="status"]'
    ).first()
    await snack.waitFor({ state: 'visible', timeout: 6000 }).catch(()=>{})
    tstamp('Reclamo: éxito (snackbar visible o asumido)')
  })

  if (!page.isClosed()) {
    await page.waitForTimeout(400).catch(()=>{})
    await page.goto(`${ROOT.replace(/\/+$/,'')}/servicios`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
  }
}

async function detectarMenuOEstadoVacio(page: Page, maxMs = 3000): Promise<'menu'|'empty'|'none'> {
  const deadline = Date.now() + maxMs

  const selMenuBtn = [
    'td.mat-column-menu button.mat-mdc-menu-trigger',
    'td.cdk-column-menu button.mat-mdc-menu-trigger',
    'button.mat-mdc-menu-trigger[aria-haspopup="menu"]',
  ].join(',')

  const selEmpty = [
    '.mat-mdc-no-data-row',
    'table tbody tr:has(td:matches-text("sin datos|no hay datos|no posee|no registra"))',
    '[data-testid="empty-state"], .empty-state, .no-data',
    'text=/sin\\s+datos/i',
    'text=/no\\s+hay\\s+datos/i',
    'text=/no\\s+posee/i',
  ]

  while (Date.now() < deadline) {
    const menuVisible = await page.locator(selMenuBtn).first().isVisible().catch(()=>false)
    if (menuVisible) return 'menu'
    for (const s of selEmpty) {
      if (await page.locator(s).first().isVisible().catch(()=>false)) return 'empty'
    }
    await page.waitForTimeout(80)
  }
  return 'none'
}

/** Detecta en <~1.4s> si la sección está vacía (sin filas) y sin spinner */
async function seccionVaciaRapido(page: Page, timeout = 1400): Promise<boolean> {
  const deadline = Date.now() + timeout
  const rows = page.locator('table tbody tr, mat-row')
  const empties = ['.mat-mdc-no-data-row','[data-testid="empty-state"]','.empty-state','.no-data','text=/sin\\s+datos/i','text=/no\\s+hay\\s+datos/i','text=/no\\s+posee/i']
  const spinner = page.locator('.mat-mdc-progress-spinner,.mat-progress-spinner,.mat-progress-bar').first()
  while (Date.now() < deadline) {
    if ((await rows.count().catch(()=>0)) > 0) return false
    for (const s of empties) { if (await page.locator(s).first().isVisible().catch(()=>false)) return true }
    if (await spinner.isVisible().catch(()=>false)) { await page.waitForTimeout(80); continue }
    await page.waitForTimeout(60)
  }
  return (await rows.count().catch(()=>0)) === 0
}



/* ===================== Mis datos ===================== */
async function findAndClickEdit(page: Page) {
  const edit = byAny(
    page.getByRole('button', { name: /modificar/i }),
    page.getByRole('button', { name: /editar/i }),
    page.locator('[data-testid="edit"]'),
    page.locator('button[aria-label*="editar" i]'),
    page.locator('button:has-text("Modificar")'),
    page.locator('button:has-text("Editar")')
  ).first()

  if (await edit.isVisible().catch(()=>false)) {
    tstamp('Mis datos: click en Editar/Modificar')
    await edit.click().catch(()=>{})
    await page.waitForTimeout(160)
  }
}

async function waitAnyEditable(page: Page, timeout = 6000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const editable = page.locator(
      [
        'input:not([disabled]):not([readonly]):not([formcontrolname*="localidad" i]):not([name*="localidad" i]):not([id*="localidad" i]):not([placeholder*="localidad" i]):not([formcontrolname*="provincia" i]):not([name*="provincia" i]):not([id*="provincia" i]):not([placeholder*="provincia" i])',
        'textarea:not([disabled]):not([readonly]):not([formcontrolname*="localidad" i]):not([name*="localidad" i]):not([id*="localidad" i]):not([placeholder*="localidad" i]):not([formcontrolname*="provincia" i]):not([name*="provincia" i]):not([id*="provincia" i]):not([placeholder*="provincia" i])',
      ].join(', ')
    )
    const c = await editable.count().catch(()=>0)
    if (c) { tstamp(`Mis datos: campos editables detectados (n=${c})`); return true }

    await findAndClickEdit(page)
    await page.waitForTimeout(160)
  }
  return false
}

async function fillIfExists(page: Page, candidates: Locator[], value: string) {
  for (const loc of candidates) {
    if (await loc.isVisible().catch(()=>false)) {
      await loc.click().catch(()=>{})
      const current = (await loc.inputValue().catch(()=>''))?.trim()
      if (!current) await dispatchInput(page, loc, value)
      await page.waitForTimeout(100)
      return true
    }
  }
  return false
}

function findGuardarBtn(page: Page) {
  return byAny(
    page.getByRole('button', { name: /guardar|actualizar|modificar\s+datos/i }),
    page.locator('button:has-text("Guardar")'),
    page.locator('button:has-text("Actualizar")'),
    page.locator('button:has-text("Modificar datos")')
  ).first()
}

async function waitSavedFeedback(page: Page, timeout = 7000) {
  const deadline = Date.now() + timeout

  const snack = page.locator(
    '.mat-mdc-snack-bar-container, .mat-snack-bar-container, .toast-success, .alert-success, .ngx-toastr, [role="status"]'
  ).first()

  const respPromise = page.waitForResponse((r) => {
    const ok = r.status() >= 200 && r.status() < 300
    const url = r.url().toLowerCase()
    return ok && /datos|perfil|update|actualiz/.test(url)
  }, { timeout }).catch(()=>null)

  while (Date.now() < deadline) {
    if (await snack.isVisible().catch(()=>false)) { tstamp('Mis datos: éxito por snackbar'); return true }

    const resp = await Promise.race([respPromise, page.waitForTimeout(120).then(()=>null as any)])
    if (resp) { tstamp('Mis datos: éxito por respuesta 2xx'); return true }

    const editable = await page
      .locator('input:not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly])')
      .count().catch(()=>0)
    const guardarVisible = await findGuardarBtn(page).isVisible().catch(()=>false)

    if (editable === 0 || !guardarVisible) { tstamp('Mis datos: asumido éxito (form read-only o sin botón)'); return true }
  }
  tstamp('Mis datos: no se detectó feedback de guardado (timeout)')
  return false
}

/** /datos: ordenado y seguro */
async function autocompletarDatosClienteOrdenado(page: Page) {
  const base = ROOT.replace(/\/+$/,'')
  tstamp('Mis datos: ir a /datos (inicio en TOP)')
  await page.goto(`${base}/datos`, { waitUntil: 'domcontentloaded' })

  await fastScrollToTop(page)
  await page.waitForTimeout(120)

  await findAndClickEdit(page)
  await waitAnyEditable(page, 6000)

  const nombreCom = byAny(
    page.getByLabel(/^nombre\s+comercial/i),
    page.locator('input[formcontrolname="nombreComercial"]')
  ).first()
  if (await nombreCom.isVisible().catch(()=>false)) {
    await nombreCom.scrollIntoViewIfNeeded().catch(()=>{})
    await dispatchInput(page, nombreCom, 'ACUMAR AUTORIDAD DE CUENCA M - QA')
    await page.waitForTimeout(AC_DELAY_SMALL)
  }

  // === Provincia (random universal, sin repetir si hay alternativas) ===
  {
    const selProv = page.locator('mat-select[formcontrolname="provincia"]').first()
    await selProv.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    await seleccionarProvinciaAleatoria(page)
  }

  // === Localidad (random dependiente de la provincia, sin repetir si hay alternativas) ===
  {
    await seleccionarLocalidadSegunProvincia(page)
  }

  const calle   = byAny(page.getByLabel(/^calle\b/i),   page.getByPlaceholder(/calle/i),   page.locator('input[formcontrolname="calle"]')).first()
  const numero  = byAny(page.getByLabel(/^n[uú]mero\b/i),page.getByPlaceholder(/n[uú]mero/i),page.locator('input[formcontrolname="numero"]')).first()
  const piso    = byAny(page.getByLabel(/^piso\b/i), page.getByPlaceholder(/piso/i), page.locator('input[formcontrolname*="piso" i]')).first()
  const dpto    = byAny(page.getByLabel(/dpto|depto|depart/i), page.getByPlaceholder(/dpto|depto|depart/i), page.locator('input[formcontrolname*="dpto" i]')).first()
  const cp      = byAny(page.getByLabel(/c[oó]digo\s+postal/i), page.getByPlaceholder(/c[oó]digo\s+postal/i), page.locator('input[formcontrolname*="postal" i]')).first()
  const emailF  = byAny(page.getByLabel(/email\s+de\s+facturaci[oó]n/i), page.getByPlaceholder(/email.*facturaci[oó]n/i), page.locator('input[formcontrolname*="factur" i]')).first()

  const fillIfEmpty = async (loc: Locator, value: string) => {
    if (!(await loc.isVisible().catch(()=>false))) return
    const current = (await loc.inputValue().catch(()=>''))?.trim()
    if (!current) {
      await loc.scrollIntoViewIfNeeded().catch(()=>{})
      await humanTypeInto(loc, value)
      await page.waitForTimeout(100)
    }
  }

  await fillIfEmpty(calle,  'ESMERALDA')
  await fillIfEmpty(numero, '255')
  if (await piso.isVisible().catch(()=>false)) await fillIfEmpty(piso,  'P.2')
  if (await dpto.isVisible().catch(()=>false)) await fillIfEmpty(dpto,  '')
  if (await cp.isVisible().catch(()=>false))   await fillIfEmpty(cp,   '1035')

  const guardar = findGuardarBtn(page)
  if (await emailF.isVisible().catch(()=>false)) {
    tstamp('Mis datos: validación negativa (email facturación vacío)')
    await emailF.fill('')
    await emailF.blur().catch(()=>{})
    if (await guardar.isEnabled().catch(()=>false)) {
      await scrollToReveal(page, guardar)
      await guardar.click().catch(()=>{})
    } else {
      await page.evaluate(() => {
        try {
          document.querySelectorAll('input,textarea,select').forEach(el =>
            (el as HTMLElement).dispatchEvent(new Event('blur', { bubbles: true })))
        } catch {}
      }).catch(()=>{})
      await page.waitForTimeout(200).catch(()=>{})
    }
  }

  if (await emailF.isVisible().catch(()=>false)) {
    await emailF.scrollIntoViewIfNeeded().catch(()=>{})
    await humanTypeInto(emailF, 'qa.demo@metrotel.com.ar')
    await page.waitForTimeout(AC_DELAY_MED)
  }

  await fastScrollToBottom(page)
  await scrollToReveal(page, guardar)
  tstamp('Mis datos: guardar (enviar cambios)')
  {
    const until = Date.now() + 3000
    while (Date.now() < until && !(await guardar.isEnabled().catch(()=>false))) {
      await page.waitForTimeout(100)
    }
  }
  await guardar.click().catch(()=>{})
  await waitSavedFeedback(page, 8000)
  await viewPause()
}

/* ===================== Facturación ===================== */
async function bailIfFilePdfError(page: Page, fallbackUrl?: string) {
  const url = page.url()
  if (!/file_pdf\.php/i.test(url)) return false

  await page.waitForLoadState('domcontentloaded', { timeout: 260 }).catch(()=>{})
  const bodyText = await page.locator('body').innerText({ timeout: 200 }).catch(()=>'')
  const looksError = /error|no autorizado|no se pudo|object|array|warning|notice/i.test(bodyText || '')

  if (looksError || !bodyText) {
    tstamp('Facturación: file_pdf.php mostró error/objeto → salir MUY rápido')
    const backOk = await page.goBack({ timeout: 300 }).then(()=>true).catch(()=>false)
    if (!backOk) {
      const dest = fallbackUrl || `${ROOT.replace(/\/+$/,'')}/servicios`
      await page.goto(dest, { waitUntil: 'domcontentloaded', timeout: 1200 }).catch(()=>{})
    }
    return true
  }
  return false
}

async function verFacturacion_yDescargar(page: Page) {
  const base = ROOT.replace(/\/+$/,'')
  await page.goto(`${base}/facturacion`, { waitUntil: 'domcontentloaded' })
  await Promise.race([
    waitForRoute(page, ['/facturacion','/facturas'], 6000),
    page.waitForLoadState('networkidle', { timeout: 6000 }).then(()=>true).catch(()=>false)
  ])

  tstamp('Facturación: scrolleo para visualizar todos los ítems')
  await humanScroll(page, 2600, 550)
  await page.evaluate(() => { try { window.scrollTo(0, 0) } catch {} }).catch(()=>{})

  const nextBtn = byAny(
    page.locator('button.mat-mdc-paginator-navigation-next'),
    page.getByRole('button', { name: /siguiente/i }),
    page.getByRole('button', { name: /next/i })
  ).first()

  for (let i=0;i<2;i++){
    if (await nextBtn.isVisible().catch(()=>false) && await nextBtn.isEnabled().catch(()=>false)) {
      await nextBtn.click().catch(()=>{})
      await page.waitForLoadState('networkidle').catch(()=>{})
      await humanScroll(page, 1400, 500)
      await page.evaluate(() => { try { window.scrollTo(0, 0) } catch {} }).catch(()=>{})
    } else break
  }

  await viewPause()

  const prevUrl = page.url()

  const link = page.locator(
    'a:has(mat-icon:has-text("cloud_download")), a[download], a[href*=".pdf"], button:has-text("Descargar")'
  ).first()

  if (await safeVisible(link, 800)) {
    const pDownload = page.waitForEvent('download', { timeout: 800 }).catch(() => null)
    const pRespPdf  = page.waitForResponse(r =>
      /(\.pdf(\?|$)|file_pdf\.php)/i.test(r.url()),
      { timeout: 900 }
    ).catch(() => null)

    await link.click().catch(() => {})
    await page.waitForTimeout(200).catch(()=>{})

    const resp = await pRespPdf
    if (resp) {
      const ct = (resp.headers()?.['content-type'] || '').toLowerCase()
      if (/file_pdf\.php/i.test(resp.url()) && !/pdf/i.test(ct)) {
        const bailed = await bailIfFilePdfError(page, prevUrl)
        if (bailed) return
      }
    }

    if (/file_pdf\.php/i.test(page.url())) {
      const bailed = await bailIfFilePdfError(page, prevUrl)
      if (bailed) return
    }

    const pdfNode = page.locator('embed[type="application/pdf"], object[type*="pdf"], iframe[src*=".pdf"]').first()
    if (!(await pdfNode.isVisible({ timeout: 800 }).catch(()=>false))) {
      tstamp('Facturación: sin PDF visible en <0.8s → continuar')
      await page.goBack({ timeout: 400 }).catch(()=>{})
    }

    await pDownload
  } else {
    tstamp('Facturación: sin link de descarga visible → continuar')
  }

  tstamp('Facturación: desacelerando ritmo antes de continuar')
  await hold(1000)
}

/* ===================== Atención / Información / Velocidad ===================== */
async function irAtencionCliente(page: Page, opts?: { ejecutarFlujo?: boolean }) {
  const atencion = byAny(
    page.getByRole('link',   { name: /atención|atencion/i }),
    page.getByRole('button', { name: /atención|atencion/i }),
    page.getByText(/^atenci[oó]n/i)
  ).first()
  await atencion.click().catch(()=>{})
  await page.waitForLoadState('domcontentloaded').catch(()=>{})
  await viewPause()

  if (!opts?.ejecutarFlujo) {
    const datosContactoBtn = byAny(
      page.getByRole('link',   { name: /datos de contacto/i }),
      page.getByRole('button', { name: /datos de contacto/i }),
      page.getByText(/datos de contacto/i)
    ).first()
    if (await datosContactoBtn.isVisible().catch(()=>false)) {
      await datosContactoBtn.click().catch(()=>{})
      await page.waitForLoadState('domcontentloaded').catch(()=>{})
      await viewPause()
    }
  } else {
    await flujoDatosContactoYNuevoReclamo(page)
  }

  const clickIf = async (re: RegExp) => {
    const loc = byAny(
      page.getByRole('link',   { name: re }),
      page.getByRole('button', { name: re }),
      page.getByText(re)
    ).first()
    if (await loc.isVisible().catch(()=>false)) { await loc.click().catch(()=>{}); await viewPause() }
  }

  await clickIf(/reclamos?\s+abiertos?/i)
  await clickIf(/reclamos?\s+cerrados?/i)
  await clickIf(/canales?\s+de\s+atenc/i)
}

async function irInformacion_Manuales_yAbrirUno(page: Page) {
  const base = ROOT.replace(/\/+$/,'')
  await page.goto(`${base}/informacion/manuales`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
  await Promise.race([
    waitForRoute(page, ['/informacion/manuales'], 5000),
    page.waitForLoadState('networkidle', { timeout: 5000 }).then(()=>true).catch(()=>false)
  ])
  await viewPause()

  const anchors = page.locator(
    'a[href*=".pdf" i], a[href*=".doc" i], a[href*=".docx" i], a[href*="manual" i]'
  ).filter({ hasText: /.{3,}/ })

  const count = await anchors.count().catch(()=>0)
  tstamp(`Manuales: encontrados=${count}`)

  if (!count) return

  const ix = Math.floor(Math.random() * count)
  const a  = anchors.nth(ix)
  const href = (await a.getAttribute('href').catch(()=>null)) || ''
  if (!href) return

  // 👉 Abrimos el PDF en pestaña temporal y la cerramos
  const url = new URL(href, page.url()).toString()
  const ctx = page.context()
  const pdf = await ctx.newPage()
  try {
    await pdf.goto(url, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(()=>{})
    tstamp(`Manuales: vista rápida del PDF #${ix+1}`)
    await pdf.waitForTimeout(1500).catch(()=>{})
  } finally {
    try { await pdf.close({ runBeforeUnload: true }) } catch {}
  }
  await viewPause()
}


async function irPruebaVelocidad(page: Page) {
  const base = ROOT.replace(/\/+$/,'')
  const ctx  = page.context()

  // 1) Cerrar tabs huérfanas del speedtest de corridas previas
  for (const p of ctx.pages()) {
    if (p !== page && /velocidad\.metrotel\.com\.ar/i.test(p.url())) {
      try { await p.close({ runBeforeUnload: true }) } catch {}
    }
  }

  // 2) Abrir una pestaña NUEVA para el speedtest
  const sp = await ctx.newPage()

  // Timeouts cortos (no esperamos resultados)
  const OPEN_TIMEOUT   = 4000   // abrir sitio
  const PEEK_MS        = 1000   // pequeña “mirada” para la demo
  const TOTAL_CAP_MS   = Number(process.env.SPEEDTEST_MAX_MS ?? 7000)
  const t0 = Date.now()
  const overCap = () => (Date.now() - t0) > TOTAL_CAP_MS

  const cleanExit = async (why: string) => {
    tstamp(`Speedtest: cierre inmediato (${why})`)
    try { await sp.close({ runBeforeUnload: true }) } catch {}
    try { await page.bringToFront() } catch {}
    // si la principal quedó en PDF/externo, regresamos al home
    if (!/\/(dashboard|servicios)([/?#]|$)/i.test(page.url())) {
      await page.goto(base, { waitUntil: 'domcontentloaded' }).catch(()=>{})
    }
    await viewPause()
  }

  try {
    // 3) Intento de carga con timeout
    const resp = await sp.goto('https://velocidad.metrotel.com.ar/', {
      waitUntil: 'domcontentloaded',
      timeout: OPEN_TIMEOUT,
    }).catch(() => null)

    // 4) Si falló o ya se nos fue el cap, cerrar YA
    if (!resp || !resp.ok() || overCap()) {
      return await cleanExit(`fuera de servicio/timeout (HTTP ${resp?.status() ?? 'n/a'})`)
    }

    // 5) Mini “ping visual” y afuera — sin disparar prueba ni esperar nada
    await sp.waitForTimeout(Math.min(PEEK_MS, Math.max(200, TOTAL_CAP_MS - (Date.now() - t0)))).catch(()=>{})
    return await cleanExit('peek done')

  } catch (e) {
    return await cleanExit(`exception: ${(e as Error)?.message || e}`)
  }
}


/* ===================== Probe /servicios/datos + Flujo diferido ===================== */
async function redirigirATelefonia(page: Page) {
  const base = ROOT.replace(/\/+$/,'')
  await page.goto(`${base}/servicios/telefonia`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
  await Promise.race([
    waitForRoute(page, ['/servicios/telefonia'], 4000),
    page.waitForLoadState('networkidle', { timeout: 4000 }).then(()=>true).catch(()=>false)
  ])
  tstamp('Servicios: redirigido a /servicios/telefonia')
}


/* ====== Flujo datos-contacto ultrarrápido → nuevo reclamo ====== */
async function flujoDatosContactoYNuevoReclamo(page: Page) {
  const base = ROOT.replace(/\/+$/,'')
  // timeouts cortos
  const T = {
    field: 1200,       // aparecer campo
    click: 800,        // click botón
    snack: 1500,       // snackbar visible
    resp: 1500,        // respuesta 2xx
    nav: 1800,         // navegación a nuevo-reclamo
    tiny: 80,          // micro pausa
  } as const

  // Ir a datos-contacto sin inyecciones ni gates (eran el cuello de botella)
  await page.goto(`${base}/atencion/datos-contacto`, { waitUntil: 'domcontentloaded' }).catch(()=>{})

  // Intento rápido de completar Teléfono si está
  const telDC = byAny(
    page.getByLabel(/tel[eé]fono/i),
    page.getByPlaceholder(/tel[eé]fono/i),
    page.locator('input[name*="tel" i]')
  ).first()
  if (await telDC.isVisible({ timeout: T.field }).catch(()=>false)) {
    await typeDigits(page, telDC, PHONE_DEFAULT)
    await page.waitForTimeout(T.tiny).catch(()=>{})
  }

  // Click rápido en Guardar/Continuar/Actualizar si aparece
  const btn = byAny(
    page.getByRole('button', { name: /guardar|continuar|actualizar/i }),
    page.locator('form button[type="submit"]')
  ).first()
  if (await btn.isVisible().catch(()=>false)) {
    await safeClick(btn, T.click)
  }

  // Espera MUY corta: snack, 2xx o ya navegó. Si no, seguimos igual.
  const snack = page.locator(
    '.mat-mdc-snack-bar-container, .mat-snack-bar-container, .toast-success, .alert-success, .ngx-toastr, [role="status"]'
  ).first()
  const pSnack = snack.waitFor({ state: 'visible', timeout: T.snack }).catch(()=>null)
  const pResp  = page.waitForResponse(r => {
    const ok = r.status() >= 200 && r.status() < 300
    const url = r.url().toLowerCase()
    return ok && /(contacto|datos-?contacto|atencion)/.test(url)
  }, { timeout: T.resp }).catch(()=>null)
  const pNav   = waitForRoute(page, ['/atencion/nuevo-reclamo'], T.nav)

  await Promise.race([pSnack, pResp, pNav, page.waitForTimeout(400)])

  // Pase lo que pase, continuamos al formulario de reclamo (sin esperas largas)
  await page.goto(`${base}/atencion/nuevo-reclamo`, { waitUntil: 'domcontentloaded' }).catch(()=>{})
  await ensureNuevoReclamoReady(page, null)

  // Resto del flujo (rápido)
  await seleccionarTipoServicioGenerico(page)
  await seleccionarRadioSegunServicio(page)
  await completarCamposContactoEnNuevoReclamo(page)
  await seleccionarTipoProblemaRobusto(page, [/consulta|administrativo|t[eé]cnico/i])
  await validarYEnviarReclamoConNegativoYExito(page)
}


/* ===================== LOGIN ===================== */
async function login(page: Page): Promise<Page> {
  tstamp('Login: inicio')
  await forceSingleTab(page)
  await page.goto(ROOT, { waitUntil: 'domcontentloaded' })

  if (await sidebar(page).isVisible().catch(() => false)) {
    await viewPause()
    tstamp('Login: ya logueado')
    return page
  }

  const headingNueva = page.getByRole('heading', { name: /acceder a tu cuenta/i })
  if (await headingNueva.isVisible().catch(() => false)) {
    await fillLoginFormNueva(page)
  } else {
    await fillLoginFormLegacy(page)
  }

  await page.waitForLoadState('networkidle').catch(() => {})

  const errorCred = page.getByText(/usuario\s+o\s+contrase(?:ñ|n)a\s+incorrectos/i).first()
  if (!(await sidebar(page).isVisible().catch(() => false)) && await errorCred.isVisible().catch(() => false)) {
    await fillLoginFormNueva(page, /*retry*/ true)
    await page.waitForLoadState('networkidle').catch(() => {})
  }

  await sidebar(page).waitFor({ state: 'visible', timeout: 20000 })
  await viewPause()
  tstamp('Login: ok')
  return page
}

async function fillLoginFormNueva(page: Page, _retry = false) {
  const user = page
    .getByRole('textbox', { name: /usuario\s*o\s*email/i })
    .first()
    .or(page.getByLabel(/usuario|email/i).first())
  const pass = page
    .getByLabel(/contrase(?:ñ|n)a/i)
    .first()
    .or(page.getByRole('textbox', { name: /contrase(?:ñ|n)a/i }).first())

  await user.fill('', { timeout: 5000 }).catch(() => {})
  await pass.fill('').catch(() => {})
  await user.fill(USERNAME).catch(() => {})
  await pass.fill(PASSWORD).catch(() => {})

  const stay = page.getByRole('checkbox', { name: /seguir conectado/i }).first()
  if (await stay.isVisible().catch(() => false)) {
    await stay.uncheck().catch(() => {})
  }

  const submit = page.getByRole('button', { name: /iniciar\s+sesi[óo]n/i }).first()
  await submit.click().catch(() => {})
  await page.waitForTimeout(300)
}

async function fillLoginFormLegacy(page: Page) {
  const user = page
    .locator('input[name="username"]')
    .first()
    .or(page.getByLabel(/usuario|email/i).first())
  const pass = page
    .locator('input[name="password"]')
    .first()
    .or(page.getByLabel(/contrase(?:ñ|n)a/i).first())

  await user.fill(USERNAME).catch(() => {})
  await pass.fill(PASSWORD).catch(() => {})

  const submit = page
    .locator('#kc-login, button[type="submit"]')
    .first()
    .or(page.getByRole('button', { name: /iniciar\s+sesi[óo]n/i }).first())

  await submit.click().catch(() => {})
}

/* ===================== TEST PRINCIPAL ===================== */
test('Flujo completo', async ({ page }) => {
  test.setTimeout(300_000)
  page.setDefaultTimeout(9_000)
  page.setDefaultNavigationTimeout(10_000)

  const p = await login(page)
  await setupDisableCrearReclamo(p)

  // 1) Dashboard → Servicios (home)
  tstamp('Servicios: home')
  await irAServiciosHome(p)

  // 2) Toggle "dados de baja" + pausa
  tstamp('Servicios: toggle bajas')
  const labelToggle = p.getByText(/mostrar\s+servicios\s+dados?\s+de\s+baja/i).first()
  const contToggle  = labelToggle.locator('..')
  const swToggle    = contToggle.locator('button[role="switch"]').first()
                      .or(contToggle.locator('mat-slide-toggle button[role="switch"]').first())
                      .or(p.locator('mat-slide-toggle button[role="switch"]').first())
  if (await safeVisible(swToggle, 5000)) {
    await swToggle.click().catch(()=>{})
    await p.waitForLoadState('networkidle').catch(()=>{})
    await viewPause()
  }

  // 3) /servicios/datos: si en <3s no hay menú y/o está vacío → redirigir a telefonia
  tstamp('Reclamo: /servicios/datos (detectar menú/vacío en <3s)')
  let ejecutarFlujoEnAtencion = false
  try {
    await p.goto(`${ROOT.replace(/\/+$/,'')}/servicios/datos`, { waitUntil: 'domcontentloaded', timeout: 2500 }).catch(()=>{})
    await Promise.race([
      waitForRoute(p, ['/servicios/datos'], 3000),
      p.waitForLoadState('networkidle', { timeout: 3000 }).then(()=>true).catch(()=>false)
    ])

    const estado = await detectarMenuOEstadoVacio(p, 3000)
    tstamp(`Servicios/datos: estado=${estado}`)

    if (estado === 'menu') {
      tstamp('Reclamo: menú por fila encontrado → crear reclamo desde 1era fila')
      const id = await abrirMenuFila1YObtenerId(p)
      await asegurarNuevoReclamo(p, id ?? null)
      await ensureNuevoReclamoReady(p, id ?? null)

      await seleccionarTipoServicioGenerico(p).catch(()=>{})
      await seleccionarRadioSegunServicio(p)
      await completarCamposContactoEnNuevoReclamo(p)
      await seleccionarTipoProblemaRobusto(p, [/consulta|administrativo|t[eé]cnico/i])

      await validarYEnviarReclamoConNegativoYExito(p)

    } else {
      tstamp('Reclamo: sin datos o indeterminado → redirigir a /servicios/telefonia y diferir flujo')
      await redirigirATelefonia(p)
      ejecutarFlujoEnAtencion = true
    }

  } catch (e) {
    tstamp(`Reclamo: error en /servicios/datos (${(e as Error)?.message || e}) → redirigir a telefonia`)
    await redirigirATelefonia(p)
    ejecutarFlujoEnAtencion = true
  }

  // 4) Servicios en ORDEN fijo (con Telefonía → ACCIONES DIRECTAS con ID)
  tstamp('Servicios: recorrer todas las secciones (Telefonía con acciones directas)')
  await recorrerServiciosEnOrden(p, { includeDatos: false })

  // 5) Mis datos (autocompletado ordenado + validación negativa + envío)
  tstamp('MisDatos: autocompletado ordenado (NombreComercial→Provincia≠CABA→Localidad→domicilio→validación→enviar)')
  await autocompletarDatosClienteOrdenado(p)

  // 6) Facturación
  tstamp('Facturación: scroll total + intento descarga (si no hay PDF, continuar rápido)')
  await verFacturacion_yDescargar(p)

  // 7) Atención (si se difirió el flujo, ejecutarlo ahora)
  tstamp('Atención: secciones (y flujo diferido si corresponde)')
  try {
    await irAtencionCliente(p, { ejecutarFlujo: ejecutarFlujoEnAtencion })
  } catch (e) {
    test.info().annotations.push({ type: 'soft', description: `Atención falló: ${ (e as Error)?.message || e }` })
  }

  // 8) Información/Manuales
  tstamp('Información/Manuales')
  await irInformacion_Manuales_yAbrirUno(p)

  // 9) Velocidad + fin
  tstamp('Speedtest')
  await irPruebaVelocidad(p)
  await p.goto(ROOT, { waitUntil: 'domcontentloaded' }).catch(()=>{})
  await viewPause()
  tstamp('Fin')
})

