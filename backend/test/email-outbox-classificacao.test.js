const test = require('node:test');
const assert = require('node:assert/strict');

const {
    classificarErroEmail
} = require('../workers/email-outbox.candidate-v8');

test('HTTP 400 é definitivo', () => {
    assert.equal(
        classificarErroEmail({ statusCode: 400 }, 1).estado,
        'failed'
    );
});

test('HTTP 401, 403, 404 e 422 são definitivos', () => {
    for (const statusCode of [401, 403, 404, 422]) {
        assert.equal(
            classificarErroEmail({ statusCode }, 1).estado,
            'failed'
        );
    }
});

test('HTTP 409 e 429 permitem nova tentativa', () => {
    for (const statusCode of [409, 429]) {
        assert.equal(
            classificarErroEmail({ statusCode }, 1).estado,
            'pending'
        );
    }
});

test('HTTP 408 e 425 permitem nova tentativa', () => {
    for (const statusCode of [408, 425]) {
        assert.equal(
            classificarErroEmail({ statusCode }, 1).estado,
            'pending'
        );
    }
});

test('Erros HTTP 5xx permitem nova tentativa', () => {
    for (const statusCode of [500, 503, 599]) {
        assert.equal(
            classificarErroEmail({ statusCode }, 1).estado,
            'pending'
        );
    }
});

test('Falha sem resposta HTTP permite nova tentativa', () => {
    assert.equal(
        classificarErroEmail({ statusCode: null }, 1).estado,
        'pending'
    );
});

test('Limite de 8 tentativas bloqueia novas tentativas', () => {
    assert.equal(
        classificarErroEmail({ statusCode: 429 }, 8).estado,
        'failed'
    );

    assert.equal(
        classificarErroEmail({ statusCode: 500 }, 8).estado,
        'failed'
    );
});

test('Erro marcado como permanente não permite nova tentativa', () => {
    assert.equal(
        classificarErroEmail({ retryable: false }, 1).estado,
        'failed'
    );
});

test('Erro permanente prevalece mesmo perante HTTP 500', () => {
    assert.equal(
        classificarErroEmail({
            statusCode: 500,
            retryable: false
        }, 1).estado,
        'failed'
    );
});
