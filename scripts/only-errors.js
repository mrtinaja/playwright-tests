// scripts/only-errors.js
// Genera un markdown con SOLO los errores a partir del JSON de Playwright.
const fs = require('fs');
const path = require('path');

function collectFailures(suite, acc = []) {
  if (!suite) return acc;
  for (const t of suite.tests || []) {
    const bad = (t.results || []).filter(r => r.status === 'failed' || r.status === 'timedOut');
    if (bad.length) {
      const titlePath = typeof t.titlePath === 'function' ? t.titlePath() : (t.titlePath || []);
      acc.push({
        title: [...titlePath, `(file: ${t.location?.file || suite.file || 'n/a'})`].join(' | '),
        results: bad.map(r => ({
          status: r.status,
          error: r.error ? (r.error.stack || r.error.message || JSON.stringify(r.error)) : '(sin detalle)',
          attachments: (r.attachments || []).map(a => a.path || a.name).filter(Boolean)
        }))
      });
    }
  }
  for (const s of suite.suites || []) collectFailures(s, acc);
  return acc;
}

function main(jsonPath) {
  try {
    const raw = fs.readFileSync(jsonPath, 'utf8');
    const data = JSON.parse(raw);
    const suites = data.suites || [];
    const fails = suites.flatMap(s => collectFailures(s));

    let out = `# Reporte de errores (Playwright)\n\nGenerado desde \`${jsonPath}\`.\n\n`;
    if (!fails.length) {
      out += '✅ **Sin errores**\n';
    } else {
      for (const f of fails) {
        out += `## ❌ ${f.title}\n`;
        for (const r of f.results) {
          out += `- **Estado:** ${r.status}\n`;
          out += `- **Error:**\n\n\`\`\`\n${r.error}\n\`\`\`\n`;
          if (r.attachments?.length) {
            out += `- **Adjuntos:**\n`;
            for (const a of r.attachments) out += `  - ${a}\n`;
          }
          out += `\n`;
        }
      }
    }
    const outDir = path.dirname('reports/errors-only.md');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync('reports/errors-only.md', out, 'utf8');
    console.log('Errores exportados a: reports/errors-only.md');
  } catch (e) {
    console.error('No pude generar errores-only:', e?.message || e);
    process.exit(0);
  }
}

main(process.argv[2] || 'reports/report.json');
