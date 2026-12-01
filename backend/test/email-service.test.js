const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;

let respostaResend;
let chamadaResend;

class ResendSimulado {
    constructor(apiKey) {
        this.apiKey = apiKey;

        this.emails = {
            send: async (dados, opcoes) => {
                chamadaResend = { dados, opcoes };
                return respostaResend;
            }
        };
    }
}

Module._load = function (request, parent, isMain) {
    if (request === 'resend') {
        return { Resend: ResendSimulado };
    }

    return originalLoad.call(this, request, parent, isMain);
};

const {
    enviarConfirmacaoEncomenda
} = require('../services/email.candidate-outbox-v2');

Module._load = originalLoad;

const envOriginal = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM
};

function configurarAmbiente() {
    process.env.RESEND_API_KEY = 're_test_simulada';
    process.env.EMAIL_FROM = 'loja@example.com';
}

function restaurarAmbiente() {
    if (envOriginal.RESEND_API_KEY === undefined) {
        delete process.env.RESEND_API_KEY;
    } else {
        process.env.RESEND_API_KEY = envOriginal.RESEND_API_KEY;
    }

    if (envOriginal.EMAIL_FROM === undefined) {
        delete process.env.EMAIL_FROM;
    } else {
        process.env.EMAIL_FROM = envOriginal.EMAIL_FROM;
    }
}

test('rejeita configuração incompleta', async () => {
    delete process.env.RESEND_API_KEY;
    process.env.EMAIL_FROM = 'loja@example.com';

    await assert.rejects(
        enviarConfirmacaoEncomenda(
            'cliente@example.com',
            { orderId: 1, total: '25.00' },
            'chave-teste'
        ),
        /configuração do serviço de email incompleta/i
    );

    configurarAmbiente();
});

test('rejeita destinatário inválido', async () => {
    configurarAmbiente();

    await assert.rejects(
        enviarConfirmacaoEncomenda(
            'email-invalido',
            { orderId: 1, total: '25.00' },
            'chave-teste'
        ),
        /destinatário de email inválido/i
    );
});

test('rejeita dados de encomenda inválidos', async () => {
    configurarAmbiente();

    await assert.rejects(
        enviarConfirmacaoEncomenda(
            'cliente@example.com',
            { orderId: 0, total: '25.00' },
            'chave-teste'
        ),
        /dados da encomenda inválidos/i
    );
});

test('rejeita chave de idempotência vazia', async () => {
    configurarAmbiente();

    await assert.rejects(
        enviarConfirmacaoEncomenda(
            'cliente@example.com',
            { orderId: 1, total: '25.00' },
            ' '
        ),
        /chave de idempotência obrigatória/i
    );
});

test('aceita envio confirmado pelo Resend simulado', async () => {
    configurarAmbiente();

    respostaResend = {
        data: { id: 'email_teste_123' },
        error: null
    };

    chamadaResend = null;

    const resultado = await enviarConfirmacaoEncomenda(
        'cliente@example.com',
        { orderId: 123, total: '25.00' },
        'chave-idempotencia-123'
    );

    assert.deepEqual(resultado, {
        emailId: 'email_teste_123'
    });

    assert.equal(
        chamadaResend.opcoes.idempotencyKey,
        'chave-idempotencia-123'
    );

    assert.equal(
        chamadaResend.dados.to,
        'cliente@example.com'
    );
});

test('propaga erro devolvido pelo Resend', async () => {
    configurarAmbiente();

    respostaResend = {
        data: null,
        error: {
            message: 'Falha simulada',
            statusCode: 429,
            name: 'RateLimitError'
        }
    };

    await assert.rejects(
        enviarConfirmacaoEncomenda(
            'cliente@example.com',
            { orderId: 1, total: '25.00' },
            'chave-teste'
        ),
        (erro) => {
            assert.equal(erro.message, 'Falha simulada');
            assert.equal(erro.statusCode, 429);
            assert.equal(erro.name, 'RateLimitError');
            return true;
        }
    );
});

test('rejeita resposta sem identificador do email', async () => {
    configurarAmbiente();

    respostaResend = {
        data: {},
        error: null
    };

    await assert.rejects(
        enviarConfirmacaoEncomenda(
            'cliente@example.com',
            { orderId: 1, total: '25.00' },
            'chave-teste'
        ),
        /o resend não confirmou o envio do email/i
    );
});

test.after(() => {
    restaurarAmbiente();
});
