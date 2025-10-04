# Metrotel E2E (demo humana)

Recorrido estable y “humano” que:
- Loguea
- Recorre **Servicios/Datos** (activos y **bajas**)
- Crea **reclamo simulado** (NO pega al backend)
- Pasa por **Facturación** (detalle + **descarga tolerante**)
- Valida y guarda en **Mis datos**
- Recorre **Atención al cliente** y abre un **Manual**
- Abre **Prueba Velocidad** y vuelve al Dashboard

> **Nota:** El flujo del **Nuevo reclamo** selecciona los `mat-select` **sólo por teclado** (evita validar antes de tiempo) y marca el radio recién al final.  
> Si el backend te deja en el formulario **vacío**, el test lo muestra ~2.5s y sigue.

## Variables de entorno

| Variable                 | Valor por defecto                         | Descripción                                                      |
| ------------------------ | ----------------------------------------- | ---------------------------------------------------------------- |
| `METROTEL_ROOT`          | `https://autogestion-qa.metrotel.com.ar/` | Base URL del portal                                              |
| `METROTEL_USERNAME`      | `bancomac`                                | Usuario a testear                                                |
| `METROTEL_PASSWORD`      | `5086`                                    | **Contraseña por defecto** (si cambió, sobreescribila)           |
| `DISABLE_RECLAMO_SUBMIT` | `true`                                    | Si `true`, intercepta el submit de reclamos y **simula** el alta |

## Ejecutar

```bash
export METROTEL_ROOT='https://autogestion-qa.metrotel.com.ar/'
export METROTEL_USERNAME='texperts'
export METROTEL_PASSWORD='30714600288'               # cambiá acá si hace falta
export DISABLE_RECLAMO_SUBMIT='true'

npx playwright test -g "Flujo completo" --project=chromium --headed

 npx playwright show-report
```
## Reporte de errores (Playwright)
Generado desde `reports/report.json`.
 **Sin errores**
 **Con errores** (click para detalles)
- [Servicios - Datos - Bajas](reports/errors-only.md#servicios---datos---bajas)
- [Nuevo reclamo (simulado)](reports/errors-only.md#nuevo-reclamo

-simulado)


