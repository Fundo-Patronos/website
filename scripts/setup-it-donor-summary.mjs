// scripts/setup-it-donor-summary.mjs
//
// Prepara o Postgres (Railway) para receber o resumo de doadores publicado
// toda noite pelo Internal Tools (repo Fundo-Patronos/internal-tools,
// src/lib/crm/donorPortalExport.ts):
//
//   1. Cria a tabela it_donor_summary (idempotente).
//   2. Se IT_WRITER_PASSWORD estiver definido, cria/atualiza o usuário
//      `internal_tools_writer`, que só pode DELETE/INSERT nessa tabela.
//      Ele NÃO consegue ler donors/donation_events nem nada mais.
//
// Uso:
//   node --env-file=.env.local scripts/setup-it-donor-summary.mjs
//   IT_WRITER_PASSWORD='<senha forte>' node --env-file=.env.local scripts/setup-it-donor-summary.mjs
//
// A senha nunca é impressa. Depois, monte a connection string do writer
// (mesmo host/porta/banco do DATABASE_URL, usuário internal_tools_writer) e
// cadastre-a no Internal Tools como secret DONOR_PORTAL_DATABASE_URL.

import pg from 'pg';
const { Client } = pg;

const WRITER = 'internal_tools_writer';

const client = new Client({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

async function main() {
  await client.connect();
  console.log('✓ Conectado ao Postgres');

  await client.query('BEGIN');
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS it_donor_summary (
        contact_id           TEXT          PRIMARY KEY,
        nome                 TEXT          NOT NULL,
        emails               TEXT[]        NOT NULL,
        valor_total          NUMERIC(12,2) NOT NULL,
        data_primeira_doacao DATE,
        data_ultima_doacao   DATE,
        categoria            TEXT,
        tipo_contribuicao    TEXT          NOT NULL,
        valor_assinatura     NUMERIC(12,2) NOT NULL DEFAULT 0,
        estado_assinatura    TEXT          NOT NULL,
        exported_at          TIMESTAMPTZ   NOT NULL
      );
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_it_donor_summary_emails ON it_donor_summary USING GIN (emails);`
    );
    console.log('✓ Tabela it_donor_summary pronta');

    const password = process.env.IT_WRITER_PASSWORD;
    if (password) {
      if (password.length < 24) throw new Error('IT_WRITER_PASSWORD precisa ter ao menos 24 caracteres');
      const exists = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [WRITER]);
      const pw = client.escapeLiteral(password);
      if (exists.rows.length === 0) {
        await client.query(`CREATE ROLE ${WRITER} LOGIN PASSWORD ${pw}`);
        console.log(`✓ Usuário ${WRITER} criado`);
      } else {
        await client.query(`ALTER ROLE ${WRITER} WITH LOGIN PASSWORD ${pw}`);
        console.log(`✓ Senha do usuário ${WRITER} atualizada`);
      }
      const db = (await client.query('SELECT current_database() AS db')).rows[0].db;
      await client.query(`GRANT CONNECT ON DATABASE ${client.escapeIdentifier(db)} TO ${WRITER}`);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${WRITER}`);
      // Só o necessário para a troca noturna (DELETE + INSERT). Sem SELECT:
      // o writer não lê nem a própria tabela, muito menos as do site.
      await client.query(`REVOKE ALL ON it_donor_summary FROM ${WRITER}`);
      await client.query(`GRANT INSERT, DELETE ON it_donor_summary TO ${WRITER}`);
      console.log(`✓ ${WRITER}: apenas INSERT/DELETE em it_donor_summary`);
    } else {
      console.log('⊘ IT_WRITER_PASSWORD não definido — usuário writer não criado/alterado');
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }

  const r = await client.query(
    `SELECT COUNT(*)::int AS n, MAX(exported_at) AS ultimo FROM it_donor_summary`
  );
  console.log(`it_donor_summary: ${r.rows[0].n} linhas, última exportação: ${r.rows[0].ultimo ?? 'nunca'}`);
  await client.end();
}

main().catch((err) => {
  console.error('❌ Falhou:', err.message);
  process.exit(1);
});
