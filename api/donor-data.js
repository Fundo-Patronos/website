// Vercel Serverless Function — resumo do doador para a Área do Doador.
//
// Endpoint: GET /api/donor-data?email=<email>
// Resposta 200: { email, nome, valorTotal, valorAssinatura, categoria, tipoContribuicao, dataPrimeiraDoacao, estadoAssinatura }
// Resposta 404: { error: 'Donor not found' }
// Resposta 500: { error: 'Server configuration error' | 'Database error' }
//
// A fonte (Postgres manual ou Internal Tools) é escolhida em
// api/_lib/donationsRepository.js pela variável DONOR_DATA_SOURCE.
// O header X-Donor-Data-Source diz qual fonte respondeu.

import { getDonorSummary } from './_lib/donationsRepository.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email } = req.query;
  if (!email || typeof email !== 'string') {
    return res.status(400).json({ error: 'Email parameter is required' });
  }

  if (!process.env.DATABASE_URL) {
    console.error('Missing DATABASE_URL');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    const { donor, source } = await getDonorSummary(email);
    res.setHeader('X-Donor-Data-Source', source);

    if (!donor) {
      return res.status(404).json({ error: 'Donor not found' });
    }

    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=300');
    return res.status(200).json(donor);
  } catch (err) {
    console.error('Database error:', err.message);
    return res.status(500).json({ error: 'Database error' });
  }
}
