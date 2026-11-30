// api/_lib/donationsRepository.js
//
// De onde a Área do Doador lê o resumo de um doador. Duas fontes, mesmo formato:
//
//   'postgres'        → view donor_summary (donors + donation_events, alimentados
//                       à mão pelo /admin). Fonte original; continua como fallback.
//   'internal-tools'  → tabela it_donor_summary, publicada toda noite pelo
//                       Internal Tools a partir do CRM (Doare + Cora + planilha).
//
// Variáveis (Vercel):
//   DONOR_DATA_SOURCE          'postgres' (padrão) | 'internal-tools'
//   DONOR_DATA_FALLBACK        'true' (padrão) | 'false' — se a fonte nova não
//                              achar o doador, estiver desatualizada ou falhar,
//                              usa a fonte 'postgres'
//   DONOR_DATA_MAX_AGE_HOURS   48 (padrão) — exportação mais velha que isso conta
//                              como indisponível (o sync noturno parou)
//
// Voltar para a fonte antiga = DONOR_DATA_SOURCE=postgres (ou remover a variável)
// e redeploy. Nenhum dado é apagado em nenhum dos modos.

import { pool } from './db.js';

/** @typedef {{ email: string, nome: string, valorTotal: number, valorAssinatura: number,
 *   categoria: string|null, tipoContribuicao: string, dataPrimeiraDoacao: string,
 *   estadoAssinatura: string }} DonorSummary */

const isoDay = (d) => (d ? new Date(d).toISOString().split('T')[0] : '');

export function donorDataSource() {
  return (process.env.DONOR_DATA_SOURCE || 'postgres').trim().toLowerCase() === 'internal-tools'
    ? 'internal-tools'
    : 'postgres';
}

function fallbackEnabled() {
  return (process.env.DONOR_DATA_FALLBACK || 'true').trim().toLowerCase() !== 'false';
}

function maxAgeHours() {
  const n = parseFloat(process.env.DONOR_DATA_MAX_AGE_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 48;
}

/** Fonte original: view donor_summary. @returns {Promise<DonorSummary|null>} */
export async function findInPostgres(email) {
  const r = await pool.query(
    `SELECT email, nome, valor_total, valor_assinatura, categoria, tipo_contribuicao,
            data_primeira_doacao, estado_assinatura
     FROM donor_summary
     WHERE LOWER(email) = LOWER($1)
     LIMIT 1`,
    [email.trim()]
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    email: row.email || '',
    nome: row.nome || '',
    valorTotal: parseFloat(row.valor_total) || 0,
    valorAssinatura: parseFloat(row.valor_assinatura) || 0,
    categoria: row.categoria || null,
    tipoContribuicao: row.tipo_contribuicao || 'Pontual',
    dataPrimeiraDoacao: isoDay(row.data_primeira_doacao),
    estadoAssinatura: row.estado_assinatura || 'N/A',
  };
}

/**
 * Fonte nova: it_donor_summary. Procura o email entre todos os emails do
 * contato no CRM (inclui os absorvidos em fusões de duplicados).
 * Lança erro se a exportação estiver mais velha que DONOR_DATA_MAX_AGE_HOURS.
 * @returns {Promise<DonorSummary|null>}
 */
export async function findInInternalTools(email) {
  const r = await pool.query(
    `SELECT s.*, (SELECT MAX(exported_at) FROM it_donor_summary) AS last_export
     FROM it_donor_summary s
     WHERE LOWER($1) = ANY (s.emails)
     ORDER BY s.valor_total DESC
     LIMIT 1`,
    [email.trim()]
  );
  if (r.rows.length === 0) {
    const fresh = await pool.query(`SELECT MAX(exported_at) AS last_export FROM it_donor_summary`);
    assertFresh(fresh.rows[0]?.last_export);
    return null;
  }
  const row = r.rows[0];
  assertFresh(row.last_export);
  return {
    // O email exibido é o do login, não o "principal" do CRM.
    email: email.trim(),
    nome: row.nome || '',
    valorTotal: parseFloat(row.valor_total) || 0,
    valorAssinatura: parseFloat(row.valor_assinatura) || 0,
    categoria: row.categoria || null,
    tipoContribuicao: row.tipo_contribuicao || 'Pontual',
    dataPrimeiraDoacao: isoDay(row.data_primeira_doacao),
    estadoAssinatura: row.estado_assinatura || 'N/A',
  };
}

function assertFresh(lastExport) {
  if (!lastExport) throw new Error('it_donor_summary vazia — Internal Tools nunca exportou');
  const ageH = (Date.now() - new Date(lastExport).getTime()) / 3_600_000;
  if (ageH > maxAgeHours()) {
    throw new Error(`it_donor_summary desatualizada (${ageH.toFixed(0)}h)`);
  }
}

/**
 * Ponto único usado pela API. Retorna o doador e a fonte que respondeu.
 * @returns {Promise<{ donor: DonorSummary|null, source: 'postgres'|'internal-tools'|'postgres-fallback' }>}
 */
export async function getDonorSummary(email) {
  if (donorDataSource() === 'postgres') {
    return { donor: await findInPostgres(email), source: 'postgres' };
  }

  try {
    const donor = await findInInternalTools(email);
    if (donor || !fallbackEnabled()) return { donor, source: 'internal-tools' };
    console.warn('[donor-data] não encontrado no Internal Tools; usando fallback postgres');
  } catch (err) {
    if (!fallbackEnabled()) throw err;
    console.warn('[donor-data] Internal Tools indisponível; usando fallback postgres:', err.message);
  }
  return { donor: await findInPostgres(email), source: 'postgres-fallback' };
}
