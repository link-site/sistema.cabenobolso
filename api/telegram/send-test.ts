export const config = { maxDuration: 15 };

export default async function handler(req: any, res: any) {
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o: string) => o.trim())
    .filter(Boolean);
  const origin = req.headers.origin;
  const isLocalhost =
    origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (origin && (isLocalhost || allowedOrigins.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const { botToken, chatId } = req.body || {};
    if (!botToken || !chatId) {
      return res.status(400).json({
        success: false,
        error: 'botToken e chatId são obrigatórios.',
      });
    }

    const text =
      '✅ *Teste de conexão bem-sucedido!*\n\n' +
      'O bot do Sistema Cabe no Bolso está conectado e pronto para responder suas consultas financeiras.\n\n' +
      '💡 Experimente perguntar:\n' +
      '• _"Qual meu valor disponível?"_\n' +
      '• _"Resumo do mês"_\n' +
      '• _"Meus cartões"_';

    const telegramRes = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'Markdown',
        }),
      }
    );

    const telegramData = await telegramRes.json();

    if (telegramData.ok) {
      return res.status(200).json({
        success: true,
        message:
          'Mensagem de teste enviada! Verifique seu aplicativo do Telegram.',
      });
    }

    const desc = String(telegramData.description || '');
    let errorMsg = 'Falha ao enviar mensagem de teste.';
    if (desc.includes('chat not found')) {
      errorMsg =
        'Chat ID não encontrado. Verifique se você enviou /start para o bot no Telegram.';
    } else if (desc.includes('bot was blocked')) {
      errorMsg = 'O bot foi bloqueado pelo usuário. Desbloqueie-o no Telegram.';
    } else if (desc.includes('Unauthorized')) {
      errorMsg = 'Token não autorizado. Verifique se o token está correto.';
    }

    return res.status(200).json({ success: false, error: errorMsg });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      error: 'Erro ao conectar com o Telegram: ' + (error?.message || ''),
    });
  }
}
