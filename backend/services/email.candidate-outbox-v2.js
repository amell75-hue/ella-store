const { Resend } = require('resend');

function escaparHTML(valor) {
    return String(valor)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function criarErroPermanente(mensagem) {
    const erro = new Error(mensagem);
    erro.retryable = false;
    return erro;
}

async function enviarConfirmacaoEncomenda(
    destinatario,
    dados,
    idempotencyKey
) {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
        throw criarErroPermanente('Configuração do serviço de email incompleta');
    }

    if (
        typeof destinatario !== 'string' ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destinatario)
    ) {
        throw criarErroPermanente('Destinatário de email inválido');
    }

    if (
        !dados ||
        !Number.isSafeInteger(Number(dados.orderId)) ||
        Number(dados.orderId) <= 0 ||
        !/^\d+\.\d{2}$/.test(String(dados.total))
    ) {
        throw criarErroPermanente('Dados da encomenda inválidos');
    }

    if (
        typeof idempotencyKey !== 'string' ||
        idempotencyKey.trim().length === 0
    ) {
        throw criarErroPermanente('Chave de idempotência obrigatória');
    }

    const resend = new Resend(process.env.RESEND_API_KEY);

    const orderId = escaparHTML(dados.orderId);
    const total = escaparHTML(dados.total);

    const resultado = await resend.emails.send(
        {
            from: process.env.EMAIL_FROM,
            to: destinatario,
            subject: `Encomenda #${orderId} confirmada - ELLA'S Store`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h1 style="color: #c9a96e;">ELLA'S Store</h1>
                    <h2>A tua encomenda foi confirmada!</h2>
                    <p>Olá,</p>
                    <p>Recebemos o teu pagamento com sucesso. Aqui estão os detalhes:</p>
                    <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
                        <tr>
                            <td style="padding: 8px; border-bottom: 1px solid #ddd;"><strong>Número da encomenda</strong></td>
                            <td style="padding: 8px; border-bottom: 1px solid #ddd;">#${orderId}</td>
                        </tr>
                        <tr>
                            <td style="padding: 8px; border-bottom: 1px solid #ddd;"><strong>Total pago</strong></td>
                            <td style="padding: 8px; border-bottom: 1px solid #ddd;">${total}€</td>
                        </tr>
                    </table>
                    <p>Obrigado por comprares na ELLA'S Store!</p>
                    <p style="font-size: 12px; color: #999; margin-top: 40px;">
                        ELLA'S Store — Este é um email automático, não é necessário responder.
                    </p>
                </div>
            `
        },
        {
            idempotencyKey
        }
    );

    if (resultado.error) {
        const erro = new Error(
            resultado.error.message || 'O Resend recusou o envio do email'
        );

        erro.statusCode = resultado.error.statusCode ?? null;
        erro.name = resultado.error.name || 'ResendError';

        throw erro;
    }

    if (!resultado.data || !resultado.data.id) {
        throw new Error('O Resend não confirmou o envio do email');
    }

    return {
        emailId: resultado.data.id
    };
}

module.exports = { enviarConfirmacaoEncomenda };
