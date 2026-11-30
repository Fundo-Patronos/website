// scripts/compare-donor-sources.mjs
//
// Compara, doador a doador, a fonte antiga (view donor_summary, alimentada à
// mão) com a nova (it_donor_summary, publicada pelo Internal Tools) e aponta
// as divergências. Somente leitura.
//
// Uso:
//   node --env-file=.env.local scripts/compare-donor-sources.mjs
//   node --env-file=.env.local scripts/compare-donor-sources.mjs --csv divergencias.csv
//   node --env-file=.env.local scripts/compare-donor-sources.mjs --tolerancia 1
//
// Cruzamento por email (case-insensitive). Na fonte nova o doador pode ter
// vários emails (fusões no CRM); basta um bater.
//
// Saída: resumo + tabelas de (1) totais divergentes, (2) categoria divergente,
// (3) só na fonte antiga, (4) só na fonte nova. O --csv grava tudo em um
// arquivo com uma coluna "tipo". ⚠ O CSV tem emails e valores de doadores
// reais: não commitar (já coberto por *.csv no .gitignore).

import { writeFileSync } from 'node:fs';
import pg from 'pg';
const { Client } = pg;

const args = process.argv.slice(2);
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const csvPath = argVal('--csv');
const tolerance = parseFloat(argVal('--tolerancia') ?? '0.01');

const brl = (n) =>
  n === null || n === undefined
    ? '—'
    : Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const client = new Client({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

async function main() {
  await client.connect();

  const meta = await client.query(
    `SELECT COUNT(*)::int AS n, MAX(exported_at) AS ultimo FROM it_donor_summary`
  );
  if (meta.rows[0].n === 0) {
    console.error('❌ it_donor_summary está vazia — o Internal Tools ainda não exportou nada.');
    process.exitCode = 1;
    return;
  }

  // Um doador antigo casa com uma linha nova se o email antigo estiver em emails[].
  const { rows } = await client.query(`
    WITH antigo AS (
      SELECT LOWER(email) AS email, nome, valor_total::numeric AS total, categoria
      FROM donor_summary
      WHERE valor_total > 0
    ),
    novo AS (
      SELECT contact_id, nome, emails, valor_total::numeric AS total, categoria
      FROM it_donor_summary
    ),
    pares AS (
      SELECT a.email, a.nome AS nome_antigo, a.total AS total_antigo, a.categoria AS cat_antiga,
             n.contact_id, n.nome AS nome_novo, n.total AS total_novo, n.categoria AS cat_nova
      FROM antigo a
      LEFT JOIN novo n ON a.email = ANY (n.emails)
    )
    SELECT * FROM pares
    UNION ALL
    SELECT n.emails[1], NULL, NULL, NULL, n.contact_id, n.nome, n.total, n.categoria
    FROM novo n
    WHERE NOT EXISTS (SELECT 1 FROM antigo a WHERE a.email = ANY (n.emails))
  `);

  const totais = [];
  const categorias = [];
  const soAntigo = [];
  const soNovo = [];
  let ok = 0;

  for (const r of rows) {
    if (r.contact_id === null) {
      soAntigo.push(r);
      continue;
    }
    if (r.total_antigo === null) {
      soNovo.push(r);
      continue;
    }
    const diff = Number(r.total_novo) - Number(r.total_antigo);
    const totalDiverge = Math.abs(diff) > tolerance;
    const catDiverge = (r.cat_antiga ?? null) !== (r.cat_nova ?? null);
    if (totalDiverge) totais.push({ ...r, diff });
    if (catDiverge) categorias.push(r);
    if (!totalDiverge && !catDiverge) ok++;
  }

  totais.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));

  console.log('=== Comparação de fontes da Área do Doador ===');
  console.log(`Exportação do Internal Tools: ${meta.rows[0].ultimo.toISOString()} (${meta.rows[0].n} doadores)`);
  console.log(`Tolerância: ${brl(tolerance)}\n`);
  console.log(`✓ Batem (total e categoria):  ${ok}`);
  console.log(`✗ Total divergente:           ${totais.length}`);
  console.log(`✗ Categoria divergente:       ${categorias.length}`);
  console.log(`⚠ Só na fonte antiga:         ${soAntigo.length}  ← perderiam dados se a nova virar a única fonte`);
  console.log(`ℹ Só na fonte nova:           ${soNovo.length}  ← doadores que hoje não veem nada na Área do Doador\n`);

  if (totais.length) {
    console.log('--- Totais divergentes (maior diferença primeiro) ---');
    console.table(totais.map((r) => ({
      email: r.email, antigo: brl(r.total_antigo), novo: brl(r.total_novo), diferenca: brl(r.diff),
    })));
  }
  if (categorias.length) {
    console.log('--- Categoria divergente ---');
    console.table(categorias.map((r) => ({
      email: r.email, antiga: r.cat_antiga ?? '—', nova: r.cat_nova ?? '—',
    })));
  }
  if (soAntigo.length) {
    console.log('--- Só na fonte antiga (email não encontrado no CRM) ---');
    console.table(soAntigo.map((r) => ({ email: r.email, nome: r.nome_antigo, total: brl(r.total_antigo) })));
  }
  if (soNovo.length) {
    console.log(`--- Só na fonte nova: ${soNovo.length} doadores (use --csv para a lista) ---`);
  }

  if (csvPath) {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = ['tipo,email,nome,total_antigo,total_novo,categoria_antiga,categoria_nova'];
    const push = (tipo, r) =>
      lines.push([tipo, r.email, r.nome_antigo ?? r.nome_novo, r.total_antigo, r.total_novo, r.cat_antiga, r.cat_nova].map(esc).join(','));
    totais.forEach((r) => push('total_divergente', r));
    categorias.forEach((r) => push('categoria_divergente', r));
    soAntigo.forEach((r) => push('so_antigo', r));
    soNovo.forEach((r) => push('so_novo', r));
    writeFileSync(csvPath, lines.join('\n'), 'utf8');
    console.log(`\nCSV gravado em ${csvPath}`);
  }
}

main()
  .catch((err) => {
    console.error('❌ Falhou:', err.message);
    process.exitCode = 1;
  })
  .finally(() => client.end());
